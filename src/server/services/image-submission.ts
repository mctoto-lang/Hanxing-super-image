import { and, asc, eq } from "drizzle-orm"
import { db } from "@/db/client"
import { models, generationTasks } from "@/db/schema"
import type { UserContext } from "@/lib/auth/user-context"
import { checkModelAccess, checkModuleAccess } from "@/lib/auth/permissions"
import { deductUserCredits, type DbTx } from "./credits-service"

type ImageModel = typeof models.$inferSelect

export async function listMemberImageModels(ctx: UserContext) {
  const denied = checkModuleAccess(ctx, "create")
  if (denied) return []
  if (!ctx.enterprise) return []

  const scope = { enterpriseId: ctx.enterprise.id }
  // 查询 visibleInCreate + isActive 的模型（平台预置 + 企业私有）
  const createVisible = await db
    .select({
      id: models.id,
      name: models.name,
      displayName: models.displayName,
      costPerImage: models.costPerImage,
      description: models.description,
      badgeText: models.badgeText,
      badgeColor: models.badgeColor,
      sizePresets: models.sizePresets,
      supportsImageCount: models.supportsImageCount,
      supportsSmartSize: models.supportsSmartSize,
      supportsReferenceImage: models.supportsReferenceImage,
      maxReferenceImages: models.maxReferenceImages,
      apiFormat: models.apiFormat,
      extraConfig: models.extraConfig,
      iconUrl: models.iconUrl,
      enterpriseId: models.enterpriseId,
    })
    .from(models)
    .where(and(eq(models.isActive, true), eq(models.visibleInCreate, true)))
    .orderBy(asc(models.sortOrder), asc(models.createdAt))

  // 平台 + 本企业私有模型
  const accessible = createVisible.filter(
    (m) => m.enterpriseId === null || m.enterpriseId === scope.enterpriseId,
  )

  // 平台生图模型按企业 visiblePresetModels 白名单过滤（需求 2c：空 = 全部可见）
  const visiblePreset =
    (ctx.enterprise?.visiblePresetModels as string[] | null) ?? []
  const filtered =
    visiblePreset.length === 0
      ? accessible
      : accessible.filter(
          (m) => m.enterpriseId !== null || visiblePreset.includes(m.id),
        )

  // 权限组 allowedModels 过滤（空 = 放行全部）
  if (ctx.group && ctx.group.allowedModels.length > 0) {
    return filtered.filter((m) => ctx.group!.allowedModels.includes(m.id))
  }
  return filtered
}

export function imageModelDenial(ctx: UserContext, model?: ImageModel) {
  if (!model?.isActive || !model.visibleInCreate) return "模型不存在或不可用"
  if (!ctx.enterprise || !ctx.canAccess("create") || (model.enterpriseId && model.enterpriseId !== ctx.enterprise.id)) return "无权使用该模型"
  const presets = ctx.enterprise.visiblePresetModels ?? []
  if (!model.enterpriseId && presets.length && !presets.includes(model.id)) return "该平台生图模型未对本企业开放"
  return checkModelAccess(ctx, model.id)
}

export function priceImageSubmission(model: Pick<ImageModel, "apiFormat" | "extraConfig" | "costPerImage">, d: { imageCount?: number; totalImageCount?: number }) {
  const batches = Math.max(1, d.imageCount ?? 1)
  const perBatch =
    model.apiFormat === "jimeng"
      ? Math.min(
          8,
          Math.max(
            1,
            Number(
              (model.extraConfig as Record<string, unknown> | null)?.jimengN,
            ) || 1,
          ),
        )
      : model.apiFormat === "midjourney"
        ? 4
        : 1
  const imageCount = Math.min(
    32,
    d.totalImageCount ?? batches * perBatch,
  )
  const totalCost = model.costPerImage * imageCount
  return { imageCount, totalCost }
}

export async function insertPaidImageTask(tx: DbTx, ctx: UserContext, model: ImageModel,
  input: { prompt: string; imageSize: string; referenceImages?: string[]; conversationId?: string | null; openConnectionId?: string },
  imageCount: number) {
  const enterpriseId = ctx.enterprise!.id
  const totalCost = model.costPerImage * imageCount
  const [task] = await tx
    .insert(generationTasks)
    .values({
      enterpriseId,
      userId: ctx.user.id,
      modelId: model.id,
      prompt: input.prompt,
      imageSize: input.imageSize,
      imageCount,
      status: "queued",
      taskType: "normal",
      source: "create",
      priority: ctx.group?.priority ?? 0,
      creditsCharged: totalCost,
      costPerImage: model.costPerImage, // 记录提交时单价（部分失败按张退款用）
      referenceImages: input.referenceImages ?? null,
      conversationId: input.conversationId,
      openConnectionId: input.openConnectionId,
      openNextAttemptAt: input.openConnectionId ? new Date() : null,
    })
    .returning({ id: generationTasks.id })

  if (totalCost > 0) await deductUserCredits({
    enterpriseId,
    amount: totalCost,
    userId: ctx.user.id,
    taskId: task!.id,
    remark: `生图 ${model.displayName} x${imageCount}`,
    tx,
  })

  return task!.id
}
