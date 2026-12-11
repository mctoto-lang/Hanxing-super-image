import { and, asc, count, desc, eq, gt, gte, ilike, inArray, lt, or, sql, type SQL } from "drizzle-orm"
import { db } from "@/db/client"
import { inventoryMovements as mv, inventoryProducts as products, inventoryStocks, inventoryWarehouses as wh } from "@/db/schema/inventory"
import { STOCK_STATUS_LABELS } from "@/components/inventory/labels"
import { inventoryStockRow } from "@/lib/open-platform/inventory-catalog"
import { openActions } from "@/lib/open-platform/catalog"
import { BJ_DAY_MS, bjDayRangeToMs, lastDaysRange, toBjDay } from "@/lib/temu-bj-day"
import { getMainWarehouse, type InventoryStatusConfig } from "@/server/services/inventory-core"
import { inventoryOverviewRows, type InventoryOverviewRow } from "@/server/services/inventory-overview"
import { readInventoryAnalysis } from "@/server/services/inventory-analysis"
import { openImageUrls } from "./image-urls"
import { OpenApiError, type OpenRequest } from "./access"
import { productBarcodes } from "./product-barcodes"

export function containsText(value: string) {
  return "%" + value.replace(/[\\%_]/g, "\\$&") + "%"
}

export async function readLedger(enterpriseId: string, filter: SQL | undefined, limit?: number, offset = 0) {
  const query = db.select({ id: mv.id, warehouseId: wh.id, warehouseName: wh.name, productCode: products.productCode, type: mv.type,
    before: mv.qtyBefore, change: mv.qtyChange, after: mv.qtyAfter, boxQty: mv.boxQty, refType: mv.refType, refId: mv.refId,
    reason: mv.reason, createdAt: mv.createdAt }).from(mv)
    .innerJoin(products, and(eq(products.id, mv.productId), eq(products.enterpriseId, enterpriseId)))
    .innerJoin(wh, and(eq(wh.id, mv.warehouseId), eq(wh.enterpriseId, enterpriseId)))
    .where(and(eq(mv.enterpriseId, enterpriseId), filter)).orderBy(desc(mv.createdAt), desc(mv.id)).offset(offset)
  const rows = await (limit === undefined ? query : query.limit(limit))
  return rows.map(row => ({ ...row, createdAt: row.createdAt.toISOString() }))
}

function stockReason(row: InventoryOverviewRow, config: InventoryStatusConfig) {
  switch (row.status) {
    case "restock": return `可售 ${row.availableDays} 天，低于补货阈值 ${config.thresholdDays} 天`
    case "stagnant": return `近 ${config.stagnantDays} 天销量 ${row.stagnantWindowQty} 件，未超过 ${config.stagnantMaxQty} 件`
    case "out_of_stock": return `持续生产，自有仓库存 ${row.totalQty} 件`
    case "discontinued": return `已停止生产，自有仓库存 ${row.totalQty} 件`
    case "clearance": return `已停止生产，自有仓尚余 ${row.totalQty} 件`
    case "normal": return row.availableDays === null ? "有库存，暂无有效日销，可售天数未知" : `可售 ${row.availableDays} 天，补货阈值 ${config.thresholdDays} 天`
  }
}

export async function readOpenStock(context: OpenRequest, action: "inventory_get_stock" | "inventory_list_stock", raw: unknown) {
  const { enterpriseId } = context.actor
  const warehouse = await getMainWarehouse(enterpriseId)
  if (!warehouse) throw new OpenApiError(409, "warehouse_unavailable", "本企业主仓尚未初始化")
  const detail = action === "inventory_get_stock" ? openActions.inventory_get_stock.input.parse(raw) : null
  const list = detail ? null : openActions.inventory_list_stock.input.parse(raw)
  const limit = list?.limit ?? 50
  const pattern = list?.search && containsText(list.search)
  const found = await db.select().from(products).where(and(eq(products.enterpriseId, enterpriseId),
    detail ? eq(products.productCode, detail.productCode) : undefined,
    list?.cursor ? gt(products.productCode, list.cursor) : undefined,
    pattern ? or(ilike(products.productCode, pattern), ilike(products.name, pattern)) : undefined,
    list?.image ? sql`nullif(btrim(${products.imageUrl}), '') is not null` : undefined))
    .orderBy(asc(products.productCode)).limit(detail ? 1 : limit + 1)
  if (detail && !found.length) throw new OpenApiError(404, "not_found", "本企业未找到该货号")
  const batch = found.slice(0, limit)
  const overview = await inventoryOverviewRows(enterpriseId, batch, warehouse.id)
  const url = openImageUrls(enterpriseId, "inventory")
  const items = await Promise.all(overview.rows.map(async row => inventoryStockRow.parse({
    ...row, imageUrl: await url(row.imageUrl), quantity: row.mainQty, enterpriseBarcode: row.productCode,
    statusLabel: STOCK_STATUS_LABELS[row.status], statusReason: stockReason(row, overview),
    availableDaysReason: row.availableDays === null ? "暂无有效加权日销，无法计算可售天数" : null,
  })))
  if (detail) {
    context.target = detail.productCode
    const [recentMovements, temuBarcodes] = await Promise.all([readLedger(enterpriseId, eq(mv.productId, found[0]!.id), 20),
      productBarcodes(context.actor, detail.productCode, detail.storeIds ?? [])])
    return { warehouse, item: items[0]!, recentMovements, temuBarcodes }
  }
  context.target = warehouse.id
  return { warehouse, items: list?.image ? items.filter(row => row.imageUrl !== null) : items,
    nextCursor: found.length > limit ? batch.at(-1)!.productCode : null }
}

export async function openMovements(context: OpenRequest, raw: unknown) {
  const q = openActions.inventory_list_movements.input.parse(raw)
  const { enterpriseId } = context.actor
  const defaults = lastDaysRange(30)
  const dateFrom = q.dateFrom ?? toBjDay(defaults.from), dateTo = q.dateTo ?? toBjDay(defaults.to)
  const range = bjDayRangeToMs(dateFrom, dateTo)
  if (!range || dateFrom > dateTo) throw new OpenApiError(400, "invalid_parameters", "起始日须在截止日或之前")
  const ids = db.select({ id: products.id }).from(products).where(and(eq(products.enterpriseId, enterpriseId),
    q.productCode ? eq(products.productCode, q.productCode) : undefined))
  const productFilter = q.productCode ? inArray(mv.productId, ids) : undefined
  const filter = and(productFilter, gte(mv.createdAt, new Date(range.start)), lt(mv.createdAt, new Date(range.end)),
    q.refType ? eq(mv.refType, q.refType) : undefined, q.refId ? eq(mv.refId, q.refId) : undefined,
    q.type ? sql`${mv.type}::text = ${q.type}` : undefined)
  const page = q.page ?? 1, limit = q.limit ?? 50
  const [items, [totals], [balance]] = await Promise.all([readLedger(enterpriseId, filter, limit, (page - 1) * limit),
    db.select({ total: count(), inQty: sql<number>`coalesce(sum(greatest(${mv.qtyChange}, 0)), 0)`.mapWith(Number),
      outQty: sql<number>`coalesce(-sum(least(${mv.qtyChange}, 0)), 0)`.mapWith(Number) }).from(mv).where(and(eq(mv.enterpriseId, enterpriseId), filter)),
    db.select({ qty: sql<number>`coalesce(sum(${inventoryStocks.qty}),0)`.mapWith(Number) }).from(inventoryStocks)
      .where(and(eq(inventoryStocks.enterpriseId, enterpriseId), q.productCode ? inArray(inventoryStocks.productId, ids) : undefined))])
  const { total, inQty, outQty } = totals!
  return { dateFrom, dateTo, items, total, inQty, outQty, netChange: inQty - outQty, currentQuantity: balance!.qty,
    asOf: new Date().toISOString(), nextPage: page * limit < total ? page + 1 : null }
}

export async function openAnalysis(enterpriseId: string) {
  const data = await readInventoryAnalysis(enterpriseId, 30)
  const observed = new Set(data.trend.map(row => row.day))
  const range = bjDayRangeToMs(data.dateFrom, data.dateTo)!
  const missingSnapshotDates: string[] = []
  for (let ms = range.start; ms < range.end; ms += BJ_DAY_MS) {
    const day = toBjDay(new Date(ms))
    if (!observed.has(day)) missingSnapshotDates.push(day)
  }
  return { scope: "enterprise", unit: "件", timeZone: "Asia/Shanghai", dateFrom: data.dateFrom, dateTo: data.dateTo, trend: data.trend, flowDaily: data.flowDaily, statusCounts: data.statusCounts,
    distribution: data.treemap.map(({ productCode, name, status, totalQty, temuStock, producingQty }) =>
      ({ productCode, name, status, totalQty, temuStock, producingQty })), missingSnapshotDates }
}
