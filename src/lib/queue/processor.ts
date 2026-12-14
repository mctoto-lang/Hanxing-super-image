import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, ne } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises, generationTasks as tasks, imageDeliveries } from "@/db/schema"
import { env } from "@/lib/env"
import { listEnterprisesWithPendingTasks, dequeueNext, isTaskInQueue, getTaskStatus, type QueueTaskInput } from "./task-queue"
import { drainOpenImageRecovery, processOpenImage, resumedImageCount, scheduleOpenImages } from "./open-image-worker"
import { enqueueOpenImageTask } from "./open-image-dispatch"
import { runAgentTerminalHooksSafely, syncImageResultOnTerminal } from "./image-terminal"

export interface ProcessResult {
  enterpriseId: string
  processed: number
  failed: number
}

async function runTaskSafely(task: QueueTaskInput, enterpriseMaxConcurrent: number) {
  try {
    return await processOpenImage(task.taskId, enterpriseMaxConcurrent, task.enterpriseId) !== "failed"
  } catch (err) {
    // 已提交的请求从持久化阶段续跑，不能直接重发或退款。
    console.error("[queue] 待继续处理", task.taskId, err instanceof Error ? err.name : "Error")
    return false
  }
}

export async function processQueueOnce(): Promise<ProcessResult[]> {
  await scheduleOpenImages(true)
  const enterprisesWithTasks = await listEnterprisesWithPendingTasks()
  const results: ProcessResult[] = []

  for (const enterpriseId of enterprisesWithTasks) {
    const [ent] = await db
      .select()
      .from(enterprises)
      .where(eq(enterprises.id, enterpriseId))
      .limit(1)
    if (!ent || ent.status !== "active") continue

    const maxInFlight = Math.min(
      ent.maxConcurrent > 0 ? ent.maxConcurrent : env.WORKER_TASK_CONCURRENCY,
      env.WORKER_TASK_CONCURRENCY,
    )

    const batch: QueueTaskInput[] = []
    for (let i = 0; i < maxInFlight; i++) {
      const task = await dequeueNext({
        enterpriseId,
        enterpriseMaxConcurrent: ent.maxConcurrent,
      })
      if (!task) break
      batch.push(task)
    }

    const settled = await Promise.allSettled(
      batch.map((task) => runTaskSafely(task, ent.maxConcurrent)),
    )
    const processed = settled.filter(
      (s) => s.status === "fulfilled" && s.value,
    ).length
    const failed = settled.length - processed

    results.push({ enterpriseId, processed, failed })
  }

  return results
}

const ORPHAN_STALE_MS = 15 * 60 * 1000

/** 只接管切换前未建立投递记录的任务。新任务始终按数据库租约和交付记录推进。 */
export async function recoverOrphanTasks(): Promise<number> {
  const staleBefore = new Date(Date.now() - ORPHAN_STALE_MS)
  const legacy = and(inArray(tasks.status, ["queued", "processing"]), lt(tasks.createdAt, staleBefore),
    ne(tasks.taskType, "mockup"), isNotNull(tasks.modelId), isNull(tasks.openConnectionId), isNull(tasks.openNextAttemptAt),
    isNull(tasks.openLeaseToken), isNull(tasks.deletedAt))
  let cursor: string | undefined
  let recovered = 0
  for (;;) {
    const page: (typeof tasks.$inferSelect)[] = await db.select().from(tasks)
      .where(and(legacy, cursor ? gt(tasks.id, cursor) : undefined)).orderBy(asc(tasks.id)).limit(200)
    for (const row of page) {
      if (await isTaskInQueue(row.enterpriseId, row.id)) continue
      const meta = await getTaskStatus(row.enterpriseId, row.id)
      if (meta?.status === "processing" && Date.now() - Number(meta.startedAt) < ORPHAN_STALE_MS) continue
      const done = row.succeededIndexes ?? row.resultImages?.map((_, i) => i) ?? []
      const pending = Array.from({ length: row.imageCount }, (_, i) => i).filter(i => !done.includes(i))
      const uncertain = row.status === "processing" && !!row.startedAt
      const claimed = await db.transaction(async tx => {
        const [updated] = await tx.update(tasks).set(!pending.length ? { status: "completed", completedAt: new Date(), errorMessage: null }
          : { status: uncertain ? "processing" : "queued", openNextAttemptAt: new Date() })
          .where(and(legacy, eq(tasks.id, row.id), eq(tasks.status, row.status))).returning({ id: tasks.id })
        if (!updated) return false
        if (!pending.length) await syncImageResultOnTerminal(tx, row, "completed", row.resultImages ?? [], null)
        if (pending.length && uncertain) await tx.insert(imageDeliveries)
          .values(pending.map(index => ({ taskId: row.id, index, state: "uncertain" as const }))).onConflictDoNothing()
        return true
      })
      if (!claimed) continue
      if (!pending.length && row.source === "agent") await runAgentTerminalHooksSafely(row.id)
      if (pending.length && !uncertain) await enqueueOpenImageTask(row.id)
      recovered++
    }
    if (page.length < 200) break
    cursor = page.at(-1)!.id
  }
  return recovered
}

/** 所有企业和续跑任务共用一个进程预算。企业、模型、权限组的全局图片额度在提交前单独取得。 */
export async function processQueueContinuous(opts: {
  isRunning: () => boolean
  tickMs?: number
  wait?: (ms: number) => Promise<void>
  onPoll?: (active: number) => void
}): Promise<void> {
  const wait = opts.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const refreshMs = Math.max(1000, env.QUEUE_POLL_INTERVAL_MS)
  const budget = env.WORKER_TASK_CONCURRENCY
  const active = new Set<Promise<void>>()
  const inFlight = new Map<string, number>()
  const limits = new Map<string, number>()
  let lastRefresh = 0
  let lastOrphanScan = 0
  let lastDispatch = 0
  while (opts.isRunning()) {
    try {
      const now = Date.now()
      if (now - lastDispatch >= 5000) {
        await scheduleOpenImages(false, undefined, budget - active.size)
        lastDispatch = now
      }
      if (now - lastRefresh >= refreshMs) {
        const ids = [...new Set([...limits.keys(), ...await listEnterprisesWithPendingTasks(true)])]
        if (ids.length) {
          const rows = await db.select({ id: enterprises.id, maxConcurrent: enterprises.maxConcurrent, status: enterprises.status })
            .from(enterprises).where(inArray(enterprises.id, ids))
          const configs = new Map(rows.map(r => [r.id, r]))
          for (const id of ids) {
            const ent = configs.get(id)
            if (ent?.status === "active") limits.set(id, ent.maxConcurrent)
            else limits.delete(id)
          }
        }
        lastRefresh = now
      }
      if (now - lastOrphanScan >= 300_000) {
        await recoverOrphanTasks()
        lastOrphanScan = now
      }
      const capacity = () => active.size + resumedImageCount() < budget && opts.isRunning()
      let progress = true
      while (capacity() && progress) {
        progress = false
        for (const [enterpriseId, max] of [...limits]) {
          if (!capacity()) break
          if (max > 0 && (inFlight.get(enterpriseId) ?? 0) >= max) continue
          const task = await dequeueNext({ enterpriseId, enterpriseMaxConcurrent: max })
          limits.delete(enterpriseId)
          if (!task) continue
          // 成功取过一项的企业移到末尾，保留下一轮的公平顺序。
          limits.set(enterpriseId, max)
          progress = true
          inFlight.set(enterpriseId, (inFlight.get(enterpriseId) ?? 0) + 1)
          const work = runTaskSafely(task, max).then(() => {}).finally(() => {
            active.delete(work)
            const left = (inFlight.get(enterpriseId) ?? 1) - 1
            if (left) inFlight.set(enterpriseId, left)
            else inFlight.delete(enterpriseId)
          })
          active.add(work)
        }
      }
      opts.onPoll?.(active.size + resumedImageCount())
    } catch (err) {
      console.error("[queue] 调度异常", err instanceof Error ? err.message : err)
    }
    await wait(opts.tickMs ?? 500)
  }
  await Promise.allSettled(active)
  await drainOpenImageRecovery()
}
