import { and, eq } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { temuShipOrders, type temuStores } from "@/db/schema/temu"
import { callTemuApi } from "@/lib/temu-api/client"
import { getTemuCallContext, upsertShipOrderRows } from "@/server/services/temu-sync"
import { OpenApiError } from "./access"

export type LogisticsStore = typeof temuStores.$inferSelect
type Raw = Record<string, unknown>
const pageSchema = z.object({ total: z.coerce.number().int().nonnegative(), list: z.array(z.record(z.string(), z.unknown())) })
const serial = z.string().trim().min(1).max(64)
const requiredNumber = z.coerce.number().int().positive()
const shipment = z.object({
  deliveryOrderSn: serial, expressBatchSn: serial, expressDeliverySn: serial,
  expressCompanyId: requiredNumber, expressCompany: z.string().trim().min(1).max(120),
  expectPickUpGoodsTime: requiredNumber.nullish(), status: requiredNumber,
})
const readyShipment = shipment.extend({
  status: z.literal(1), deliveryMethod: z.literal(2), pickupMethod: z.literal(0).nullish(),
  deliveryAddressId: requiredNumber, subWarehouseId: requiredNumber, deliverPackageNum: requiredNumber,
  receiveAddressInfo: z.record(z.string(), z.unknown()).nullish(),
  predictTotalPackageWeight: z.coerce.number().nullish(),
})
export function changed(message = "物流方案已变化，请重新预览并确认"): never {
  throw new OpenApiError(409, "logistics_changed", message)
}
function incomplete(): never {
  throw new OpenApiError(409, "batch_incomplete", "无法核对完整发货批次，请先同步本店发货单后重试")
}

export function bjTime(ms: number) {
  return new Date(ms + 8 * 3600000).toISOString().replace(/(?:\.000)?Z$/, "+08:00")
}

// Never use just the workbench's visible page. A changing total or repeated row
// during pagination invalidates the whole selection.
async function officialRows(store: LogisticsStore, filter: { expressDeliverySnList: string[] } | { deliveryOrderSnList: string[] }) {
  const ctx = await getTemuCallContext(store)
  if ("error" in ctx) throw new OpenApiError(409, "store_unavailable", "请检查本店 TEMU 凭证")
  const rows = new Map<string, Raw>()
  let total: number | undefined
  for (let pageNo = 1; pageNo <= 200; pageNo++) {
    const response = await callTemuApi("bg.shiporderv2.get", { ...filter, pageNo, pageSize: 50 }, ctx)
      .catch(() => { throw new OpenApiError(502, "shipment_lookup_failed", "暂时无法核实 TEMU 发货单") })
    const page = pageSchema.safeParse(response.result)
    if (!page.success || (total !== undefined && total !== page.data.total)) incomplete()
    total = page.data.total
    for (const item of page.data.list) {
      const sn = serial.safeParse(item.deliveryOrderSn)
      if (!sn.success || rows.has(sn.data)) incomplete()
      if ("expressDeliverySnList" in filter ? item.expressDeliverySn !== filter.expressDeliverySnList[0]
        : !filter.deliveryOrderSnList.includes(sn.data)) incomplete()
      rows.set(sn.data, item)
    }
    if (rows.size === total) return [...rows.values()]
    if (!page.data.list.length || rows.size > total) incomplete()
  }
  incomplete()
}

export async function currentBatch(store: LogisticsStore, waybill: string, selected?: string) {
  const rows = await officialRows(store, { expressDeliverySnList: [waybill] })
  if (!rows.length) throw new OpenApiError(404, "not_found", "该店铺没有此物流单号，请核对最新运单")
  const batches = new Set(rows.map(row => {
    const key = serial.safeParse(row.expressBatchSn)
    if (!key.success) incomplete()
    return key.data
  }))
  if (!selected && batches.size > 1) return { candidates: [...batches].sort() }
  const batch = selected ?? [...batches][0]!
  if (!batches.has(batch)) changed("此运单不再属于指定批次，请按物流单号重新查询")
  const local = await db.select({ sn: temuShipOrders.deliveryOrderSn, address: temuShipOrders.receiveAddressInfo,
    addressId: temuShipOrders.deliveryAddressId, warehouseId: temuShipOrders.subWarehouseId, raw: temuShipOrders.raw })
    .from(temuShipOrders).where(and(eq(temuShipOrders.storeId, store.id), eq(temuShipOrders.expressBatchSn, batch)))
  const known = new Map(local.map(r => [r.sn, r]))
  const orders = rows.filter(row => row.expressBatchSn === batch).map(raw => {
    const parsed = readyShipment.safeParse(raw)
    if (!parsed.success) throw new OpenApiError(409, "shipment_not_eligible", "仅支持整批待仓库收货的平台推荐上门揽收单，请核对包裹、仓库及配送方式")
    const row = parsed.data
    const saved = known.get(row.deliveryOrderSn)
    if (!saved || saved.addressId !== row.deliveryAddressId || saved.warehouseId !== row.subWarehouseId) incomplete()
    // Some shiporderv2 responses omit pickupMethod. Require evidence of collection in that case.
    const method = row.pickupMethod ?? saved.raw?.pickupMethod
    if (method == null ? !row.expectPickUpGoodsTime : method !== 0 && method !== "0") {
      changed("无法确认整批均为上门揽收，请到发货工作台核对配送方式")
    }
    return { ...row, address: row.receiveAddressInfo ?? saved.address }
  }).sort((a, b) => a.deliveryOrderSn.localeCompare(b.deliveryOrderSn))
  const first = orders[0]
  if (!first || !first.address || known.size !== orders.length) incomplete()
  if (orders.some(row => row.deliveryAddressId !== first.deliveryAddressId || row.subWarehouseId !== first.subWarehouseId ||
    row.expressCompanyId !== first.expressCompanyId || row.expectPickUpGoodsTime !== first.expectPickUpGoodsTime)) incomplete()
  return { orders, first, address: first.address }
}

// A changed waybill or batch number is normal. Follow the original shipment
// numbers, in groups of at most 20 as required by shiporderv2.
export async function observeLogistics(store: LogisticsStore, sns: string[]) {
  const capturedAt = new Date()
  const rows: Raw[] = []
  for (let i = 0; i < sns.length; i += 20) {
    rows.push(...await officialRows(store, { deliveryOrderSnList: sns.slice(i, i + 20) }))
  }
  if (!sns.length || rows.length !== sns.length) incomplete()
  const snapshots = rows.map(raw => {
    const row = shipment.parse(raw)
    return { deliveryOrderSn: row.deliveryOrderSn, expressBatchSn: row.expressBatchSn,
      expressDeliverySn: row.expressDeliverySn, expressCompanyId: row.expressCompanyId, expressCompany: row.expressCompany,
      pickupAt: row.expectPickUpGoodsTime ? bjTime(row.expectPickUpGoodsTime) : null, capturedAt: bjTime(capturedAt.getTime()) }
  })
  await upsertShipOrderRows(store.id, capturedAt, rows)
  return snapshots
}
