import { z } from "zod"
import { actionNames, connectionLimit, openActions, outputSchema, platformPaths, stdioClientConfig, stockReadScope, type OpenAction } from "./catalog"
import { isTemuWriteAction, type TemuWriteAction } from "./temu-write-catalog"

import { businessNames, businessTools, type BusinessTool } from "./mcp-business"
import { generationToolNames, generationTools } from "./generation-catalog"
import { changeLogistics, logisticsHistory, previewLogistics } from "./shipment-logistics"

export const openApiVersion = "1.5.0"

export const errorDescriptions: Record<number, string> = {
  400: "参数不符合规范", 401: "密钥缺失、无效或已撤销", 403: "企业、模块或动作未获授权",
  404: "当前授权范围内未找到资源或接口", 405: "接口不支持此 HTTP 方法",
  409: "操作号冲突、库存余额不符、数量超出范围、主仓或店铺数据源尚未就绪",
  413: "请求体超过 64 KiB", 415: "需要 application/json", 429: "超过连接额度", 502: "店铺上游数据暂不可用", 503: "服务暂不可用",
}
const errorSchema = z.object({ requestId: z.uuid(), error: z.object({ code: z.string(), message: z.string() }) })
const credential = "企业后台签发的 Bearer 密钥，通过 Authorization 请求头发送。"
const exampleRequestId = "12345678-1234-4123-8123-000000000001"
const exampleWarehouse = { id: "12345678-1234-4123-8123-000000000002", name: "示例主仓" }
const exampleItem = { productCode: "DEMO-001", name: "示例商品", quantity: 12, imageUrl: "https://example.invalid/demo-bag.jpg",
  cartonQty: 10, moq: 20, leadTimeDays: 7, stockUpper: null, note: null, barcodePrePasted: true, enterpriseBarcode: "DEMO-001",
  productionState: "active", shipState: "auto", totalQty: 12, producingQty: 5, temuStock: 3, dailySales: 2,
  availableDays: 10, availableDaysReason: null, status: "restock", statusLabel: "补货", statusReason: "可售 10 天，低于补货阈值 14 天" }
const operationId = "12345678-1234-4123-8123-000000000003"
const movementId = "12345678-1234-4123-8123-000000000004"
const demoStore = { storeId: "12345678-1234-4123-8123-000000000009" }
const demoWrite = (index: number) => ({ ...demoStore, operationId: "12345678-1234-4123-8123-0000000000" + String(index) })
const demoVideo = "demo-temu-video"
const demoPurchase = "DEMO-PO-001"
const demoShipping = "DEMO-SHIP-001"
const demoMetric = { value: 3, delta: null }
const inbound = { operationId, productCode: exampleItem.productCode, warehouseId: exampleWarehouse.id, before: 12, after: 15, change: 3, movementId }
const sampleDate = "2026-12-01"
const sampleTime = sampleDate + "T01:00:00Z"
const sampleOrderId = "12345678-1234-4123-8123-000000000061"
const sampleOrder = { orderId: sampleOrderId, productId: "12345678-1234-4123-8123-000000000062", factoryId: "12345678-1234-4123-8123-000000000063",
  productCode: exampleItem.productCode, productName: exampleItem.name, imageUrl: exampleItem.imageUrl, factoryCode: "DEMO", factoryName: "示例工厂",
  quantity: 100, shippedQty: 40, directQty: 50, remainQty: 10, status: "factory_shipped", statusLabel: "工厂已发", productionDate: sampleDate,
  expectedDate: "2026-12-08", factoryBoxQty: 1, factoryShipDate: sampleDate, packaged: true, aux: { barcode: true, manual: false, bubble: false, warn: false },
  note: null, createdAt: sampleTime, updatedAt: sampleTime }
const sampleLogistics = { enabled: true, waybill: null }
const sampleLine = { productCode: exampleItem.productCode, quantity: 3 }
export const exampleInputs = {
  inventory_list_production_orders: { group: "open", limit: 20 },
  inventory_get_production_order: { orderId: sampleOrderId },
  inventory_refresh_production_logistics: { orderId: sampleOrderId },
  inventory_list_movements: { productCode: exampleItem.productCode, dateFrom: sampleDate, dateTo: sampleDate },
  inventory_get_analysis: {},
  inventory_batch_inbound: { operationId: demoWrite(71).operationId, reason: "到货验收", items: [sampleLine] },
  inventory_batch_outbound: { operationId: demoWrite(72).operationId, reason: "发货出库", items: [sampleLine] },
  inventory_return_inbound: { operationId: demoWrite(73).operationId, reason: "退货实收", ...sampleLine },
  temu_reconcile_shipment_inventory: { operationId: demoWrite(74).operationId, orders: [{ ...demoStore, deliveryOrderSn: demoShipping }] },
  access_get_scope: {},
  inventory_get_stock: { productCode: exampleItem.productCode },
  inventory_list_stock: { limit: 20 },
  inventory_inbound: { operationId, productCode: exampleItem.productCode, quantity: 3, reason: "到货验收" },
  inventory_outbound: { operationId: "12345678-1234-4123-8123-000000000005", productCode: exampleItem.productCode, quantity: 2, reason: "样品领用" },
  inventory_stocktake: { operationId: "12345678-1234-4123-8123-000000000006", productCode: exampleItem.productCode, expectedQuantity: 12, countedQuantity: 11, reason: "月末盘点" },
  operations_get_receipt: { operationId },
  temu_get_overview: demoStore,
  temu_list_products: { ...demoStore, page: 1, saleStatus: "on" },
  temu_get_ad_report: { ...demoStore, days: 7 },
  temu_list_price_reviews: { ...demoStore, status: "supplier" },
  temu_list_purchase_orders: { ...demoStore, status: "todo", stockingType: 0, deliveryToday: "yes" },
  temu_list_shipments: { ...demoStore, page: 1 },
  temu_list_inspections: { ...demoStore, page: 1, days: 1 },
  temu_list_returns: { ...demoStore, page: 1, days: 30, expressDeliverySn: "DEMO-EXPRESS-001" },
  temu_list_publish_templates: { ...demoStore, limit: 20 },
  temu_list_publish_records: { ...demoStore, limit: 20 },
  temu_get_shipping_addresses: demoStore,
  temu_get_video_status: { ...demoStore, vid: demoVideo },
  temu_apply_stocking: { ...demoWrite(10), productSkcId: 100100, skuIds: ["100101"], quantity: 6 },
  temu_stage_purchase_orders: { ...demoWrite(11), subPurchaseOrderSns: [demoPurchase] },
  temu_create_ship_order: { ...demoWrite(12), deliveryAddressId: 101, order: {
    subPurchaseOrderSn: demoPurchase,
    deliverOrderDetailInfos: [{ productSkuId: 100101, deliverSkuNum: 6 }],
    packageInfos: [{ packageDetailSaveInfos: [{ productSkuId: 100101, skuNum: 6 }] }],
  } },
  temu_confirm_shipment: { ...demoWrite(13), deliveryOrderSns: [demoShipping], deliveryAddressId: 101,
    payload: { deliverMethod: 3, expressCompanyId: 1, expressCompanyName: "示例物流", expressDeliverySn: "DEMO-EXPRESS-001", expressPackageNum: 1 } },
  temu_publish_from_template: { ...demoWrite(14), templateId: "12345678-1234-4123-8123-000000000040", overrides: { title: "模板示例新品" } },
  temu_update_carousel: { ...demoWrite(15), productId: "1001",
    imageUrls: [1, 2, 3, 4, 5].map(i => "https://img.kwcdn.com/product/example-" + i + ".jpg") },
  temu_update_video: { ...demoWrite(16), productId: "1001", vid: demoVideo, slot: "detail" },
} satisfies { [K in OpenAction]: z.input<(typeof openActions)[K]["input"]> }
function queued(action: TemuWriteAction) {
  return { ...demoStore, operationId: exampleInputs[action].operationId, action, state: "pending" as const, receipt: { phase: "queued" }, error: null }
}
const examples = {
  inventory_list_production_orders: { total: 1, nextPage: null, items: [sampleOrder] },
  inventory_get_production_order: { order: sampleOrder, product: { ...exampleItem, createdAt: sampleTime, updatedAt: sampleTime },
    factory: { code: "DEMO", name: "示例工厂", enabled: true, note: null, createdAt: sampleTime, updatedAt: sampleTime },
    directShips: [], movements: [], logistics: sampleLogistics },
  inventory_refresh_production_logistics: { orderId: sampleOrderId, refreshed: false, reason: "生产单尚未登记成品运单", phoneRequired: false, logistics: sampleLogistics },
  inventory_list_movements: { dateFrom: sampleDate, dateTo: sampleDate, asOf: sampleTime, total: 0, nextPage: null, inQty: 0, outQty: 0, netChange: 0, currentQuantity: 12, items: [] },
  inventory_get_analysis: { scope: "enterprise", unit: "件", timeZone: "Asia/Shanghai", dateFrom: "2026-11-02", dateTo: sampleDate, missingSnapshotDates: [], trend: [], flowDaily: [], distribution: [], statusCounts: {} },
  inventory_batch_inbound: { operationId: demoWrite(71).operationId, warehouseId: exampleWarehouse.id, items: [{ ...inbound, operationId: demoWrite(71).operationId }] },
  inventory_batch_outbound: { operationId: demoWrite(72).operationId, warehouseId: exampleWarehouse.id, items: [{ ...inbound, operationId: demoWrite(72).operationId, after: 9, change: -3 }] },
  inventory_return_inbound: { ...inbound, operationId: demoWrite(73).operationId },
  temu_reconcile_shipment_inventory: { operationId: demoWrite(74).operationId, warehouseId: exampleWarehouse.id, outcome: "completed", shortages: [],
    items: [{ ...demoStore, deliveryOrderSn: demoShipping, status: "deducted", reason: null, movements: [{ movementId, productCode: exampleItem.productCode, before: 12, change: -3, after: 9 }] }] },
  access_get_scope: { name: "示例助手", permissions: [stockReadScope, "temu.products.read"], warehouse: exampleWarehouse,
    stores: [{ id: demoStore.storeId, name: "示例店铺", actions: ["temu_list_products"] }] },
  inventory_get_stock: { warehouse: exampleWarehouse, item: exampleItem, recentMovements: [], temuBarcodes: [] },
  inventory_list_stock: { warehouse: exampleWarehouse, items: [exampleItem], nextCursor: null },
  inventory_inbound: inbound,
  inventory_outbound: { ...inbound, operationId: exampleInputs.inventory_outbound.operationId, after: 10, change: -2, movementId: "12345678-1234-4123-8123-000000000007" },
  inventory_stocktake: { ...inbound, operationId: exampleInputs.inventory_stocktake.operationId, after: 11, change: -1, movementId: "12345678-1234-4123-8123-000000000008" },
  operations_get_receipt: { operationId, action: "inventory_inbound", state: "succeeded", receipt: inbound, error: null },
  temu_get_overview: { ...demoStore, storeIds: [demoStore.storeId], dataThrough: "2026-12-01", productCount: 1, cards: { todaySales: demoMetric, sevenDaySales: demoMetric, thirtyDaySales: demoMetric, estSalesAmount: demoMetric }, trend: [{ date: "2026-12-01", saleVolume: 3, sevenDays: 3 }] },
  temu_list_products: { ...demoStore, page: 1, total: 1, items: [{ skcId: "100100", productCode: "DEMO-001", name: "示例商品", productId: "1001",
    goodsId: null, productUrl: null, imageUrl: exampleItem.imageUrl, saleStatus: "on", skcStatus: 1, removeStatus: 0, siteNames: null,
    category: "收纳袋", lifecycleStatus: null, supplierPrice: 1200, catalogSeenAt: "2026-12-01T01:00:00Z", salesThrough: "2026-12-01T01:15:00Z",
    todaySales: 3, sevenDaySales: 15, thirtyDaySales: 50, mappedSkuIds: ["100101"], temuAvailable: 6, shipped: 1,
    skus: [{ skuId: "100101", skuCode: null, spec: "蓝色", supplierPrice: 1200, todaySales: 3, available: 6 }] }] },
  temu_get_ad_report: { ...demoStore, days: 7, dataThrough: null, cards: { totalSpend: null, salesAmount: null, roas: null, costPerOrder: null }, items: [] },
  temu_list_price_reviews: { ...demoStore, items: [{ orderId: 10001, status: 1, statusLabel: "待供应商确认", supplyPrice: 1200, priceCurrency: "CNY", suggestSupplyPrice: 1100, skuIds: ["100101"] }] },
  temu_list_purchase_orders: { ...demoStore, total: 2, sourceTotal: 2, page: 1, scannedCount: 2, nextPage: null, observedAt: "2026-12-01T01:15:00Z", businessDate: "2026-12-01",
    items: [{ subPurchaseOrderSn: demoPurchase, originalPurchaseOrderSn: null, productSkcId: "100100", productSn: "DEMO-001", productName: "示例商品",
      productPicture: exampleItem.imageUrl, receiveWarehouseName: null, purchaseTime: null, expectLatestDeliverTime: null, expectLatestArrivalTime: null,
      status: 1, statusLabel: "已接单待发货", stockingType: 0, stockingTypeRaw: 0, stockingTypeLabel: "常规备货", todayCanDeliver: true,
      purchaseTotal: 6, deliverTotal: 0, skuRows: [{ productSkuId: "100101", className: "蓝色", thumbUrl: null, adviceQuantity: null, purchaseQuantity: 6, deliverQuantity: 0 }] }] },
  temu_list_shipments: { ...demoStore, storeIds: [demoStore.storeId], businessDate: null, totalPackages: 1, totalUnits: 6, nextPage: null, total: 1,
    items: [{ ...demoStore, expectPickUpGoodsTime: null, deliverTime: null, businessDate: null, dateBasis: null, deliveryOrderSn: demoShipping, subPurchaseOrderSn: demoPurchase, status: 0, productName: "示例商品",
    statusLabel: "待装箱发货", productSkcId: "100100", expressCompany: null, expressDeliverySn: null,
    deliveryAddressId: 101, packageCount: 1, capturedAt: "2026-12-01T01:15:00Z" }] },
  temu_list_inspections: { ...demoStore, total: 0, sourceTotal: 0, scannedCount: 0, nextPage: null, truncated: false, resultFilter: null, dateRange: { dateFrom: "2026-12-01", dateTo: "2026-12-01",
    startAt: "2026-11-30T16:00:00Z", endAt: "2026-12-01T01:15:00Z" }, items: [] },
  temu_list_returns: { ...demoStore, total: 0, sourceTotal: 0, scannedCount: 0, nextPage: null, truncated: false, view: "packages", statusFilter: null, dateRange: { dateFrom: "2026-11-02", dateTo: "2026-12-01",
    startAt: "2026-11-01T16:00:00Z", endAt: "2026-12-01T01:15:00Z" }, items: [] },
  temu_list_publish_templates: { ...demoStore, items: [] },
  temu_list_publish_records: { ...demoStore, items: [] },
  temu_get_shipping_addresses: { ...demoStore, items: [{ id: 101, label: "示例发货仓", isDefault: true }] },
  temu_get_video_status: { ...demoStore, vid: demoVideo, status: "ready", width: 960, height: 960 },
  temu_apply_stocking: queued("temu_apply_stocking"),
  temu_stage_purchase_orders: queued("temu_stage_purchase_orders"),
  temu_create_ship_order: queued("temu_create_ship_order"),
  temu_confirm_shipment: queued("temu_confirm_shipment"),
  temu_publish_from_template: queued("temu_publish_from_template"),
  temu_update_carousel: queued("temu_update_carousel"),
  temu_update_video: queued("temu_update_video"),
} satisfies { [K in OpenAction]: z.output<(typeof openActions)[K]["output"]> }

export function exampleResponse(action: OpenAction) {
  return { requestId: exampleRequestId, data: examples[action] }
}

const productCode = "00081"
const orderId = demoWrite(31).operationId
const factoryId = demoWrite(32).operationId
const queriedAt = "2026-12-01T01:15:00Z"
const stage = { ...demoStore, subPurchaseOrderSn: demoPurchase }
const stamp = (index: number) => ({ operationId: demoWrite(index).operationId })
const send = { ...stamp(34), orderId }
const shipment = { ...stamp(35), orderId, shipDate: "2026-12-06", boxQty: 4 }
const request = { ...stamp(36), orderId, qty: 40 }
const previewId = demoWrite(38).operationId
const quote = { expressCompanyId: 21, expressCompanyName: "示例速递", minFee: "8.5", maxFee: "10.2", feeIncomplete: false }
const pickupAt = "2026-12-02T18:00:00+08:00"
const logisticsInput = { ...demoStore, expressDeliverySn: "DEMO-TRACK-001", pickupAt, expressCompanyId: 21 }
export const businessExamples = {
  [logisticsHistory]: {
    input: { ...demoStore, expressDeliverySnSuffix: "0037" },
    output: { ...demoStore, nextPage: null, items: [{
      recordId: "12345678-1234-4123-8123-000000000091", deliveryOrderSn: demoShipping,
      createdAt: "2026-12-01T01:15:00Z", state: "succeeded",
      previousBatchSn: "DEMO-EB-001", previousWaybill: "DEMO-TRACK-0037", previousCompany: "示例快运",
      previousPickupAt: "2026-12-01T18:00:00+08:00", requestedCompany: "示例快运", requestedPickupAt: pickupAt,
      currentBatchSn: "DEMO-EB-002", currentWaybill: "DEMO-TRACK-8123", currentCompany: "示例快运",
      currentPickupAt: pickupAt, capturedAt: "2026-12-01T09:15:10+08:00",
    }] },
    retry: "按 nextPage 读完，按 deliveryOrderSn 分组。currentWaybill 是该次核实结果，不能用历史运单直接改约。待核实时请原连接用原操作号回查。",
  },
  [previewLogistics]: {
    input: logisticsInput,
    output: { ...demoStore, expressDeliverySn: logisticsInput.expressDeliverySn, status: "ready", batchCandidates: [],
      batch: { expressBatchSn: "DEMO-EB-001", deliveryOrderSns: [demoShipping], packageCount: 2, weightKg: 1,
        volumeM3: 0.01, defaultWeight: true, defaultVolume: true,
        current: { expressCompanyId: 20, expressCompanyName: "示例快运", pickupAt: "2026-12-01T18:00:00+08:00" } },
      options: [{ ...quote, availableAtTarget: true, slots: [{ bjDate: "2026-12-02", bjStartTime: "09:00", bjEndTime: "19:00" }] }],
      selected: { ...quote, pickupAt }, previewId, expiresAt: "2026-12-01T09:25:00+08:00" },
    retry: "choose_batch 请选定 expressBatchSn。choose_option 请列出可选公司、时段、费用，选定后重新预览。默认重量 1 kg 和体积 0.01 m³ 须标注。预览有效期 10 分钟。",
  },
  [changeLogistics]: {
    input: { ...demoWrite(39), previewId, confirmed: true },
    output: { ...demoWrite(39), action: changeLogistics, state: "pending", receipt: { phase: "queued" }, error: null },
    retry: "费用不完整时须经用户明确接受后传 acceptIncompleteFee=true。用原操作号回查 logisticsSnapshots 核对新运单，结果待核实时禁止重复改约。",
  },
  temu_list_stockable_products: {
    input: { ...demoStore, onlyCanPurchase: true },
    output: { ...demoStore, nextPage: null, items: [{ productSkcId: "100100", productName: "样品", productCode, capturedAt: queriedAt,
      skus: [{ skuId: "100101", className: "蓝色", canPurchase: true }] }] },
    retry: "快照中的 null 表示未知。缺少标记时等待同步，不通过真实申报探测上限。",
  },
  temu_list_ship_staging: {
    input: stage,
    output: { ...demoStore, queriedAt, nextPage: null, complete: true, items: [{ subPurchaseOrderSn: demoPurchase,
      productName: "样品", skcExtCode: productCode, subWarehouseName: "一仓", purchaseQuantity: 6, actualDeliveredNum: 0,
      skus: [{ productSkuId: 100101, skuDeliveryQuantityMaxLimit: 6, productSkuPurchaseQuantity: 6 }] }] },
    retry: "complete=false 表示可能还有未检索到的单据，按子单号重查。nextPage 有值时继续分页。",
  },
  temu_list_receiving_warehouses: {
    input: stage, output: { ...stage, queriedAt, items: [{ subWarehouseId: 201, name: "一仓" }] },
    retry: "没有可选仓时核对店铺和子单，再刷新发货台。多个结果须请用户选择。",
  },
  temu_precheck_ship_order: {
    input: { ...demoStore, order: exampleInputs.temu_create_ship_order.order, deliveryAddressId: 101, subWarehouseId: 201 },
    output: { ...demoStore, queriedAt, status: "passed", issues: [] },
    retry: "blocked 时按 issues 修正数量、分箱或地址。unknown 时重新读取数据。仅 passed 表示本次预检通过，实际建单需独立授权并复核。",
  },
  inventory_get_replenishment_advice: {
    input: { productCode, bufferDays: 7 },
    output: { nextPage: null, bufferDays: 7, items: [{ productCode, name: "样品", totalQty: 20, producingQty: 10, temuStock: 20,
      dailySales: 10, leadTimeDays: 5, stockUpper: 140, moq: 80, cartonQty: 24, targetQty: 120,
      confirmationReasons: ["未满整箱"], suggestQty: 90, expectedDate: "2026-12-06", stagnant: false }] },
    retry: "权限不足时同时核对库存和补货权限。采用企业全部非演示店铺汇总，可含停用店铺历史。无日销时不要自动下单。",
  },
  inventory_list_factories: {
    input: { search: "F1" }, output: { nextPage: null, items: [{ factoryId, name: "示例工厂", code: "F1" }] },
    retry: "未匹配时核对代号、启用状态及下一页。不要以工厂名称代替 ID。",
  },
  inventory_create_production_order: {
    input: { ...stamp(33), productCode, factoryId, quantity: 100, productionDate: "2026-12-01" },
    output: { ...stamp(33), orderId, status: "materials_pending", expectedDate: "2026-12-06" },
    retry: "货号须保留前导零。停产货号须先恢复生产才能新建，原订单仍可履约。明确拒绝后重新确认并使用新操作号。",
  },
  inventory_send_production_materials: {
    input: { ...send, auxBarcode: true }, output: { ...send, status: "producing" },
    retry: "仅待出材料可办理。状态不符时先读取生产单详情。",
  },
  inventory_register_factory_shipment: {
    input: shipment, output: { ...shipment, status: "factory_shipped" },
    retry: "仅生产中或工厂已发可办理。更新前列出原值和新值，请用户确认变更。",
  },
  inventory_request_production_receipt: {
    input: { ...request, reason: "首批实收" },
    output: { ...request, applicationId: demoWrite(37).operationId, phase: "awaiting_site_review" },
    retry: "no_approver 时请管理员设置确认人。pending 仍未入库。通过 operations_get_receipt 核对 receipt.phase，received 表示已入库，refused 表示拒绝，invalidated 表示申请因删单或撤权失效。",
  },
} satisfies { [K in BusinessTool]: { input: z.input<(typeof businessTools)[K]["input"]>
  output: z.output<(typeof businessTools)[K]["output"]>; retry: string } }

export function businessGuide(name: BusinessTool) {
  const tool = businessTools[name]
  const sample = businessExamples[name]
  const confirmation = tool.readOnly ? "只读" : name === "inventory_request_production_receipt" ? "星图站内确认" : "用户在 AI 对话中确认"
  const permission = name === "inventory_get_replenishment_advice" ? "inventory.read + " + tool.permission
    : name === previewLogistics || name === changeLogistics ? "temu.shipments.read + " + tool.permission : tool.permission
  const retry = sample.retry + (tool.readOnly ? "" : " 超时先查回执，重试沿用原 operationId 和原参数。更改内容须重新确认并换用新操作号。")
  return { confirmation, permission, retry, params: { name, arguments: sample.input }, response: { requestId: exampleRequestId, data: sample.output } }
}

/** Traverse the same JSON Schema that the MCP client receives, including array rows and variant fields. */
export function documentedFields(schema: z.core.JSONSchema.JSONSchema) {
  const fields = new Map<string, z.core.JSONSchema.JSONSchema>()
  function visit(node: z.core.JSONSchema.JSONSchema, prefix: string) {
    for (const [key, field] of Object.entries(node.properties ?? {})) {
      if (typeof field !== "object") continue
      const path = prefix ? prefix + "." + key : key
      if (!fields.has(path)) fields.set(path, field)
      visit(field, path)
    }
    if (node.items && typeof node.items === "object" && !Array.isArray(node.items)) visit(node.items, prefix + "[]")
    for (const variant of [...node.anyOf ?? [], ...node.oneOf ?? []]) {
      if (typeof variant === "object") visit(variant, prefix)
    }
  }
  visit(schema, "")
  return [...fields.entries()]
}

export function makeOpenApi() {
  const paths = Object.fromEntries(actionNames.map(name => {
    const action = openActions[name]
    const input = z.toJSONSchema(action.input)
    const parameters = Object.entries(input.properties ?? {}).map(([key, schema]) => ({
      name: key, in: "query", required: input.required?.includes(key) ?? false, schema,
    }))
    const errors = Object.fromEntries(Object.entries(errorDescriptions).map(([status, description]) =>
      [status, { description, content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }]))
    const request = action.method === "GET" ? { parameters } : { requestBody: { required: true,
      content: { "application/json": { schema: input, example: exampleInputs[name] } } } }
    const schema = z.toJSONSchema(outputSchema(name))
    const content = { "application/json": { schema, example: exampleResponse(name) } }
    const responses = isTemuWriteAction(name) ? {
      "202": { description: "操作已登记，查询操作回执可查看后续处理状态", content },
      "200": { description: "返回已存在的最终业务回执", content: { "application/json": { schema } } },
    } : { "200": { description: "调用成功", content } }
    return [action.path, { [action.method.toLowerCase()]: { operationId: name, summary: action.title, description: action.description,
      "x-required-permission": action.permission, ...(name === "temu_reconcile_shipment_inventory" ? { "x-required-permissions": ["inventory.outbound", action.permission] } : {}), ...request, responses: { ...responses, ...errors } } }]
  }))
  return { openapi: "3.1.0", info: { title: "瀚星星图开放平台", version: openApiVersion },
    servers: [{ url: platformPaths.rest }], security: [{ enterpriseKey: [] }],
    components: { securitySchemes: { enterpriseKey: { type: "http", scheme: "bearer", description: credential } },
      schemas: { Error: z.toJSONSchema(errorSchema) } }, paths }
}

export function agentGuide() {
  return [
    "# 瀚星星图开放平台 · Agent 接入指南", "",
    "从本文档所在站点解析下列相对地址。通用规范可匿名读取。", "",
    "1. 企业管理员在“开放平台 → MCP 工具”创建连接，按主仓或 TEMU 自研应用选择允许的动作。把签发的密钥存入客户端的凭证设置或环境变量。",
    "2. 连接远程 MCP " + platformPaths.mcp + "。REST 与 MCP 均使用 Authorization: Bearer <ENTERPRISE_KEY>。",
    "3. 通过 tools/list 发现可用工具，通过 access_get_scope 查询本连接的有效授权与主仓。",
    "4. 使用 inventory_list_stock 浏览已建档货号，或者使用 inventory_get_stock 查询指定货号。每次业务结果都有 requestId，可交给管理员核对调用记录。", "",
    "5. 库存写入按入库、出库、盘点分别授权。提交前生成 UUID 作为 operationId。连接超时可用 operations_get_receipt 查询，重试原操作必须沿用相同编号、动作与参数。每次网络请求会返回独立的 requestId。",
    "6. 盘点须提供 expectedQuantity 和 countedQuantity。收到 balance_changed 后先重新核对库存，确认新的调整时生成新操作号。余额不足等已拒绝操作也保留原回执。", "",
    "7. TEMU 查询的 storeId 取自 access_get_scope 返回的 stores。每家店的 actions 列出允许的工具。需要分店对比时，只对获授权的店铺分别发起查询。店铺凭证由网站保管。", "",
    "查询在售商品用 saleStatus=on；按精确 SKU 用 skuId。备货查今日可发用 deliveryToday=yes，并读取所有 nextPage。质检按结果更新时间，退供按出库时间，days 可传 1、7、30。消费者售后退货目前没有独立查询入口。", "",
    "只有仓库实拍时，使用 inventory_list_stock 的 image=present，沿 nextCursor 枚举获授权的库存参考图。由支持看图的 Agent 比对并给出候选货号和依据。记录检查过的范围，图像不足时保留多个可能货号。", "",
    "8. TEMU 写入使用同样的店铺与动作授权。HTTP 202 或 MCP 的 state=pending 表示网站已登记。用原 operationId 调用 operations_get_receipt，查询 TEMU 请求编号、单据号或商品 ID。state=uncertain 时先回查，避免另开编号重复操作。",
    "9. 备货单加入发货台后创建发货单。分箱合计须等于发货数。先在站内打印箱唛，再通过 MCP 确认装箱发货。需要回查时，发货单查询支持用发货单号或来源备货单号筛选。模板发品按全托非服饰范围。轮播图使用 TEMU 图床地址。视频先在目标店铺上传，转码 ready 后用 vid 提交挂载。accepted 表示 TEMU 已受理，审核或素材生效仍以 TEMU 为准。", "",
    "## TEMU 运营", "",
    "今日发货先选授权店铺。temu_list_shipments 用 view=pickup 读取北京时间今日预约取货，用 view=shipping 统计发货，缺预约时按装箱日。多店传 storeIds，按 nextPage 读清单，汇总值覆盖全部匹配单。备货用 deliveryToday=yes，按货号核对主仓现货、在产批次及预计交期。", "",
    "质检异常用 temu_list_inspections 的 view=exceptions，自动逐单核实缺少结论的记录，区分整单与规格证据，保留待核实项。平台仓退供用 temu_list_returns，按包裹号或运单号传 expand=products，注明实际出库时间窗口，尚无出库时间的待提货包裹可能查不全。", "",
    "## 仓库管理员", "",
    "查询生产单需要单独授权。先查 inventory_list_production_orders，再按 orderId 查完整明细。普通详情读取已保存物流。用户明确查最新时调用 inventory_refresh_production_logistics，查询可能消耗企业额度。", "",
    "已有查询库存权限可读企业全部库存字段、近 20 笔变动和库存分析。quantity 为可操作主仓余额，totalQty 为企业自有仓合计。企业条码与货号原文相同。查 TEMU 实码时向 inventory_get_stock 传所选且可查商品的 storeIds。查更早的记录用 inventory_list_movements。核对一张发货单是否已扣时，用 type=ship_deduct、refType=ship_order 和 refId=发货单号查流水，并选择覆盖发货日期的区间。", "",
    "库存写入前逐行列出仓库、货号、原因、变动前余额、有符号增减及预计余额，只提交当前用户确认的行。批量出入库整批提交。退货入库按实收。已确认发货单的补扣需同一连接同时具备 inventory.outbound 与该操作店铺的发货库存补扣授权，按原 operationId 回查逐单结果及流水。outcome=blocked 时整批未扣，shortages 列出所需及可用件数。partial 或 needs_review 时核对每张单的状态和流水后再处理。", "",
    "## 履约与生产管理（仅 MCP）", "",
    "每次仅操作用户指定且已授权的店铺。申报快照、发货台上限、卖家发货地址和平台收货仓分别核对。预检无写入能力。", "",
    "改约先用 temu_list_shipments 传 storeId 或 storeIds，不加日期视图，读完全部 nextPage。完整运单用 expressDeliverySn，只有尾号时用 expressDeliverySnSuffix 传末 4 或 5 位字符串，保留前导零。若匹配多个运单、操作店铺或批次，列出候选让用户选择。用当下完整运单和单一操作店铺调用 temu_preview_shipment_logistics，不能提交尾号。只改时间时沿用原公司，只换公司时保留可约的原时间。不可约时展示候选与费用，由用户选择后重新预览。", "",
    "查询旧运单或追溯多次改约，按单一操作店铺调用 temu_list_shipment_logistics_history。传 deliveryOrderSn、expressDeliverySn、expressDeliverySnSuffix 中一项。须有该店独立历史查询授权，可查看本企业其他连接的改约，按发货单号关联并区分原单号、该次核实的单号和申请时间。后续改约须重新查询当前发货单并预览。", "",
    "仅 ready 可提交。先展示操作店铺、批次、全部发货单、箱数、重量体积及默认估算标记、新旧公司和北京时间、运费区间。费用未知或只有部分报价时须明确说明并取得用户接受。当前用户确认整批方案后再调用 temu_change_shipment_logistics。方案变化或过期须重新预览确认，禁止用装箱发货代替改约。", "",
    "建单、发材料、登记工厂发货前逐项展示生产单或原货号、工厂、数量、日期和本次变更，取得用户确认。工厂发货与入库是独立动作。", "",
    "生产收货只发起申请。管理员在该连接指定成员或权限组，确认人登录星图生产规划 → 待确认入库核对。待收量或余额变化后需重新核对，待收不足不可入库。普通入库不核销生产单，严禁用普通入库代替按单收货或对同一批货重复入库。", "",
    ...businessNames.map(name => {
      const guide = businessGuide(name)
      return "- " + name + " · " + guide.permission + " · " + guide.confirmation + "。" + businessTools[name].description +
        guide.retry + "\n\n  tools/call 参数 \n\n  `" + JSON.stringify(guide.params) + "`\n\n  成功示例\n\n  `" + JSON.stringify(guide.response) + "`\n"
    }), "",
    "## TEMU 写入回执", "",
    "- `pending` 表示已登记或正在提交。用原操作号回查。",
    "- `succeeded` 表示已受理。按动作读取 `receipt.purchaseOrderSn`、`receipt.deliveryOrderSns`、`receipt.expressBatchSn` 或 `receipt.productId`。加入发货台的回执会列出 `joined` 和 `rejectedSns`。素材回执的 `mediaStatus=submitted` 表示已提交。",
    "- `rejected` 表示校验或官方拒绝。查看 `error.code` 和可用的 `receipt.upstreamCode`。",
    "- `uncertain` 表示结果待核实。使用 `receipt.upstreamRequestId`、来源备货单号、发货单号或商品标识核对。发货回执能提供已同步单据的 `shipmentSnapshots`。收到 `followUpRequired` 时需在工作台核对本地库存或单据状态。", "",
    "## 成员图片与视频生成（MCP）", "",
    "管理员固定绑定企业成员，并在授权管理中勾选图片或视频。按成员的模型权限和个人额度执行。先查模型、尺寸及单价，再获取报价并提交。图片进入资产管理，成片进入我的作品。",
    "本地图片用 prepare_upload 取得 uploadUrl，向该地址 PUT 原始文件，并携带同一 Bearer 密钥、Content-Type 和文件字节长度。外部公开 HTTPS 图片用 import_reference 转存。仅将返回的 referenceId 用于生成。网页和 MCP 使用同一参考图目录，视频任务直接读取原对象。COS 生命周期清理对象后，旧链接也无法读取，须重新上传。",
    "先调用 generation_quote，参数为 { request: { kind, modelId, prompt, ... } }。提交时传顶层参数、唯一 operationId 和 expectedCredits。提交视频还需传报价 revision，支持模型允许的普通参考图或首尾帧。",
    "按 pollAfterSeconds 传 kind 和 taskId 查询，使用 results 中的新链接取件。断线重复提交时沿用原操作号和原参数。待核实表示中转受理状态不明，请继续查原任务。", "",
    ...generationToolNames.map(name => "- " + name + " · " + generationTools[name].description), "",
    "## 调用目录", "",
    ...actionNames.map(name => {
      const a = openActions[name]
      return "- " + name + " · " + a.method + " " + platformPaths.rest + a.path + " · " + a.title + "。权限为" +
        (a.permission ?? "有效的连接密钥") + "。" + a.description +
        (a.method === "GET" ? "\n\n" + [
          ...documentedFields(z.toJSONSchema(a.input)).map(([key, field]) => "- 入参 `" + key + "` " + field.description),
          ...documentedFields(z.toJSONSchema(outputSchema(name))).map(([key, field]) => "- 返回 `" + key + "` " + field.description),
        ].join("\n") : "") + "\n\n  示例回执\n\n  `" + JSON.stringify(exampleResponse(name)) + "`\n"
    }), "", "## HTTP 示例", "", "GET " + platformPaths.rest + "/inventory/stock?productCode=DEMO-001",
    "Authorization: Bearer <ENTERPRISE_KEY>", "",
    "完整参数、返回结构和错误码见 " + platformPaths.schema + "。库存表示业务库中的当前主仓余额，仅含本企业已建档货号。",
    "已建档货号没有库存明细时返回 0，未知货号返回 404。只读操作可重试。每把密钥每分钟 " + connectionLimit + " 次请求，超限后按 Retry-After 重试。",
    "", "## 仅支持本地 stdio 的客户端", "",
    "从 " + platformPaths.connector + " 下载连接器。用 Node.js 22.18 或以上运行保存的 .mts 文件，在客户端环境变量中设置 STARCHART_MCP_URL 和 STARCHART_API_KEY。MCP 地址需为 HTTPS，本机开发可用回环 HTTP。",
    "", "下例适用于使用 mcpServers 的客户端。替换站点、文件路径和密钥占位符。企业管理页可复制已填入本站地址的配置。", "",
    "```json", stdioClientConfig("https://example.com" + platformPaths.mcp), "```",
    "", "## 版本", "", "v1.4 · 查询工具字段说明、TEMU 履约筛选与库存参考图。v1.3 · TEMU 备货发货、模板发品、素材修改及写入回执。v1.2 · 店铺分动作授权与 TEMU 查询。v1.1 · 主仓变动与操作回执。v1.0 · 连接与主仓查询。", "",
  ].join("\n")
}
