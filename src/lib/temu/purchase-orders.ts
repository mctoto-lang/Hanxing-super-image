import type { TemuPurchaseOrderRow } from "@/server/actions/temu-fulfillment"

export type StockingType = 0 | 1
export const PURCHASE_PAGE_SIZE = 10
export const PURCHASE_PAGES_PER_BATCH = 20
export const PURCHASE_PAGE_BUDGET_MS = 42_000

/** 待接单须先在卖家中心接单。海外备货不加入发货台。 */
export function canJoinStage(row: TemuPurchaseOrderRow) {
  return row.status === 1 && row.isCanJoinDeliverPlatform === true && row.stockingType === 0
}

/** 同一子单在不同店铺的可操作标记可能不同，必须连同查询店铺保留完整的一行。 */
function preferCopy(candidate: TemuPurchaseOrderRow, current: TemuPurchaseOrderRow) {
  const joinable = canJoinStage(candidate)
  if (joinable !== canJoinStage(current)) return joinable
  // 两边都可操作或都不可操作时，优先供应商本店。仍相同则沿用店铺排序。
  return candidate.isSupplierStore === true && !current.isSupplierStore
}

/** 只合并本次企业和主体范围内的全店结果。单店保留卖家中心合并发货的可见范围。 */
export function mergePurchaseOrders(rows: TemuPurchaseOrderRow[], sourceTotal: number) {
  const bySn = new Map<string, TemuPurchaseOrderRow>()
  for (const row of rows) {
    const current = bySn.get(row.subPurchaseOrderSn)
    if (!current || preferCopy(row, current)) bySn.set(row.subPurchaseOrderSn, row)
  }
  const unique = [...bySn.values()].sort((a, b) => (b.purchaseTime ?? 0) - (a.purchaseTime ?? 0))
  // 各店每批最多读取 200 单。只能扣掉已确认的重复行，余下未读部分仍需提示。
  return { rows: unique, total: unique.length + Math.max(0, sourceTotal - rows.length) }
}

export type PurchaseInventory = Record<string, { snKey: string; totalQty: number; pendingUnpacked: number }>

/** 已按子单去重。默认勾选和库存提示共用可选行及服务端归一化货号，未装箱占用只算一次。 */
export function prepareJoinRows(
  candidates: TemuPurchaseOrderRow[],
  inventory: PurchaseInventory,
  stopped: ReadonlySet<string>,
) {
  const demand = new Map<string, { orders: number; quantity: number }>()
  const items = candidates.filter(canJoinStage).flatMap(row => {
    if (!row.productSn) return []
    const ref = inventory[row.productSn]
    const block = row.productSkcId != null && stopped.has(row.productSkcId) ? "stopped"
      : !ref || ref.totalQty <= 0 ? "nostock" : null
    if (!block) {
      const group = demand.get(ref.snKey) ?? { orders: 0, quantity: 0 }
      group.orders += 1
      group.quantity += Math.max(0, row.purchaseTotal)
      demand.set(ref.snKey, group)
    }
    return [{ ...row, productSn: row.productSn, ref, block }]
  })
  const shortageCodes = new Map<string, string>()
  const rows = items.map(item => {
    const { block, ref } = item
    const group = block ? undefined : demand.get(ref.snKey)
    const shortage = group ? Math.max(0, group.quantity + ref.pendingUnpacked - ref.totalQty) : 0
    if (shortage && !shortageCodes.has(ref.snKey)) shortageCodes.set(ref.snKey, item.productSn)
    return { ...item, shortage, snDemand: group?.quantity ?? 0, snOrders: group?.orders ?? 0 }
  })
  return { rows, shortageRows: [...shortageCodes.values()] }
}
