import type { TemuShipOrderRow } from "@/server/actions/temu-ship"

export type ShipTarget = {
  storeId: string
  deliveryOrderSn: string
  /** 来源唯一、当前操作店有对应快照，或建单回执已明确。不能用多店列表首行猜测。 */
  confirmed?: boolean
}

export type ReservationRow = TemuShipOrderRow & { priorityShip: boolean; isDemo: boolean; labelRequested: boolean }
export type ShipOutcome = ShipTarget & {
  state: "accepted" | "skipped" | "failed" | "uncertain"
  reason: string
}

export type CreatedOrderResult = { sn: string; ok: boolean; msg?: string }
export type ShipFocus = {
  status: "pending" | "shipping"
  targets: ShipTarget[]
  results?: ShipOutcome[]
  creationIssues?: CreatedOrderResult[]
}

export function selectedShipStores(all: string[], single: string | undefined, multi: boolean,
  saved: string | null, pending: boolean) {
  if (multi && saved !== null) {
    const selected = new Set(saved.split(","))
    return all.filter(id => selected.has(id))
  }
  if (multi && pending) return all
  return single ? [single] : []
}

export function reservationTarget(row: TemuShipOrderRow): ShipTarget {
  return {
    deliveryOrderSn: row.deliveryOrderSn,
    storeId: row.reservationStoreId ?? row.storeId,
    confirmed: !!row.reservationStoreId,
  }
}

/** 只使用操作店的整行快照，不能将筛选命中的别店快照换个店铺 ID 后提交。 */
export function packingRowsForStore(rows: TemuShipOrderRow[], store: string) {
  return rows.map(row => row.operatorRow ?? row).filter(row => row.storeId === store)
}

/** 未确定操作店的跳过项仅在明细中保留，不能拿展示店生成回查批次。 */
export function reservationFocus(results: ShipOutcome[]): ShipFocus {
  const confirmed = results.filter(row => row.confirmed)
  const accepted = confirmed.filter(row => row.state === "accepted")
  return accepted.length ? { status: "shipping", targets: accepted, results } :
    { status: "pending", targets: confirmed, results }
}

export function uniqueTargets(rows: readonly ShipTarget[]) {
  const result = new Map<string, ShipTarget>()
  for (const row of rows) {
    const previous = result.get(row.deliveryOrderSn)
    if (!previous) result.set(row.deliveryOrderSn, row)
    else if (previous.storeId !== row.storeId) result.set(row.deliveryOrderSn, { ...previous, confirmed: false })
  }
  return [...result.values()]
}

type Prioritized = Pick<ReservationRow, "priorityShip" | "deliveryOrderCreateTime" | "deliveryOrderSn">
export function compareShipPriority(a: Prioritized, b: Prioritized) {
  const created = (r: Prioritized) => r.deliveryOrderCreateTime ? Date.parse(r.deliveryOrderCreateTime) : Infinity
  return Number(b.priorityShip) - Number(a.priorityShip) ||
    created(a) - created(b) || a.deliveryOrderSn.localeCompare(b.deliveryOrderSn)
}

type GroupRow = Pick<TemuShipOrderRow, "storeId" | "deliveryAddressId" | "subWarehouseId" | "subWarehouseName"> &
  Partial<Pick<TemuShipOrderRow, "receiveAddress">>

type Destination = Pick<GroupRow, "subWarehouseId" | "receiveAddress">
const destinationKey = (row: Destination) => JSON.stringify([row.subWarehouseId, row.receiveAddress])

/** 手动比价共用一个收货地址。锁定标签后须用刷新结果再次检查。 */
export function packingDestinationError(rows: Destination[]) {
  if (rows.some(row => row.subWarehouseId == null || !row.receiveAddress?.detailAddress)) {
    return "缺少收货仓或收货地址，请刷新核对后再装箱"
  }
  return new Set(rows.map(destinationKey)).size > 1 ? "收货仓或收货地址不同，请分批装箱或使用自动预约" : ""
}

/** 快捷勾选和自动预约按同一规则分组，只有提交时才按 50 单切批。 */
export function shipmentRoutes<T extends GroupRow>(rows: T[]) {
  const buckets = new Map<string, T[]>()
  const destinations = new Map<string, number>()
  for (const row of rows) {
    // 同仓更新收货点时分开比价。组标识不包含收件人资料。
    const address = destinationKey(row)
    if (!destinations.has(address)) destinations.set(address, destinations.size)
    const key = [row.storeId, row.deliveryAddressId, row.subWarehouseId, destinations.get(address)].join("/")
    const group = buckets.get(key) ?? []
    group.push(row)
    buckets.set(key, group)
  }
  return [...buckets]
}

export function shipmentGroups<T extends GroupRow>(rows: T[]) {
  return shipmentRoutes(rows).flatMap(([key, orders]) => {
    const first = orders[0]!
    const count = Math.ceil(orders.length / 50)
    return Array.from({ length: count }, (_, i) => ({
      key: key + "/" + i,
      store: first.storeId,
      addressId: first.deliveryAddressId,
      subWarehouseId: first.subWarehouseId,
      name: (first.subWarehouseName || "收货仓 " + first.subWarehouseId) +
        (count > 1 ? " · 第 " + (i + 1) + "/" + count + " 批" : ""),
      rows: orders.slice(i * 50, i * 50 + 50),
    }))
  })
}
