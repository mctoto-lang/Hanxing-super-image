import type { TemuPurchaseOrderRow } from "@/server/actions/temu-fulfillment"

type Shop = { id: string; name: string }
type ShopFailure = { store: string; error: string }
type PurchaseResult = {
  rows: TemuPurchaseOrderRow[]
  total: number
  errors: ShopFailure[]
  error: string | null
}

const invalidReply = "网站未返回有效的备货数据，请刷新页面后重试"
const queryTimeout = "本店备货查询超时，请稍后刷新或单独查询该店铺"

// 仍通过 Server Action 发起的辅助查询和操作可能在收到业务回执前断开。
// 不把站点的异常响应当成 TEMU 拒绝，也不引导重放结果未知的写入。
export function purchaseRequestError(err: unknown, writing = false) {
  const message = err instanceof Error ? err.message : ""
  if (message && !/unexpected response was received from the server|failed to fetch|failed to find server action|server action .* was not found|networkerror|server components render/i.test(message)) {
    return message
  }
  return writing
    ? "网站未收到完整的操作结果，请先核对 TEMU 记录，避免重复提交"
    : "网站响应异常，请刷新页面并检查登录状态"
}

async function readShop(shop: Shop, status: string, app: string | undefined, signal: AbortSignal) {
  const query = new URLSearchParams({ store: shop.id, status })
  if (app) query.set("app", app)
  const timeout = AbortSignal.timeout(60_000)
  try {
    const response = await fetch(`/api/temu/purchase-orders?${query}`, {
      signal: AbortSignal.any([signal, timeout]), cache: "no-store", redirect: "manual",
    })
    if (response.status === 401 || response.type === "opaqueredirect") {
      return { fatal: "网站登录状态已失效，请重新登录后查询备货单" }
    }
    if (response.status === 403) return { fatal: "网站拒绝了备货查询，请检查当前账号的备货页面权限" }
    if (!response.ok) {
      const hint = response.status === 504 || response.status === 408 ? queryTimeout
        : response.status === 429 ? "网站请求过于频繁，请稍后刷新" : "网站暂时无法查询备货单，请稍后刷新"
      return { error: `${hint}（HTTP ${response.status}）` }
    }
    if (!response.headers.get("content-type")?.includes("application/json")) return { error: invalidReply }
    const data = await response.json()
    if (data?.ok === false && typeof data.error === "string" && data.error.trim()) return { error: data.error as string }
    if (data?.ok !== true || !Number.isFinite(data.total) || !Array.isArray(data.rows) ||
      !data.rows.every((row: TemuPurchaseOrderRow) => row?.storeId === shop.id &&
        typeof row.subPurchaseOrderSn === "string" && Array.isArray(row.skuRows))) {
      return { error: invalidReply }
    }
    return { rows: data.rows as TemuPurchaseOrderRow[], total: data.total as number }
  } catch (err) {
    if (timeout.aborted) return { error: queryTimeout }
    return { error: err instanceof SyntaxError ? invalidReply : "无法连接网站，请检查网络后刷新备货单" }
  }
}

/** 页面已按企业和主体筛选 stores。逐店读取，某店失败仍保留其他店铺的订单和错误详情。 */
export async function loadPurchaseView(input: {
  store?: string
  stores: Shop[]
  app?: string
  status: string
  signal: AbortSignal
  onErrors?: (errors: ShopFailure[]) => void
}): Promise<PurchaseResult> {
  const { store, stores, app, status, signal } = input
  const shops = store ? stores.filter(s => s.id === store) : stores
  const rows: TemuPurchaseOrderRow[] = []
  const errors: ShopFailure[] = []
  if (store && !shops.length) {
    return { rows, total: 0, errors, error: "所选店铺已停用或不属于当前主体，请重新选择店铺" }
  }
  let total = 0
  for (const shop of shops) {
    if (signal.aborted) break
    const result = await readShop(shop, status, app, signal)
    if (signal.aborted) break
    if (result.fatal) return { rows: [], total: 0, errors: [], error: result.fatal }
    if (result.rows) {
      rows.push(...result.rows)
      total += result.total
    } else {
      errors.push({ store: shop.name, error: result.error ?? invalidReply })
      input.onErrors?.([...errors])
    }
  }
  rows.sort((a, b) => (b.purchaseTime ?? 0) - (a.purchaseTime ?? 0))
  const error = errors.length > 0 && errors.length === shops.length ? "备货单加载失败，请根据上方提示处理后刷新" : null
  return { rows, total, errors, error }
}
