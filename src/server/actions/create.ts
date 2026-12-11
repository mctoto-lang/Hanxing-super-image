"use server"

import { and, eq, isNull } from "drizzle-orm"
import { db } from "@/db/client"
import {
  conversations,
  generationTasks,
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
import { deductUserCredits, refundFailedTask } from "@/server/services/credits-service"
import { enqueue } from "@/lib/queue/task-queue"
import { API_ERROR_BODY_MAX_LENGTH } from "@/lib/ai/error-limits"
import { validateReferenceImageUrls } from "@/lib/storage/reference-url"
import { listMemberImageModels, imageModelDenial, priceImageSubmission, insertPaidImageTask } from "@/server/services/image-submission"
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
  } else {
    // 校验会话归属当前用户+企业
    const [conv] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.enterpriseId, scope.enterpriseId),
          eq(conversations.userId, ctx.user.id),
          isNull(conversations.deletedAt),
        ),
      )
      .limit(1)
    if (!conv) {
      return { ok: false, error: "会话不存在或无权操作" }
    }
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
      return insertPaidImageTask(tx, ctx, model, { ...d, conversationId }, imageCount)
    })
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "积分扣减失败",
    }
  }

  // 6. 入队（Redis）。失败必须退款，否则用户积分已扣但任务永不处理。
  const groupMax = ctx.group?.maxConcurrent ?? model.maxConcurrent
  const effectiveMax = effectiveConcurrentLimit({
    enterprise: ctx.enterprise.maxConcurrent,
    group: groupMax,
    model: model.maxConcurrent,
  })

  try {
    await enqueue({
      taskId,
      enterpriseId: scope.enterpriseId,
      modelId: d.modelId,
      prompt: d.prompt,
      imageSize: d.imageSize,
      imageCount,
      referenceImages: d.referenceImages ?? [],
      priority: ctx.group?.priority ?? 0,
      costPerImage: model.costPerImage,
      apiTimeout: model.apiTimeout,
      taskTimeout: model.taskTimeout,
      maxRetries: model.maxRetries,
      conversationId,
    })
  } catch (err) {
    // 入队失败（如 Redis 闪断）：退还积分并标记任务失败，避免资金损失；
    // 真实错误拼入 errorMessage 透传给用户（截断防超长堆栈）
    const reason = (err instanceof Error ? err.message : String(err)).slice(
      0,
      API_ERROR_BODY_MAX_LENGTH,
    )
    await refundFailedTask(taskId)
    await db
      .update(generationTasks)
      .set({
        status: "failed",
        errorMessage: `任务入队失败，积分已退还：${reason}`,
      })
      .where(eq(generationTasks.id, taskId))
    console.error(
      `[create] 任务 ${taskId} 入队失败，已退款:`,
      err instanceof Error ? err.message : err,
    )
    return {
      ok: false,
      error: `任务入队失败，积分已退还：${reason}`,
    }
  }

  // 更新会话时间戳（让左侧列表重排序）
  await db
    .update(conversations)
    .set({ updatedAt: new Date() })
    .where(eq(conversations.id, conversationId!))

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
export async function retryTaskAction(taskId: string) {
  const ctx = await requireUserContext()
  const denied = checkModuleAccess(ctx, "create")
  if (denied) return { ok: false, error: denied }
  const scope = getCurrentEnterpriseScope(ctx)

  const [task] = await db
    .select()
    .from(generationTasks)
    .where(
      and(
        eq(generationTasks.id, taskId),
        eq(generationTasks.enterpriseId, scope.enterpriseId),
        isNull(generationTasks.deletedAt),
      ),
    )
    .limit(1)
  if (!task) return { ok: false, error: "任务不存在" }
  if (task.openConnectionId) return { ok: false, error: "请通过原 MCP 连接提交新的生成操作" }
  if (task.status !== "failed") {
    return { ok: false, error: "仅失败任务可重试" }
  }
  if (task.userId !== ctx.user.id) {
    return { ok: false, error: "只能重试自己的任务" }
  }
  // 样机渲染等无模型任务不走图像队列，不由此 action 重试
  if (!task.modelId) {
    return { ok: false, error: "该任务类型不支持在此重试" }
  }

  const [model] = await db
    .select()
    .from(models)
    .where(eq(models.id, task.modelId))
    .limit(1)
  if (!model || !model.isActive) {
    return { ok: false, error: "模型不存在或已下线，无法重试" }
  }

  // 部分失败任务：仅重试未成功的图片序号（已成功的保留不重复生成）
  const succeeded = task.succeededIndexes ?? []
  const pendingIndexes = Array.from(
    { length: task.imageCount },
    (_, i) => i,
  ).filter((i) => !succeeded.includes(i))
  if (pendingIndexes.length === 0) {
    return { ok: false, error: "所有图片均已生成，无需重试" }
  }

  // 重新扣费：任务失败时 refundFailedTask 已按张退款（creditsCharged 仅剩
  // 已成功张计费），重试必须对未成功张数重新计费，否则重试成功 = 免费出图
  const unitPrice = task.costPerImage ?? model.costPerImage
  const retryCost = unitPrice * pendingIndexes.length
  if (ctx.user.creditsBalance < retryCost) {
    return {
      ok: false,
      error: `个人配额不足，需要 ${retryCost}，当前 ${ctx.user.creditsBalance}`,
    }
  }

  // 重新扣费 + 翻转状态（单事务）：扣费与记账分离提交的崩溃窗口会造成
  // 「已扣费但 creditsCharged 未累加 → 失败退款按记账额少退」。
  // 先翻转 DB 状态再入队：消费端终态守卫读 DB status，若入队先于状态
  // 翻转，任务可能仍以 failed 被消费并直接丢弃（用户重试静默失效）
  try {
    await db.transaction(async (tx) => {
      await deductUserCredits({
        enterpriseId: scope.enterpriseId,
        amount: retryCost,
        userId: ctx.user.id,
        taskId: task.id,
        remark: `重试生图 ${model.displayName} x${pendingIndexes.length}`,
        tx,
      })
      await tx
        .update(generationTasks)
        .set({
          status: "queued",
          retryCount: task.retryCount + 1,
          errorMessage: null,
          creditsCharged: task.creditsCharged + retryCost, // 累加：保留已成功张计费
        })
        .where(eq(generationTasks.id, taskId))
    })
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "积分扣减失败",
    }
  }

  try {
    await enqueue({
      taskId: task.id,
      enterpriseId: scope.enterpriseId,
      modelId: task.modelId,
      prompt: task.prompt,
      imageSize: task.imageSize ?? "1024x1024",
      imageCount: task.imageCount,
      pendingIndexes,
      referenceImages: (task.referenceImages as string[]) ?? [],
      priority: task.priority,
      costPerImage: unitPrice,
      apiTimeout: model.apiTimeout,
      taskTimeout: model.taskTimeout,
      maxRetries: model.maxRetries,
    })
  } catch (err) {
    // 入队失败：退还重试扣费并标记失败，避免资金损失
    await refundFailedTask(task.id)
    await db
      .update(generationTasks)
      .set({ status: "failed", errorMessage: "任务入队失败，积分已退还" })
      .where(eq(generationTasks.id, taskId))
    console.error(
      `[create] 任务 ${task.id} 重试入队失败，已退款:`,
      err instanceof Error ? err.message : err,
    )
    return { ok: false, error: "任务入队失败，积分已退还，请稍后重试" }
  }

  revalidatePath("/create")
  return { ok: true, error: null, taskId }
}

