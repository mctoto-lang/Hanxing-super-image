import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { temuProducts, temuSalesOverviews } from "@/db/schema/temu"
import { mcpTemuTools } from "@/lib/open-platform/mcp-business"
import { getMallAddressesAction, getReceiveAddressesAction, getShipStagingAction } from "@/server/actions/temu-ship"
import { refineShipPackageSum } from "@/server/schemas/temu"
import { OpenApiError } from "./access"

const unavailable = () => new OpenApiError(502, "temu_read_failed", "未能核实本店单据，请检查店铺状态、单号与接口权限")

// The workbench takes 200 candidates before sorting. Page the whole eligible pool here.
async function stockable(raw: unknown) {
  const { storeId, search, onlyCanPurchase, page = 1, limit = 50 } = mcpTemuTools.temu_list_stockable_products.input.parse(raw)
  const sales = db.selectDistinctOn([temuSalesOverviews.skcId], {
    skcId: temuSalesOverviews.skcId, capturedAt: temuSalesOverviews.capturedAt, detail: temuSalesOverviews.priceDetail,
  }).from(temuSalesOverviews).where(eq(temuSalesOverviews.storeId, storeId))
    .orderBy(temuSalesOverviews.skcId, desc(temuSalesOverviews.capturedAt), desc(temuSalesOverviews.id)).as("latest")
  const p = temuProducts
  const like = "%" + search + "%"
  const rows = await db.select({ productSkcId: p.productSkcId, productName: p.productName, productCode: p.productSn,
    capturedAt: sales.capturedAt, detail: sales.detail }).from(p)
    .leftJoin(sales, eq(sales.skcId, p.productSkcId))
    .where(and(eq(p.storeId, storeId), inArray(p.skcStatus, [1, 11]),
      sql`${p.removeStatus} is distinct from 1`,
      search ? or(ilike(p.productName, like), ilike(p.productSn, like), ilike(p.productSkcId, like)) : undefined,
      onlyCanPurchase ? sql`${sales.detail} @> '[{"canPurchase":true}]'::jsonb` : undefined))
    .orderBy(asc(p.productSkcId), asc(p.id)).offset((page - 1) * limit).limit(limit + 1)
  return { storeId, nextPage: rows.length > limit ? page + 1 : null, items: rows.slice(0, limit).map(({ capturedAt, detail, ...item }) => ({
    ...item, capturedAt: capturedAt?.toISOString() ?? null,
    skus: Array.isArray(detail) ? detail.flatMap(row => {
      if (!row || typeof row !== "object" || !row.productSkuId) return []
      return [{ skuId: String(row.productSkuId), className: typeof row.className === "string" ? row.className : null,
        canPurchase: typeof row.canPurchase === "boolean" ? row.canPurchase : null }]
    }) : [],
  })) }
}

export async function readFulfillmentCheck(action: keyof typeof mcpTemuTools, raw: unknown) {
  if (action === "temu_list_stockable_products") return stockable(raw)
  if (action === "temu_list_ship_staging") {
    const { storeId, subPurchaseOrderSn, productCode, page = 1, limit = 50 } = mcpTemuTools[action].input.parse(raw)
    const result = await getShipStagingAction({ store: storeId, subPurchaseOrderSn, skcExtCode: productCode, fresh: true })
    if (!result.ok) throw unavailable()
    const rows = result.rows.filter(r => (!subPurchaseOrderSn || r.subPurchaseOrderSn === subPurchaseOrderSn)
      && (!productCode || r.skcExtCode === productCode))
    return { storeId, queriedAt: new Date().toISOString(), complete: result.complete,
      items: rows.slice((page - 1) * limit, page * limit), nextPage: page * limit < rows.length ? page + 1 : null }
  }
  if (action === "temu_list_receiving_warehouses") {
    const { storeId, subPurchaseOrderSn } = mcpTemuTools[action].input.parse(raw)
    const result = await getReceiveAddressesAction({ store: storeId, subPurchaseOrderSns: [subPurchaseOrderSn] })
    if (!result.ok) throw unavailable()
    return { storeId, subPurchaseOrderSn, queriedAt: new Date().toISOString(),
      items: result.groups.filter(g => g.subPurchaseOrderSns.includes(subPurchaseOrderSn))
        .map(g => ({ subWarehouseId: g.subWarehouseId, name: g.subWarehouseName ?? null })) }
  }

  const { storeId, order, deliveryAddressId, subWarehouseId } = mcpTemuTools[action].input.parse(raw)
  const issues: { field: string; message: string }[] = []
  let unknown = false
  function issue(field: string, message: string, uncertain = false) {
    issues.push({ field, message })
    if (uncertain) unknown = true
  }
  const packError = refineShipPackageSum(order)
  if (packError) issue("order.packageInfos", packError)
  const sn = order.subPurchaseOrderSn
  const [staging, warehouses, addresses] = await Promise.all([
    getShipStagingAction({ store: storeId, subPurchaseOrderSn: sn, fresh: true }),
    getReceiveAddressesAction({ store: storeId, subPurchaseOrderSns: [sn] }),
    getMallAddressesAction(storeId),
  ])
  const row = staging.ok && staging.rows.find(r => r.subPurchaseOrderSn === sn)
  if (!staging.ok || !staging.complete) issue("order.subPurchaseOrderSn", "发货台数据不可用或不完整", true)
  else if (!row) issue("order.subPurchaseOrderSn", "本店发货台未找到该子单")
  else {
    const seen = new Set<number>()
    order.deliverOrderDetailInfos.forEach(({ productSkuId, deliverSkuNum }, i) => {
      const field = "order.deliverOrderDetailInfos." + i
      const sku = row.skus.find(s => s.productSkuId === productSkuId)
      if (seen.has(productSkuId)) issue(field, "同一 SKU 请合并件数")
      else if (!sku) issue(field, "该 SKU 不属于本子单")
      else if (sku.skuDeliveryQuantityMaxLimit === null) issue(field, "未取得可发上限", true)
      else if (deliverSkuNum > sku.skuDeliveryQuantityMaxLimit) issue(field, "件数超过该 SKU 可发上限")
      seen.add(productSkuId)
    })
  }
  if (!warehouses.ok) issue("subWarehouseId", "收货仓暂时无法核实", true)
  else {
    const matches = warehouses.groups.filter(g => g.subPurchaseOrderSns.includes(sn)
      && (subWarehouseId === undefined || g.subWarehouseId === subWarehouseId))
    if (matches.length !== 1) issue("subWarehouseId", matches.length ? "请明确选择收货仓" : "未匹配到收货仓")
  }
  if (!addresses.ok) issue("deliveryAddressId", "发货地址暂时无法核实", true)
  else if (deliveryAddressId ? !addresses.rows.some(a => a.id === deliveryAddressId)
    : !addresses.rows.some(a => a.isDefault) && addresses.rows.length !== 1) issue("deliveryAddressId", "请指定本店有效发货地址")
  return { storeId, queriedAt: new Date().toISOString(), status: unknown ? "unknown" : issues.length ? "blocked" : "passed", issues }
}
