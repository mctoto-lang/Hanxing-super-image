import type { TemuShipOrderRow } from "@/server/actions/temu-ship"

export type ShipTarget = {
  storeId: string
  deliveryOrderSn: string
  /** 创建回执或前次核对已确定操作店。多店列表展示的首店不能当成此依据。 */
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
export function shipmentGroups<T extends GroupRow>(rows: T[]) {
  const buckets = new Map<string, T[]>()
  const destinations = new Map<string, number>()
  for (const row of rows) {
    // 同仓更新收货点时分开比价。组标识不包含收件人资料。
    const address = JSON.stringify(row.receiveAddress ?? null)
    if (!destinations.has(address)) destinations.set(address, destinations.size)
    const key = [row.storeId, row.deliveryAddressId, row.subWarehouseId, destinations.get(address)].join("/")
    const group = buckets.get(key) ?? []
    group.push(row)
    buckets.set(key, group)
  }
  return [...buckets].flatMap(([key, orders]) => {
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
