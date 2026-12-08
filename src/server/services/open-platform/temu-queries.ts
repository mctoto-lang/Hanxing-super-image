import { and, count, desc, eq, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { temuProducts, temuPublishRecords, temuPublishTemplates, temuShipOrders, temuStores } from "@/db/schema/temu"
import { stockReadScope } from "@/lib/open-platform/catalog"
import { temuActions, type TemuQueryAction } from "@/lib/open-platform/temu-catalog"
import { getTemuAdsAction, getTemuOverviewAction, getTemuProductsPageAction } from "@/server/actions/temu"
import { getTemuPurchaseOrdersAction, getTemuQualityInspectionsAction } from "@/server/actions/temu-fulfillment"
import { getTemuReturnPackagesAction } from "@/server/actions/temu-return"
import { getTemuPriceReviewsAction } from "@/server/actions/temu-workbench"
import { getMallAddressesAction } from "@/server/actions/temu-ship"
import { getTemuVideoResultAction } from "@/server/actions/temu-publish"
import { runAuthorizedOverview, runAuthorizedTemuQuery } from "@/server/services/temu-query-scope"
import { OpenApiError, type OpenRequest } from "./access"

type Store = typeof temuStores.$inferSelect

async function readOverview(storeId: string | null, storeIds: string[]) {
  const result = await getTemuOverviewAction(storeId ?? undefined)
  return { storeId, storeIds, dataThrough: result.trend.at(-1)?.date ?? null, productCount: result.productCount, cards: result.cards, trend: result.trend }
}

function readWorkbench<T extends { ok: boolean; error?: string }>(result: T): Exclude<T, { ok: false }> {
  if (result.ok) return result as Exclude<T, { ok: false }>
  if (result.error?.includes("无法确定 supplierId")) throw new OpenApiError(409, "source_not_ready", "此店铺尚无可用的发货来源数据。请先完成发货单同步")
  throw new OpenApiError(502, "temu_query_unavailable", "此店铺暂时无法读取该 TEMU 数据，请在网站工作台核对上游授权与服务状态")
}

async function readSource(action: TemuQueryAction, store: Store, raw: unknown) {
  const storeId = store.id
  switch (action) {
    case "temu_get_overview": {
      return readOverview(storeId, [storeId])
    }
    case "temu_list_products": {
      const { page = 1, search } = temuActions[action].input.parse(raw)
      const result = await getTemuProductsPageAction(storeId, search, undefined, page)
      return { storeId, page, items: result.rows.map(row => {
        const sales = result.salesInfo.latest[row.id]
        return { skcId: row.productSkcId, productCode: row.productSn, name: row.productName, productId: row.productId,
          catalogSeenAt: row.lastSeenAt.toISOString(), salesThrough: sales?.capturedAt ?? null,
          todaySales: sales?.todaySalesVolume ?? null, temuAvailable: sales?.warehouseAvailableStock ?? null,
          shipped: sales?.shippedStock ?? null, warehouseStockQty: row.warehouseStockQty,
          skus: (sales?.skus ?? []).map(sku => ({ skuId: sku.productSkuId == null ? null : String(sku.productSkuId),
            todaySales: sku.todaySaleVolume ?? null, available: sku.inventoryNumInfo?.warehouseInventoryNum ?? null })) }
      }) }
    }
    case "temu_get_ad_report": {
      const q = temuActions[action].input.parse(raw)
      const result = await getTemuAdsAction(storeId, q.days)
      return { storeId, dataThrough: result.dataThrough, days: result.range, cards: result.cards, items: result.rows }
    }
    case "temu_list_price_reviews": {
      const { status } = temuActions[action].input.parse(raw)
      const result = readWorkbench(await getTemuPriceReviewsAction({ store: storeId, status }))
      return { storeId, items: result.rows }
    }
    case "temu_list_purchase_orders": {
      const { status } = temuActions[action].input.parse(raw)
      const result = readWorkbench(await getTemuPurchaseOrdersAction({ store: storeId, status }))
      return { storeId, total: result.total, items: result.rows }
    }
    case "temu_list_inspections": {
      const { page, result: skuQcResult } = temuActions[action].input.parse(raw)
      const result = readWorkbench(await getTemuQualityInspectionsAction({ store: storeId, pageNo: page, skuQcResult }))
      return { storeId, total: result.total, items: result.rows }
    }
    case "temu_list_returns": {
      const { page, status } = temuActions[action].input.parse(raw)
      const result = readWorkbench(await getTemuReturnPackagesAction({ store: storeId, pageNo: page, status }))
      return { storeId, total: result.total, items: result.rows }
    }
    case "temu_list_shipments": {
      const { page = 1, deliveryOrderSn, subPurchaseOrderSn } = temuActions[action].input.parse(raw)
      const where = and(eq(temuShipOrders.storeId, storeId),
        deliveryOrderSn ? eq(temuShipOrders.deliveryOrderSn, deliveryOrderSn) : undefined,
        subPurchaseOrderSn ? eq(temuShipOrders.subPurchaseOrderSn, subPurchaseOrderSn) : undefined)
      const [items, [total]] = await Promise.all([
        db.select({ deliveryOrderSn: temuShipOrders.deliveryOrderSn, subPurchaseOrderSn: temuShipOrders.subPurchaseOrderSn,
          status: temuShipOrders.status, productName: temuProducts.productName, deliveryAddressId: temuShipOrders.deliveryAddressId,
          packageCount: temuShipOrders.deliverPackageNum, capturedAt: temuShipOrders.capturedAt }).from(temuShipOrders)
          .leftJoin(temuProducts, and(eq(temuProducts.storeId, storeId), sql`${temuProducts.productSkcId} = ${temuShipOrders.productSkcId}::text`))
          .where(where).orderBy(sql`coalesce(${temuShipOrders.deliverTime}, ${temuShipOrders.deliveryOrderCreateTime}) desc nulls last`, desc(temuShipOrders.deliveryOrderSn))
          .limit(20).offset((page - 1) * 20),
        db.select({ count: count() }).from(temuShipOrders).where(where),
      ])
      return { storeId, total: total?.count ?? 0, items: items.map(row => ({ ...row, capturedAt: row.capturedAt.toISOString() })) }
    }
    case "temu_list_publish_templates": {
      const { limit = 20 } = temuActions[action].input.parse(raw)
      if (store.mallType === "semi") throw new OpenApiError(409, "unsupported_store", "模板发布适用于全托店")
      const items = await db.select({ id: temuPublishTemplates.id, name: temuPublishTemplates.name,
        leafCategoryId: temuPublishTemplates.leafCategoryId, updatedAt: temuPublishTemplates.updatedAt }).from(temuPublishTemplates)
        .where(and(eq(temuPublishTemplates.enterpriseId, store.enterpriseId), eq(temuPublishTemplates.status, "active")))
        .orderBy(desc(temuPublishTemplates.updatedAt), desc(temuPublishTemplates.id)).limit(limit)
      return { storeId, items: items.map(row => ({ ...row, updatedAt: row.updatedAt.toISOString() })) }
    }
    case "temu_list_publish_records": {
      const { limit = 20 } = temuActions[action].input.parse(raw)
      const items = await db.select({ id: temuPublishRecords.id, templateId: temuPublishRecords.templateId, status: temuPublishRecords.status,
        productId: temuPublishRecords.productId, title: temuPublishRecords.productTitle, createdAt: temuPublishRecords.createdAt }).from(temuPublishRecords)
        .where(and(eq(temuPublishRecords.enterpriseId, store.enterpriseId), eq(temuPublishRecords.storeId, storeId)))
        .orderBy(desc(temuPublishRecords.createdAt), desc(temuPublishRecords.id)).limit(limit)
      return { storeId, items: items.map(row => ({ ...row, createdAt: row.createdAt.toISOString() })) }
    }
    case "temu_get_shipping_addresses": {
      const result = readWorkbench(await getMallAddressesAction(storeId))
      return { storeId, items: result.rows }
    }
    case "temu_get_video_status": {
      const { vid } = temuActions[action].input.parse(raw)
      const { video } = readWorkbench(await getTemuVideoResultAction({ store: storeId, vid }))
      return { storeId, vid, status: video ? "ready" : "processing", width: video?.width ?? null, height: video?.height ?? null }
    }
  }
}

export async function executeTemuQuery(context: OpenRequest, action: TemuQueryAction, raw: unknown) {
  const definition = temuActions[action]
  const input = definition.input.parse(raw)
  if (!input.storeId && action === "temu_get_overview") {
    const ids = context.actor.stores.filter(store => store.actions.includes(action)).map(store => store.id)
    context.target = "授权店铺 × " + ids.length
    return runAuthorizedOverview(context.actor.enterpriseId, ids, () => readOverview(null, ids))
  }
  if (!input.storeId) throw new OpenApiError(400, "invalid_parameters", "请选择已授权店铺")
  if (!context.actor.stores.some(store => store.id === input.storeId && store.actions.includes(action))) {
    throw new OpenApiError(403, "store_permission_denied", "当前连接在此店铺无此动作授权")
  }
  context.storeId = input.storeId
  context.target = input.storeId
  const [store] = await db.select().from(temuStores).where(and(eq(temuStores.id, input.storeId),
    eq(temuStores.enterpriseId, context.actor.enterpriseId), eq(temuStores.enabled, true))).limit(1)
  if (!store) throw new OpenApiError(403, "store_permission_denied", "店铺不可用")
  const data = await runAuthorizedTemuQuery({ store, tab: definition.tab, warehouseRead: context.actor.scopes.includes(stockReadScope) },
    () => readSource(action, store, input))
  // Schema projection drops internal fields such as official envelopes, other stores and credential metadata.
  const output = definition.output.safeParse(data)
  if (!output.success) throw new OpenApiError(502, "invalid_source_result", "此店铺返回的数据暂时不符合接口规范")
  return output.data
}
