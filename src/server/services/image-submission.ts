import { publishImages } from "@/lib/queue/open-image-dispatch"
import { and, asc, eq, isNull, or, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { models, generationTasks, imageDeliveries, conversations } from "@/db/schema"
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
  const presets = ctx.enterprise.visiblePresetModels ?? []
  const allowed = ctx.group?.allowedModels ?? []
  return db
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
    .where(and(eq(models.isActive, true), eq(models.visibleInCreate, true),
      or(eq(models.enterpriseId, scope.enterpriseId),
        and(isNull(models.enterpriseId), presets.length ? inArray(models.id, presets) : undefined)),
      allowed.length ? inArray(models.id, allowed) : undefined))
    .orderBy(asc(models.sortOrder), asc(models.createdAt))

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
      openNextAttemptAt: new Date(),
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

export async function retryPaidImage(ctx: UserContext, taskId: string, source: "create" | "product" | "weartry", expectedVersion: number) {
  const enterpriseId = ctx.enterprise?.id
  if (!enterpriseId || checkModuleAccess(ctx, source)) return "无权使用此模块"
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) return "缺少有效的任务版本，请刷新页面后重试"
  try {
    await db.transaction(async tx => {
      const scope = and(eq(generationTasks.id, taskId), eq(generationTasks.enterpriseId, enterpriseId),
        eq(generationTasks.userId, ctx.user.id), eq(generationTasks.source, source),
        isNull(generationTasks.deletedAt), isNull(generationTasks.openConnectionId), eq(generationTasks.status, "failed"))
      const [row] = await tx.select({ task: generationTasks, model: models }).from(generationTasks)
        .innerJoin(models, eq(generationTasks.modelId, models.id)).where(scope)
      if (!row) throw new Error("未找到可重试的失败任务")
      const { task, model } = row
      if (expectedVersion !== task.retryCount) throw new Error("任务已更新，请刷新后重试")
      if (task.conversationId) {
        const [visibleConversation] = await tx.select({ id: conversations.id }).from(conversations)
          .where(and(eq(conversations.id, task.conversationId), eq(conversations.enterpriseId, enterpriseId),
            eq(conversations.userId, ctx.user.id), isNull(conversations.deletedAt))).for("share")
        if (!visibleConversation) throw new Error("会话已删除或不可用")
      }
      const visible = source === "product" ? model.visibleInProduct : source === "weartry" ? model.visibleInWeartry : model.visibleInCreate
      const presets = ctx.enterprise!.visiblePresetModels ?? []
      if (!visible || !model.isActive || checkModelAccess(ctx, model.id) ||
          (model.enterpriseId ? model.enterpriseId !== enterpriseId : presets.length && !presets.includes(model.id))) {
        throw new Error("模型已停用或当前没有使用权限")
      }
      const successes = new Set(task.succeededIndexes ?? task.resultImages?.map((_, i) => i) ?? [])
      const count = task.imageCount - successes.size
      if (count <= 0) throw new Error("所有图片均已生成，无需重试")
      const unit = task.costPerImage ?? model.costPerImage
      const amount = unit * count
      const version = task.retryCount + 1
      const [claimed] = await tx.update(generationTasks).set({
        retryCount: version, status: "queued", errorMessage: null, startedAt: null, completedAt: null, adminLogHiddenAt: null,
        openNextAttemptAt: new Date(), openLeaseToken: null, openLeaseUntil: null,
        priority: ctx.group?.priority ?? 0, creditsCharged: task.creditsCharged + amount, costPerImage: unit,
      }).where(and(scope, eq(generationTasks.retryCount, expectedVersion))).returning({ id: generationTasks.id })
      if (!claimed) throw new Error("任务已更新，请刷新后重试")
      await tx.delete(imageDeliveries).where(and(eq(imageDeliveries.taskId, task.id), eq(imageDeliveries.state, "failed")))
      if (amount > 0) await deductUserCredits({ tx, enterpriseId, userId: ctx.user.id, amount, taskId,
        remark: `${model.displayName} 第${version}次重试 ×${count}` })
    })
  } catch (e) {
    return e instanceof Error ? e.message : "重试提交失败"
  }
  await publishImages([taskId])
  return null
}
