import { z } from "zod"
import { phoneVerificationSchema } from "@/lib/logistics"
import { stockReceiptSchema } from "./operation-receipts"

export const productionReadScope = "inventory.production.read"
export const codeInput = z.string().trim().min(1).max(32).describe("本企业库存货号原值，保留前导零")
const id = z.uuid()
const str = z.string()
const n = z.number()
const text = str.nullable()
const num = n.nullable()
const page = z.int().min(1).max(1000000).optional().describe("页码，从 1 开始")
const limit = z.int().min(1).max(100).optional().describe("每页条数，默认 50，最多 100")
const product = z.object({
  productCode: str.describe("企业库存货号"), name: str.describe("款名"), imageUrl: text.describe("库存参考图地址"),
  cartonQty: num.describe("每箱件数"), moq: num.describe("最小生产件数"), leadTimeDays: num.describe("生产周期，天"),
  stockUpper: num.describe("库存上限，件"), note: text.describe("货号备注"), barcodePrePasted: z.boolean().describe("出厂已预贴条码"),
  enterpriseBarcode: str.describe("库内实物条码，等于货号原文"),
  productionState: str.describe("生产设置 active 持续生产，stopped 停止生产"), shipState: str.describe("发货设置 auto 自动，manual 手动"),
})
export const inventoryStockRow = product.extend({
  quantity: n.describe("主仓可操作余额，件"), totalQty: n.describe("含历史仓在内的自有仓合计，件"),
  producingQty: n.describe("进行中生产单扣除直发和普通入库后的余量，件"), temuStock: n.describe("企业 TEMU 净库存，件"),
  dailySales: n.describe("7 日和 30 日加权日销，件"), availableDays: num.describe("可售天数，缺少有效日销为 null"),
  availableDaysReason: text.describe("缺少可售天数的原因，已计算时为 null"),
  status: str.describe("站内六态库存状态代码"), statusLabel: str.describe("库存状态中文名称"), statusReason: str.describe("按当前库存、销售及企业阈值判定状态的原因"),
})
export const movement = z.object({
  id: id.describe("库存流水 ID"), warehouseId: id.describe("仓库 ID"), warehouseName: str.describe("仓库名称"),
  productCode: str.describe("货号"), type: str.describe("变动类型"), before: n.describe("变动前余额，件"),
  change: n.describe("有符号增减件数"), after: n.describe("变动后余额，件"), boxQty: num.describe("箱数"),
  refType: text.describe("来源类型"), refId: text.describe("来源标识"), reason: text.describe("原因"), createdAt: str.describe("流水时间 ISO 8601"),
})
export const barcodeStores = z.array(id).min(1).max(100).optional().describe("选定且获授商品查询的店铺 ID，传入时展开各 SKU 的 TEMU 实际商品码")
export const barcodeResults = z.array(z.object({
  storeId: id.describe("所选店铺"), storeName: str.describe("店铺名"), status: str.describe("found 有匹配，no_match 已查无匹配，partial 部分完成，unavailable 暂未查成"),
  reason: text.describe("未完成原因"), items: z.array(z.object({
    skuId: str.describe("官方商品 SKU"), spec: text.describe("SKU 规格"), labelCode: str.describe("TEMU 商品码原文，保留前导零"),
  })).describe("该店逐 SKU 码值"),
})).describe("按所选授权店铺分别核对的平台商品码")
const logistics = z.object({
  enabled: z.boolean().describe("企业已启用物流查询"), waybill: z.object({
    carrier: str.describe("承运商代码"), carrierName: str.describe("承运商"), trackingNo: str.describe("当前成品运单号"),
    version: id.describe("运单版本，用于刷新"), checkedAt: text.describe("最近成功查询时间"),
    lastError: text.describe("最近失败原因"), trace: z.object({ status: text.describe("轨迹状态"),
      events: z.array(z.object({ time: str.describe("节点时间"), description: str.describe("节点说明") })).describe("已保存轨迹节点"),
    }).nullable().describe("最近成功取得的轨迹"),
  }).nullable().describe("当前运单，尚未登记或物流未启用时为空"),
})
const order = z.object({
  orderId: id.describe("生产单 ID"), productId: id.describe("商品 ID"), productCode: str.describe("货号"), productName: str.describe("款名"),
  imageUrl: text.describe("商品图片"), factoryId: id.describe("工厂 ID"), factoryCode: str.describe("工厂代号"), factoryName: str.describe("工厂名称"),
  quantity: n.describe("计划生产件数"), shippedQty: n.describe("普通生产入库件数"), directQty: n.describe("已直发件数"), remainQty: n.describe("待收余量"),
  status: str.describe("生产单状态代码"), statusLabel: str.describe("状态名称"), productionDate: str.describe("生产日期"), expectedDate: text.describe("预计交期"),
  factoryBoxQty: num.describe("工厂出货箱数"), factoryShipDate: text.describe("工厂发货日"), packaged: z.boolean().describe("工厂已包装"),
  aux: z.object({ barcode: z.boolean().describe("条码"), manual: z.boolean().describe("说明书"),
    bubble: z.boolean().describe("气泡袋"), warn: z.boolean().describe("警示贴") }).describe("辅料"),
  note: text.describe("生产备注"), createdAt: str.describe("创建时间"), updatedAt: str.describe("更新时间"),
})
const orderId = id.describe("本企业的生产单 ID")
const recordTimes = { createdAt: str.describe("创建时间"), updatedAt: str.describe("更新时间") }
const dateFrom = z.iso.date().optional().describe("北京时间起始业务日，含当天")
const dateTo = z.iso.date().optional().describe("北京时间截止业务日，含当天")
const period = { dateFrom: str.describe("实际起始日"), dateTo: str.describe("实际截止日") }
const pageResults = { total: n.describe("筛选后的记录总数"), nextPage: num.describe("下一页，末页为空") }
const inboundLine = z.strictObject({ productCode: codeInput, quantity: z.int32().positive().describe("本行变动件数"),
  boxQty: z.int32().positive().optional().describe("可选实物箱数") })
const operation = { operationId: id.describe("本连接的操作 UUID，同一业务重试沿用原值"), reason: str.trim().min(1).max(255).describe("业务原因") }
const batchInput = z.strictObject({ ...operation, items: z.array(inboundLine).min(1).max(100).describe("同一方向和原因的 1 到 100 行货号与件数") })
const batchOutput = z.object({ operationId: operation.operationId, warehouseId: id.describe("主仓 ID"), items: z.array(stockReceiptSchema).describe("按输入顺序列出的逐行回执") })
const inventoryGroup = "主仓库存"
const production = { group: inventoryGroup, permission: productionReadScope } as const

export const inventoryActions = {
  inventory_list_production_orders: { ...production, method: "GET", path: "/inventory/production-orders", title: "查询生产单列表",
    description: "按企业、工厂、货号或款名查询生产规划。按生产日期和单号稳定分页。默认进行中，all 包括归档。",
    input: z.strictObject({ group: z.enum(["open","archived","all"]).optional().describe("进行中、归档或全部"), factoryId: id.optional().describe("工厂 ID"),
      productCode: codeInput.optional().describe("精确货号"), search: str.trim().min(1).max(128).optional().describe("货号或款名关键字"), page, limit }),
    output: z.object({ ...pageResults, items: z.array(order).describe("生产单列表") }) },
  inventory_get_production_order: { ...production, method: "GET", path: "/inventory/production-order", title: "查看生产单完整明细",
    description: "按生产单 ID 读取生产、工厂、商品、逐笔直发、入库及冲正流水、成品运单和最近成功保存的轨迹。",
    input: z.strictObject({ orderId }), output: z.object({ order: order.describe("生产单"),
      product: product.extend(recordTimes).describe("商品档案"), factory: z.object({ code: str.describe("工厂代号"), name: str.describe("工厂名称"),
        note: text.describe("工厂备注"), enabled: z.boolean().describe("启用状态"), ...recordTimes }).describe("工厂档案"),
      directShips: z.array(z.object({ id: id.describe("直发记录 ID"), shipDate: str.describe("直发日期"), qty: n.describe("件数"), boxQty: num.describe("箱数"),
        destType: str.describe("目的地类型"), warehouseId: id.nullable().describe("目的仓 ID"), warehouseName: text.describe("目的仓名"),
        temuRef: text.describe("TEMU 关联单据"), note: text.describe("直发备注"), createdAt: str.describe("登记时间") })).describe("逐笔直发"),
      movements: z.array(movement).describe("该单及直发关联的全部库存流水，含冲正"), logistics: logistics.describe("成品物流") }) },
  inventory_refresh_production_logistics: { ...production, method: "POST", path: "/inventory/production-order/logistics/refresh", title: "按生产单刷新物流",
    description: "显式查询指定运单的最新轨迹并保存。重复查询可能消耗企业物流额度，失败时返回上次成功轨迹。",
    input: z.strictObject({ orderId, version: id.optional().describe("详情中的运单版本，省略时使用当前版本"),
      phone: phoneVerificationSchema.optional().describe("承运商要求时提供寄件或收件手机尾四位") }),
    output: z.object({ orderId, refreshed: z.boolean().describe("本次成功刷新"), reason: text.describe("未刷新原因"),
      phoneRequired: z.boolean().describe("需要补充手机尾号"), logistics: logistics.describe("当前可读运单和已保存轨迹") }) },
  inventory_list_movements: { group: inventoryGroup, permission: "inventory.read", method: "GET", path: "/inventory/movements", title: "查询库存出入与流水",
    description: "按北京时间、可选货号和流水类型统计及翻页。默认近 30 天，余额取自查询时点。",
    input: z.strictObject({ productCode: codeInput.optional(), dateFrom, dateTo,
      refType: str.trim().min(1).max(40).optional().describe("来源类型，例如发货单 ship_order"),
      refId: str.trim().min(1).max(128).optional().describe("来源业务标识，例如完整发货单号"), type: str.trim().min(1).max(40).optional().describe("流水类型，例如 return_in 或 ship_deduct"), page, limit }),
    output: z.object({ ...period, ...pageResults, inQty: n.describe("期间入库件数"), outQty: n.describe("期间出库件数"),
      netChange: n.describe("期间净变动"), currentQuantity: n.describe("查询时自有仓合计余额"), asOf: str.describe("余额查询时间"), items: z.array(movement).describe("期间流水") }) },
  inventory_get_analysis: { group: inventoryGroup, permission: "inventory.read", method: "GET", path: "/inventory/analysis", title: "查询库存分析",
    description: "与站内同口径读取本企业近 30 天库存快照、每日出入量和按货号的库存分布。",
    input: z.strictObject({}), output: z.object({ ...period,
      scope: z.literal("enterprise").describe("当前授权连接所属的整个企业"), unit: z.literal("件").describe("库存数量与流量的单位"),
      timeZone: z.literal("Asia/Shanghai").describe("业务日时区"), missingSnapshotDates: z.array(str).describe("缺少日快照的日期"),
      trend: z.array(z.object({ day: str.describe("快照日期"), qty: n.describe("自有仓合计件数") })).describe("库存总量趋势"),
      flowDaily: z.array(z.object({ day: str.describe("北京时间业务日"), inQty: n.describe("入库件数"), outQty: n.describe("出库件数") })).describe("每日出入量"),
      distribution: z.array(z.object({ productCode: str.describe("货号"), name: str.describe("款名"), status: str.describe("库存状态"),
        totalQty: n.describe("自有仓合计"), temuStock: n.describe("TEMU 净库存"), producingQty: n.describe("在产余量") })).describe("各货号分布"),
      statusCounts: z.record(str,n).describe("六种库存状态的货号数") }) },
  inventory_batch_inbound: { group: inventoryGroup, permission: "inventory.inbound", method: "POST", path: "/inventory/inbound/batch",
    title: "批量登记入库", description: "同批在一个事务内登记主仓入库，逐行返回流水。重试沿用原操作号。", input: batchInput, output: batchOutput },
  inventory_batch_outbound: { group: inventoryGroup, permission: "inventory.outbound", method: "POST", path: "/inventory/outbound/batch",
    title: "批量登记出库", description: "同批在一个事务内出库，任一行库存不足则整批回滚。", input: batchInput, output: batchOutput },
  inventory_return_inbound: { group: inventoryGroup, permission: "inventory.inbound", method: "POST", path: "/inventory/inbound/return",
    title: "登记退货入库", description: "按本次实际验收件数记一笔 return_in 主仓流水，重试沿用原操作号。", input: z.strictObject({ ...operation, ...inboundLine.shape }), output: stockReceiptSchema },
} as const
