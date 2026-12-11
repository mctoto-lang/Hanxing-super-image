import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { and, asc, eq, exists, inArray, isNull, lte, or, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { apiCallLogs, enterprises, generationTasks as tasks, imageDeliveries as images, models, permissionGroups, users } from "@/db/schema"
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
const uncertain = "中转站受理状态待核实。任务开始满 2 小时仍未交付时退回对应积分"

function groupSize(model: Model) {
  return model.apiFormat === "midjourney" || model.apiFormat === "jimeng" ? 4 : 1
}

function spoolFile(taskId: string, i: number) { return path.join(generationTransferDirectory, taskId + "-" + i + ".bin") }
async function advance(task: Task, model: Model, rows: Item[], enterpriseLimit: number, groupId: string | null, groupLimit: number) {
  const lease = and(eq(tasks.id, task.id), eq(tasks.openLeaseToken, task.openLeaseToken!), isNull(tasks.deletedAt), inArray(tasks.status, [...active]))
  const owned = exists(db.select({ id: tasks.id }).from(tasks).where(lease))
  const deadline = task.startedAt!.getTime() + deadlineMs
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
    const id = generationImageName(task.id, row.index)
    const source = row.sourceUrl!
    let saved
    if (source.startsWith("spool:")) {
      saved = await storage.saveFromBuffer(await readFile(spoolFile(task.id, row.index)), task.enterpriseId, source.slice(6), "generate", id)
    } else {
      saved = await storage.saveFromUrl(source, task.enterpriseId, "generate", [new URL(model.apiEndpoint).hostname], id)
    }
    if (!saved.width || !saved.height || !(await readGenerationImage(saved.url, true)).ok) throw new Error("成品尚不可读")
    const wrote = await patch([row.index], ["transferring"], { state: "completed", resultUrl: saved.url,
      width: saved.width, height: saved.height, sourceUrl: null, error: null })
    if (wrote.length && source.startsWith("spool:")) await rm(spoolFile(task.id, row.index), { force: true })
  }

  async function work(group: Item[]) {
    const first = group[0]!
    const indexes = group.map(r => r.index)
    const unit = task.id + ":" + Math.floor(first.index / width)
    if (Date.now() >= deadline) {
      await patch(indexes, pending, { state: "failed", sourceUrl: null, error: "超过交付期限，未交付部分已退回积分" })
      await releaseOpenImageSlot(unit)
      await Promise.all(group.filter(r => r.sourceUrl?.startsWith("spool:")).map(r => rm(spoolFile(task.id, r.index), { force: true })))
      return
    }
    // Transfer and accounting stay available even if the provider credentials change.
    let apiKey: string | null = null
    if (group.some(row => row.state === "waiting" || row.state === "polling")) {
      try { apiKey = decrypt(model.apiKeyEncrypted) } catch {
        await patch(indexes, ["waiting"], { state: "failed", error: "模型凭证暂不可用" })
        await patch(indexes, ["polling"], { error: "模型凭证暂不可用，待恢复后查询原任务" })
      }
    }
    const relay = { protocol: "grsai" as const, name: model.name, apiEndpoint: model.apiEndpoint, apiKey: apiKey ?? "" }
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
      const claimed = await patch(waiting.map(r => r.index), ["waiting"], { state: "submitting" })
      if (!claimed.length) return
      const imageSize = task.imageSize || "1024x1024"
      try {
        if (model.apiFormat === "grsai") {
          const body = buildGrsaiRequestBody({ model: model.name, prompt: task.prompt, imageSize, referenceImages: refs,
            imageSizeOverride: resolveGrsaiImageSizeOverride(extra) })
          const result = await submitGrsaiGeneration(relay, { ...body, replyType: "async" })
          if (result.kind === "ready") await recordSource(first.index, result.url)
          else await patch(indexes, ["submitting"], { state: "polling", upstreamId: result.id })
        } else if (model.apiFormat === "midjourney") {
          const id = await submitMidjourneyTask({ model: mj, apiKey, state: unit,
            task: { prompt: task.prompt, imageSize, imageCount: width, referenceImages: refs } })
          await patch(indexes, ["submitting"], { state: "polling", upstreamId: id })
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
            const rejected = !!error && (isContentPolicyError(error) || /(?:API 错误|HTTP)\s*(?:400|401|403|422)\b/.test(error))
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
    if (!latest.some(r => ["waiting","polling","submitting","uncertain"].includes(r.state))) await releaseOpenImageSlot(unit)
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

async function settle(task: Task) {
  return db.transaction(async tx => {
    const [owned] = await tx.select().from(tasks).where(and(eq(tasks.id, task.id), eq(tasks.openLeaseToken, task.openLeaseToken!),
      inArray(tasks.status, [...active]))).for("update")
    if (!owned) return
    const rows = await tx.select().from(images).where(eq(images.taskId, task.id)).orderBy(asc(images.index))
    const unfinished = rows.filter(r => r.state !== "completed" && r.state !== "failed")
    const uncertainState = unfinished.some(r => r.state === "uncertain")
    if (unfinished.length) {
      await tx.update(tasks).set({ openLeaseToken: null, openLeaseUntil: null,
        openNextAttemptAt: new Date(Date.now() + (uncertainState && unfinished.every(r => r.state === "uncertain") ? 60_000 : 5_000)),
        errorMessage: uncertainState ? uncertain : unfinished.find(r => r.error)?.error ?? null }).where(eq(tasks.id, task.id))
      return
    }
    const done = rows.filter(r => r.state === "completed" && r.resultUrl)
    const cost = Math.min(owned.creditsCharged, done.length * owned.costPerImage!)
    const refund = owned.creditsCharged - cost
    if (refund > 0) await refundUserCredits({ tx, enterpriseId: owned.enterpriseId, userId: owned.userId,
      taskId: owned.id, amount: refund, remark: "MCP 生图未交付部分退款" })
    const status = done.length ? "completed" : "failed"
    const error = done.length < owned.imageCount ? rows.find(r => r.state === "failed")?.error ?? "图片未能全部交付" : null
    await tx.update(tasks).set({ status, creditsCharged: cost, succeededIndexes: done.map(r => r.index),
      resultImages: done.map(r => generationResultPath(task.id, r.index)), resultImageSizes: done.map(r => r.width && r.height ? { width: r.width, height: r.height } : null),
      errorMessage: error, completedAt: new Date(), openLeaseToken: null, openLeaseUntil: null, openNextAttemptAt: null }).where(eq(tasks.id, task.id))
    await tx.insert(apiCallLogs).values({ modelId: task.modelId!, taskId: task.id, enterpriseId: task.enterpriseId,
      requestSummary: "MCP 图片生成 ×" + task.imageCount, responseSummary: "已交付 " + done.length, errorMessage: error,
      durationMs: Date.now() - task.startedAt!.getTime() })
    return status
  })
}

export async function processOpenImage(taskId: string, enterpriseLimit: number) {
  const now = new Date()
  const token = randomUUID()
  const [task] = await db.update(tasks).set({ status: "processing", startedAt: sql`coalesce(${tasks.startedAt}, now())`,
    openLeaseToken: token, openLeaseUntil: new Date(now.getTime() + leaseMs) })
    .where(and(eq(tasks.id, taskId), inArray(tasks.status, [...active]), isNull(tasks.deletedAt),
      or(isNull(tasks.openLeaseUntil), lte(tasks.openLeaseUntil, now)))).returning()
  if (!task) return
  const beat = setInterval(() => { void db.update(tasks).set({ openLeaseUntil: new Date(Date.now() + leaseMs) })
    .where(and(eq(tasks.id, taskId), eq(tasks.openLeaseToken, token))).catch(() => {}) }, leaseMs / 3)
  try {
    const [model] = await db.select().from(models).where(eq(models.id, task.modelId!))
    const [group] = await db.select({ id: permissionGroups.id, limit: permissionGroups.maxConcurrent }).from(users)
      .innerJoin(permissionGroups, and(eq(permissionGroups.id, users.groupId), eq(permissionGroups.enterpriseId, task.enterpriseId)))
      .where(eq(users.id, task.userId))
    const rows = await db.select().from(images).where(eq(images.taskId, taskId)).orderBy(asc(images.index))
    if (!model) throw new Error("模型不存在")
    await advance(task, model, rows, enterpriseLimit, group?.id ?? null, group?.limit ?? 0)
    const status = await settle(task)
    if (status === "completed") await completeTask(task.enterpriseId, taskId)
    if (status === "failed") await failTask(task.enterpriseId, taskId, false)
  } finally { clearInterval(beat) }
}

const resuming = new Map<string, Promise<void>>()

export async function drainOpenImageRecovery() {
  await Promise.allSettled(resuming.values())
}

export async function scheduleOpenImages(waitForRecovery = false, enterpriseId?: string) {
  const now = new Date()
  const scope = enterpriseId ? eq(tasks.enterpriseId, enterpriseId) : undefined
  const queued = await db.select({ id: tasks.id }).from(tasks)
    .where(and(scope, eq(tasks.status, "queued"), dispatchableOpenImage(now))).orderBy(asc(tasks.openNextAttemptAt)).limit(64)
  for (const row of queued) await enqueueOpenImageTask(row.id)

  // A web task may be waiting for a relay slot held by an MCP task. Poll the existing
  // relay jobs independently of the web consumer window so those slots can be released.
  const capacity = env.WORKER_TASK_CONCURRENCY - resuming.size
  if (capacity > 0) {
    const due = await db.select({ id: tasks.id, limit: enterprises.maxConcurrent }).from(tasks)
      .innerJoin(enterprises, eq(tasks.enterpriseId, enterprises.id))
      .where(and(scope, eq(tasks.status, "processing"), dispatchableOpenImage(now))).orderBy(asc(tasks.openNextAttemptAt)).limit(capacity)
    for (const row of due) {
      if (resuming.has(row.id)) continue
      const work = processOpenImage(row.id, row.limit)
        .catch(() => console.warn("[open-image] 将在租约释放后继续处理", row.id))
        .finally(() => { resuming.delete(row.id) })
      resuming.set(row.id, work)
    }
  }
  if (waitForRecovery) await drainOpenImageRecovery()
}
