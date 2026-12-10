import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { temuProducts, temuPublishRecords, temuPublishTemplates, temuShipOrders, temuSkuMaps, temuStores } from "@/db/schema/temu"
import { stockReadScope } from "@/lib/open-platform/catalog"
import { temuActions, type TemuQueryAction } from "@/lib/open-platform/temu-catalog"
import { getTemuAdsAction, getTemuOverviewAction, getTemuProductsPageAction } from "@/server/actions/temu"
import { getTemuPurchaseOrdersAction, getTemuQualityInspectionsAction, getTemuQualityInspectionDetailAction } from "@/server/actions/temu-fulfillment"
import { getTemuReturnPackagesAction, getTemuReturnPackageDetailAction, getTemuReturnSkuDetailAction } from "@/server/actions/temu-return"
import { lastDaysRange, toBjDay } from "@/lib/temu-bj-day"
import { canonicalTemuUrl } from "@/lib/selection/monitor-target"
import { SHIP_ORDER_STATUS } from "@/lib/temu-api/workbench-labels"
import { openImageUrls } from "./image-urls"
import { getTemuPriceReviewsAction } from "@/server/actions/temu-workbench"
import { getMallAddressesAction } from "@/server/actions/temu-ship"
import { getTemuVideoResultAction } from "@/server/actions/temu-publish"
import { runAuthorizedOverview, runAuthorizedTemuQuery } from "@/server/services/temu-query-scope"
import { OpenApiError, type OpenRequest } from "./access"

type Store = typeof temuStores.$inferSelect

function queryDates(q: { dateFrom?: string; dateTo?: string; days?: number }, defaultDays?: number) {
  if (q.dateFrom && q.dateTo) return { dateFrom: q.dateFrom, dateTo: q.dateTo }
  const days = q.days ?? defaultDays
  if (!days) return null
  const range = lastDaysRange(days)
  return { dateFrom: toBjDay(range.from), dateTo: toBjDay(range.to) }
}

async function readOverview(storeId: string | null, storeIds: string[]) {
  const result = await getTemuOverviewAction(storeId ?? undefined)
  return { storeId, storeIds, dataThrough: result.trend.at(-1)?.date ?? null, productCount: result.productCount, cards: result.cards, trend: result.trend }
}

function publicWindow(bounds?: { start: number; end: number } | null) {
  if (!bounds) return null
  const start = new Date(bounds.start), end = new Date(bounds.end)
  return { dateFrom: toBjDay(start), dateTo: toBjDay(end), startAt: start.toISOString(), endAt: end.toISOString() }
}

function fulfillmentPage(result: { rows: unknown[]; total: number; sourceTotal?: number | null }, page = 1) {
  const sourceTotal = result.sourceTotal ?? null
  const scannedCount = result.rows.length
  const more = sourceTotal === null ? scannedCount === 20 : page * 20 < sourceTotal
  return { total: result.total, sourceTotal, scannedCount, nextPage: more && page < 200 ? page + 1 : null, truncated: more && page >= 200 }
}

function readWorkbench<T extends { ok: boolean; error?: string }>(result: T): Exclude<T, { ok: false }> {
  if (result.ok) return result as Exclude<T, { ok: false }>
  if (result.error?.includes("无法确定 supplierId")) throw new OpenApiError(409, "source_not_ready", "此店铺尚无可用的发货来源数据。请先完成发货单同步")
  throw new OpenApiError(502, "temu_query_unavailable", "此店铺暂时无法读取该 TEMU 数据，请在网站工作台核对上游授权与服务状态")
}

async function readSource(action: TemuQueryAction, store: Store, raw: unknown) {
  const storeId = store.id
  const imageUrl = openImageUrls(store.enterpriseId, "temu")
  switch (action) {
    case "temu_get_overview": {
      return readOverview(storeId, [storeId])
    }
    case "temu_list_products": {
      const { page = 1, search, saleStatus, skuId, skcId, spuId, productCode } = temuActions[action].input.parse(raw)
      const result = await getTemuProductsPageAction(storeId, search, undefined, page,
        undefined, undefined, undefined, { saleStatus, skuId, skcId, spuId, productCode })
      const mappings = result.rows.length ? await db.select({ skcId: temuSkuMaps.skcId, skuId: temuSkuMaps.skuId })
        .from(temuSkuMaps).where(and(eq(temuSkuMaps.storeId, storeId), inArray(temuSkuMaps.skcId, result.rows.map(r => r.productSkcId))))
        .orderBy(asc(temuSkuMaps.skuId)) : []
      const skuIdsBySkc = new Map<string, string[]>()
      for (const mapping of mappings) {
        const ids = skuIdsBySkc.get(mapping.skcId) ?? []
        ids.push(mapping.skuId)
        skuIdsBySkc.set(mapping.skcId, ids)
      }
      const items = await Promise.all(result.rows.map(async row => {
        const sales = result.salesInfo.latest[row.id]
        const mirror = row.mainImageMirrorMatchesSource ? row.mainImageCosUrl : null
        return { skcId: row.productSkcId, productCode: row.productSn, name: row.productName, productId: row.productId,
          goodsId: row.goodsId, productUrl: canonicalTemuUrl(row.goodsId), category: row.leafCategoryName ?? sales?.leafCategory ?? row.category,
          mappedSkuIds: skuIdsBySkc.get(row.productSkcId) ?? [],
          sevenDaySales: sales?.last7DaysSalesVolume ?? null, thirtyDaySales: sales?.last30DaysSalesVolume ?? null,
          imageUrl: (await imageUrl(mirror)) ?? (await imageUrl(row.mainImageUrl)),
          saleStatus: row.saleStatus,
          skcStatus: row.skcStatus, removeStatus: row.removeStatus, siteNames: row.siteNames ?? row.siteName,
          lifecycleStatus: row.lifecycleStatus, supplierPrice: row.supplierPrice,
          catalogSeenAt: row.lastSeenAt.toISOString(), salesThrough: sales?.capturedAt ?? null,
          todaySales: sales?.todaySalesVolume ?? null, temuAvailable: sales?.warehouseAvailableStock ?? null,
          shipped: sales?.shippedStock ?? null, warehouseStockQty: row.warehouseStockQty,
          skus: (sales?.skus ?? []).map(sku => ({ skuId: sku.productSkuId == null ? null : String(sku.productSkuId),
            skuCode: sku.skuExtCode ?? null, spec: sku.className ?? null, supplierPrice: sku.supplierPrice ?? null,
            todaySales: sku.todaySaleVolume ?? null, available: sku.inventoryNumInfo?.warehouseInventoryNum ?? null })) }
      }))
      return { storeId, page, total: result.total, items }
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
      const q = temuActions[action].input.parse(raw)
      const page = q.page ?? 1
      const result = readWorkbench(await getTemuPurchaseOrdersAction({ store: storeId, status: q.status, batchPage: page }))
      const matches = result.rows.filter(row => {
        const deliveryToday = row.todayCanDeliver == null ? "unknown" : row.todayCanDeliver ? "yes" : "no"
        return (q.stockingType === undefined || row.stockingTypeRaw === q.stockingType) &&
          (!q.deliveryToday || deliveryToday === q.deliveryToday) &&
          (!q.subPurchaseOrderSn || row.subPurchaseOrderSn === q.subPurchaseOrderSn) &&
          (!q.productCode || row.productSn === q.productCode) && (!q.skcId || row.productSkcId === q.skcId) &&
          (!q.skuId || row.skuRows.some(sku => sku.productSkuId === q.skuId))
      })
      const items = await Promise.all(matches.map(async row => ({ ...row, productPicture: await imageUrl(row.productPicture),
        skuRows: await Promise.all(row.skuRows.map(async sku => ({ ...sku, thumbUrl: await imageUrl(sku.thumbUrl) }))),
        stockingTypeLabel: row.stockingTypeRaw === 0 ? "常规备货" : row.stockingTypeRaw === 1 ? "海外备货" : null })))
      const observedAt = result.observedAt
      if (!observedAt) throw new OpenApiError(502, "invalid_source_result", "备货单缺少采集时间，请重新查询")
      return { storeId, page, total: result.total, sourceTotal: result.sourceTotal ?? null, scannedCount: result.rows.length, nextPage: result.hasMore ? page + 1 : null,
        observedAt, businessDate: toBjDay(new Date(observedAt)), items }
    }
    case "temu_list_inspections": {
      const q = temuActions[action].input.parse(raw)
      if (q.qcBillId) {
        const { detail } = readWorkbench(await getTemuQualityInspectionDetailAction({ store: storeId, qcBillId: q.qcBillId }))
        const histories = await Promise.all(detail.histories.map(async history => ({ ...history,
          flaws: await Promise.all(history.flaws.map(async flaw => ({ ...flaw,
            images: (await Promise.all(flaw.images.map(imageUrl))).filter((url): url is string => url !== null) }))) })))
        return { storeId, total: 0, sourceTotal: null, scannedCount: 0, nextPage: null, truncated: false, resultFilter: null, items: [], dateRange: null, detail: { qcBillId: q.qcBillId, histories } }
      }
      const dateRange = queryDates(q)
      const result = readWorkbench(await getTemuQualityInspectionsAction({ store: storeId, asOfNow: true, pageNo: q.page, skuQcResult: q.result,
        ...dateRange, skuId: q.skuId, skcId: q.skcId, purchaseNo: q.purchaseNo }))
      const matches = result.rows.filter(row => (!q.spuId || row.spuId === q.spuId) && (!q.productCode || row.productSn === q.productCode))
      const items = await Promise.all(matches.map(async row => ({ ...row, thumbUrl: await imageUrl(row.thumbUrl) })))
      return { storeId, ...fulfillmentPage(result, q.page), resultFilter: q.result ?? null, items, dateRange: publicWindow(result.windowMs) }
    }
    case "temu_list_returns": {
      const q = temuActions[action].input.parse(raw)
      const dateRange = queryDates(q, 7)!
      const args = { store: storeId, ...dateRange, asOfNow: true, pageNo: q.page, purchaseSubOrderSn: q.purchaseSubOrderSn, returnSupplierPackageNo: q.returnSupplierPackageNo }
      const view = q.view ?? "packages"
      if (view === "skus") {
        const result = readWorkbench(await getTemuReturnSkuDetailAction(args))
        const items = result.rows.filter(row => (!q.skuId || row.productSkuId === q.skuId) && (!q.spuId || row.productSpuId === q.spuId) &&
          (!q.skcId || row.productSkcId === q.skcId) && (!q.productCode || row.productSn === q.productCode))
        return { storeId, ...fulfillmentPage(result, q.page), items, dateRange: publicWindow(result.windowMs), view, statusFilter: null }
      }
      const result = readWorkbench(await getTemuReturnPackagesAction({ ...args, status: q.status, expressDeliverySn: q.expressDeliverySn }))
      const page = { storeId, ...fulfillmentPage(result, q.page), dateRange: publicWindow(result.windowMs), view, statusFilter: q.status ?? null }
      const packageNo = q.returnSupplierPackageNo
      if (q.expand && packageNo && result.rows.some(row => row.returnSupplierPackageNo === packageNo)) {
        const detail = readWorkbench(await getTemuReturnPackageDetailAction({ store: storeId, returnSupplierPackageNo: packageNo }))
        const products = await Promise.all(detail.rows.map(async row => ({ ...row, thumbUrl: await imageUrl(row.thumbUrl) })))
        const items = result.rows.map(row => row.returnSupplierPackageNo === packageNo ? { ...row, products } : row)
        return { ...page, items }
      }
      return { ...page, items: result.rows }
    }
    case "temu_list_shipments": {
      const { page = 1, deliveryOrderSn, subPurchaseOrderSn, expressDeliverySn } = temuActions[action].input.parse(raw)
      const where = and(eq(temuShipOrders.storeId, storeId),
        deliveryOrderSn ? eq(temuShipOrders.deliveryOrderSn, deliveryOrderSn) : undefined,
        subPurchaseOrderSn ? eq(temuShipOrders.subPurchaseOrderSn, subPurchaseOrderSn) : undefined,
        expressDeliverySn ? eq(temuShipOrders.expressDeliverySn, expressDeliverySn) : undefined)
      const [items, [total]] = await Promise.all([
        db.select({ deliveryOrderSn: temuShipOrders.deliveryOrderSn, subPurchaseOrderSn: temuShipOrders.subPurchaseOrderSn,
          expressDeliverySn: temuShipOrders.expressDeliverySn, expressCompany: temuShipOrders.expressCompany, productSkcId: temuShipOrders.productSkcId,
          status: temuShipOrders.status, productName: temuProducts.productName, deliveryAddressId: temuShipOrders.deliveryAddressId,
          packageCount: temuShipOrders.deliverPackageNum, capturedAt: temuShipOrders.capturedAt }).from(temuShipOrders)
          .leftJoin(temuProducts, and(eq(temuProducts.storeId, storeId), sql`${temuProducts.productSkcId} = ${temuShipOrders.productSkcId}::text`))
          .where(where).orderBy(sql`coalesce(${temuShipOrders.deliverTime}, ${temuShipOrders.deliveryOrderCreateTime}) desc nulls last`, desc(temuShipOrders.deliveryOrderSn))
          .limit(20).offset((page - 1) * 20),
        db.select({ count: count() }).from(temuShipOrders).where(where),
      ])
      return { storeId, total: total?.count ?? 0, items: items.map(row => ({ ...row, productSkcId: row.productSkcId == null ? null : String(row.productSkcId),
        statusLabel: row.status == null ? null : SHIP_ORDER_STATUS[row.status] ?? null, capturedAt: row.capturedAt.toISOString() })) }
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
