import {
  mergePurchaseOrders, PURCHASE_PAGE_BUDGET_MS, PURCHASE_PAGE_SIZE, PURCHASE_PAGES_PER_BATCH,
  type PurchaseInventory, type StockingType,
} from "@/lib/temu/purchase-orders"
import type { TemuPurchaseOrderRow } from "@/server/actions/temu-fulfillment"
import { getShipInventoryRefAction } from "@/server/actions/temu-ship"

type Shop = { id: string; name: string }
type ShopFailure = { store: string; error: string }
type PurchaseResult = {
  rows: TemuPurchaseOrderRow[]
  total: number
  hasMore?: boolean
  errors: ShopFailure[]
  error: string | null
}

const invalidReply = "网站未返回有效的备货数据，请刷新页面后重试"
const queryTimeout = "本页备货查询超时，请稍后刷新或单独查询该店铺"

/** 库存接口单次只查前 200 个货号。主表和弹窗都要覆盖跨店合并后的全部货号。 */
export async function loadInvRef(
  store: string | undefined, codes: Array<string | null | undefined>, signal?: AbortSignal,
): Promise<PurchaseInventory> {
  const list = [...new Set(codes.filter((c): c is string => !!c))]
  const map: PurchaseInventory = {}
  for (let i = 0; i < list.length; i += 200) {
    signal?.throwIfAborted()
    const r = await getShipInventoryRefAction({ ...(store ? { store } : {}), codes: list.slice(i, i + 200) })
    if (!r.ok) throw new Error(r.error)
    Object.assign(map, r.rows)
  }
  return map
}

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

type PurchaseInput = {
  store?: string
  stores: Shop[]
  app?: string
  status: string
  stockingType: StockingType
  signal: AbortSignal
  onErrors?: (errors: ShopFailure[]) => void
  onProgress?: (text: string) => void
}

async function readPage(shop: Shop, pageNo: number, input: PurchaseInput) {
  const { status, app, stockingType, signal } = input
  const query = new URLSearchParams({ store: shop.id, status, stockingType: String(stockingType), pageNo: String(pageNo) })
  if (app) query.set("app", app)
  // 每页独立计时，给服务端的 42 秒预算留出连接、鉴权、响应时间。
  const timeout = AbortSignal.timeout(PURCHASE_PAGE_BUDGET_MS + 8000)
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
      return { error: `${hint}（HTTP ${response.status}）`, retry: [408, 502, 503, 504].includes(response.status) }
    }
    if (!response.headers.get("content-type")?.includes("application/json")) return { error: invalidReply }
    const data = await response.json()
    if (data?.ok === false && typeof data.error === "string" && data.error.trim()) {
      return { error: data.error as string, retry: data.pageTimeout === true }
    }
    if (data?.ok !== true || !Number.isSafeInteger(data.total) || data.total < 0 || typeof data.hasMore !== "boolean" ||
      !Array.isArray(data.rows) || data.rows.length > PURCHASE_PAGE_SIZE ||
      !data.rows.every((row: TemuPurchaseOrderRow) => row?.storeId === shop.id &&
        row.stockingType === stockingType && typeof row.subPurchaseOrderSn === "string" &&
        row.subPurchaseOrderSn.trim() && Array.isArray(row.skuRows))) {
      return { error: invalidReply }
    }
    return {
      rows: data.rows as TemuPurchaseOrderRow[], hasMore: data.hasMore as boolean,
      total: data.sourceTotal === null ? null : data.total as number,
    }
  } catch (err) {
    if (timeout.aborted) return { error: queryTimeout, retry: true }
    if (err instanceof SyntaxError) return { error: invalidReply }
    return { error: "无法连接网站，请检查网络后刷新备货单", retry: true }
  }
}

// 网络和代理超时只补取当前页一次。平台限频、系统异常由服务端处理，不叠加重试。
async function readShop(shop: Shop, input: PurchaseInput) {
  const { signal, onProgress } = input
  const bySn = new Map<string, TemuPurchaseOrderRow>()
  let total: number | null = null
  for (let pageNo = 1; pageNo <= PURCHASE_PAGES_PER_BATCH; pageNo++) {
    const pageCount = total == null ? "" : ` / ${Math.min(PURCHASE_PAGES_PER_BATCH, Math.ceil(total / PURCHASE_PAGE_SIZE))}`
    const label = `${shop.name} · 第 ${pageNo}${pageCount} 页`
    onProgress?.(`正在查询 ${label}`)
    let page = await readPage(shop, pageNo, input)
    if (page.retry && !signal.aborted) {
      onProgress?.(`正在重试 ${label}`)
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer)
          signal.removeEventListener("abort", done)
          resolve()
        }
        const timer = setTimeout(done, 1000)
        signal.addEventListener("abort", done, { once: true })
      })
      if (!signal.aborted) page = await readPage(shop, pageNo, input)
    }
    if (signal.aborted) return {}
    if (page.fatal) return { fatal: page.fatal }
    if (!page.rows) {
      const error = page.error ?? invalidReply
      return { error: error.includes(`第 ${pageNo} 页`) ? error : `第 ${pageNo} 页 · ${error}` }
    }
    total = page.total ?? total
    // 查询过程中若单据状态变化造成跨页重复，同一店的同一子单也只能操作一次。
    for (const row of page.rows) bySn.set(row.subPurchaseOrderSn, row)
    if (!page.hasMore || pageNo === PURCHASE_PAGES_PER_BATCH) {
      return { rows: [...bySn.values()], total: Math.max(total ?? 0, bySn.size), hasMore: page.hasMore }
    }
  }
  return { error: invalidReply }
}

/** 单店翻页失败时整店跳过。正常读到上限则保留已读子单，提示还有订单未加载。 */
export async function loadPurchaseView(input: PurchaseInput): Promise<PurchaseResult> {
  const { store, stores, signal } = input
  const shops = store ? stores.filter(s => s.id === store) : stores
  const rows: TemuPurchaseOrderRow[] = []
  const errors: ShopFailure[] = []
  if (store && !shops.length) {
    return { rows, total: 0, errors, error: "所选店铺已停用或不属于当前主体，请重新选择店铺" }
  }
  let total = 0
  let hasMore = false
  for (const shop of shops) {
    if (signal.aborted) break
    const result = await readShop(shop, input)
    if (signal.aborted) break
    if (result.fatal) return { rows: [], total: 0, errors: [], error: result.fatal }
    if (result.rows) {
      rows.push(...result.rows)
      total += result.total
      if (result.hasMore) hasMore = true
    } else {
      errors.push({ store: shop.name, error: result.error ?? invalidReply })
      input.onErrors?.([...errors])
    }
  }
  const error = errors.length > 0 && errors.length === shops.length ? "备货单加载失败，请根据上方提示处理后刷新" : null
  if (!store) return { ...mergePurchaseOrders(rows, total), hasMore, errors, error }
  rows.sort((a, b) => (b.purchaseTime ?? 0) - (a.purchaseTime ?? 0))
  return { rows, total, hasMore, errors, error }
}
