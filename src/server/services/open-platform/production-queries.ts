import { and, count, desc, eq, ilike, inArray, or } from "drizzle-orm"
import { db } from "@/db/client"
import { inventoryProductionOrders as orders, inventoryProducts as products, inventoryFactories as factories,
  inventoryMovements as mv, inventoryDirectShips as ships, inventoryWarehouses as warehouses } from "@/db/schema/inventory"
import { PRODUCTION_STATUS_LABELS } from "@/components/inventory/labels"
import { courierNames, type OrderLogistics } from "@/lib/logistics"
import { openActions } from "@/lib/open-platform/catalog"
import { readOrderLogistics, refreshOrderWaybill } from "@/server/services/production-logistics"
import { OpenApiError, type OpenRequest } from "./access"
import { openImageUrls } from "./image-urls"
import { containsText, readLedger } from "./inventory-reads"

type Action = "inventory_list_production_orders" | "inventory_get_production_order" | "inventory_refresh_production_logistics"

function records(enterpriseId: string) {
  return db.select({ order: orders, product: products, factory: factories }).from(orders)
    .innerJoin(products, and(eq(products.id, orders.productId), eq(products.enterpriseId, enterpriseId)))
    .innerJoin(factories, and(eq(factories.id, orders.factoryId), eq(factories.enterpriseId, enterpriseId)))
}

async function presentOrder(row: Awaited<ReturnType<typeof records>>[number], image: (url: string | null) => Promise<string | null>) {
  const { order: o, product, factory } = row
  return { orderId: o.id, productId: product.id, factoryId: factory.id, productCode: product.productCode, productName: product.name,
    imageUrl: await image(product.imageUrl), factoryCode: factory.code, factoryName: factory.name, quantity: o.quantity,
    status: o.status, statusLabel: PRODUCTION_STATUS_LABELS[o.status], directQty: o.directQty, shippedQty: o.shippedQty,
    remainQty: o.quantity - o.directQty - o.shippedQty, productionDate: o.productionDate, expectedDate: o.expectedDate,
    factoryShipDate: o.factoryShipDate, factoryBoxQty: o.factoryBoxQty, packaged: o.packaged, note: o.note,
    aux: { barcode: o.auxBarcode, manual: o.auxManual, bubble: o.auxBubble, warn: o.auxWarn },
    createdAt: o.createdAt.toISOString(), updatedAt: o.updatedAt.toISOString() }
}

function logisticsView(data: OrderLogistics) {
  const bill = data.waybill
  return { enabled: data.enabled, waybill: bill && { carrier: bill.carrier, carrierName: courierNames[bill.carrier] ?? bill.carrier,
    version: bill.version, trackingNo: bill.trackingNo, checkedAt: bill.checkedAt, lastError: bill.lastError, trace: bill.trace } }
}

export async function productionQuery(context: OpenRequest, action: Action, raw: unknown) {
  const { enterpriseId } = context.actor
  const image = openImageUrls(enterpriseId, "inventory")
  const tenant = eq(orders.enterpriseId, enterpriseId)
  if (action === "inventory_list_production_orders") {
    const q = openActions[action].input.parse(raw), page = q.page ?? 1, limit = q.limit ?? 50
    const pattern = q.search && containsText(q.search)
    const conditions = and(tenant, q.group === "all" ? undefined : inArray(orders.status,
      q.group === "archived" ? ["received","finished"] : ["materials_pending","producing","factory_shipped"]),
      q.factoryId ? eq(orders.factoryId, q.factoryId) : undefined, q.productCode ? eq(products.productCode, q.productCode) : undefined,
      pattern ? or(ilike(products.productCode, pattern), ilike(products.name, pattern)) : undefined)
    const [rows, [counts]] = await Promise.all([records(enterpriseId).where(conditions)
      .orderBy(desc(orders.productionDate), desc(orders.createdAt), desc(orders.id)).limit(limit).offset((page - 1) * limit),
      db.select({ total: count() }).from(records(enterpriseId).where(conditions).as("matching_orders"))])
    const total = counts!.total
    return { total, nextPage: page * limit < total ? page + 1 : null, items: await Promise.all(rows.map(r => presentOrder(r, image))) }
  }
  const q = openActions[action].input.parse(raw)
  context.target = q.orderId
  const [row] = await records(enterpriseId).where(and(tenant, eq(orders.id, q.orderId))).limit(1)
  if (!row) throw new OpenApiError(404, "not_found", "本企业未找到该生产单")
  const current = await readOrderLogistics(enterpriseId, q.orderId)
  if (action === "inventory_refresh_production_logistics") {
    const input = openActions[action].input.parse(raw)
    const version = input.version ?? current.waybill?.version
    const result = current.enabled && version
      ? await refreshOrderWaybill(enterpriseId, q.orderId, version, input.phone)
      : { ok: false as const, error: current.enabled ? "生产单尚未登记成品运单" : "企业尚未启用物流查询" }
    return { orderId: q.orderId, refreshed: result.ok, reason: result.ok ? null : result.error,
      phoneRequired: !result.ok && "phoneRequired" in result && result.phoneRequired === true,
      logistics: logisticsView(await readOrderLogistics(enterpriseId, q.orderId)) }
  }
  const shipFilter = and(eq(ships.enterpriseId, enterpriseId), eq(ships.orderId, q.orderId))
  const [direct, order] = await Promise.all([db.select({ ship: ships, warehouseName: warehouses.name }).from(ships)
    .leftJoin(warehouses, and(eq(warehouses.id, ships.warehouseId), eq(warehouses.enterpriseId, enterpriseId)))
    .where(shipFilter).orderBy(desc(ships.createdAt), desc(ships.id)), presentOrder(row, image)])
  const shipIds = direct.map(r => r.ship.id)
  const movements = await readLedger(enterpriseId, or(and(eq(mv.refType, "production_order"), eq(mv.refId, q.orderId)),
    shipIds.length ? and(eq(mv.refType, "direct_ship"), inArray(mv.refId, shipIds)) : undefined))
  return openActions.inventory_get_production_order.output.parse({ order, logistics: logisticsView(current), movements,
    product: { ...row.product, imageUrl: order.imageUrl, enterpriseBarcode: row.product.productCode,
      createdAt: row.product.createdAt.toISOString(), updatedAt: row.product.updatedAt.toISOString() },
    factory: { ...row.factory, createdAt: row.factory.createdAt.toISOString(), updatedAt: row.factory.updatedAt.toISOString() },
    directShips: direct.map(({ ship, warehouseName }) => ({ ...ship, warehouseName, createdAt: ship.createdAt.toISOString() })) })
}
