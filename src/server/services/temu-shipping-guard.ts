import { randomUUID } from "node:crypto"
import { redis } from "@/lib/redis"
import { fulfillmentErrorHint, type TemuCallContext, type TemuMutationEvent } from "@/lib/temu-api/client"

type GuardedApi = "bg.shiporderv3.create" | "bg.logistics.boxmarkinfo.get"
const keyFor = (enterprise: string, apiType: GuardedApi, sn: string) => `temu:ship:${enterprise}:${apiType}:${sn}`

/** 将近期申请过、回执仍在同步的单据从本次申请中剔除，以免影响同批其他单据。 */
export async function activeShipWrites(enterprise: string, type: GuardedApi, sns: string[]) {
  if (!sns.length) return new Set<string>()
  const active = await redis.mget(...sns.map(sn => keyFor(enterprise, type, sn)))
  return new Set(sns.filter((_, i) => active[i] != null))
}

// 按单号认领，同一企业跨店共用。只缓存随机尝试编号，不保存面单、凭证或客户信息。
// 旧请求只能释放自己的锁。若平台可能已接收，下一次先核对单据，不能在网络层直接重发。
export async function guardedShipWrite<T>(
  context: TemuCallContext,
  enterprise: string,
  sns: string[],
  apiType: GuardedApi,
  invoke: (ctx: TemuCallContext) => Promise<T>,
  hasReceipt?: (result: unknown) => boolean,
): Promise<T> {
  const keys = [...new Set(sns)].sort().map(sn => keyFor(enterprise, apiType, sn))
  const attempt = randomUUID()
  const claimed = await redis.eval(`
    for _, k in ipairs(KEYS) do if redis.call("exists", k) == 1 then return 0 end end
    for _, k in ipairs(KEYS) do redis.call("set", k, ARGV[1], "EX", 86400) end
    return 1`, keys.length, ...keys, attempt)
  if (claimed !== 1) throw new Error("单据已操作或正在处理中，请先刷新核对平台状态")
  const observed: { state?: TemuMutationEvent["state"] } = {}
  try {
    return await invoke({ ...context, mutation: { apiType, onEvent: async event => {
      // 队列要在 sending 时重新校验权限。校验没通过就没有发出请求，应立即释放认领。
      if (event.state !== "sending") {
        observed.state = event.state === "accepted" && hasReceipt && !hasReceipt(event.result)
          ? "uncertain" : event.state
      }
      if (context.mutation?.apiType === apiType) await context.mutation.onEvent(event)
      if (event.state === "sending") observed.state = event.state
    } } })
  } catch (err) {
    if (observed.state === "sending" || observed.state === "uncertain" || observed.state === "accepted") {
      throw new Error(fulfillmentErrorHint(err) ?? "请求结果待核实，请先刷新核对平台状态，避免重复操作")
    }
    throw err
  } finally {
    // 建单拿到完整单号后允许继续拆单。首打标签则需等待平台的打印标记同步。
    const ttl = observed.state === "accepted" ? (apiType === "bg.shiporderv3.create" ? 0 : 180)
      : observed.state && observed.state !== "rejected" ? 86400 : 0
    await redis.eval(`
      for _, k in ipairs(KEYS) do
        if redis.call("get", k) == ARGV[1] then redis.call("expire", k, ARGV[2]) end
      end
      return 1`, keys.length, ...keys, attempt, ttl).catch(() => undefined)
  }
}
