import { z } from "zod"
import { mcpTemuTools } from "./mcp-business"
import { logisticsTools, previewLogistics, waybillSuffix, type LogisticsTool } from "./shipment-logistics"
import type { TemuTabModule } from "@/db/schema/_shared"
import { temuProductFiltersSchema } from "@/server/schemas/temu"
import { days, inspectionInput, inspectionOutput, numeric, page, purchaseInput, purchaseOutput, returnInput,
  returnOutput, serial, storeId, text, total } from "./fulfillment-schemas"
import { reconcileShipmentAction } from "./shipment-reconciliation"
import { temuVideoInput, temuWriteActions, type TemuWriteAction } from "./temu-write-catalog"

const limit = z.number().int().min(1).max(100).optional().describe("返回条数，默认 20，最多 100")
const metric = (label: string) => z.object({
  value: numeric(label), delta: numeric("相对对照期的变化百分比，10 表示增长 10%，缺少对照或分母为零时为空"),
}).describe(label + "及其变化")
const filters = temuProductFiltersSchema.shape
const saleMeaning = "SKC 站点状态：on 为在售（1 或历史值 11），off 为明确未上架（0）或已下架。缺少依据、未识别状态或在售与下架标记冲突时为 unknown"

export const sharedTemuActions = {
  temu_get_overview: {
    group: "TEMU 经营", method: "GET", tab: "temu_overview", permission: "temu.overview.read", title: "查询店铺经营概览", path: "/temu/overview",
    description: "读取店铺销量、预估销售额及趋势。省略 storeId 时汇总获授概览权限的店铺。",
    input: z.strictObject({ storeId: storeId.optional().describe("授权店铺 ID；省略时汇总获准查询概览的店铺") }),
    output: z.object({ storeId: storeId.nullable().describe("指定店铺 ID，跨店汇总时为 null"),
      storeIds: z.array(storeId).describe("实际参与统计的授权店铺 ID"), dataThrough: text("最新业务日 YYYY-MM-DD"),
      productCount: z.number().int().describe("统计范围内的商品记录数"), cards: z.object({
        todaySales: metric("当日销量，件"), sevenDaySales: metric("近七日销量，件"), thirtyDaySales: metric("近三十日销量，件"),
        estSalesAmount: metric("当日预估销售额，人民币元") }).describe("店铺经营指标"),
      trend: z.array(z.object({ date: z.string().describe("业务日 YYYY-MM-DD"), saleVolume: numeric("当日销量，件"),
        sevenDays: numeric("该日对应的近七日销量，件") })).describe("按业务日排列的销量趋势") }),
  },
  temu_list_products: {
    group: "TEMU 经营", method: "GET", tab: "temu_products", permission: "temu.products.read", title: "查询商品、SKU 销量和库存", path: "/temu/products",
    description: "按授权店铺、SKC 在售状态和商品标识组合查询，先筛选再分页，每页 20 条。返回商品网址、主图、规格与销售快照。主仓余额另需主仓读取授权。",
    input: z.strictObject({ storeId, page, saleStatus: filters.saleStatus.describe(saleMeaning),
      search: z.string().trim().min(1).max(100).optional().describe("按货号、SKC、SPU、前台商品 ID 或名称模糊匹配。精确查 SKU 请传 skuId"),
      skcId: filters.skcId.describe("SKC 编号，按数字字符串精确匹配"), skuId: filters.skuId.describe("SKU 编号，优先使用本店规格映射，缺映射时匹配最近销售快照"),
      spuId: filters.spuId.describe("SPU 编号，即 productId，按数字字符串精确匹配"), productCode: filters.productCode.describe("商家货号，单值精确匹配") }),
    output: z.object({ storeId, page: z.number().int().describe("当前页，从 1 开始，每页 20 条"), total,
      items: z.array(z.object({
        skcId: z.string().describe("该款色的 SKC 编号"), productCode: text("商家货号"), name: text("商品名称"),
        productId: text("供货商品编号 SPU，可传 spuId 精确查询"), goodsId: text("TEMU 消费端商品编号"),
        productUrl: text("根据已知 goodsId 生成的 TEMU 商品网址，页面可见性取决于站点及商品状态"),
        imageUrl: text("当前商品主图 URL。已换图时只使用新图或其转存副本，无可用地址时为 null。短时链接过期后重新查询"),
        category: text("商品类目"), siteNames: text("绑定站点名称"), lifecycleStatus: text("商品生命周期状态名称"),
        saleStatus: filters.saleStatus.unwrap().describe(saleMeaning), skcStatus: numeric("SKC 站点原始状态码"), removeStatus: numeric("下架标记原值，0 正常、1 已下架"),
        supplierPrice: numeric("SKC 申报供货价，人民币分"), catalogSeenAt: z.iso.datetime().describe("目录最近采集时间，ISO 8601 UTC"),
        salesThrough: z.iso.datetime().nullable().describe("本款最新销售快照时间，ISO 8601 UTC；无快照为 null"),
        todaySales: numeric("本日销量，件。仅旧快照或本日快照未报销量时按 0 计，无快照时为 null"),
        temuAvailable: numeric("TEMU 平台仓可用库存，件，有快照时未报数量按 0 计"), shipped: numeric("已发货库存，件，有快照时未报数量按 0 计"),
        sevenDaySales: numeric("快照近七日销量，件"), thirtyDaySales: numeric("快照近三十日销量，件"),
        mappedSkuIds: z.array(z.string()).describe("本店已记录的该 SKC 的 SKU 编号，可用于精确查货，即使无销售快照也可有值"),
        warehouseStockQty: numeric("匹配货号的主仓余额，件；未匹配为空").optional().describe("主仓余额，件。无主仓读取授权时省略，未匹配货号为 null"),
        skus: z.array(z.object({ skuId: text("SKU 编号"), skuCode: text("规格货号"), spec: text("规格名称或颜色尺码"),
          supplierPrice: numeric("SKU 申报供货价，分"), todaySales: numeric("规格快照当日销量，件"),
          available: numeric("规格在 TEMU 仓内的可用库存，件") })).describe("最新销售快照中的规格行，无明细时为空数组"),
      })).describe("符合全部条件的 SKC 记录") }),
  },
  temu_get_ad_report: {
    group: "TEMU 经营", method: "GET", tab: "temu_ads", permission: "temu.ads.read", title: "查询广告日报", path: "/temu/ads/report",
    description: "按店读取窗口内已同步的广告日报，注明汇总与商品行各自的金额单位。",
    input: z.strictObject({ storeId, days: days.optional().describe("日报窗口天数，默认 7 天，可选 1、7、30") }),
    output: z.object({ storeId, dataThrough: text("窗口内有数据的最近业务日"), days: z.number().describe("实际查询窗口天数"),
      cards: z.object({ totalSpend: numeric("广告总花费，元"), salesAmount: numeric("推广销售额，元"), roas: numeric("推广销售额与花费之比"),
        costPerOrder: numeric("每笔订单成交花费，元") }).describe("店铺广告汇总"),
      items: z.array(z.object({ productId: z.string().describe("推广商品 SPU 编号"), adSpend: numeric("商品推广花费，分"),
        orderPayAmt: numeric("推广订单申报价销售额，分"), roas: numeric("销售额与花费之比"), imprCnt: numeric("广告曝光次数"),
        clkCnt: numeric("广告点击次数") })).describe("窗口内汇总的推广商品，最多 100 项") }),
  },
  temu_list_price_reviews: {
    group: "TEMU 经营", method: "GET", tab: "temu_price", permission: "temu.price_reviews.read", title: "查询核价单", path: "/temu/price-reviews",
    description: "全托店核价单，沿用站内 30 秒缓存，最多 200 行。价格以分计。",
    input: z.strictObject({ storeId, status: z.enum(["pending","supplier","passed","rejected","discarded","syncing"]).optional()
      .describe("省略为全部。pending 待核价、supplier 待供应商确认、passed 通过、rejected 驳回、discarded 废弃、syncing 价格同步中") }),
    output: z.object({ storeId, items: z.array(z.object({ orderId: z.number().describe("核价单编号"), status: z.number().describe("核价进度码，中文含义见 statusLabel"),
      statusLabel: z.string().describe("核价进度中文名称"), supplyPrice: numeric("申报供货价，分"),
      priceCurrency: text("价格币种代码"), suggestSupplyPrice: numeric("建议供货价，分"), skuIds: z.array(z.string()).describe("涉及的 SKU 编号") })).describe("该店符合条件的核价单") }),
  },
  temu_list_purchase_orders: {
    group: "TEMU 履约", method: "GET", tab: "temu_purchase", permission: "temu.purchase.read", title: "查询备货单", path: "/temu/purchase-orders",
    description: "按店铺、备货类型、今日可发标记和单号筛选。逐批读取 nextPage 至 null，空批次也可能有下一页。todayCanDeliver 为 null 时不能列入今日可发。",
    input: purchaseInput, output: purchaseOutput,
  },
  temu_list_shipments: {
    group: "TEMU 履约", method: "GET", tab: "temu_ship", permission: "temu.shipments.read", title: "查询发货单", path: "/temu/shipments",
    description: "返回预约取货、装箱发货和采集时间。pickup 按北京时间预约日，shipping 按预约日优先、无预约按装箱日统计。只查所选店铺，跨店同单去重后分页。",
    input: z.strictObject({ storeId: storeId.optional().describe("单一授权店铺，与 storeIds 二选一"),
      storeIds: z.array(storeId).min(1).max(100).optional().describe("所选授权店铺 ID，多店按发货单号去重"),
      view: z.enum(["pickup","shipping"]).optional().describe("pickup 预约取货，shipping 发货统计，省略时保留普通列表"),
      date: z.iso.date().optional().describe("业务日 YYYY-MM-DD，选视图后默认北京时间今天"), page, deliveryOrderSn: serial("发货单号"), subPurchaseOrderSn: serial("备货子单号"), expressDeliverySn: serial("快递运单号") }).superRefine((v, ctx) => {
      if (Boolean(v.storeId) === Boolean(v.storeIds)) ctx.addIssue({code:"custom",message:"请选择一个店铺参数"})
      if (v.date && !v.view) ctx.addIssue({code:"custom",message:"日期筛选需要指定查询视图"})
    }),
    output: z.object({ storeId: storeId.nullable().describe("单店 ID，多店时为空"), storeIds: z.array(storeId).describe("实际所选店铺"),
      businessDate: text("本次筛选的北京时间业务日"), total, nextPage: numeric("下一页，末页为空"),
      totalPackages: numeric("全部匹配单的已知箱数之和"), totalUnits: numeric("全部匹配单的已知商品件数之和"),
      items: z.array(z.object({ storeId: storeId.describe("此发货单所选快照的操作店铺"), deliveryOrderSn: z.string().describe("发货单号"), subPurchaseOrderSn: text("来源备货子单号"),
      status: numeric("发货单进度码"), statusLabel: text("发货单状态中文名"), productName: text("商品名称"), productSkcId: text("SKC 编号"),
      expressCompany: text("快递公司"), expressDeliverySn: text("快递运单号"), deliveryAddressId: numeric("发货地址 ID"), packageCount: numeric("包裹数量，箱"),
      expectPickUpGoodsTime: text("预约取货时间 ISO 8601 UTC"), deliverTime: text("装箱发货时间 ISO 8601 UTC"),
      dateBasis: text("统计日期依据 pickup 预约取货，packing 装箱发货"), businessDate: text("按该单日期依据计算的北京时间日期"),
      capturedAt: z.iso.datetime().describe("星图采集该发货单的时间，UTC") })).describe("当前页的发货单记录") }),
  },
  temu_list_inspections: {
    group: "TEMU 履约", method: "GET", tab: "temu_qc", permission: "temu.inspections.read", title: "查询质检单", path: "/temu/inspections",
    description: "按质检结果更新时间、采购单、SKU、SKC 和结果筛选。SPU 和货号按每页 20 条的来源记录筛选，需沿 nextPage 翻页。省略日期读全部时间。view=exceptions 会按同店子单核实缺少结论的行，返回依据及待核实原因。单独用 qcBillId 读取历史、规格、疵点与证据图。",
    input: inspectionInput, output: inspectionOutput,
  },
  temu_list_returns: {
    group: "TEMU 履约", method: "GET", tab: "temu_return", permission: "temu.returns.read", title: "查询退供包裹", path: "/temu/returns",
    description: "平台仓退回商家的退供包裹与商品明细。默认查北京时间近 7 天的出库记录。待提货且缺少出库时间的包裹可能不在窗口内。可按包裹号、运单号或备货子单号展开商品。",
    input: returnInput, output: returnOutput,
  },
  temu_list_publish_templates: {
    group: "TEMU 发品", method: "GET", tab: "temu_publish", permission: "temu.templates.read", title: "查询可用发品模板", path: "/temu/publish/templates",
    description: "对已授权的全托店，读取本企业已启用的非服饰发品模板。",
    input: z.strictObject({ storeId, limit }), output: z.object({ storeId, items: z.array(z.object({ id: z.uuid().describe("发品模板 ID"),
      name: z.string().describe("模板名称"), leafCategoryId: z.number().describe("发布用叶子类目 ID"), updatedAt: z.iso.datetime().describe("模板更新时间，UTC") })).describe("可用于本店的有效模板") }),
  },
  temu_list_publish_records: {
    group: "TEMU 发品", method: "GET", tab: "temu_publish", permission: "temu.publish_records.read", title: "查询店铺发品记录", path: "/temu/publish/records",
    description: "按店读取网站记录的模板发布结果和 TEMU 返回的商品 ID。",
    input: z.strictObject({ storeId, limit }), output: z.object({ storeId, items: z.array(z.object({ id: z.uuid().describe("发布记录 ID"),
      templateId: z.uuid().describe("所用发品模板 ID"), status: z.string().describe("发品任务状态：pending 待确认、success 成功、failed 失败"),
      productId: text("发布返回的 SPU 编号"), title: text("发品标题"), createdAt: z.iso.datetime().describe("发品记录创建时间，UTC") })).describe("按创建时间从新到旧排列的发品记录") }),
  },
  temu_get_shipping_addresses: {
    group: "TEMU 履约", method: "GET", tab: "temu_ship", permission: "temu.shipping_addresses.read", title: "查询本店发货地址选项",
    path: "/temu/shipments/addresses", description: "返回本店可用的发货地址 ID、标签与默认标记。",
    input: z.strictObject({ storeId }), output: z.object({ storeId, items: z.array(z.object({ id: z.number().describe("本店卖家发货地址 ID"),
      label: z.string().describe("地址展示名称"), isDefault: z.boolean().describe("是否为店铺默认发货地址") })).describe("该店可用的发货地址选项") }),
  },
  temu_get_video_status: {
    group: "TEMU 素材", method: "GET", tab: "temu_products", permission: "temu.media.video.read", title: "查询 TEMU 视频转码状态",
    path: "/temu/media/video-status", description: "查询目标店铺已上传视频的转码状态。ready 表示可提交视频挂载。",
    input: temuVideoInput, output: z.object({ storeId, vid: z.string().describe("目标店铺的素材视频 ID"),
      status: z.enum(["processing","ready"]).describe("processing 等待转码，ready 可提交挂载"), width: numeric("已转码宽度，像素"), height: numeric("已转码高度，像素") }),
  },
  temu_reconcile_shipment_inventory: reconcileShipmentAction,
  ...temuWriteActions,
} as const

const shipments = sharedTemuActions.temu_list_shipments
export const mcpListShipments = {
  ...shipments,
  description: shipments.description + " MCP 可传 expressDeliverySnSuffix 查运单后 4 或 5 位。尾号仅用于查候选，须读完分页并核对完整运单、操作店铺和批次，不能凭尾号提交改约。",
  input: shipments.input.safeExtend({ expressDeliverySnSuffix: waybillSuffix.optional() })
    .refine(q => !(q.expressDeliverySn && q.expressDeliverySnSuffix), "完整快递运单号与尾号不能同时传入"),
  output: shipments.output.extend({ items: z.array(shipments.output.shape.items.element.extend({
    expressBatchSn: text("MCP 返回的发货批次号，改约前须重新预览核对整批"),
  })).describe("当前页的发货单记录") }),
}
export const temuActions = { ...sharedTemuActions, ...mcpTemuTools, ...logisticsTools }
export type TemuAction = keyof typeof temuActions
export type TemuQueryAction = Exclude<TemuAction, TemuWriteAction | LogisticsTool | "temu_reconcile_shipment_inventory">
export const temuActionNames = Object.keys(sharedTemuActions) as (keyof typeof sharedTemuActions)[]
// Preview follows the change grant. Reading history is an independent store grant.
export const managedTemuActions = Object.keys(temuActions).filter(name => name !== previewLogistics) as TemuAction[]
export type StoreGrant = { storeId: string; action: TemuAction }
export type TemuAppGrant = { appId: string; action: TemuAction }
export type StoreAccess = { id: string; name: string; actions: TemuAction[] }

export function isTemuAction(value: string): value is TemuAction { return Object.hasOwn(temuActions, value) }
export function enabledTemuActions(canAccess: (tab: TemuTabModule | "temu") => boolean) {
  return canAccess("temu") ? managedTemuActions.filter(name => canAccess(temuActions[name].tab)) : []
}
