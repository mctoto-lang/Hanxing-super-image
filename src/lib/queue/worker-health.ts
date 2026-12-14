import { hostname } from "node:os"
import { randomUUID } from "node:crypto"
import { sql } from "drizzle-orm"
import { db } from "@/db/client"
import { redis } from "@/lib/redis"

type State = { lastPoll: number | null; active: number; busySince: number | null; interval: number }
type QueueTotals = { queue: string; queued: number; processing: number; oldestSeconds: number }
const replica = hostname() + ":" + process.pid + ":" + randomUUID()
const key = "hanxing:worker:" + replica

// 库中积压和执行量由各副本共享，只统计活跃行。每个副本独立记录本地轮询和执行时间。
async function totals() {
  return db.execute<QueueTotals>(sql`
    with work(queue, waiting, since) as (
      select case when task_type = 'mockup' then 'mockup' else 'image' end, status = 'queued', created_at
        from generation_task where deleted_at is null and status in ('queued','processing')
      union all select 'video', status = 'queued', created_at from video_task where status not in ('completed','failed','cancelled')
      union all select 'chat', status = 'queued', created_at from chat_task where status in ('queued','processing')
      union all select 'workspace-agent', status = 'queued', created_at from workspace_agent_job where status in ('queued','processing')
      union all select 'open-temu', started_at is null, created_at from open_platform_operation where state = 'pending' and store_id is not null
      union all select 'temu-sync', true, sync_requested_at from temu_store where sync_requested_at is not null
      union all select 'temu-sync', false, sync_started_at from temu_store where sync_started_at is not null
      union all select 'selection-start', true, created_at from selection_task where status = 'queued'
      union all select 'selection-harvest', status = 'cancelled', created_at from selection_task
        where actual_credits is null and status in ('processing','cancelled')
      union all select 'selection-analysis', status = 'queued', created_at from selection_analysis_job where status in ('queued','running')
      union all select 'selection-monitor', true, next_run_at from selection_monitor where status = 'active' and next_run_at <= now()
    )
    select queue, count(*) filter(where waiting)::int as queued, count(*) filter(where not waiting)::int as processing,
      greatest(0, extract(epoch from (now() - min(since) filter(where waiting)))::int) as "oldestSeconds"
    from work group by queue
  `)
}

export function startWorkerHealth(interval: number) {
  const states: Record<string, State> = {}
  const register = (name: string, ms: number) => {
    states[name] ??= { lastPoll: null, active: 0, busySince: null, interval: ms }
    return states[name]!
  }
  const poll = (name: string, active = 0) => {
    const row = register(name, interval)
    row.lastPoll = Date.now()
    row.active = active
    row.busySince = null
  }
  const run = async <T>(name: string, ms: number, job: () => Promise<T>) => {
    const row = register(name, ms)
    row.busySince = Date.now()
    row.active = 1
    try {
      const result = await job()
      poll(name)
      return result
    } finally { row.busySince = null; row.active = 0 }
  }
  let stopped = false
  let pending: Promise<void> | null = null
  async function publish() {
    const queues = await totals()
    if (stopped) return
    const at = Date.now()
    const report = Object.entries(states).map(([name, state]) => {
      const total = queues.find(row => row.queue === name)
      const fresh = state.busySince ? at - state.busySince < 30 * 60_000 :
        !!state.lastPoll && at - state.lastPoll < Math.max(60_000, state.interval * 3)
      return { name, ...state, fresh, queued: total?.queued ?? 0,
        processing: total?.processing ?? 0, oldestSeconds: total?.oldestSeconds ?? 0 }
    })
    await redis.set(key, JSON.stringify({ replica, at, queues: report }), "EX", 45)
  }
  const tick = () => {
    if (pending || stopped) return
    pending = publish().catch(() => console.error("[worker] 心跳写入失败")).finally(() => { pending = null })
  }
  register("image", 5000)
  register("video", interval)
  const timer = setInterval(tick, 10_000)
  return { poll, run, register, tick, async stop() {
    stopped = true
    clearInterval(timer)
    await pending
    await redis.del(key).catch(() => {})
  } }
}
