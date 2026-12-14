"use server"

import { and, eq, isNull } from "drizzle-orm"
import { db } from "@/db/client"
import {
  conversations,
  models,
} from "@/db/schema"
import {
  requireUserContext,
  getCurrentEnterpriseScope,
} from "@/lib/auth/session"
import {
  checkModuleAccess,
  effectiveConcurrentLimit,
} from "@/lib/auth/permissions"
import { publishImages } from "@/lib/queue/open-image-dispatch"
import { validateReferenceImageUrls } from "@/lib/storage/reference-url"
import { retryPaidImage, listMemberImageModels, imageModelDenial, priceImageSubmission, insertPaidImageTask } from "@/server/services/image-submission"
import { submitTaskSchema } from "@/server/schemas/create"
import { createConversationAction } from "@/server/actions/conversations"
import { truncateConversationTitle } from "@/lib/conversation-title"
import { revalidatePath } from "next/cache"

/**
 * 创作页 Server Actions（手册 M3、§5.5）
 *
 * submitTask: 校验模型 ∈ group.allowedModels + 企业模块开关 → 扣积分 → 入队
 * retryTask: 失败任务重试（首次失败已按张退款，重试按未成功张数重新扣费）
 */

/** 查询用户可用的模型（受权限组限制） */
export async function listAvailableModelsAction() {
  const ctx = await requireUserContext()
  return listMemberImageModels(ctx)
}

/** 提交生图任务 */
export async function submitTaskAction(input: {
  modelId: string
  prompt: string
  imageSize: string
  imageCount?: number
  /** 直接以总张数提交（重新生成用），跳过 jimengN 乘法 */
  totalImageCount?: number
  referenceImages?: string[]
  /** 所属会话；未传则自动创建新会话 */
  conversationId?: string
}) {
  const ctx = await requireUserContext()
  const denied = checkModuleAccess(ctx, "create")
  if (denied) return { ok: false, error: denied }
  if (!ctx.enterprise) {
    return { ok: false, error: "无企业归属，无法生图" }
  }
  const scope = getCurrentEnterpriseScope(ctx)

  const parsed = submitTaskSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "参数错误" }
  }
  const d = parsed.data

  // 参考图归属校验（防跨租户引用 / 把上游 AI 当 SSRF 代理拉任意 URL）
  const refErr = await validateReferenceImageUrls(
    d.referenceImages ?? [],
    scope.enterpriseId,
  )
  if (refErr) return { ok: false, error: refErr }

  // 0. 会话归属：未传 conversationId → 自动创建新会话（标题取首个任务提示词）
  let conversationId = input.conversationId
  if (!conversationId) {
    const created = await createConversationAction(
      truncateConversationTitle(d.prompt),
    )
    conversationId = created.id
  }

  const [model] = await db.select().from(models).where(eq(models.id, d.modelId)).limit(1)
  const denial = imageModelDenial(ctx, model)
  if (!model || denial) return { ok: false, error: denial ?? "模型不存在" }
  const { imageCount, totalCost } = priceImageSubmission(model, d)
  if (ctx.user.creditsBalance < totalCost) {
    return {
      ok: false,
      error: `个人配额不足，需要 ${totalCost}，当前 ${ctx.user.creditsBalance}`,
    }
  }

  // 4+5. 创建任务 + 扣积分 + 回写实收金额（单事务，任一步失败整体回滚）。
  // 此前三步跨事务提交，崩溃在中间窗口会出现「任务已建未扣费」（孤儿
  // 回收重新入队 = 免费生成）或「已扣费但 creditsCharged=0」（refundFailedTask
  // 见 0 直接跳过 = 扣钱不退）。
  let taskId: string
  try {
    taskId = await db.transaction(async (tx) => {
      // 与删除共用会话行锁，更新时间、任务和预扣共同提交。
      const [conv] = await tx.update(conversations).set({ updatedAt: new Date() }).where(and(
        eq(conversations.id, conversationId!), eq(conversations.enterpriseId, scope.enterpriseId),
        eq(conversations.userId, ctx.user.id), isNull(conversations.deletedAt),
      )).returning({ id: conversations.id })
      if (!conv) throw new Error("会话不存在或无权操作")
      return insertPaidImageTask(tx, ctx, model, { ...d, conversationId: conv.id }, imageCount)
    })
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "积分扣减失败",
    }
  }

  // 6. 已持久化投递记录，提交后尝试唤醒 Worker。
  const groupMax = ctx.group?.maxConcurrent ?? model.maxConcurrent
  const effectiveMax = effectiveConcurrentLimit({
    enterprise: ctx.enterprise.maxConcurrent,
    group: groupMax,
    model: model.maxConcurrent,
  })

  await publishImages([taskId])

  revalidatePath("/create")
  return {
    ok: true,
    error: null,
    taskId,
    conversationId,
    cost: totalCost,
    effectiveMaxConcurrent: effectiveMax,
  }
}

/** 重试失败任务（首次失败已退款，重试按未成功张数重新扣费） */
export async function retryTaskAction(taskId: string, version: number) {
  const ctx = await requireUserContext()
  const denied = checkModuleAccess(ctx, "create")
  if (denied) return { ok: false, error: denied }
  const error = await retryPaidImage(ctx, taskId, "create", version)
  if (error) return { ok: false, error }
  revalidatePath("/create")
  return { ok: true, error: null, taskId }
}

