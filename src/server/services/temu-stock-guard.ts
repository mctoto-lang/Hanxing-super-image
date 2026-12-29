import { randomUUID } from "node:crypto"
import { redis } from "@/lib/redis"
import type { TemuCallContext, TemuMutationEvent } from "@/lib/temu-api/client"
import { DEMO_APP_KEY } from "@/lib/temu-api/demo-api"

const apiType = "bg.glo.purchaseorder.apply"
export class StockPendingError extends Error {}

/** 同店同 SKC 的探测和正式申报共用认领。仅明确拒绝、未发送或已确认撤销才立即释放。 */
export async function withStockAttempt<T>(
  ctx: TemuCallContext, store: string, skc: number,
  run: (context: TemuCallContext, recordRollback: (confirmed: boolean) => void) => Promise<T>,
): Promise<T> {
  if (ctx.appKey === DEMO_APP_KEY) return run(ctx, () => {})
  const key = `temu:stock:${store}:${skc}`
  const attempt = randomUUID()
  const claimed = await redis.set(key, attempt, "EX", 86400, "NX")
  if (!claimed) throw new StockPendingError("该链接近期已申报、正在处理或结果待核实，请先核对备货单，避免重复申报")
  let state: TemuMutationEvent["state"] | undefined
  const mutation = { apiType, onEvent: async (event: TemuMutationEvent) => {
    if (event.state !== "sending") state = event.state
    if (ctx.mutation?.apiType === apiType) await ctx.mutation.onEvent(event)
    if (event.state === "sending") state = event.state
  } }
  try {
    return await run({ ...ctx, mutation }, confirmed => { state = confirmed ? "rejected" : "uncertain" })
  } finally {
    // 请求中断或结果不明保留一天；正常成功短时挡住刷新页面、多标签页的重复提交。
    if (!state || state === "rejected" || state === "accepted") {
      await redis.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        if ARGV[2] == 'accepted' then return redis.call('EXPIRE', KEYS[1], 60) end
        return redis.call('DEL', KEYS[1])`, 1, key, attempt, state ?? "unsent")
        .catch(() => console.warn("[temu-stock] 未能释放申报保护，请先核对备货单"))
    }
  }
}
