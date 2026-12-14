import { randomUUID } from "node:crypto"
import { and, asc, eq, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { providerRequests, enterprises, permissionGroups, videoModels, videoTasks } from "@/db/schema"
import { decrypt } from "@/lib/crypto"
import { deliveredTier, settledVideoPrice } from "@/lib/video/billing"
import { videoWorkflowPrompt } from "@/lib/video/workflows"
import { getVideoInputUrl, storeGeneratedVideo } from "@/lib/video/media"
import { pollVideo, submitVideo, VideoProviderError } from "@/lib/video/providers"
import { finishVideoTask, type VideoTask } from "@/server/services/video-tasks"

const LEASE_MS = 60_000
const DEADLINE_HOURS = 2
const DEADLINE_MS = DEADLINE_HOURS * 60 * 60_000
const uncertainMessage = `上游尚未确认结果。任务开始满 ${DEADLINE_HOURS} 小时仍未确认时，系统会自动退回预扣积分。`
const terminal = ["completed", "failed", "cancelled"] as const
const activeStatuses = sql`('submitting','processing','transferring','uncertain')`

async function claim(enterpriseId?: string) {
  return db.transaction(async (tx) => {
    // Serialize only the short capacity check. No network I/O takes place under this lock.
    await tx.execute(sql`select pg_advisory_xact_lock(73819241)`)
    const now = new Date()
    const [candidate] = await tx
      .select({ task: videoTasks, model: videoModels })
      .from(videoTasks)
      .innerJoin(videoModels, eq(videoTasks.modelId, videoModels.id))
      .innerJoin(enterprises, eq(videoTasks.enterpriseId, enterprises.id))
      .leftJoin(permissionGroups, eq(videoTasks.groupId, permissionGroups.id))
      .where(
        and(
          enterpriseId ? eq(videoTasks.enterpriseId, enterpriseId) : undefined,
          notInArray(videoTasks.status, [...terminal]),
          lte(videoTasks.nextPollAt, now),
          or(isNull(videoTasks.leaseUntil), lt(videoTasks.leaseUntil, now)),
          or(
            ne(videoTasks.status, "queued"),
            and(
              sql`(select count(*) from video_task a where a.enterprise_id = ${videoTasks.enterpriseId} and a.status in ${activeStatuses}) < ${enterprises.videoMaxConcurrent}`,
              sql`(select count(*) from video_task a where a.model_id = ${videoTasks.modelId} and a.status in ${activeStatuses}) < ${videoModels.maxConcurrent}`,
              sql`(${videoTasks.groupId} is null or (select count(*) from video_task a where a.group_id = ${videoTasks.groupId} and a.status in ${activeStatuses}) < ${permissionGroups.maxConcurrent})`,
            ),
          ),
        ),
      )
      .orderBy(asc(videoTasks.nextPollAt), asc(videoTasks.createdAt))
      .limit(1)
      .for("update", { of: videoTasks, skipLocked: true })
    if (!candidate) return null
    const token = randomUUID()
    await tx
      .update(videoTasks)
      .set({
        leaseToken: token,
        leaseUntil: new Date(Date.now() + LEASE_MS),
        ...(candidate.task.status === "queued" ? { status: "submitting" as const, startedAt: now } : {}),
      })
      .where(eq(videoTasks.id, candidate.task.id))
    return { ...candidate, task: { ...candidate.task, startedAt: candidate.task.startedAt ?? now }, token }
  })
}

type Claim = NonNullable<Awaited<ReturnType<typeof claim>>>

async function reschedule(
  c: Claim,
  patch: Partial<
    Pick<VideoTask, "status" | "error" | "upstreamId" | "downloadUrl" | "progress" | "submittedAt">
  >,
  delay = 10_000,
) {
  await db
    .update(videoTasks)
    .set({ ...patch, leaseUntil: null, leaseToken: null, nextPollAt: new Date(Math.min(c.task.startedAt.getTime() + DEADLINE_MS, Date.now() + delay)) })
    .where(and(eq(videoTasks.id, c.task.id), eq(videoTasks.leaseToken, c.token)))
}

async function closeClaim(
  c: Claim,
  result?: Awaited<ReturnType<typeof storeGeneratedVideo>>,
  error?: string,
  review = false,
) {
  await db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(videoTasks)
      .where(and(eq(videoTasks.id, c.task.id), eq(videoTasks.leaseToken, c.token)))
      .for("update")
    if (!task) return
    if (result && task.startedAt && Date.now() >= task.startedAt.getTime() + DEADLINE_MS) {
      result = undefined
      review = true
      error = "已超过交付等待时间，预扣积分已退回"
    }
    const [recorded] = await tx.update(providerRequests).set({
      status: review ? "refunded_pending_review" : "settled",
      refundedCredits: result ? 0 : task.estimatedCredits,
    }).where(and(eq(providerRequests.kind, "video"), eq(providerRequests.taskId, task.id),
      eq(providerRequests.status, "submitted"))).returning({ id: providerRequests.id })
    if (!recorded && review) await tx.insert(providerRequests).values({
      taskId: task.id, kind: "video", attempt: 0, modelId: task.modelId, enterpriseId: task.enterpriseId,
      startedAt: task.startedAt ?? task.createdAt, submittedAt: task.submittedAt ?? task.startedAt ?? task.createdAt,
      upstreamId: task.upstreamId, status: "refunded_pending_review", refundedCredits: task.estimatedCredits,
    })
    if (!result) return finishVideoTask(tx, task, "failed", 0, { error: error || "视频任务未能交付" })
    const actualResolution = deliveredTier(task.requestedResolution, result.width, result.height)
    const amount = settledVideoPrice(task, actualResolution, result.durationSeconds)
    if (recorded && amount < task.estimatedCredits) await tx.update(providerRequests)
      .set({ refundedCredits: task.estimatedCredits - amount }).where(eq(providerRequests.id, recorded.id))
    await finishVideoTask(tx, task, "completed", amount, {
      actualResolution,
      actualSeconds: result.durationSeconds,
      resultUrl: result.mediaUrl,
      error: null,
    })
  })
}

async function callProvider(c: Claim) {
  const task = c.task
  const deadline = new Date(task.startedAt.getTime() + DEADLINE_MS)
  const message = uncertainMessage + "预计退款时间（北京）" + deadline.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })
  if (Date.now() - (task.startedAt ?? new Date()).getTime() >= DEADLINE_MS) {
    await closeClaim(c, undefined, "已超过交付等待时间，预扣积分已退回", true)
    return
  }
  if (task.status === "submitting" || task.status === "uncertain") {
    const [receipt] = await db.select({ id: providerRequests.upstreamId }).from(providerRequests)
      .where(and(eq(providerRequests.kind, "video"), eq(providerRequests.taskId, task.id), eq(providerRequests.status, "submitted")))
      .limit(1)
    if (receipt?.id) await reschedule(c, { status: "processing", upstreamId: receipt.id, error: null })
    else await reschedule(c, { status: "uncertain", error: message }, 60_000)
    return
  }
  if (task.status === "transferring" && task.downloadUrl) {
    try {
      const stored = await storeGeneratedVideo(
        task.downloadUrl,
        task.enterpriseId,
        task.userId,
        task.id,
        c.model.apiEndpoint,
      )
      await closeClaim(c, stored)
    } catch {
      await reschedule(c, { status: "transferring", error: "正在重新转存成片" }, 30_000)
    }
    return
  }
  const model = { ...c.model, apiKey: decrypt(c.model.apiKeyEncrypted) }
  if (task.status === "processing" && task.upstreamId) {
    try {
      const result = await pollVideo(model, task.upstreamId)
      if (result.status === "failed") await closeClaim(c, undefined, result.error)
      else if (result.status === "succeeded")
        await reschedule(c, { status: "transferring", downloadUrl: result.url, error: null }, 0)
      else await reschedule(c, { status: "processing", progress: result.progress ?? task.progress })
    } catch {
      await reschedule(c, { status: "processing", error: "正在重新查询中转任务" }, 20_000)
    }
    return
  }
  if (task.status !== "queued" || !model.isActive) {
    await closeClaim(c, undefined, "模型已停用或任务状态无效")
    return
  }
  const url = (s: string) => getVideoInputUrl(s, task.enterpriseId, task.userId)
  const input = task.input
  const payload = {
    prompt: videoWorkflowPrompt(task.prompt, task.brief, input),
    duration: task.requestedSeconds,
    resolution: task.requestedResolution,
    ratio: task.aspectRatio,
    seed: input.seed,
    images: await Promise.all((input.images ?? []).map(url)),
    audios: await Promise.all((input.audios ?? []).map(url)),
    videos: await Promise.all((input.videos ?? []).map(async (v) => ({ ...v, url: await url(v.url) }))),
    firstFrame: input.firstFrame ? await url(input.firstFrame) : undefined,
    lastFrame: input.lastFrame ? await url(input.lastFrame) : undefined,
  }
  const submittedAt = new Date()
  if (submittedAt >= deadline) {
    await closeClaim(c, undefined, "参考素材准备超时，未发起生成，预扣积分已退回")
    return
  }
  const request = await db.transaction(async tx => {
    const [owned] = await tx.update(videoTasks).set({ submittedAt })
      .where(and(eq(videoTasks.id, task.id), eq(videoTasks.leaseToken, c.token))).returning({ id: videoTasks.id })
    if (!owned) return
    const [entry] = await tx.insert(providerRequests).values({ kind: "video", taskId: task.id,
      modelId: task.modelId, enterpriseId: task.enterpriseId, attempt: 0, startedAt: task.startedAt, submittedAt })
      .returning({ id: providerRequests.id })
    return entry
  })
  if (!request) return
  if (Date.now() >= deadline.getTime()) {
    await closeClaim(c, undefined, "已超过交付等待时间，未发起生成，预扣积分已退回")
    return
  }
  try {
    const result = await submitVideo(model, payload)
    if (result.kind === "ready")
      await reschedule(c, { status: "transferring", downloadUrl: result.url, submittedAt }, 0)
    else {
      await db.update(providerRequests).set({ upstreamId: result.id }).where(eq(providerRequests.id, request.id))
      await reschedule(c, { status: "processing", upstreamId: result.id, submittedAt })
    }
  } catch (e) {
    if (e instanceof VideoProviderError && !e.uncertain) await closeClaim(c, undefined, e.message)
    else await reschedule(c, { status: "uncertain", error: message }, 60_000)
  }
}

async function processClaim(c: Claim) {
  const heartbeat = setInterval(() => {
    void db
      .update(videoTasks)
      .set({ leaseUntil: new Date(Math.min(c.task.startedAt.getTime() + DEADLINE_MS, Date.now() + LEASE_MS)) })
      .where(and(eq(videoTasks.id, c.task.id), eq(videoTasks.leaseToken, c.token)))
      .catch(() => {})
  }, LEASE_MS / 3)
  try {
    await callProvider(c)
  } catch (e) {
    // 只对已确认没有发送的请求按预检失败处理。
    const [current] = await db.select({ sent: videoTasks.submittedAt }).from(videoTasks)
      .where(and(eq(videoTasks.id, c.task.id), eq(videoTasks.leaseToken, c.token)))
    if (c.task.status === "queued" && current && !current.sent) await closeClaim(c, undefined, e instanceof Error && e.message.includes("重新上传") ? "参考图已到期或不可用，请重新上传" : "模型配置或参考素材不可用")
    else await reschedule(c, {}, 20_000)
  } finally {
    clearInterval(heartbeat)
  }
}

export async function runVideoQueue(isRunning: () => boolean, interval = 2000, enterpriseId?: string,
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)), onPoll?: (active: number) => void) {
  const active = new Set<Promise<void>>()
  while (isRunning()) {
    try {
      while (isRunning() && active.size < 8) {
        const c = await claim(enterpriseId)
        if (!c) break
        const p = processClaim(c)
          .catch(() => console.error("[video] 任务处理异常，将在租约到期后恢复"))
          .finally(() => active.delete(p))
        active.add(p)
      }
      onPoll?.(active.size)
    } catch (error) {
      console.error("[video] 队列查询异常", error instanceof Error ? error.name : "Error")
    }
    await wait(interval)
  }
  await Promise.allSettled(active)
}
