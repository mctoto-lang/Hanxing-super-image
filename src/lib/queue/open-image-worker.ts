import { signUploadToken } from "@/lib/storage/upload-token"
import { syncImageResultOnTerminal, runAgentTerminalHooksSafely } from "./image-terminal"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { and, asc, eq, exists, inArray, isNull, lte, or, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { apiCallLogs, cardImages, providerRequests, enterprises, generationTasks as tasks, imageDeliveries as images, models, permissionGroups, users } from "@/db/schema"
import { callImageApi, isContentPolicyError } from "@/lib/ai"
import { ImageProviderHttpError } from "@/lib/ai/error-limits"
import { buildGrsaiRequestBody, resolveGrsaiImageSizeOverride } from "@/lib/ai/image-model-config"
import { pollMidjourneyTask, submitMidjourneyTask } from "@/lib/ai/midjourney-image"
import { decrypt } from "@/lib/crypto"
import { generationTransferDirectory } from "@/lib/storage/generation-result"
import { generationImageName, generationResultPath } from "@/lib/storage/generation-image-path"
import { getStorage } from "@/lib/storage"
import { parseDataImageUrl } from "@/lib/storage/data-url"
import { readGenerationImage } from "@/lib/storage/generation-reference"
import { pollVideo, submitGrsaiGeneration, VideoProviderError } from "@/lib/video/providers"
import { refundUserCredits } from "@/server/services/credits-service"
import { getReference, referenceIdFromPath, signedReference } from "@/server/services/open-platform/generation-references"
import { env } from "@/lib/env"
import { dispatchableOpenImage, enqueueOpenImageTask } from "./open-image-dispatch"
import { completeTask, failTask, releaseOpenImageSlot, reserveOpenImageSlot } from "./task-queue"

type Task = typeof tasks.$inferSelect
type Item = typeof images.$inferSelect
type Model = typeof models.$inferSelect
const leaseMs = 90_000
const deadlineMs = 2 * 3_600_000
const active = ["queued", "processing"] as const
const pending = ["waiting","submitting","polling","transferring","uncertain"] as const
const expired = "超过交付期限，未交付部分已退回积分"
function uncertainText(started: Date) {
  const at = new Date(started.getTime() + deadlineMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })
  return `中转站受理状态待核实。任务开始满 2 小时未交付的部分预计于北京时间 ${at} 退回积分`
}

function groupSize(model: Model) {
  return model.apiFormat === "midjourney" || model.apiFormat === "jimeng" ? 4 : 1
}

function spoolFile(taskId: string, i: number) { return path.join(generationTransferDirectory, taskId + "-" + i + ".bin") }
async function advance(task: Task, model: Model, rows: Item[], enterpriseLimit: number, groupId: string | null, groupLimit: number) {
  const lease = and(eq(tasks.id, task.id), eq(tasks.openLeaseToken, task.openLeaseToken!), isNull(tasks.deletedAt), inArray(tasks.status, [...active]))
  const owned = exists(db.select({ id: tasks.id }).from(tasks).where(lease))
  const deadline = task.startedAt!.getTime() + deadlineMs
  const uncertain = uncertainText(task.startedAt!)
  const width = groupSize(model)
  const extra = model.extraConfig ?? {}
  const mj = { ...model, mjFlags: typeof extra.mjFlags === "string" ? extra.mjFlags : null }
  const patch = (indexes: number[], from: readonly Item["state"][], fields: Partial<Item>) => db.update(images)
    .set({ ...fields, updatedAt: new Date() }).where(and(eq(images.taskId, task.id), inArray(images.index, indexes),
      inArray(images.state, [...from]), owned)).returning({ index: images.index })

  async function recordSource(index: number, url: string) {
    let sourceUrl = url
    if (url.startsWith("data:")) {
      const data = parseDataImageUrl(url)!
      await mkdir(generationTransferDirectory, { recursive: true })
      const file = spoolFile(task.id, index)
      const tmp = file + "." + task.openLeaseToken
      try { await writeFile(tmp, data.buffer); await rename(tmp, file) }
      finally { await rm(tmp, { force: true }) }
      sourceUrl = "spool:" + data.ext
    }
    await patch([index], ["polling","submitting"], { state: "transferring", sourceUrl, error: null })
  }

  async function archive(row: Item) {
    const storage = await getStorage()
    const id = task.openConnectionId ? generationImageName(task.id, row.index) : undefined
    const source = row.sourceUrl!
    let saved
    if (source.startsWith("spool:")) {
      saved = await storage.saveFromBuffer(await readFile(spoolFile(task.id, row.index)), task.enterpriseId, source.slice(6), "generate", id)
    } else {
      saved = await storage.saveFromUrl(source, task.enterpriseId, "generate", [new URL(model.apiEndpoint).hostname], id)
    }
    if (task.openConnectionId && (!saved.width || !saved.height || !(await readGenerationImage(saved.url, true)).ok)) throw new Error("成品尚不可读")
    if (Date.now() >= deadline) return
    const wrote = await patch([row.index], ["transferring"], { state: "completed", resultUrl: saved.url,
      width: saved.width, height: saved.height, sourceUrl: null, error: null })
    if (wrote.length && source.startsWith("spool:")) await rm(spoolFile(task.id, row.index), { force: true })
  }

  async function work(group: Item[]) {
    if (group.every(row => row.state === "completed" || row.state === "failed")) return
    const first = group[0]!
    const indexes = group.map(r => r.index)
    const unit = task.id + ":" + (task.retryCount ? task.retryCount + ":" : "") + Math.floor(first.index / width)
    if (Date.now() >= deadline) {
      await patch(indexes, pending, { state: "failed", sourceUrl: null, error: expired })
      await releaseOpenImageSlot(unit).catch(() => {})
      await Promise.all(group.filter(r => r.sourceUrl?.startsWith("spool:")).map(r => rm(spoolFile(task.id, r.index), { force: true })))
      return
    }
    // 回执和任务进度可能分两次落库。能取回上游编号时只查询同一次请求。
    if (group.some(row => row.state === "submitting" || row.state === "uncertain")) {
      const receipts = await db.select({ upstreamId: providerRequests.upstreamId, indexes: providerRequests.indexes })
        .from(providerRequests).where(and(eq(providerRequests.taskId, task.id), eq(providerRequests.kind, "image"),
          eq(providerRequests.attempt, task.retryCount), eq(providerRequests.status, "submitted")))
      const id = receipts.find(r => r.upstreamId && r.indexes?.some(i => indexes.includes(i)))?.upstreamId
      if (id) {
        await patch(indexes, ["submitting","uncertain"], { state: "polling", upstreamId: id, error: null })
        group = await db.select().from(images).where(and(eq(images.taskId, task.id), inArray(images.index, indexes)))
      }
    }
    // Transfer and accounting stay available even if the provider credentials change.
    let apiKey: string | null = null
    if (group.some(row => row.state === "waiting" || row.state === "polling")) {
      try { apiKey = decrypt(model.apiKeyEncrypted) } catch {
        await patch(indexes, ["waiting"], { state: "failed", error: "模型凭证暂不可用" })
        await patch(indexes, ["polling"], { error: "模型凭证暂不可用，待恢复后查询原任务" })
      }
    }
    const relay = { media: "image" as const, protocol: "grsai" as const, name: model.name, apiEndpoint: model.apiEndpoint, apiKey: apiKey ?? "" }
    // This state survives a process exit between sending the paid POST and recording its response.
    await patch(indexes, ["submitting"], { state: "uncertain", error: uncertain })
    const polling = group.filter(r => r.state === "polling")
    if (apiKey !== null && polling.length) {
      const id = polling[0]!.upstreamId!
      if (model.apiFormat === "midjourney") {
        const state = await pollMidjourneyTask(mj, apiKey, id)
        if (state.status === "FAILURE" || ["failed","expired"].includes(state.splitStatus ?? ""))
          await patch(indexes, ["polling"], { state: "failed", error: "中转站未能交付图片" })
        else if (state.splitStatus === "succeeded") {
          for (const row of polling) {
            const image = state.images[row.index % width]
            if (image) await recordSource(row.index, image.url)
            else await patch([row.index], ["polling"], { state: "failed", error: "中转站缺少该张成品" })
          }
        }
      } else {
        const result = await pollVideo(relay, id)
        if (result.status === "succeeded") await recordSource(first.index, result.url)
        if (result.status === "failed") await patch(indexes, ["polling"], { state: "failed", error: result.error })
      }
    }
    const waiting = group.filter(r => r.state === "waiting")
    if (apiKey !== null && waiting.length && await reserveOpenImageSlot(unit, { enterpriseId: task.enterpriseId, enterpriseMaxConcurrent: enterpriseLimit,
      modelId: model.id, modelMaxConcurrent: model.maxConcurrent, groupId, groupMaxConcurrent: groupLimit, ttlSec: deadlineMs / 1000 }, deadline)) {
      let refs: string[]
      try {
        if (!model.isActive) throw new Error("模型已停用")
        refs = await Promise.all((task.referenceImages ?? []).map(async raw => {
          if (!task.openConnectionId) return model.apiFormat === "grsai" || model.apiFormat === "midjourney" ? signUploadToken(raw) : raw
          const id = referenceIdFromPath(raw)
          if (!id) throw new Error("参考图无效")
          return signedReference(await getReference(id, task.enterpriseId, task.userId, task.openConnectionId!))
        }))
      } catch (e) {
        // Connectivity failures during preflight can safely be attempted again.
        if (!(e instanceof Error && ("status" in e || e.message === "模型已停用" || e.message === "参考图无效"))) throw e
        await patch(indexes, ["waiting"], { state: "failed", error: e.message })
        await releaseOpenImageSlot(unit)
        return
      }
      // 同一次提交的阶段和请求编号必须共同落库，只有持有租约的执行者能发出 POST。
      const request = await db.transaction(async tx => {
        const [current] = await tx.select({ id: tasks.id }).from(tasks).where(lease).for("update")
        if (!current || Date.now() >= deadline) return
        const claimed = await tx.update(images).set({ state: "submitting", updatedAt: new Date() })
          .where(and(eq(images.taskId, task.id), inArray(images.index, waiting.map(r => r.index)), eq(images.state, "waiting")))
          .returning({ index: images.index })
        if (claimed.length !== waiting.length) throw new Error("图片状态已更新")
        const [entry] = await tx.insert(providerRequests).values({ taskId: task.id, enterpriseId: task.enterpriseId,
          kind: "image", attempt: task.retryCount, modelId: model.id, indexes: claimed.map(r => r.index), startedAt: task.startedAt! })
          .returning({ id: providerRequests.id })
        return entry
      })
      if (!request) return
      const accepted = async (upstreamId: string) => {
        // 迟到的回执只补充上游凭据。推进交付还须验证任务当前租约。
        await db.update(providerRequests).set({ upstreamId }).where(eq(providerRequests.id, request.id))
        await patch(indexes, ["submitting"], { state: "polling", upstreamId })
      }
      const imageSize = task.imageSize || "1024x1024"
      try {
        if (model.apiFormat === "grsai") {
          const body = buildGrsaiRequestBody({ model: model.name, prompt: task.prompt, imageSize, referenceImages: refs,
            imageSizeOverride: resolveGrsaiImageSizeOverride(extra) })
          const result = await submitGrsaiGeneration(relay, { ...body, replyType: "async" })
          if (result.kind === "ready") await recordSource(first.index, result.url)
          else await accepted(result.id)
        } else if (model.apiFormat === "midjourney") {
          const id = await submitMidjourneyTask({ model: mj, apiKey, state: request.id,
            task: { prompt: task.prompt, imageSize, imageCount: width, referenceImages: refs } })
          await accepted(id)
        } else {
          const output = await callImageApi({ model, prompt: task.prompt, imageSize, imageCount: waiting.length, referenceImages: refs,
            signal: AbortSignal.timeout(Math.max(30, model.taskTimeout) * 1000),
            downloadAndUpload: async (url, index) => {
              if (waiting[index]) await recordSource(waiting[index]!.index, url)
              return { url: "recorded", width: null, height: null }
            } })
          for (const [i,row] of waiting.entries()) {
            const result = output.find(item => item.index === i)
            if (!result && model.apiFormat === "jimeng") {
              await patch([row.index], ["submitting"], { state: "failed", error: "中转站缺少该张成品" })
              continue
            }
            const error = result?.error
            const rejected = !!error && (isContentPolicyError(error) || /^参考图下载/.test(error) || /(?:API 错误|HTTP)\s*(?:400|401|403|422)\b/.test(error))
            await patch([row.index], ["submitting"], { state: rejected ? "failed" : "uncertain", error: rejected ? "模型拒绝了该图片请求" : uncertain })
          }
        }
      } catch (e) {
        const rejection = e instanceof VideoProviderError && !e.uncertain ? e.message
          : e instanceof ImageProviderHttpError && [400, 401, 403, 422].includes(e.status) ? "模型拒绝了该图片请求" : null
        await patch(indexes, ["submitting"], { state: rejection ? "failed" : "uncertain", error: rejection ?? uncertain })
      }
    }
    const latest = await db.select().from(images).where(and(eq(images.taskId, task.id), inArray(images.index, indexes)))
    if (!latest.some(r => ["waiting","polling","submitting"].includes(r.state))) {
      await releaseOpenImageSlot(unit).catch(() => console.warn("[image] 额度待过期释放", unit))
    }
    for (const row of latest) {
      if (row.state === "transferring") {
        try { await archive(row) }
        catch { await patch([row.index], ["transferring"], { error: "正在重新转存原成品" }) }
      }
    }
  }
  const groups = new Map<number, Item[]>()
  for (const row of rows) {
    const i = Math.floor(row.index / width)
    const group = groups.get(i) ?? []
    group.push(row)
    groups.set(i, group)
  }
  const outcomes = await Promise.allSettled([...groups.values()].map(work))
  if (outcomes.some(result => result.status === "rejected")) {
    console.warn("[open-image] 将从已记录的阶段继续处理", task.id)
  }
}

async function settle(task: Task, model: Model) {
  return db.transaction(async tx => {
    const [owned] = await tx.select().from(tasks).where(and(eq(tasks.id, task.id), eq(tasks.openLeaseToken, task.openLeaseToken!),
      isNull(tasks.deletedAt), eq(tasks.status, "processing"))).for("update")
    if (!owned) return
    const deadline = task.startedAt!.getTime() + deadlineMs
    if (Date.now() >= deadline) {
      await tx.update(images).set({ state: "failed", sourceUrl: null, error: expired, updatedAt: new Date() })
        .where(and(eq(images.taskId, task.id), inArray(images.state, [...pending])))
    }
    const rows = await tx.select().from(images).where(eq(images.taskId, task.id)).orderBy(asc(images.index))
    if (rows.length !== owned.imageCount) throw new Error("交付记录数量不匹配")
    const done = rows.filter(r => r.state === "completed" && r.resultUrl)
    const web = !owned.openConnectionId
    const results = {
      succeededIndexes: done.map(r => r.index),
      resultImages: done.map(r => web ? r.resultUrl! : generationResultPath(task.id, r.index)),
      resultImageSizes: done.map(r => r.width && r.height ? { width: r.width, height: r.height } : null),
    }
    const unfinished = rows.filter(r => r.state !== "completed" && r.state !== "failed")
    const release = { openLeaseToken: null, openLeaseUntil: null }
    if (unfinished.length) {
      const unknown = unfinished.some(r => r.state === "uncertain" || r.state === "submitting")
      const delay = unfinished.every(r => r.state === "uncertain") ? 60_000 : 5_000
      await tx.update(tasks).set({ ...release, ...(web ? results : {}),
        openNextAttemptAt: new Date(Math.min(deadline, Date.now() + delay)),
        errorMessage: unknown ? uncertainText(task.startedAt!) : unfinished.find(r => r.error)?.error ?? null }).where(eq(tasks.id, task.id))
      if (web && unknown) await tx.update(cardImages).set({ errorMessage: uncertainText(task.startedAt!), updatedAt: new Date() })
        .where(eq(cardImages.generationTaskId, task.id))
      return
    }
    const failed = rows.filter(r => r.state === "failed")
    const error = failed.find(r => r.error === expired)?.error ?? failed[0]?.error ?? null
    const retry = web && failed.length > 0 && owned.retryCount < model.maxRetries && Date.now() < deadline && error !== expired
    const unit = owned.costPerImage ?? Math.floor(owned.creditsCharged / Math.max(1, owned.imageCount))
    const refund = retry ? 0 : Math.min(owned.creditsCharged, done.length === 0 ? owned.creditsCharged : failed.length * unit)
    const requests = await tx.select().from(providerRequests).where(and(eq(providerRequests.taskId, task.id),
      eq(providerRequests.kind, "image"), eq(providerRequests.attempt, owned.retryCount), eq(providerRequests.status, "submitted")))
    for (const req of requests) {
      const missing = failed.filter(r => req.indexes?.includes(r.index))
      const review = missing.some(r => r.error === expired)
      await tx.update(providerRequests).set({ status: review ? "refunded_pending_review" : "settled",
        refundedCredits: Math.min(refund, missing.length * unit) }).where(eq(providerRequests.id, req.id))
    }
    if (retry) {
      await tx.update(images).set({ state: "waiting", upstreamId: null, sourceUrl: null, error: null, updatedAt: new Date() })
        .where(and(eq(images.taskId, task.id), eq(images.state, "failed")))
      await tx.update(tasks).set({ ...release, ...results, retryCount: owned.retryCount + 1,
        retryErrors: [...(owned.retryErrors ?? []), error ?? "未成功交付"], openNextAttemptAt: new Date(Date.now() + 5000),
        errorMessage: null }).where(eq(tasks.id, task.id))
      return
    }
    if (refund > 0) await refundUserCredits({ tx, enterpriseId: owned.enterpriseId, userId: owned.userId,
      taskId: owned.id, amount: refund, remark: `${web ? "" : "MCP "}生图未交付 ${failed.length} 张退款（第 ${owned.retryCount + 1} 轮）` })
    const status = done.length ? "completed" as const : "failed" as const
    const message = done.length && failed.length
      ? `已交付 ${done.length}/${owned.imageCount} 张，未交付 ${failed.length} 张，已退回 ${refund} 积分。${error ?? ""}`
      : error
    await tx.update(tasks).set({ ...release, ...results, status, creditsCharged: owned.creditsCharged - refund,
      errorMessage: message, completedAt: new Date(), openNextAttemptAt: null }).where(eq(tasks.id, task.id))
    await syncImageResultOnTerminal(tx, owned, status, results.resultImages, message)
    await tx.insert(apiCallLogs).values({ modelId: task.modelId!, taskId: task.id, enterpriseId: task.enterpriseId,
      requestSummary: (web ? "" : "MCP ") + "图片生成 ×" + task.imageCount, responseSummary: "已交付 " + done.length, errorMessage: error,
      durationMs: Date.now() - task.startedAt!.getTime() })
    return status
  })
}

export async function processOpenImage(taskId: string, enterpriseLimit: number, queueEnterprise?: string) {
  const now = new Date()
  const token = randomUUID()
  const [task] = await db.update(tasks).set({ status: "processing", startedAt: sql`coalesce(${tasks.startedAt}, now())`,
    openNextAttemptAt: now, openLeaseToken: token, openLeaseUntil: new Date(now.getTime() + leaseMs) })
    .where(and(eq(tasks.id, taskId), queueEnterprise ? and(eq(tasks.enterpriseId, queueEnterprise), eq(tasks.status, "queued"))
      : inArray(tasks.status, [...active]), isNull(tasks.deletedAt),
      or(isNull(tasks.openLeaseUntil), lte(tasks.openLeaseUntil, now)))).returning()
  if (!task) {
    if (queueEnterprise) {
      const [other] = await db.select({ status: tasks.status, deleted: tasks.deletedAt }).from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.enterpriseId, queueEnterprise)))
      if (other?.status === "completed") await completeTask(queueEnterprise, taskId)
      else if (!other || other.deleted || other.status === "failed") await failTask(queueEnterprise, taskId, false)
    }
    return
  }
  const deadline = task.startedAt!.getTime() + deadlineMs
  const beat = setInterval(() => { void db.update(tasks).set({ openLeaseUntil: new Date(Math.min(deadline, Date.now() + leaseMs)) })
    .where(and(eq(tasks.id, taskId), eq(tasks.openLeaseToken, token))).catch(() => {}) }, leaseMs / 3)
  try {
    const [model] = await db.select().from(models).where(eq(models.id, task.modelId!))
    const [group] = await db.select({ id: permissionGroups.id, limit: permissionGroups.maxConcurrent }).from(users)
      .innerJoin(permissionGroups, and(eq(permissionGroups.id, users.groupId), eq(permissionGroups.enterpriseId, task.enterpriseId)))
      .where(eq(users.id, task.userId))
    if (!task.openConnectionId) {
      const prior = task.succeededIndexes ?? task.resultImages?.map((_, i) => i) ?? []
      await db.insert(images).values(Array.from({ length: task.imageCount }, (_, index) => {
        const pos = prior.indexOf(index)
        const resultUrl = task.resultImages?.[pos]
        return { taskId, index, state: resultUrl ? "completed" as const : "waiting" as const,
          resultUrl, ...task.resultImageSizes?.[pos] }
      })).onConflictDoNothing()
    }
    const rows = await db.select().from(images).where(eq(images.taskId, taskId)).orderBy(asc(images.index))
    if (!model) throw new Error("模型不存在")
    await advance(task, model, rows, enterpriseLimit, group?.id ?? null, group?.limit ?? 0)
    const status = await settle(task, model)
    if (status && task.source === "agent") await runAgentTerminalHooksSafely(task.id)
    if (status === "completed") await completeTask(task.enterpriseId, taskId)
    if (status === "failed") await failTask(task.enterpriseId, taskId, false)
    return status
  } finally { clearInterval(beat) }
}

const resuming = new Map<string, Promise<unknown>>()
export const resumedImageCount = () => resuming.size

export async function drainOpenImageRecovery() {
  await Promise.allSettled(resuming.values())
}

export async function scheduleOpenImages(waitForRecovery = false, enterpriseId?: string, available = env.WORKER_TASK_CONCURRENCY) {
  const now = new Date()
  const scope = enterpriseId ? eq(tasks.enterpriseId, enterpriseId) : undefined
  const queued = await db.select({ id: tasks.id }).from(tasks)
    .where(and(scope, eq(tasks.status, "queued"), dispatchableOpenImage(now))).orderBy(asc(tasks.openNextAttemptAt), asc(tasks.id)).limit(64)
  let dispatchError: unknown
  for (const row of queued) {
    try { await enqueueOpenImageTask(row.id) }
    catch (err) { dispatchError = err; break }
  }

  // A web task may be waiting for a relay slot held by an MCP task. Poll the existing
  // relay jobs independently of the web consumer window so those slots can be released.
  const capacity = available - resuming.size
  if (capacity > 0) {
    const due = await db.select({ id: tasks.id, limit: enterprises.maxConcurrent }).from(tasks)
      .innerJoin(enterprises, eq(tasks.enterpriseId, enterprises.id))
      .where(and(scope, eq(tasks.status, "processing"), dispatchableOpenImage(now),
        // 暂停企业后仍需退还到期未交付的预扣积分。
        or(eq(enterprises.status, "active"), lte(tasks.startedAt, new Date(now.getTime() - deadlineMs))))).orderBy(asc(tasks.openNextAttemptAt), asc(tasks.id)).limit(capacity)
    for (const row of due) {
      if (resuming.has(row.id)) continue
      const work = processOpenImage(row.id, row.limit)
        .catch(() => console.warn("[open-image] 将在租约释放后继续处理", row.id))
        .finally(() => { resuming.delete(row.id) })
      resuming.set(row.id, work)
    }
  }
  if (waitForRecovery) await drainOpenImageRecovery()
  if (dispatchError) throw dispatchError
}
