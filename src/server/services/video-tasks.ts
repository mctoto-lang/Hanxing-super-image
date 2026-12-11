import { and, eq, inArray, isNull } from "drizzle-orm"
import { createHash } from "node:crypto"
import { z } from "zod"
import { db } from "@/db/client"
import { videoModels, videoBatches, videoConversations, videoTasks } from "@/db/schema"
import type { UserContext } from "@/lib/auth/session"
import { referenceSeconds, videoPrice } from "@/lib/video/billing"
import { validVideoDuration } from "@/lib/video/capabilities"
import { marketingNeedsSourceVideo, marketingStyles, marketingTools, replicateModes } from "@/lib/video/workflows"
import { getVideoInputMetadata } from "@/lib/video/media"
import { MAX_VIDEO_CREATION_COUNT } from "@/lib/video/model-types"
import { deductUserCredits, refundUserCredits, type DbTx } from "./credits-service"
import { checkVideoModelAccess } from "./video-models"

const mediaPath = z.string().min(1).max(2048)
const draftSchema = z.object({
  modelId: z.uuid(),
  scenario: z.enum(["create", "replicate", "commerce", "batch"]),
  prompt: z.string().trim().min(1, "请输入提示词").max(16000),
  brief: z.object({
    mode: z.enum(["references", "frames"]).optional(),
    product: z.string().max(300).optional(),
    sellingPoints: z.string().max(2000).optional(),
    template: z.string().max(100).optional(),
    preset: z.string().max(100).optional(),
    replicateMode: z.enum(replicateModes).optional(),
    marketingTool: z.enum(marketingTools).optional(),
    styleId: z.enum(marketingStyles.map(style => style.id)).optional(),
    templateId: z.string().max(120).optional(),
    productImage: mediaPath.optional(),
    characterImage: mediaPath.optional(),
  }).optional(),
  publishCopy: z.string().max(4000).optional(),
  requestedResolution: z.string().min(1).max(12),
  requestedSeconds: z.number().int().min(1).max(120),
  aspectRatio: z.string().max(24),
  input: z.object({
    images: z.array(mediaPath).max(10).optional(),
    audios: z.array(mediaPath).max(5).optional(),
    firstFrame: mediaPath.optional(),
    lastFrame: mediaPath.optional(),
    videos: z
      .array(z.object({ url: mediaPath, seconds: z.number().min(0).optional() }))
      .max(5)
      .optional(),
    seed: z.number().int().min(0).max(2147483647).optional(),
  }),
})
export type VideoDraft = z.infer<typeof draftSchema>
export const draftsSchema = z.array(draftSchema).min(1, "请先添加任务").max(100, "每批最多 100 条任务")
type Model = typeof videoModels.$inferSelect
export type VideoTask = typeof videoTasks.$inferSelect

export function requireVideoAccess(ctx: UserContext) {
  if (!ctx.canAccess("video") || !ctx.enterprise || ctx.user.isSuperAdmin)
    throw new Error("当前账号无视频模块权限")
  return ctx.enterprise.id
}

function modelRevision(model: Model) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        model.name,
        model.protocol,
        model.apiEndpoint,
        model.apiKeyEncrypted,
        model.capabilities,
        model.prices,
      ]),
    )
    .digest("hex")
}

async function prepareDraft(ctx: UserContext, draft: VideoDraft, model: Model, tx?: DbTx) {
  const enterprise = requireVideoAccess(ctx)
  const denied = checkVideoModelAccess(ctx, model)
  if (denied) throw new Error(denied)
  const cap = model.capabilities
  const { input, requestedResolution, requestedSeconds, aspectRatio } = draft
  if (
    !cap.resolutions.includes(requestedResolution) ||
    !cap.ratios.includes(aspectRatio) ||
    !validVideoDuration(model.name, requestedResolution, requestedSeconds, cap)
  )
    throw new Error("该模型不支持所选分辨率、时长或画幅")
  if (
    (input.images?.length ?? 0) > cap.maxImages ||
    (input.audios?.length ?? 0) > cap.maxAudios ||
    (input.videos?.length ?? 0) > cap.maxVideos
  )
    throw new Error("参考素材数量超出模型限制")
  if (input.seed != null && !cap.supportsSeed) throw new Error("该模型不支持随机种子")
  if (
    (input.firstFrame || input.lastFrame) &&
    (input.images?.length || input.audios?.length || input.videos?.length)
  )
    throw new Error("首尾帧模式与参考素材模式不可混用")
  if (input.lastFrame && !input.firstFrame) throw new Error("请先选择首帧")
  if (cap.frames === "pair" && input.firstFrame && !input.lastFrame)
    throw new Error("该模型需要同时提供首帧和尾帧")
  const brief = draft.brief
  if ((brief?.replicateMode && draft.scenario !== "replicate") || (brief?.marketingTool && draft.scenario !== "commerce"))
    throw new Error("工具与任务来源不匹配")
  if (marketingNeedsSourceVideo(brief?.marketingTool) && !input.videos?.length)
    throw new Error("请添加源视频")
  if (brief?.marketingTool && !brief.productImage) throw new Error("请选择商品图")
  if ([brief?.productImage, brief?.characterImage].some(url => url && url !== input.firstFrame && !input.images?.includes(url)))
    throw new Error("商品或角色引用的图片不在本次素材中")
  if (draft.scenario === "commerce" && !input.firstFrame && !input.images?.length)
    throw new Error("请为营销视频选择商品图")
  async function verify(url: string, kind: string) {
    const meta = await getVideoInputMetadata(url, enterprise, ctx.user.id, tx)
    if (!meta.contentType.startsWith(kind + "/")) throw new Error("素材类型不符")
    return meta
  }
  for (const url of [...(input.images ?? []), input.firstFrame, input.lastFrame])
    if (url) await verify(url, "image")
  for (const url of input.audios ?? []) {
    const meta = await verify(url, "audio")
    if (model.name === "wan-3.0" && (meta.durationSeconds ?? 0) > 15)
      throw new Error("Wan 参考音频最长 15 秒")
  }
  const videos = []
  for (const { url } of input.videos ?? []) {
    const meta = await verify(url, "video")
    if (!meta.durationSeconds || !Number.isFinite(meta.durationSeconds))
      throw new Error("无法确认参考视频时长")
    videos.push({ url, seconds: meta.durationSeconds })
  }
  const verified = { ...input, videos }
  if (model.name === "wan-3.0" && referenceSeconds(verified) > 15)
    throw new Error("Wan 参考视频总时长最多 15 秒")
  return {
    ...draft,
    input: verified,
    revision: modelRevision(model),
    modelName: model.displayName || model.name,
    priceSnapshot: model.prices,
    estimatedCredits: videoPrice(model.prices, requestedResolution, requestedSeconds, verified),
  }
}

export async function prepareVideoRows(ctx: UserContext, raw: unknown, tx?: DbTx) {
  requireVideoAccess(ctx)
  const rows = draftsSchema.parse(raw)
  const query = (tx ?? db)
    .select()
    .from(videoModels)
    .where(inArray(videoModels.id, [...new Set(rows.map((x) => x.modelId))]))
  const rowsByModel = await (tx ? query.for("share") : query)
  const byId = new Map(rowsByModel.map((x) => [x.id, x]))
  const prepared = []
  for (const [index, row] of rows.entries()) {
    try {
      const model = byId.get(row.modelId)
      if (!model) throw new Error("模型已移除")
      prepared.push(await prepareDraft(ctx, row, model, tx))
    } catch (e) {
      if (rows.length === 1 || !(e instanceof Error)) throw e
      throw new Error("第 " + (index + 1) + " 行：" + e.message)
    }
  }
  return prepared
}

export function ownedVideoConversation(enterpriseId: string, userId: string, id?: string) {
  return and(eq(videoConversations.enterpriseId, enterpriseId), eq(videoConversations.userId, userId),
    isNull(videoConversations.deletedAt), id ? eq(videoConversations.id, id) : undefined)
}

export async function createVideoSubmission(
  ctx: UserContext,
  raw: unknown,
  requestId: string,
  expected: number[],
  revisions?: string[],
  conversation?: string | null,
  copies = 1,
  open?: { tx: DbTx; connectionId: string },
) {
  const enterpriseId = requireVideoAccess(ctx)
  const userId = ctx.user.id
  const clientRequestId = z.uuid().parse(requestId)
  const executor = open?.tx ?? db
  const duplicate = and(
    open ? eq(videoBatches.openConnectionId, open.connectionId) : isNull(videoBatches.openConnectionId),
    eq(videoBatches.enterpriseId, enterpriseId),
    eq(videoBatches.userId, userId),
    eq(videoBatches.clientRequestId, clientRequestId),
  )
  const receipt = { batchId: videoBatches.id, conversationId: videoBatches.conversationId }
  const [existing] = await executor.select(receipt).from(videoBatches).where(duplicate)
  if (existing) return existing
  const prepared = await prepareVideoRows(ctx, raw, open?.tx)
  if (
    expected.length !== prepared.length ||
    (revisions && revisions.length !== prepared.length) ||
    prepared.some((r, i) => r.estimatedCredits !== expected[i] || (revisions && revisions[i] !== r.revision))
  )
    throw new Error("报价已更新，请重新查看并确认")
  if (copies !== 1 && (!Number.isInteger(copies) || copies < 1 || copies > MAX_VIDEO_CREATION_COUNT ||
    conversation === undefined || prepared.length !== 1 || prepared[0]!.scenario !== "create"))
    throw new Error("视频创作会话每次可提交 1–4 个视频")
  const rows = copies === 1 ? prepared : Array.from({ length: copies }, () => prepared[0]!)
  if (conversation !== undefined && (rows.length > MAX_VIDEO_CREATION_COUNT ||
    rows.some((row) => row.scenario === "batch" || (rows.length > 1 && row.scenario !== "create"))))
    throw new Error("视频创作会话每次可提交 1–4 个视频")
  async function submit(tx: DbTx) {
    const [batch] = await tx
      .insert(videoBatches)
      .values({ enterpriseId, userId, clientRequestId, openConnectionId: open?.connectionId })
      .onConflictDoNothing()
      .returning()
    if (!batch) {
      const [previous] = await tx.select(receipt).from(videoBatches).where(duplicate)
      return previous!
    }
    let conversationId = rows[0]?.scenario === "create" ? conversation ?? null : null
    if (conversation !== undefined && rows[0]?.scenario === "create") {
      const row = rows[0]!
      const lastImageThumb = row.input.firstFrame ?? row.input.images?.[0]
      if (conversationId) {
        const updated = await tx.update(videoConversations).set({ updatedAt: new Date(), lastImageThumb })
          .where(ownedVideoConversation(enterpriseId, userId, z.uuid().parse(conversationId)))
          .returning({ id: videoConversations.id })
        if (!updated.length) throw new Error("视频会话不存在或已删除")
      } else {
        const [created] = await tx.insert(videoConversations).values({
          enterpriseId, userId, title: Array.from(row.brief?.product?.trim() || row.prompt).slice(0, 60).join(""),
          lastImageThumb,
        }).returning({ id: videoConversations.id })
        conversationId = created!.id
      }
      await tx.update(videoBatches).set({ conversationId }).where(eq(videoBatches.id, batch.id))
    }
    for (const row of rows) {
      const [model] = await tx
        .select()
        .from(videoModels)
        .where(eq(videoModels.id, row.modelId))
        .for("share")
      if (!model || checkVideoModelAccess(ctx, model) || modelRevision(model) !== row.revision)
        throw new Error("模型配置已更新，请重新报价")
      const { revision: _revision, ...fields } = row
      const [task] = await tx
        .insert(videoTasks)
        .values({ ...fields, enterpriseId, userId, groupId: ctx.group?.id, batchId: batch.id })
        .returning({ id: videoTasks.id })
      if (row.estimatedCredits)
        await deductUserCredits({
          tx,
          enterpriseId,
          userId,
          taskId: task!.id,
          type: "video_deduct",
          amount: row.estimatedCredits,
          remark: "视频生成预扣",
        })
    }
    return { batchId: batch.id, conversationId }
  }
  return open ? submit(open.tx) : db.transaction(submit)
}

export async function createVideoBatch(
  ctx: UserContext, raw: unknown, requestId: string, expected: number[], revisions?: string[],
) {
  return (await createVideoSubmission(ctx, raw, requestId, expected, revisions)).batchId
}

export async function finishVideoTask(
  tx: DbTx,
  task: VideoTask,
  status: "completed" | "failed" | "cancelled",
  actual: number,
  patch: Partial<Pick<VideoTask, "resultUrl" | "error" | "actualResolution" | "actualSeconds">> = {},
) {
  // The caller holds the task row lock and has checked ownership or the current lease.
  if (["completed", "failed", "cancelled"].includes(task.status)) return
  const refund = task.estimatedCredits - actual
  if (refund > 0)
    await refundUserCredits({
      tx,
      userId: task.userId,
      enterpriseId: task.enterpriseId,
      taskId: task.id,
      type: "video_refund",
      amount: refund,
      remark: status === "completed" ? "视频按交付规格退差" : "视频任务退回预扣",
    })
  await tx
    .update(videoTasks)
    .set({
      ...patch,
      status,
      actualCredits: actual,
      completedAt: new Date(),
      leaseToken: null,
      leaseUntil: null,
      downloadUrl: null,
      progress: status === "completed" ? 100 : task.progress,
    })
    .where(eq(videoTasks.id, task.id))
}
