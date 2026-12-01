"use server"

import { and, asc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm"
import { revalidatePath } from "next/cache"
import { z } from "zod"
import { db } from "@/db/client"
import { enterprises, videoModels, videoTasks } from "@/db/schema"
import { getCurrentEnterpriseScope, requireEnterpriseAdmin, requireSuperAdmin } from "@/lib/auth/session"
import { decrypt, encrypt } from "@/lib/crypto"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { videoModelFormSchema } from "@/lib/video/model-form"
import { CatalogCheckError, jimengCatalogInput, verifyJimengCatalog } from "@/lib/video/jimeng-catalog"
import { isUniqueViolation } from "@/server/services/db-errors"
import { enterpriseVideoModelCondition } from "@/server/services/video-models"

type Scope = "enterprise" | "platform"
type Model = typeof videoModels.$inferSelect
export type VideoModelAdminRow = Omit<Model, "apiKeyEncrypted">

function ownedModel(id: string, enterpriseId: string | null) {
  return and(eq(videoModels.id, id), enterpriseId
    ? eq(videoModels.enterpriseId, enterpriseId) : isNull(videoModels.enterpriseId))
}

/** 权限由当前会话决定，忽略客户端提供的企业 ID。 */
async function adminScope(scope: Scope) {
  if (scope === "platform") {
    await requireSuperAdmin()
    return null
  }
  if (scope !== "enterprise") throw new Error("无效的管理范围")
  const ctx = await requireEnterpriseAdmin()
  getCurrentEnterpriseScope(ctx)
  return ctx.enterprise!
}

export async function listVideoModelsForAdmin(scope: Scope): Promise<VideoModelAdminRow[]> {
  const enterprise = await adminScope(scope)
  const { apiKeyEncrypted: _secret, ...fields } = getTableColumns(videoModels)
  return db.select(fields).from(videoModels).where(enterprise
    ? enterpriseVideoModelCondition(enterprise.id, enterprise.visiblePresetVideoModels) : isNull(videoModels.enterpriseId)
  ).orderBy(asc(videoModels.sortOrder), asc(videoModels.createdAt), asc(videoModels.id))
}

/** 仅在当前管理范围取原密钥，绝不把旧密钥发往新地址。 */
async function checkCatalog(enterpriseId: string | null, id: string | null, input: z.infer<typeof jimengCatalogInput>) {
  let key = input.apiKey
  let originalKey: string | null = null
  if (id) {
    const [model] = await db.select({
      apiEndpoint: videoModels.apiEndpoint, encrypted: videoModels.apiKeyEncrypted, protocol: videoModels.protocol,
    }).from(videoModels).where(ownedModel(id, enterpriseId)).limit(1)
    if (!model) throw new CatalogCheckError("视频模型不存在或不可修改")
    if (!key) {
      if (model.apiEndpoint !== input.apiEndpoint.replace(/\/+$/, "") || model.protocol !== "jimeng") {
        throw new CatalogCheckError("更换 API 地址或协议时请重新填写密钥")
      }
      originalKey = model.encrypted
      key = decrypt(originalKey)
    }
  }
  if (!key) throw new CatalogCheckError("请先填写即梦中转密钥")
  const { source } = await verifyJimengCatalog({ ...input, apiKey: key })
  return { source, originalKey }
}

export async function checkJimengCatalogAction(scope: Scope, id: string | null, input: unknown) {
  const enterprise = await adminScope(scope)
  if (enterprise && !enterprise.allowCustomModels) return { ok: false as const, error: "平台已关闭本企业自定义模型" }
  const parsed = jimengCatalogInput.safeParse(input)
  if (!parsed.success || (id !== null && !z.uuid().safeParse(id).success)) return { ok: false as const, error: "请填写有效的模型、分辨率和 API 地址" }
  try {
    const { source } = await checkCatalog(enterprise?.id ?? null, id, parsed.data)
    return { ok: true as const, source }
  } catch (error) {
    if (error instanceof CatalogCheckError) return { ok: false as const, error: error.message }
    throw error
  }
}

export async function saveVideoModelAction(scope: Scope, id: string | null, input: unknown) {
  const enterprise = await adminScope(scope)
  if (id !== null && !z.string().uuid().safeParse(id).success) return { ok: false, error: "无效的模型 ID" }
  const parsed = videoModelFormSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "配置无效" }
  const { apiKey, ...data } = parsed.data
  const capabilities = getVideoCapabilities(data.protocol, data.name)!
  const fields = {
    ...data, apiEndpoint: data.apiEndpoint.replace(/\/+$/, ""),
    capabilities: { ...capabilities, resolutions: capabilities.resolutions.filter((r) => r in data.prices) },
  }
  const enterpriseId = enterprise?.id ?? null
  try {
    if (enterprise && !enterprise.allowCustomModels) return { ok: false, error: "平台已关闭本企业自定义模型" }
    // 在事务外调用只读目录；失败时仍可将模型保存为停用状态。
    const checked = fields.protocol === "jimeng" && fields.isActive
      ? await checkCatalog(enterpriseId, id, { ...fields, apiKey, tiers: Object.keys(fields.prices) })
      : null
    const result = await db.transaction(async (tx) => {
      if (enterpriseId) {
        const [tenant] = await tx.select({ allowed: enterprises.allowCustomModels }).from(enterprises)
          .where(eq(enterprises.id, enterpriseId)).for("share")
        if (!tenant?.allowed) return { ok: false, error: "平台已关闭本企业自定义模型" }
      }
      if (id) {
        const match = ownedModel(id, enterpriseId)
        const [previous] = await tx.select().from(videoModels).where(match).for("update")
        if (!previous) return { ok: false, error: "视频模型不存在或不可修改" }
        if (checked?.originalKey && previous.apiKeyEncrypted !== checked.originalKey) return { ok: false, error: "密钥已被修改，请重新核对模型目录" }
        if (!apiKey && previous.apiEndpoint !== fields.apiEndpoint) return { ok: false, error: "更换 API 地址时请重新填写对应密钥" }
        if (previous.apiEndpoint !== fields.apiEndpoint || previous.name !== fields.name ||
            previous.protocol !== fields.protocol || apiKey) {
          const [running] = await tx.select({ id: videoTasks.id }).from(videoTasks).where(and(
            eq(videoTasks.modelId, id), inArray(videoTasks.status, ["queued", "submitting", "processing", "transferring", "uncertain"]),
          )).limit(1)
          if (running) return { ok: false, error: "此模型仍有未结束的任务，请在任务结束后变更上游连接" }
        }
        await tx.update(videoModels).set({ ...fields, ...(apiKey ? { apiKeyEncrypted: encrypt(apiKey) } : {}) }).where(match)
      } else {
        if (!apiKey) return { ok: false, error: "请输入上游 API 密钥" }
        const [model] = await tx.insert(videoModels).values({
          ...fields, enterpriseId, apiKeyEncrypted: encrypt(apiKey),
        }).returning({ id: videoModels.id })
        if (!enterpriseId) {
          const appended = JSON.stringify([model!.id])
          await tx.execute(sql`UPDATE ${enterprises}
            SET visible_preset_video_models = visible_preset_video_models || ${appended}::jsonb, updated_at = now()
            WHERE jsonb_array_length(visible_preset_video_models) > 0 AND NOT visible_preset_video_models @> ${appended}::jsonb`)
        }
      }
      return { ok: true, error: null }
    })
    if (result.ok) {
      revalidatePath("/admin/video-models")
      revalidatePath("/platform/video-models")
      revalidatePath("/video", "layout")
    }
    return result
  } catch (error) {
    if (error instanceof CatalogCheckError) return { ok: false, error: error.message }
    if (isUniqueViolation(error)) return { ok: false, error: "该模型标识与 API 地址的组合已存在" }
    throw error
  }
}
