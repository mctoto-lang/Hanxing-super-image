import { and, asc, count, desc, eq, gte, inArray, lt, sql, type SQLWrapper } from "drizzle-orm"
import type { z } from "zod"
import { db } from "@/db/client"
import { openOperations } from "@/db/schema/open-platform"
import { temuShipOrders as ship, temuProducts } from "@/db/schema/temu"
import { bjDayRangeToMs, toBjDay } from "@/lib/temu-bj-day"
import { SHIP_ORDER_STATUS } from "@/lib/temu-api/workbench-labels"
import { mcpListShipments, temuActions } from "@/lib/open-platform/temu-catalog"
import { changeLogistics, logisticsHistory, logisticsTools } from "@/lib/open-platform/shipment-logistics"
import { OpenApiError, type OpenRequest } from "./access"

function matchesWaybillSuffix(column: SQLWrapper, suffix: string) {
  return sql`upper(right(btrim(${column}), ${suffix.length})) = ${suffix.toUpperCase()}`
}

export async function readLogisticsHistory(context: OpenRequest, raw: unknown) {
  const q = logisticsTools[logisticsHistory].input.parse(raw)
  const { storeId, page = 1, expressDeliverySnSuffix: suffix } = q
  if (!context.actor.stores.some(store => store.id === storeId && store.actions.includes(logisticsHistory))) {
    throw new OpenApiError(403, "store_permission_denied", "当前连接缺少该店铺的物流改约历史查询授权")
  }
  context.storeId = storeId
  context.target = q.deliveryOrderSn ?? q.expressDeliverySn ?? "运单尾号 " + suffix
  const match = suffix
    ? sql`${matchesWaybillSuffix(sql`previous_waybill`, suffix)} or ${matchesWaybillSuffix(sql`current_waybill`, suffix)}`
    : sql`previous_waybill = ${q.expressDeliverySn} or current_waybill = ${q.expressDeliverySn}`

  // Look up the original shipments first. A -> B -> C must be traceable from A
  // or C, even if the carrier returns the batch in a different order each time.
  // Only verified snapshots can supply the post-change values.
  const records = await db.execute<{ createdAt: string }>(sql`
    with batches as materialized (
      select id, created_at, state, receipt->'deliveryOrderSns' as orders,
        receipt->>'previousWaybill' as previous_waybill, receipt->>'previousBatchSn' as previous_batch,
        receipt->>'previousCompany' as previous_company, receipt->>'previousPickupAt' as previous_time,
        receipt#>>'{selected,expressCompanyName}' as requested_company, receipt#>>'{selected,pickupAt}' as requested_time,
        case when state = 'succeeded' and jsonb_typeof(receipt->'logisticsSnapshots') = 'array' then (
          select jsonb_object_agg(s->>'deliveryOrderSn', s)
          from jsonb_array_elements(receipt->'logisticsSnapshots') s where s->>'deliveryOrderSn' is not null
        ) end as verified
      from ${openOperations}
      where enterprise_id = ${context.actor.enterpriseId} and store_id = ${storeId} and action = ${changeLogistics}
        and jsonb_typeof(receipt->'deliveryOrderSns') = 'array'
        ${q.deliveryOrderSn ? sql`and (receipt->'deliveryOrderSns') ? ${q.deliveryOrderSn}` : sql.empty()}
    ), events as (
      select id, created_at, state, sn, previous_waybill, previous_batch, previous_company, previous_time,
        requested_company, requested_time, verified->sn as observed, verified->sn->>'expressDeliverySn' as current_waybill
      from batches cross join lateral jsonb_array_elements_text(orders) as members(sn)
    )
    select id as "recordId", created_at as "createdAt", state, sn as "deliveryOrderSn",
      previous_waybill as "previousWaybill", previous_batch as "previousBatchSn",
      previous_company as "previousCompany", previous_time as "previousPickupAt",
      requested_company as "requestedCompany", requested_time as "requestedPickupAt",
      current_waybill as "currentWaybill", observed->>'expressBatchSn' as "currentBatchSn",
      observed->>'expressCompany' as "currentCompany", observed->>'pickupAt' as "currentPickupAt",
      observed->>'capturedAt' as "capturedAt"
    from events
    where ${q.deliveryOrderSn ? sql`sn = ${q.deliveryOrderSn}` : sql`sn in (select sn from events where ${match})`}
    order by created_at desc, id desc, sn
    limit 21 offset ${(page - 1) * 20}
  `)
  return { storeId, nextPage: records.length > 20 ? page + 1 : null,
    items: records.slice(0, 20).map(row => ({ ...row, createdAt: new Date(row.createdAt).toISOString() })) }
}

export async function readShipments(context: OpenRequest, raw: unknown) {
  const action = "temu_list_shipments"
  const mcp = context.transport === "mcp"
  const q: z.infer<typeof mcpListShipments.input> = (mcp ? mcpListShipments : temuActions[action]).input.parse(raw)
  const storeIds = [...new Set(q.storeIds ?? [q.storeId!])]
  const permitted = new Set(context.actor.stores.filter(s => s.actions.includes(action)).map(s => s.id))
  if (storeIds.some(id => !permitted.has(id))) throw new OpenApiError(403, "store_permission_denied", "当前连接缺少所选店铺的发货单查询授权")
  const storeId = storeIds.length === 1 ? storeIds[0]! : null
  context.storeId = storeId ?? undefined
  context.target = storeId ?? "所选店铺 × " + storeIds.length
  if (q.expressDeliverySnSuffix) context.target = "运单尾号 " + q.expressDeliverySnSuffix + " · " + storeIds.length + " 店"
  const page = q.page ?? 1
  const businessDate = q.view ? q.date ?? toBjDay(new Date()) : null
  const range = businessDate ? bjDayRangeToMs(businessDate, businessDate)! : null
  const axis = q.view === "pickup" ? sql`${ship.expectPickUpGoodsTime}` : sql`coalesce(${ship.expectPickUpGoodsTime}, ${ship.deliverTime})`
  // 同号镜像以最近一次核对为准。内容未变时采集时间可能早于实际核对时间。
  const observed = sql`coalesce(${ship.syncedAt}, ${ship.capturedAt})`
  const mirrorObserved = sql`coalesce(mirror.synced_at, mirror.captured_at)`
  const filter = and(inArray(ship.storeId, storeIds), q.deliveryOrderSn ? eq(ship.deliveryOrderSn, q.deliveryOrderSn) : undefined,
    q.subPurchaseOrderSn ? eq(ship.subPurchaseOrderSn, q.subPurchaseOrderSn) : undefined, q.expressDeliverySn ? eq(ship.expressDeliverySn, q.expressDeliverySn) : undefined,
    q.expressDeliverySnSuffix ? matchesWaybillSuffix(ship.expressDeliverySn, q.expressDeliverySnSuffix) : undefined,
    q.view === "shipping" ? sql`${ship.status} not in (0,5)` : undefined,
    range ? gte(axis, new Date(range.start).toISOString()) : undefined, range ? lt(axis, new Date(range.end).toISOString()) : undefined,
    storeIds.length > 1 ? sql`not exists (select 1 from temu_ship_order mirror where mirror.delivery_order_sn = ${ship.deliveryOrderSn}
      and ${inArray(sql`mirror.store_id`, storeIds)} and (${mirrorObserved} > ${observed}
        or (${mirrorObserved} = ${observed} and mirror.store_id < ${ship.storeId})))` : undefined)
  const [rows, [stats]] = await Promise.all([db.select({ storeId: ship.storeId, deliveryOrderSn: ship.deliveryOrderSn,
    subPurchaseOrderSn: ship.subPurchaseOrderSn, expressDeliverySn: ship.expressDeliverySn, expressCompany: ship.expressCompany,
    ...(mcp ? { expressBatchSn: ship.expressBatchSn } : {}),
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
