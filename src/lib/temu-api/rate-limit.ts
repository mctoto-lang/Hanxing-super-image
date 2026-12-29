import { createHash, randomUUID } from "node:crypto"
import type { TemuCallContext } from "./client"
import { DEMO_APP_KEY } from "./demo-api"

type TrafficContext = Pick<TemuCallContext, "appKey" | "accessToken" | "rateKey" | "qps" | "signal" | "timeoutMs"> & {
  minGroupIntervalMs?: number
}

// 下列间隔和并发上限是本站保护值。
// 所有进程共用 Redis 时间。等待资格、占用并发位、记录发出间隔必须在一次脚本内完成。
const MAX_WAIT_MS = 30_000
const APP_INTERVAL_MS = 360
const APP_CONCURRENCY = 3
// 实测工作台按类型查询的保护间隔。仅约束备货查询组，不阻塞同一应用的普通读写。
export const PURCHASE_INTERVAL_MS = 6300
// 申报和大数值探测实际调用同一写接口。间隔、冷却均为本站保护值，非平台公布额度。
const STOCK_INTERVAL_MS = 6300
export const STOCK_COOLDOWN_MS = 60_000

export class TemuStockCooldownError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`该应用的备货申报正在冷却，本次未发送请求，请在 ${Math.ceil(retryAfterMs / 1000)} 秒后手动继续`)
    this.name = "TemuStockCooldownError"
  }
}

export class TemuQueueTimeoutError extends Error {
  constructor() {
    super("TEMU 请求排队已满 30 秒，本次未发送请求，请稍后重试")
    this.name = "TemuQueueTimeoutError"
  }
}

const ACQUIRE = `
local app, shop, token, group, active, queue, seen, penalty = unpack(KEYS)
local id = ARGV[1]
local t = redis.call('TIME')
local us = t[1] * 1000000 + t[2]
local now = math.floor(us / 1000)
local function leave(member)
  redis.call('ZREM', queue, member)
  redis.call('ZREM', seen, member)
end
-- 申报独占同一应用的写入位，限频后让排队者立即返回，不能等到冷却结束后自动发送。
if KEYS[9] then
  local cooldown = redis.call('PTTL', KEYS[9])
  if cooldown > 0 then leave(id) return -cooldown end
  if redis.call('EXISTS', KEYS[10]) == 1 then leave(id) return 500 end
end
-- 尚在冷却的店铺/接口不占据其他店铺的队首。
local gap = redis.call('PTTL', app)
local wait = math.max(redis.call('PTTL', shop), redis.call('PTTL', token), redis.call('PTTL', group))
if wait > math.max(gap, 0) then
  leave(id)
  return wait
end
-- 只对有资格发送的请求排队。移除崩溃进程的排队项和过期的请求租约。
for _, stale in ipairs(redis.call('ZRANGEBYSCORE', seen, '-inf', now - 3000)) do leave(stale) end
redis.call('ZREMRANGEBYSCORE', active, '-inf', now)
redis.call('ZADD', queue, 'NX', us, id)
redis.call('ZADD', seen, now, id)
redis.call('PEXPIRE', queue, 6000)
redis.call('PEXPIRE', seen, 6000)
local rank = redis.call('ZRANK', queue, id)
if rank > 0 then return math.min(500, math.max(0, gap) + rank * 80) end
if gap > 0 then return gap end
if redis.call('ZCARD', active) >= tonumber(ARGV[2]) then return 100 end
leave(id)
local lease = tonumber(ARGV[3])
if KEYS[10] then redis.call('PSETEX', KEYS[10], lease, id) end
redis.call('ZADD', active, now + lease, id)
if redis.call('PTTL', active) < lease then redis.call('PEXPIRE', active, lease) end
redis.call('PSETEX', app, ARGV[4], '1')
redis.call('PSETEX', shop, ARGV[5], '1')
redis.call('PSETEX', token, ARGV[5], '1')
local interval = tonumber(ARGV[6])
if redis.call('EXISTS', penalty) == 1 then interval = tonumber(ARGV[7]) end
redis.call('PSETEX', group, interval, '1')
return 0`

// 原子登记平台反馈并释放并发位。已经在路上的成功响应不得清除其他请求的冷却。
const FINISH = `
local app, shop, token, group, active, queue, seen, penalty = unpack(KEYS)
local id = ARGV[1]
redis.call('ZREM', active, id)
redis.call('ZREM', queue, id)
redis.call('ZREM', seen, id)
if KEYS[10] and redis.call('GET', KEYS[10]) == id then redis.call('DEL', KEYS[10]) end
if ARGV[2] == '1' then
  if ARGV[3] == 'stocking' then
    redis.call('PSETEX', KEYS[9], ${STOCK_COOLDOWN_MS}, '1')
    redis.call('PSETEX', penalty, 180000, '1')
    return ${STOCK_COOLDOWN_MS}
  end
  local hits = redis.call('INCR', penalty)
  redis.call('PEXPIRE', penalty, 60000)
  local pause = 3000 * 2 ^ math.min(hits - 1, 2)
  if ARGV[3] == 'purchase' then pause = ${PURCHASE_INTERVAL_MS} * math.min(hits, 2) end
  if redis.call('PTTL', group) < pause then redis.call('PSETEX', group, pause, '1') end
  if ARGV[3] ~= 'ads' then redis.call('PSETEX', app, 3000, '1') end
  return pause
end
return 0`

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32)
}

function trafficPlan(ctx: TrafficContext, type: string) {
  const prefix = "hanxing:{temu-flow}:"
  const app = prefix + "app:" + digest(ctx.appKey)
  const token = digest(ctx.accessToken)
  const shop = ctx.rateKey ? digest(ctx.rateKey) : token
  const family = type.startsWith("bg.glo.searchrec.ad.") ? "ads"
    : type === "bg.glo.purchaseorder.apply" ? "stocking"
    : type === "bg.glo.purchaseorder.get" || type === "bg.purchaseorderv2.get" ? "purchase" : "other"
  const group = app + ":" + family
  const qps = ctx.qps && Number.isFinite(ctx.qps) && ctx.qps > 0 ? ctx.qps : 3
  // 工作台与开放查询共用同一组及冷却。未限频时兼容开放查询一次读取 200 单的源批次。
  const groupMs = Math.max(ctx.minGroupIntervalMs ?? 0,
    family === "ads" ? 2500 : family === "purchase" ? 550 : family === "stocking" ? STOCK_INTERVAL_MS : APP_INTERVAL_MS)
  return {
    family,
    // 同一店铺换令牌或同一令牌被不同入口使用，仍需遵守原有频率。Redis 不存明文凭证。
    keys: [app, prefix + "shop:" + shop, prefix + "token:" + token, group,
      app + ":active", app + ":queue", app + ":seen", group + ":penalty",
      ...(family === "stocking" ? [group + ":cooldown", group + ":sending"] : [])],
    shopMs: Math.max(400, Math.ceil(1000 / qps)),
    groupMs,
    recoveryMs: family === "purchase" ? Math.max(groupMs, PURCHASE_INTERVAL_MS)
      : family === "stocking" ? Math.max(groupMs, 15_000) : groupMs * 2,
  }
}

export function waitForTemu(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", abort, { once: true })
  })
}

// 连接未断开但 Redis 一直不回包时也要有界退出。迟到的结果不能触发对 TEMU 的发送。
async function boundedEval(command: Promise<unknown>, ms: number, signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  try {
    return await Promise.race([command, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Redis 限流检查超时")), ms)
      if (signal) {
        abort = () => reject(signal.reason)
        signal.addEventListener("abort", abort, { once: true })
      }
    })])
  } finally {
    clearTimeout(timer)
    if (abort) signal?.removeEventListener("abort", abort)
  }
}

/** 每次真实 HTTP 请求单独排队，含重试和视频上传。回调内读完响应体后才归还并发位。 */
export async function withTemuTraffic<T>(
  ctx: TrafficContext,
  type: string,
  send: (limited: (requestId?: string) => void) => Promise<T>,
): Promise<T> {
  ctx.signal?.throwIfAborted()
  if (ctx.appKey === DEMO_APP_KEY) throw new Error("演示店铺不能直连 TEMU")
  const { keys, family, shopMs, groupMs, recoveryMs } = trafficPlan(ctx, type)
  const id = randomUUID()
  const leaseMs = Math.max(30_000, (ctx.timeoutMs ?? 15_000) + 10_000)
  const deadline = Date.now() + MAX_WAIT_MS
  const { redis } = await import("../redis")
  let limited = false
  let requestId: string | undefined
  try {
    for (;;) {
      ctx.signal?.throwIfAborted()
      if (Date.now() >= deadline) break
      let wait: number
      try {
        const reply = await boundedEval(redis.eval(ACQUIRE, keys.length, ...keys, id, APP_CONCURRENCY, leaseMs,
          APP_INTERVAL_MS, shopMs, groupMs, recoveryMs), Math.min(3000, deadline - Date.now()), ctx.signal)
        if (family === "stocking" && typeof reply === "number" && reply < 0 && Number.isFinite(reply)) {
          throw new TemuStockCooldownError(-reply)
        }
        if (typeof reply !== "number" || !Number.isFinite(reply) || reply < 0) throw new Error()
        wait = reply
      } catch (err) {
        if (err instanceof TemuStockCooldownError) throw err
        ctx.signal?.throwIfAborted()
        // 故障期间不能由各个 Web / Worker 各自放行。下次调用重新尝试连接。
        throw new Error("TEMU 共享限流服务暂不可用，本次未发送请求，请稍后重试")
      }
      ctx.signal?.throwIfAborted()
      const left = deadline - Date.now()
      if (left <= 0) break
      if (wait === 0) return await send(ref => {
        limited = true
        if (typeof ref === "string") requestId = ref.slice(0, 80)
      })
      await waitForTemu(Math.min(wait, left, 500), ctx.signal)
    }
    throw new TemuQueueTimeoutError()
  } finally {
    try {
      const pauseMs = await boundedEval(redis.eval(FINISH, keys.length, ...keys, id, limited ? 1 : 0, family), 1500)
      if (limited) console.warn("[temu-rate] 平台限频", {
        type, app: keys[0].slice(-10), shop: keys[1].slice(-10), pauseMs, requestId,
      })
    } catch {
      // 已有写入回执不能因释放失败被判成失败，残留租约到期自动清理。
      console.warn("[temu-rate] Redis 释放失败，等待租约过期", { type, limited })
    }
  }
}

/** 兼容 galerie 的下划线字段和 PA 广告双层回执。外层成功码不能盖住内层限频。 */
export function hasTemuLimitCode(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const limited = (obj: object) =>
    ("error_code" in obj && String(obj.error_code) === "4000004") ||
    ("errorCode" in obj && String(obj.errorCode) === "4000004")
  return limited(value) || ("result" in value && value.result !== null &&
    typeof value.result === "object" && limited(value.result))
}

/** 视频分片和诊断脚本直连端点也要占用相同额度。只读回执，不重放上传或探针。 */
export async function fetchTemuDirect(
  ctx: TrafficContext, type: string, url: string,
  init: Omit<RequestInit, "body"> & { body?: RequestInit["body"] | (() => BodyInit) },
) {
  const timeoutMs = ctx.timeoutMs ?? 120_000
  const signal = ctx.signal && init.signal ? AbortSignal.any([ctx.signal, init.signal]) : ctx.signal ?? init.signal ?? undefined
  return withTemuTraffic({ ...ctx, signal, timeoutMs }, type, async limited => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const response = await fetch(url, {
      ...init,
      body: typeof init.body === "function" ? init.body() : init.body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    })
    if (response.status === 429) limited()
    // 直连端点只返回小型 JSON / 错误文本，调用方仍需读取原始响应。
    const json = await response.clone().json().catch(() => null)
    if (response.status === 429 || hasTemuLimitCode(json)) limited(json?.requestId ?? json?.request_id)
    return response
  })
}
