import { createHash } from "node:crypto"
import { and, eq, isNull } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { enterprises, generationTasks, imageDeliveries, models, openConnections, permissionGroups, users, videoBatches, videoModels, videoTasks } from "@/db/schema"
import { loadUserContext, type UserContext } from "@/lib/auth/user-context"
import { resolveSizePresets } from "@/lib/image-sizes"
import { generationModule, generationTools, supportsGenerationTool, type GenerationKind, type GenerationTool, type imageRequest, type videoRequest } from "@/lib/open-platform/generation-catalog"
import { signMediaPath } from "@/lib/storage/upload-token"
import { generationResultPath } from "@/lib/storage/generation-image-path"
import { readGenerationImage } from "@/lib/storage/generation-reference"
import { validVideoDuration } from "@/lib/video/capabilities"
import { hasStoredVideoOutput } from "@/lib/video/media"
import { accessibleVideoModels, checkVideoModelAccess } from "../video-models"
import { createVideoSubmission, prepareVideoRows, type VideoDraft } from "../video-tasks"
import { CreditsInsufficientError, type DbTx } from "../credits-service"
import { insertPaidImageTask, imageModelDenial, listMemberImageModels, priceImageSubmission } from "../image-submission"
import { OpenApiError, type OpenRequest } from "./access"
import { runLocalOperation } from "./local-operation"
import { getReference, importReference, prepareReferenceUpload, REFERENCE_PATH } from "./generation-references"
import { enqueueOpenImageTask } from "@/lib/queue/open-image-dispatch"

type ImageInput = z.output<typeof imageRequest>
type VideoInput = z.output<typeof videoRequest>
type Executor = typeof db | DbTx

function denied(message: string): never { throw new OpenApiError(403, "permission_denied", message) }
function invalid(message: string): never { throw new OpenApiError(400, "invalid_parameters", message) }
function notFound(): never { throw new OpenApiError(404, "not_found", "当前连接没有此任务或成品已删除") }

async function currentMember(tx: DbTx, req: OpenRequest, kind: GenerationKind) {
  const { actor } = req
  const [connection] = await tx.select().from(openConnections).where(and(eq(openConnections.id, actor.connectionId),
    eq(openConnections.enterpriseId, actor.enterpriseId), isNull(openConnections.revokedAt), isNull(openConnections.disabledAt),
    isNull(openConnections.deletedAt))).for("share")
  if (!connection?.generationUserId || !connection.generationKinds.includes(kind)) denied("生成授权已变更")
  await tx.select({ id: enterprises.id }).from(enterprises).where(eq(enterprises.id, actor.enterpriseId)).for("share")
  const [user] = await tx.select({ groupId: users.groupId }).from(users).where(and(eq(users.id, connection.generationUserId),
    eq(users.enterpriseId, actor.enterpriseId))).for("update")
  if (user?.groupId) await tx.select({ id: permissionGroups.id }).from(permissionGroups).where(eq(permissionGroups.id, user.groupId)).for("share")
  const ctx = await loadUserContext(connection.generationUserId, tx)
  if (!ctx || ctx.enterprise?.id !== actor.enterpriseId || !ctx.enterprise.enabledModules.includes("open_platform") ||
    !ctx.canAccess(generationModule[kind]) || ctx.user.isSuperAdmin) denied("绑定成员当前无生成权限")
  return ctx
}

async function listModels(ctx: UserContext, kinds: GenerationKind[]) {
  const [images, videos] = await Promise.all([
    kinds.includes("image") ? listMemberImageModels(ctx) : [],
    kinds.includes("video") ? accessibleVideoModels(ctx) : [],
  ])
  return [...images.map(m => ({ kind: "image" as const, modelId: m.id, name: m.displayName || m.name,
    capabilities: { sizes: resolveSizePresets(m.sizePresets).map(s => s.value), smartSize: m.supportsSmartSize,
      maxCalls: m.supportsImageCount ? 4 : 1, imagesPerCall: priceImageSubmission(m, {}).imageCount,
      maxReferenceImages: m.supportsReferenceImage ? Math.min(m.maxReferenceImages, 5) : 0 },
    pricing: { perImage: m.costPerImage }, worksPageAccessible: ctx.canAccess("assets") })),
    ...videos.map(m => ({ kind: "video" as const, modelId: m.id, name: m.displayName || m.name,
      capabilities: { resolutions: m.capabilities.resolutions, durations: m.capabilities.durations, ratios: m.capabilities.ratios,
        durationsByResolution: Object.fromEntries(m.capabilities.resolutions.map(resolution => [
          resolution, m.capabilities.durations.filter(s => validVideoDuration(m.name, resolution, s, m.capabilities)),
        ])),
        frames: m.capabilities.frames, maxReferenceImages: m.capabilities.maxImages },
      pricing: { creditsPerSecond: Object.fromEntries(Object.entries(m.prices).map(([k,v]) => [k,v.output])) },
      worksPageAccessible: ctx.canAccess("video") }))]
}

export async function discoverGenerationKinds(req: OpenRequest) {
  const generation = req.actor.generation
  if (!generation) return []
  return [...new Set((await listModels(generation.member, generation.kinds)).map(m => m.kind))]
}

async function references(req: OpenRequest, ids: string[], executor: Executor, kind: GenerationKind) {
  const member = req.actor.generation!.member
  return Promise.all(ids.map(async id => {
    const row = await getReference(id, req.actor.enterpriseId, member.user.id, req.actor.connectionId, executor)
    if (kind === "video" && !["image/jpeg", "image/png", "image/webp"].includes(row.contentType ?? "")) {
      invalid("视频参考图支持 JPEG、PNG 和 WebP")
    }
    return REFERENCE_PATH + row.id
  }))
}

async function imageQuote(req: OpenRequest, ctx: UserContext, input: ImageInput, tx?: DbTx) {
  const query = (tx ?? db).select().from(models).where(eq(models.id, input.modelId))
  const [model] = await (tx ? query.for("share") : query)
  const denial = imageModelDenial(ctx, model)
  if (denial || !model) denied(denial ?? "模型不可用")
  if (!(input.imageSize === "auto" && model.supportsSmartSize) && !resolveSizePresets(model.sizePresets).some(s => s.value === input.imageSize))
    invalid("模型不支持该尺寸，请查询可用规格")
  if (input.imageCount > 1 && !model.supportsImageCount) invalid("该模型每次只允许一次生成")
  if (input.referenceIds.length > (model.supportsReferenceImage ? model.maxReferenceImages : 0)) invalid("参考图数量超过模型限制")
  const urls = await references(req, input.referenceIds, tx ?? db, "image")
  const { imageCount, totalCost } = priceImageSubmission(model, input)
  return { model, urls, imageCount, totalCost }
}

async function videoDraft(req: OpenRequest, input: VideoInput, tx?: DbTx): Promise<VideoDraft> {
  const ids = [...input.referenceIds, ...[input.firstFrameId, input.lastFrameId].filter((v): v is string => !!v)]
  await references(req, ids, tx ?? db, "video")
  return { modelId: input.modelId, scenario: "create", prompt: input.prompt,
    requestedResolution: input.resolution, requestedSeconds: input.seconds, aspectRatio: input.aspectRatio,
    input: { images: input.referenceIds.map(id => REFERENCE_PATH + id),
      firstFrame: input.firstFrameId && REFERENCE_PATH + input.firstFrameId,
      lastFrame: input.lastFrameId && REFERENCE_PATH + input.lastFrameId } }
}

function businessError(err: unknown): never {
  if (err instanceof CreditsInsufficientError) throw new OpenApiError(409, "insufficient_credits", err.message)
  if (err instanceof Error && err.constructor === Error && /^[\u3400-\u9fff]/u.test(err.message)) {
    if (err.message.includes("报价")) throw new OpenApiError(409, "quote_changed", err.message)
    invalid(err.message)
  }
  throw err
}

async function submit(req: OpenRequest, kind: GenerationKind, raw: unknown) {
  const name = kind === "image" ? "generation_submit_image" : "generation_submit_video"
  const input = generationTools[name].input.parse(raw)
  let dispatchId: string | undefined
  const receipt = await runLocalOperation(req, name, input, async (tx, claimId) => {
    const member = await currentMember(tx, req, kind)
    const common = { status: "accepted", operationId: input.operationId, kind, pollAfterSeconds: kind === "image" ? 5 : 10 }
    try {
      if ("imageSize" in input) {
        const { model, urls, imageCount, totalCost } = await imageQuote(req, member, input, tx)
        if (input.expectedCredits !== undefined && input.expectedCredits !== totalCost) throw new OpenApiError(409, "quote_changed", "图片报价已变更，请重新报价")
        const id = await insertPaidImageTask(tx, member, model, { ...input, referenceImages: urls, openConnectionId: req.actor.connectionId }, imageCount)
        await tx.insert(imageDeliveries).values(Array.from({ length: imageCount }, (_, index) => ({ taskId: id, index })))
        dispatchId = id
        return { ...common, taskId: id, estimatedCredits: totalCost }
      }
      const draft = await videoDraft(req, input, tx)
      const batch = await createVideoSubmission(member, [draft], claimId, [input.expectedCredits], [input.revision],
        undefined, 1, { tx, connectionId: req.actor.connectionId })
      const [task] = await tx.select({ id: videoTasks.id }).from(videoTasks).where(eq(videoTasks.batchId, batch.batchId))
      return { ...common, taskId: task!.id, batchId: batch.batchId, estimatedCredits: input.expectedCredits }
    } catch (err) { businessError(err) }
  }, undefined, async tx => {
    const member = await currentMember(tx, req, kind)
    if (kind === "image") {
      const [model] = await tx.select().from(models).where(eq(models.id, input.modelId))
      if (imageModelDenial(member, model)) denied("成员无权使用该图片模型")
    } else {
      const [model] = await tx.select().from(videoModels).where(eq(videoModels.id, input.modelId))
      if (!model || checkVideoModelAccess(member, model)) denied("成员无权使用该视频模型")
    }
  })
  if (dispatchId) {
    // A lost Redis acknowledgement leaves the paid task eligible for database-driven dispatch.
    await enqueueOpenImageTask(dispatchId).catch(() => console.warn("[open-image] 等待恢复入队", dispatchId))
  }
  req.target = String(receipt.taskId)
  return receipt
}

async function status(req: OpenRequest, input: { kind: GenerationKind; taskId: string }) {
  const { actor } = req
  const member = actor.generation!.member
  req.target = input.taskId
  const until = new Date(Date.now() + 10 * 60_000)
  if (input.kind === "video") {
    const [row] = await db.select({ task: videoTasks, model: videoModels }).from(videoTasks)
      .innerJoin(videoBatches, eq(videoBatches.id, videoTasks.batchId)).innerJoin(videoModels, eq(videoModels.id, videoTasks.modelId))
      .where(and(eq(videoTasks.id, input.taskId), eq(videoTasks.userId, member.user.id), eq(videoTasks.enterpriseId, actor.enterpriseId),
        eq(videoBatches.openConnectionId, actor.connectionId), isNull(videoTasks.deletedAt)))
    if (!row) notFound()
    if (checkVideoModelAccess(member, row.model)) denied("成员无权领取该模型的作品")
    const t = row.task
    const terminal = ["completed","failed","cancelled"].includes(t.status)
    const netCredits = terminal ? t.actualCredits : t.estimatedCredits
    const available = t.status === "completed" && t.resultUrl
      ? await hasStoredVideoOutput(t.resultUrl, t.enterpriseId, t.userId) : false
    return { ...input, status: t.status === "completed" && !available ? "unavailable" : t.status, requested: 1,
      delivered: t.status === "completed" ? 1 : 0, estimatedCredits: t.estimatedCredits, netCredits,
      refundedCredits: t.estimatedCredits - netCredits, message: t.status === "completed" && !available ? "成片已删除或过期" : t.error,
      pollAfterSeconds: terminal ? 0 : 10, results: available ? [{ url: signMediaPath(t.resultUrl!, until), expiresAt: until.toISOString() }] : [] }
  }
  const [row] = await db.select({ task: generationTasks, model: models }).from(generationTasks)
    .innerJoin(models, eq(models.id, generationTasks.modelId)).where(and(eq(generationTasks.id, input.taskId),
      eq(generationTasks.openConnectionId, actor.connectionId), eq(generationTasks.userId, member.user.id),
      eq(generationTasks.enterpriseId, actor.enterpriseId), isNull(generationTasks.deletedAt)))
  if (!row) notFound()
  if (imageModelDenial(member, row.model)) denied("成员无权领取该模型的作品")
  const t = row.task
  const estimatedCredits = (t.costPerImage ?? 0) * t.imageCount
  const results = []
  const terminal = ["completed","failed"].includes(t.status)
  const delivered = t.resultImages?.length ?? 0
  if (t.completedAt && delivered && member.canAccess("assets")) {
    const outputs = await db.select().from(imageDeliveries)
      .where(and(eq(imageDeliveries.taskId, t.id), eq(imageDeliveries.state, "completed"))).orderBy(imageDeliveries.index)
    for (const item of outputs) {
      if (!item.resultUrl) continue
      try {
        const head = await readGenerationImage(item.resultUrl, true)
        if (head.status === 404) continue
        if (!head.ok) throw new Error("storage unavailable")
        results.push({ url: signMediaPath(generationResultPath(t.id, item.index), until), expiresAt: until.toISOString() })
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e }
    }
  }
  const unavailable = terminal && delivered > 0 && results.length < delivered
  const uncertain = !terminal && t.errorMessage?.includes("待核实")
  return { ...input, status: unavailable ? "unavailable" : uncertain ? "uncertain" : t.status, requested: t.imageCount, delivered,
    estimatedCredits, netCredits: t.creditsCharged, refundedCredits: estimatedCredits - t.creditsCharged,
    message: unavailable ? (member.canAccess("assets") ? "部分或全部图片已过期或删除" : "成员没有资产管理权限") : t.errorMessage,
    pollAfterSeconds: terminal ? 0 : uncertain ? 60 : 5, results }
}

export async function executeGenerationTool(req: OpenRequest, name: GenerationTool, raw: unknown) {
  req.action = name
  const generation = req.actor.generation
  if (!generation || !supportsGenerationTool(name, generation.kinds)) denied("连接或绑定成员无此生成权限")
  const allow = (kind: GenerationKind) => { if (!generation.kinds.includes(kind)) denied("连接未获此生成权限") }
  const ctx = generation.member
  if ((name === "generation_prepare_upload" || name === "generation_import_reference") &&
      !(await discoverGenerationKinds(req)).length) denied("绑定成员当前没有可用生成模型")
  async function execute() {
    switch (name) {
      case "generation_list_models": {
        const { kind } = generationTools[name].input.parse(raw)
        if (kind) allow(kind)
        return { models: await listModels(ctx, kind ? [kind] : generation!.kinds) }
      }
      case "generation_prepare_upload": {
        const input = generationTools[name].input.parse(raw)
        return prepareReferenceUpload(req.actor, input.contentType, input.byteSize)
      }
      case "generation_import_reference": return importReference(req.actor, generationTools[name].input.parse(raw).url)
      case "generation_submit_image": return submit(req, "image", raw)
      case "generation_submit_video": return submit(req, "video", raw)
      case "generation_get_task": {
        const input = generationTools[name].input.parse(raw)
        allow(input.kind)
        return status(req, input)
      }
      case "generation_quote": {
        const { request } = generationTools[name].input.parse(raw)
        allow(request.kind)
        if (request.kind === "image") {
          const q = await imageQuote(req, ctx, request)
          return { kind: request.kind, modelId: request.modelId, quantity: q.imageCount, estimatedCredits: q.totalCost,
            revision: createHash("sha256").update(JSON.stringify([q.model.id,q.imageCount,q.totalCost])).digest("hex") }
        }
        const [q] = await prepareVideoRows(ctx, [await videoDraft(req, request)])
        return { kind: request.kind, modelId: request.modelId, quantity: 1, estimatedCredits: q!.estimatedCredits, revision: q!.revision }
      }
    }
  }
  try { return { requestId: req.requestId, data: generationTools[name].output.parse(await execute()) } }
  catch (e) { businessError(e) }
}
