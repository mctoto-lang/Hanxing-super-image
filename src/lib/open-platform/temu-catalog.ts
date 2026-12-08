import { z } from "zod"
import type { TemuTabModule } from "@/db/schema/_shared"
import { temuVideoInput, temuWriteActions, type TemuWriteAction } from "./temu-write-catalog"

const storeId = z.uuid().describe("连接授权范围中的 TEMU 店铺 ID")
const page = z.number().int().min(1).max(200).optional().describe("页码，从 1 开始")
const limit = z.number().int().min(1).max(100).optional().describe("返回条数，默认 20，最多 100")
const text = z.string().nullable()
const number = z.number().nullable()
const sales = z.object({ value: number, delta: number })

export const temuActions = {
  temu_get_overview: {
    group: "TEMU 经营", method: "GET", tab: "temu_overview", permission: "temu.overview.read", title: "查询店铺经营概览", path: "/temu/overview",
    description: "读取店铺工作台的销量、预估销售额及趋势。省略 storeId 时按获授概览权限的店铺集合汇总，storeIds 表明实际范围。dataThrough 为最新业务日期。",
    input: z.strictObject({ storeId: storeId.optional() }), output: z.object({ storeId: storeId.nullable(), storeIds: z.array(storeId), dataThrough: text, productCount: z.number().int(), cards: z.object({
      todaySales: sales, sevenDaySales: sales, thirtyDaySales: sales, estSalesAmount: sales }),
      trend: z.array(z.object({ date: z.string(), saleVolume: number, sevenDays: number })) }),
  },
  temu_list_products: {
    group: "TEMU 经营", method: "GET", tab: "temu_products", permission: "temu.products.read", title: "查询商品、SKU 销量和库存", path: "/temu/products",
    description: "按店分页，每页 20 条。销量和 TEMU 库存沿用工作台销售数据源，salesThrough 是相应货品最新销售快照时间。另获主仓读取权限时可见 warehouseStockQty。",
    input: z.strictObject({ storeId, page, search: z.string().trim().min(1).max(100).optional().describe("货号、SKC、SPU 或商品名") }),
    output: z.object({ storeId, page: z.number().int(), items: z.array(z.object({ skcId: z.string(), productCode: text, name: text, productId: text,
      catalogSeenAt: z.iso.datetime(), salesThrough: z.iso.datetime().nullable(), todaySales: number, temuAvailable: number, shipped: number,
      warehouseStockQty: number.optional(), skus: z.array(z.object({ skuId: text, todaySales: number, available: number })) })) }),
  },
  temu_get_ad_report: {
    group: "TEMU 经营", method: "GET", tab: "temu_ads", permission: "temu.ads.read", title: "查询广告日报", path: "/temu/ads/report",
    description: "按店读取工作台已同步的广告日报。dataThrough 是查询窗口内有数据的最近日期。",
    input: z.strictObject({ storeId, days: z.union([z.literal(1), z.literal(7), z.literal(30)]).optional().describe("日报窗口，默认 7 天") }),
    output: z.object({ storeId, dataThrough: text, days: z.number(), cards: z.object({ totalSpend: number, salesAmount: number, roas: number, costPerOrder: number }),
      items: z.array(z.object({ productId: z.string(), adSpend: number, orderPayAmt: number, roas: number, imprCnt: number, clkCnt: number })) }),
  },
  temu_list_price_reviews: {
    group: "TEMU 经营", method: "GET", tab: "temu_price", permission: "temu.price_reviews.read", title: "查询核价单", path: "/temu/price-reviews",
    description: "全托店核价单，沿用站内 30 秒缓存，最多 200 行。价格以分计。",
    input: z.strictObject({ storeId, status: z.enum(["pending","supplier","passed","rejected","discarded","syncing"]).optional() }),
    output: z.object({ storeId, items: z.array(z.object({ orderId: z.number(), status: z.number(), statusLabel: z.string(), supplyPrice: number,
      priceCurrency: text, suggestSupplyPrice: number, skuIds: z.array(z.string()) })) }),
  },
  temu_list_purchase_orders: {
    group: "TEMU 履约", method: "GET", tab: "temu_purchase", permission: "temu.purchase.read", title: "查询备货单", path: "/temu/purchase-orders",
    description: "按店查询 TEMU 备货单并复用工作台 30 秒缓存，默认返回待办单。",
    input: z.strictObject({ storeId, status: z.enum(["todo","shipped","closed","all"]).optional() }),
    output: z.object({ storeId, total: z.number(), items: z.array(z.object({ subPurchaseOrderSn: z.string(), productSn: text, productName: text,
      status: z.number(), statusLabel: z.string(), stockingType: z.number(), purchaseTotal: z.number(), deliverTotal: z.number(),
      skuRows: z.array(z.object({ productSkuId: z.string(), purchaseQuantity: number, deliverQuantity: number })) })) }),
  },
  temu_list_shipments: {
    group: "TEMU 履约", method: "GET", tab: "temu_ship", permission: "temu.shipments.read", title: "查询发货单", path: "/temu/shipments",
    description: "读取当前店铺已同步的发货单和采集时间。可按发货单号或来源备货单号回查。",
    input: z.strictObject({ storeId, page, deliveryOrderSn: z.string().trim().min(1).max(64).optional(),
      subPurchaseOrderSn: z.string().trim().min(1).max(64).optional() }),
    output: z.object({ storeId, total: z.number(), items: z.array(z.object({ deliveryOrderSn: z.string(), subPurchaseOrderSn: text,
      status: number, productName: text, deliveryAddressId: number, packageCount: number, capturedAt: z.iso.datetime() })) }),
  },
  temu_list_inspections: {
    group: "TEMU 履约", method: "GET", tab: "temu_qc", permission: "temu.inspections.read", title: "查询质检单", path: "/temu/inspections",
    description: "按店查询质检列表，沿用工作台 30 秒缓存，每页 20 条。",
    input: z.strictObject({ storeId, page, result: z.union([z.literal(1),z.literal(2)]).optional().describe("1 为合格，2 为不合格") }),
    output: z.object({ storeId, total: z.number(), items: z.array(z.object({ qcBillId: number, productSkuId: text, productSkcId: text,
      purchaseNo: text, qcResultUpdateTime: text, skuQcResult: number })) }),
  },
  temu_list_returns: {
    group: "TEMU 履约", method: "GET", tab: "temu_return", permission: "temu.returns.read", title: "查询退供包裹", path: "/temu/returns",
    description: "读取授权店铺近 7 天的退供包裹，沿用工作台日期口径和分页缓存。每页 20 条。",
    input: z.strictObject({ storeId, page, status: z.enum(["1","2"]).optional().describe("1 待提货，2 已出库") }),
    output: z.object({ storeId, total: z.number(), items: z.array(z.object({ returnSupplierPackageNo: text, purchaseSubOrderSn: text,
      expressDeliverySn: text, returnSupplierQuantity: number, outboundTime: number, packageStatusDesc: text })) }),
  },
  temu_list_publish_templates: {
    group: "TEMU 发品", method: "GET", tab: "temu_publish", permission: "temu.templates.read", title: "查询可用发品模板", path: "/temu/publish/templates",
    description: "对已授权的全托店，读取本企业已启用的非服饰发品模板。updatedAt 是模板最近更新时间。",
    input: z.strictObject({ storeId, limit }), output: z.object({ storeId, items: z.array(z.object({ id: z.uuid(), name: z.string(), leafCategoryId: z.number(), updatedAt: z.iso.datetime() })) }),
  },
  temu_list_publish_records: {
    group: "TEMU 发品", method: "GET", tab: "temu_publish", permission: "temu.publish_records.read", title: "查询店铺发品记录", path: "/temu/publish/records",
    description: "按店读取网站记录的模板发布结果和 TEMU 返回的商品 ID。",
    input: z.strictObject({ storeId, limit }), output: z.object({ storeId, items: z.array(z.object({ id: z.uuid(), templateId: z.uuid(), status: z.string(), productId: text, title: text, createdAt: z.iso.datetime() })) }),
  },
  temu_get_shipping_addresses: {
    group: "TEMU 履约", method: "GET", tab: "temu_ship", permission: "temu.shipping_addresses.read", title: "查询本店发货地址选项",
    path: "/temu/shipments/addresses", description: "返回本店可用的发货地址 ID、标签与默认标记。",
    input: z.strictObject({ storeId }), output: z.object({ storeId, items: z.array(z.object({ id: z.number(), label: z.string(), isDefault: z.boolean() })) }),
  },
  temu_get_video_status: {
    group: "TEMU 素材", method: "GET", tab: "temu_products", permission: "temu.media.video.read", title: "查询 TEMU 视频转码状态",
    path: "/temu/media/video-status", description: "查询目标店铺已上传视频的转码状态。ready 表示可提交视频挂载。",
    input: temuVideoInput, output: z.object({ storeId, vid: z.string(), status: z.enum(["processing", "ready"]), width: number, height: number }),
  },
  ...temuWriteActions,
} as const

export type TemuAction = keyof typeof temuActions
export type TemuQueryAction = Exclude<TemuAction, TemuWriteAction>
export const temuActionNames = Object.keys(temuActions) as TemuAction[]
export type StoreGrant = { storeId: string; action: TemuAction }
export type TemuAppGrant = { appId: string; action: TemuAction }
export type StoreAccess = { id: string; name: string; actions: TemuAction[] }

export function isTemuAction(value: string): value is TemuAction { return Object.hasOwn(temuActions, value) }
export function enabledTemuActions(canAccess: (tab: TemuTabModule | "temu") => boolean) {
  return canAccess("temu") ? temuActionNames.filter(name => canAccess(temuActions[name].tab)) : []
}
