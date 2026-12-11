import { z } from "zod"
import { checkTemuDayRange, checkTemuDayRangePair, temuBjDaySchema, temuPurchaseBatchPage } from "@/server/schemas/temu"

export const storeId = z.uuid().describe("来自 access_get_scope.stores 的授权店铺 ID，业务单号均在该店内查询")
export const page = z.number().int().min(1).max(200).optional().describe("页码，从 1 开始，默认 1，最大 200。超过可分页范围时请缩小筛选条件")
export const text = (label: string) => z.string().nullable().describe(label + "。缺少资料时为 null")
export const numeric = (label: string) => z.number().nullable().describe(label + "。缺少资料时为 null")
export const serial = (label: string) => z.string().trim().min(1).max(64).optional().describe(label + "，单值精确匹配")
const singleOrder = (label: string) => z.string().trim().min(1).max(64).regex(/^[^,，\s]+$/).optional().describe(label + "，单个完整编号")
export const id = (label: string) => z.string().regex(/^\d{1,32}$/).optional().describe(label + "，按数字字符串精确匹配")
export const days = z.union([z.literal(1), z.literal(7), z.literal(30)])
export const total = z.number().int().describe("符合该查询的总记录数，翻页时保持相同的店铺和筛选条件")
const dayInputs = {
  days: days.optional().describe("北京时间自然日，1 为今天，7 或 30 均包含今天。与显式日期二选一"),
  dateFrom: temuBjDaySchema.optional().describe("起始业务日，YYYY-MM-DD，北京时间，须同时给出 dateTo"),
  dateTo: temuBjDaySchema.optional().describe("结束业务日，两端均含，YYYY-MM-DD，北京时间"),
}
type Dates = { days?: number; dateFrom?: string; dateTo?: string }
function checkDates(v: Dates, ctx: z.RefinementCtx) {
  if (v.days && (v.dateFrom || v.dateTo)) ctx.addIssue({ code: "custom", message: "days 和显式日期不能同时填写" })
  if (checkTemuDayRangePair(v, ctx)) checkTemuDayRange(v, ctx)
}

export const dateRange = z.object({
  dateFrom: z.string().describe("北京时间起始日，含当日"),
  dateTo: z.string().describe("北京时间结束日，含当日"),
  startAt: z.iso.datetime().describe("实际传入的起始时刻，含端点，ISO 8601 UTC"),
  endAt: z.iso.datetime().describe("实际传入的截止时刻，含端点，ISO 8601 UTC。结束日为今天时截至读取时刻，命中缓存沿用该批时刻"),
}).nullable().describe("本次生效的业务日期窗口；未按日期筛选时为 null")
const listCounts = {
  total: z.number().describe("来源列表总数，缺值时为本页行数；尚未扣除页内标识筛选，质检详情模式为 0"),
  sourceTotal: numeric("源报告的记录总数，尚未扣除页内标识筛选。统计全部命中数应沿 nextPage 累加 items"),
  scannedCount: z.number().describe("本页参与筛选的来源记录数，详情查询为 0"),
  nextPage: z.number().nullable().describe("下一来源页，空结果也须检查。null 表示本窗口遍历结束或已到分页上限"),
  truncated: z.boolean().describe("true 表示到达 200 页上限且仍可能有数据，须缩小时间窗口或拆分条件后再统计"),
}

export const purchaseInput = z.strictObject({
  storeId, page: temuPurchaseBatchPage.optional().describe("源批次，从 1 开始，默认 1，每批最多 200 张备货单"),
  status: z.enum(["todo", "shipped", "closed", "all"]).optional().describe("默认 todo（0 待接单、1 已接单待发货），shipped 为 2 已送货、3 已收货，closed 为状态 4 至 9，all 包含全部状态"),
  stockingType: z.number().int().nonnegative().optional().describe("按实际报告的类型精确筛选。0 常规备货，1 海外备货。缺值不匹配 0"),
  deliveryToday: z.enum(["yes", "no", "unknown"]).optional().describe("按备货单今日标记筛选。yes 只匹配明确 true，no 只匹配明确 false，unknown 匹配缺失或无法解释的值"),
  subPurchaseOrderSn: serial("备货子单号"), productCode: serial("商品货号"),
  skcId: id("SKC"), skuId: id("备货明细中的 SKU"),
})
export const purchaseOutput = z.object({
  storeId, total: z.number().describe("指定状态的备货单总数。源未提供时此兼容字段为 0，分析使用 sourceTotal"),
  sourceTotal: numeric("源报告的该状态备货单总数，缺失时为 null。类型、今日标记及编号在每批内筛选，命中数需统计全部批次"),
  page: z.number().describe("当前源批次，每批最多 200 张备货单"),
  scannedCount: z.number().describe("该批次参与筛选的备货单数"),
  nextPage: numeric("后续源批次页码；null 表示已到末页，即使本页无匹配也应检查它"),
  observedAt: z.iso.datetime().describe("读取本批备货单的时间，ISO 8601 UTC，今日标记对应这个时点"),
  businessDate: z.string().describe("查询该批备货单时的北京时间日期"),
  items: z.array(z.object({
    subPurchaseOrderSn: z.string().describe("备货子单号，可关联发货和退供记录"),
    originalPurchaseOrderSn: text("原始备货单号"), productSkcId: text("SKC 编号"),
    productSn: text("商家货号"), productName: text("商品名称"), productPicture: text("备货商品参考图 URL"),
    status: z.number().describe("备货单进度码，含义见 statusLabel"), statusLabel: z.string().describe("订单状态的中文名称"),
    stockingType: z.number().describe("兼容旧客户端的类型值，历史缺值时回落到 0。精确分析使用 stockingTypeRaw"),
    stockingTypeRaw: numeric("类型原值，0 常规，1 海外；其他数值保留"),
    stockingTypeLabel: text("备货类型中文名，缺少值或尚无映射时为 null"),
    todayCanDeliver: z.boolean().nullable().describe("单据上的今日可发标记。true 明确可发，false 明确不可发，null 未知。待办状态不能替代此标记"),
    receiveWarehouseName: text("收货仓名称"), purchaseTime: numeric("下单时间，Unix 毫秒"),
    expectLatestDeliverTime: numeric("最晚发货时间，Unix 毫秒"), expectLatestArrivalTime: numeric("最晚到仓时间，Unix 毫秒"),
    purchaseTotal: z.number().describe("该备货单的申报总件数"), deliverTotal: z.number().describe("该备货单已发总件数"),
    skuRows: z.array(z.object({ productSkuId: z.string().describe("备货规格 SKU 编号"), className: text("规格或颜色尺码"),
      thumbUrl: text("SKU 缩略图 URL"), adviceQuantity: numeric("建议备货件数"), purchaseQuantity: numeric("申报件数"),
      deliverQuantity: numeric("已发件数") })).describe("备货单内各规格明细"),
  })).describe("本批次内符合全部条件的备货单。汇总时读取至 nextPage 为 null"),
})

const qcId = z.string().regex(/^\d{1,16}$/).refine(v => Number.isSafeInteger(Number(v))).optional()
export const inspectionInput = z.strictObject({
  storeId, page, ...dayInputs,
  view: z.literal("exceptions").optional().describe("异常清单，自动核实缺少结论的质检子单，保留待核实与核实结果"),
  result: z.union([z.literal(1),z.literal(2)]).optional().describe("1 合格，2 不合格，省略时查询全部质检结果"),
  purchaseNo: singleOrder("采购单号"), skuId: qcId.describe("质检 SKU 编号，精确匹配"), skcId: qcId.describe("质检 SKC 编号，精确匹配"),
  spuId: id("质检记录中的 SPU，逐页匹配"), productCode: serial("质检记录关联的商家货号，逐页匹配"),
  qcBillId: z.number().int().positive().optional().describe("从列表取得的质检子单 ID。单独与 storeId 使用，读取该单历史、疵点和证据图"),
}).superRefine((v, ctx) => {
  checkDates(v, ctx)
  if (v.view && v.result === 1) ctx.addIssue({code:"custom",message:"异常视图不接受合格筛选"})
  if (v.qcBillId && Object.keys(v).some(k => k !== "storeId" && k !== "qcBillId")) ctx.addIssue({code:"custom",message:"按质检子单查详情时只传 storeId 和 qcBillId"})
})
const qcHistory = z.object({
  qcType: numeric("记录类型，1 质检、2 稽查、3 更正"), qcBillNo: text("历史记录单号"),
  startTime: text("业务开始时间原文"), finishTime: text("业务完成时间原文"), qcResult: numeric("明细结果，1 合格、2 不合格"),
  expectQcQuantity: numeric("计划质检件数"), defectiveQcQuantity: numeric("不良件数"), totalQuantity: numeric("本次总件数"),
  detailQcType: numeric("嵌套明细中的业务类型原码"), receiptNo: text("收货单号"), qcGroupName: text("质检组别"),
  deliveryQcTime: numeric("送检时间，Unix 毫秒"), qcStartTime: numeric("质检开始时间，Unix 毫秒"),
  qcEndTime: numeric("质检结束时间，Unix 毫秒"), auditTime: numeric("质检审核时间，Unix 毫秒"),
  skus: z.array(z.object({ productSkuId: text("规格 SKU"), sizeName: text("尺码名称"), expectQcQuantity: numeric("计划质检件数"),
    defectiveQcQuantity: numeric("不良件数"), totalQuantity: numeric("该规格合计件数") })).describe("质检规格明细"),
  flaws: z.array(z.object({ name: text("疵点名称"), desc: text("疵点描述"), degree: numeric("严重程度码"),
    degreeDesc: text("严重程度说明"), remark: text("质检备注"), images: z.array(z.string()).describe("疵点证据图 URL"),
    productSkuIds: z.array(z.string()).describe("涉及的 SKU 编号") })).describe("疵点证据，未附时为空数组"),
  sizes: z.array(z.object({ location: text("测量部位"), sizeName: text("尺码"), minQcSize: text("最小实测值"), maxQcSize: text("最大实测值"),
    expectMinSize: text("最小预期值"), expectMaxSize: text("最大预期值") })).describe("尺码检查记录，单位沿用原单"),
})
export const inspectionOutput = z.object({
  storeId, ...listCounts, dateRange,
  resultFilter: numeric("本次请求的结果筛选条件，1 合格，2 不合格，未筛选时为 null；单行的实际值见 skuQcResult"),
  items: z.array(z.object({ qcBillId: numeric("质检子单 ID，可用同工具读取详情"), productSkuId: text("SKU 编号"),
    productSkcId: text("SKC 编号"), spuId: text("SPU 编号"), productSn: text("商家货号"),
    purchaseNo: text("关联采购单号"), skuName: text("商品名称"), spec: text("规格"), catName: text("品类"), thumbUrl: text("商品缩略图 URL"),
    qcResultUpdateTime: text("质检结果更新时间原文，日期筛选以该事件为准"), skuQcResult: numeric("1 合格，2 不合格；单行未返回时为 null"),
    verification: z.object({ status: z.string().describe("failed 不合格，passed 合格，pending_verification 待核实"), label: z.string().describe("中文结论"),
      source: z.string().describe("list 列表，detail 详情，none 无法取得"), level: text("sku 为规格结论，bill 为整单结论"),
      reason: z.string().describe("依据或待核实原因"), evidenceAt: numeric("核实记录时间，Unix 毫秒") }).optional().describe("异常查询的核实结果"),
    histories: z.array(qcHistory).optional().describe("自动核实时取得的质检、稽查和更正记录，含疵点及证据图")
  })).describe("质检列表，每页 20 条；按 qcBillId 查询时读取 detail"),
  detail: z.object({ qcBillId: z.number().describe("本次查询的质检子单 ID"), histories: z.array(qcHistory).describe("该子单的质检、稽查与更正历史") })
    .optional().describe("仅按 qcBillId 查详情时返回，此时 items 为空且列表计数为 0"),
})
export const returnInput = z.strictObject({
  storeId, page, ...dayInputs,
  view: z.enum(["packages","skus"]).optional().describe("默认 packages 查退供包裹；skus 查窗口内 SKU 明细，显式日期最多 31 天"),
  status: z.enum(["1","2"]).optional().describe("包裹状态，1 待提货，2 已出库"),
  expressDeliverySn: singleOrder("包裹快递运单号"), purchaseSubOrderSn: singleOrder("备货子单号"), returnSupplierPackageNo: singleOrder("退供包裹号"),
  skuId: id("SKU 明细视图中的 SKU，逐页匹配"), spuId: id("SKU 明细视图中的 SPU，逐页匹配"),
  skcId: id("SKU 明细视图按本店映射取得的 SKC，逐页匹配"), productCode: serial("SKU 明细视图关联的商家货号，逐页匹配"),
  expand: z.literal("products").optional().describe("传 products 并指定包裹号、运单号或备货子单号，逐包裹展开商品"),
}).superRefine((v, ctx) => {
  checkDates(v, ctx)
  if (v.expand && !v.returnSupplierPackageNo && !v.expressDeliverySn && !v.purchaseSubOrderSn) ctx.addIssue({code:"custom",message:"展开商品明细须指定包裹号、运单号或备货子单号"})
  if (v.view === "skus") {
    checkTemuDayRange(v, ctx, 31)
    if (v.status || v.expressDeliverySn || v.expand) ctx.addIssue({code:"custom",message:"运单号、包裹状态及展开商品只适用于 packages 视图"})
  } else if (v.skuId || v.spuId || v.skcId || v.productCode) {
    ctx.addIssue({code:"custom",message:"按 SKU、SPU、SKC 或货号筛选退供明细时须传 view=skus"})
  }
})
export const returnOutput = z.object({
  storeId, ...listCounts, dateRange, view: z.enum(["packages","skus"]).describe("packages 为退供包裹，skus 为退供规格明细"),
  statusFilter: z.enum(["1","2"]).nullable().describe("包裹查询使用的状态条件，1 待提货，2 已出库，未指定或查询 SKU 时为 null。包裹实际状态见 packageStatusDesc"),
  items: z.array(z.union([z.object({
    returnSupplierPackageNo: text("退供包裹号，可用于展开商品"), purchaseSubOrderSn: text("备货子单号"),
    expressDeliverySn: text("退供快递运单号"), returnSupplierQuantity: numeric("退供件数"), outboundTime: numeric("包裹出库时间，Unix 毫秒，筛选所用业务时间"),
    packageStatusDesc: text("包裹状态名称"), returnSupplierReasonDesc: text("退供原因分类"), reason: text("具体原因说明"),
    logisticsTypeDesc: text("物流方式"), payMethodDesc: text("运费支付方式"), returnHandOverTypeDesc: text("退供交接方式"),
    detailError: text("展开商品未完成的原因").optional(),
    products: z.array(z.object({ productSkcId: text("SKC 编号"), thumbUrl: text("退供商品图片 URL"), mainSaleSpec: text("主要销售规格"),
      secondarySaleSpec: text("次要销售规格"), returnSupplierQuantity: numeric("该款退回件数"), productSn: text("商家货号"),
      productName: text("商品名称") })).optional().describe("传 expand=products 时返回的包裹商品明细"),
  }), z.object({ productSkuId: text("SKU 编号"), productSkcId: text("由本店规格映射取得的 SKC，缺映射时为空"), productSpuId: text("SPU 编号"), packageSn: text("退供包裹号"),
    quantity: numeric("本规格退回件数"), outboundTime: numeric("出库时间，Unix 毫秒"), mainSaleSpec: text("主要销售规格"),
    productSn: text("商家货号"), productName: text("商品名称") })])).describe("按 view 返回包裹或 SKU 明细，每页 20 条；仅覆盖平台仓退供"),
})
