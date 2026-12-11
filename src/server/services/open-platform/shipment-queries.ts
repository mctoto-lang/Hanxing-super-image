import { and, asc, count, desc, eq, gte, inArray, lt, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { temuShipOrders as ship, temuProducts } from "@/db/schema/temu"
import { bjDayRangeToMs, toBjDay } from "@/lib/temu-bj-day"
import { SHIP_ORDER_STATUS } from "@/lib/temu-api/workbench-labels"
import { temuActions } from "@/lib/open-platform/temu-catalog"
import { OpenApiError, type OpenRequest } from "./access"

export async function readShipments(context: OpenRequest, raw: unknown) {
  const action = "temu_list_shipments"
  const q = temuActions[action].input.parse(raw)
  const storeIds = [...new Set(q.storeIds ?? [q.storeId!])]
  const permitted = new Set(context.actor.stores.filter(s => s.actions.includes(action)).map(s => s.id))
  if (storeIds.some(id => !permitted.has(id))) throw new OpenApiError(403, "store_permission_denied", "当前连接缺少所选店铺的发货单查询授权")
  const storeId = storeIds.length === 1 ? storeIds[0]! : null
  context.storeId = storeId ?? undefined
  context.target = storeId ?? "所选店铺 × " + storeIds.length
  const page = q.page ?? 1
  const businessDate = q.view ? q.date ?? toBjDay(new Date()) : null
  const range = businessDate ? bjDayRangeToMs(businessDate, businessDate)! : null
  const axis = q.view === "pickup" ? sql`${ship.expectPickUpGoodsTime}` : sql`coalesce(${ship.expectPickUpGoodsTime}, ${ship.deliverTime})`
  const filter = and(inArray(ship.storeId, storeIds), q.deliveryOrderSn ? eq(ship.deliveryOrderSn, q.deliveryOrderSn) : undefined,
    q.subPurchaseOrderSn ? eq(ship.subPurchaseOrderSn, q.subPurchaseOrderSn) : undefined, q.expressDeliverySn ? eq(ship.expressDeliverySn, q.expressDeliverySn) : undefined,
    q.view === "shipping" ? sql`${ship.status} not in (0,5)` : undefined,
    range ? gte(axis, new Date(range.start).toISOString()) : undefined, range ? lt(axis, new Date(range.end).toISOString()) : undefined,
    storeIds.length > 1 ? sql`not exists (select 1 from temu_ship_order mirror where mirror.delivery_order_sn = ${ship.deliveryOrderSn}
      and ${inArray(sql`mirror.store_id`, storeIds)} and (mirror.captured_at > ${ship.capturedAt}
        or (mirror.captured_at = ${ship.capturedAt} and mirror.store_id < ${ship.storeId})))` : undefined)
  const [rows, [stats]] = await Promise.all([db.select({ storeId: ship.storeId, deliveryOrderSn: ship.deliveryOrderSn,
    subPurchaseOrderSn: ship.subPurchaseOrderSn, expressDeliverySn: ship.expressDeliverySn, expressCompany: ship.expressCompany,
    productSkcId: ship.productSkcId, status: ship.status, productName: temuProducts.productName, deliveryAddressId: ship.deliveryAddressId,
    packageCount: ship.deliverPackageNum, capturedAt: ship.capturedAt, expectPickUpGoodsTime: ship.expectPickUpGoodsTime, deliverTime: ship.deliverTime })
    .from(ship).leftJoin(temuProducts, and(eq(temuProducts.storeId, ship.storeId), sql`${temuProducts.productSkcId} = ${ship.productSkcId}::text`))
    .where(filter).orderBy(q.view === "pickup" ? asc(axis) : q.view ? desc(axis) : sql`coalesce(${ship.deliverTime}, ${ship.deliveryOrderCreateTime}) desc nulls last`,
      desc(ship.deliveryOrderSn)).limit(20).offset((page - 1) * 20),
    db.select({ total: count(), totalPackages: sql<number>`case when count(*) = 0 then 0 else sum(${ship.deliverPackageNum}) end`.mapWith(Number),
      totalUnits: sql<number>`case when count(*) = 0 then 0 else sum(${ship.deliverSkcNum}) end`.mapWith(Number) }).from(ship).where(filter)])
  return { storeId, storeIds, businessDate, ...stats, nextPage: page * 20 < stats!.total ? page + 1 : null,
    items: rows.map(row => { const at = row.expectPickUpGoodsTime ?? row.deliverTime
      return { ...row, productSkcId: row.productSkcId == null ? null : String(row.productSkcId), statusLabel: SHIP_ORDER_STATUS[row.status] ?? null,
        expectPickUpGoodsTime: row.expectPickUpGoodsTime?.toISOString() ?? null, deliverTime: row.deliverTime?.toISOString() ?? null,
        dateBasis: row.expectPickUpGoodsTime ? "pickup" : row.deliverTime ? "packing" : null,
        businessDate: at ? toBjDay(at) : null, capturedAt: row.capturedAt.toISOString() }
    }) }
}
