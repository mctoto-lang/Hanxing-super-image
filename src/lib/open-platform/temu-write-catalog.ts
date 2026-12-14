import { z } from "zod"
import { temuShipCreateOrderSchema, temuShipSendActionSchema } from "@/server/schemas/temu"
import { openOperationResult } from "./operation-receipts"
import { changeLogistics, logisticsTools } from "./shipment-logistics"
export { openOperationResult } from "./operation-receipts"

const storeId = z.uuid().describe("该连接已获当前动作授权的 TEMU 店铺 ID")
const operationId = z.uuid().describe("客户端为本笔业务生成的 UUID。回查或重试使用原编号和原入参")
const orderSn = z.string().trim().min(1).max(64)
const platformId = z.int().positive()
const skuId = z.string().regex(/^[1-9]\d{0,15}$/).refine(id => Number.isSafeInteger(Number(id)))
const productId = z.string().trim().regex(/^\d{1,32}$/).describe("商品查询返回的 productId")
const writeFields = { operationId, storeId }
const shipGroup = temuShipCreateOrderSchema.shape.groups.element
const orderDetails = shipGroup.shape.orders.element
const openShipOrder = orderDetails.strict().extend({
  deliverOrderDetailInfos: orderDetails.shape.deliverOrderDetailInfos.describe("本次发货的 SKU ID 和各 SKU 总件数"),
  packageInfos: orderDetails.shape.packageInfos.describe("每箱的 SKU 与件数。每个 SKU 分箱合计须等于本次发货件数"),
})
const orderList = z.array(orderSn).min(1).max(50).refine(sns => new Set(sns).size === sns.length)
const videoId = z.string().trim().min(1).max(200).describe("在目标店铺上传视频后由 TEMU 返回的 vid")

export function isTemuImageUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.port && !url.username && !url.password &&
      (url.hostname.endsWith(".kwcdn.com") || url.hostname.endsWith(".temu.com"))
  } catch {
    return false
  }
}
const temuImage = z.string().max(1500).refine(isTemuImageUrl).describe("TEMU 图床返回的 HTTPS 图片地址")
const overrides = z.strictObject({
  title: z.string().trim().min(1).max(500).optional().describe("新建商品的标题"),
  imageUrls: z.array(temuImage).min(1).max(20).optional(),
  dimensionImageUrl: temuImage.optional(),
  declaredPriceFen: z.int().min(1).max(100_000_000).optional(),
  extCode: z.string().trim().max(64).optional(),
}).optional()

export const temuWriteActions = {
  temu_apply_stocking: {
    method: "POST", group: "TEMU 履约", tab: "temu_purchase", permission: "temu.stocking.apply", path: "/temu/purchase-orders/apply",
    title: "申报 TEMU 备货", description: "为本店已同步商品申报备货。回执中的 accepted 表示 TEMU 受理，备货单生成后可在备货单查询中查看。",
    input: z.strictObject({ ...writeFields, productSkcId: platformId, skuIds: z.array(skuId).min(1).max(50)
      .refine(ids => new Set(ids).size === ids.length), quantity: z.int().min(1).max(100_000).describe("每个 SKU 的备货件数") }),
    output: openOperationResult,
  },
  temu_stage_purchase_orders: {
    method: "POST", group: "TEMU 履约", tab: "temu_purchase", permission: "temu.purchase.stage", path: "/temu/purchase-orders/stage",
    title: "备货单加入发货台", description: "按店铺把备货单加入发货台。回执分别列出已加入和被拒绝的单号。",
    input: z.strictObject({ ...writeFields, subPurchaseOrderSns: orderList }), output: openOperationResult,
  },
  temu_create_ship_order: {
    method: "POST", group: "TEMU 履约", tab: "temu_ship", permission: "temu.shipments.create", path: "/temu/shipments/create",
    title: "创建 TEMU 发货单", description: "为已加入发货台的备货单创建发货单。网站核对收货仓、发货地址和分箱。官方受理但缺少单号时，回执进入待核实。",
    input: z.strictObject({ ...writeFields, order: openShipOrder, subWarehouseId: platformId.optional().describe("有多个收货仓时须指定"),
      deliveryAddressId: platformId.optional().describe("本店卖家发货地址 ID，省略时使用本店默认地址") }), output: openOperationResult,
  },
  temu_confirm_shipment: {
    method: "POST", group: "TEMU 履约", tab: "temu_ship", permission: "temu.shipments.confirm", path: "/temu/shipments/confirm",
    title: "确认 TEMU 装箱发货", description: "在站内打印箱唛后确认本店待装箱发货单，沿用主仓库存检查和扣减。工厂直发根据站内单据标记判定。",
    input: z.strictObject({ ...writeFields, deliveryOrderSns: orderList, deliveryAddressId: platformId,
      payload: temuShipSendActionSchema.shape.payload.describe("物流方式与站内对应的送货、揽收或快递参数"),
      predictPackageVolume: temuShipSendActionSchema.shape.predictPackageVolume }), output: openOperationResult,
  },
  temu_publish_from_template: {
    method: "POST", group: "TEMU 发品", tab: "temu_publish", permission: "temu.templates.publish", path: "/temu/publish/from-template",
    title: "按模板发布 TEMU 新品", description: "使用企业有效模板向已授权全托店提交非服饰新品。成功回执提供商品 ID。商品审核状态仍以 TEMU 为准。",
    input: z.strictObject({ ...writeFields, templateId: z.uuid(), overrides }), output: openOperationResult,
  },
  temu_update_carousel: {
    method: "POST", group: "TEMU 素材", tab: "temu_products", permission: "temu.media.carousel.update", path: "/temu/media/carousel",
    title: "更换 TEMU 商品轮播图", description: "按给定顺序提交整组轮播图，第一张为主图。目标商品须已同步到该店铺。",
    input: z.strictObject({ ...writeFields, productId, imageUrls: z.array(temuImage).min(5).max(30) }), output: openOperationResult,
  },
  temu_update_video: {
    method: "POST", group: "TEMU 素材", tab: "temu_products", permission: "temu.media.video.update", path: "/temu/media/video",
    title: "更换 TEMU 商品视频", description: "在目标店铺上传并转码视频后，提交 vid 与挂载位置。网站从 TEMU 获取转码结果并提交给本店商品。",
    input: z.strictObject({ ...writeFields, productId, vid: videoId, slot: z.enum(["carousel", "detail"]) }), output: openOperationResult,
  },
} as const

export type TemuWriteAction = keyof typeof temuWriteActions
export function isTemuWriteAction(action: string): action is TemuWriteAction { return Object.hasOwn(temuWriteActions, action) }

// The worker consumes both transports. Keep the HTTP action directory separate.
export const queuedTemuActions = { ...temuWriteActions, [changeLogistics]: logisticsTools[changeLogistics] }
export type QueuedTemuAction = keyof typeof queuedTemuActions
export function isQueuedTemuAction(action: string): action is QueuedTemuAction { return Object.hasOwn(queuedTemuActions, action) }

export const temuVideoInput = z.strictObject({ storeId, vid: videoId })
