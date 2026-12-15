import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { temuProducts, temuShipOrders, temuSkuMaps, type temuStores } from "@/db/schema/temu"
import { batchApplyTemuStockingAction } from "@/server/actions/temu-fulfillment"
import { getTemuVideoResultAction, publishFromTemplateAction, submitProductCarouselAction, submitProductVideoAction } from "@/server/actions/temu-publish"
import { addShipStagingAction, createShipOrderAction, getMallAddressesAction, getReceiveAddressesAction, sendPackingAction } from "@/server/actions/temu-ship"
import { runAuthorizedTemuQuery } from "@/server/services/temu-query-scope"
import { temuWriteActions, type TemuWriteAction } from "@/lib/open-platform/temu-write-catalog"
import { OpenApiError } from "./access"

type Store = typeof temuStores.$inferSelect
type BusinessResult = { receipt: Record<string, unknown>; rejected?: OpenApiError; awaitingEvidence?: boolean }

function checked<T extends { ok: boolean; error?: string }>(result: T): Exclude<T, { ok: false }> {
  if (result.ok) return result as Exclude<T, { ok: false }>
  const error = result.error ?? ""
  if (error.includes("单据已操作或正在处理中")) {
    throw new OpenApiError(409, "shipment_creation_in_progress", "备货单正在建单或之前的结果待核实，请先查发货单，勿重复创建")
  }
  if (/最低件数|每个包裹.*最少|单包.*至少/.test(error)) {
    throw new OpenApiError(409, "minimum_package_quantity", "TEMU 要求该单分箱中单 SKU 每箱至少 5 件，箱内可省略数量为 0 的 SKU")
  }
  if (/库存不足/.test(error)) throw new OpenApiError(409, "insufficient_stock", "企业主仓库存不足，发货尚未提交")
  if (/模板不存在|模板已删除/.test(error)) throw new OpenApiError(404, "not_found", "本企业没有可用的发品模板")
  if (/模板|尺寸图|轮播图|包装照片/.test(error)) throw new OpenApiError(409, "publish_precheck_failed", "模板或素材未通过站内发品校验，请在发品工作台核对")
  throw new OpenApiError(422, "temu_action_failed", "该动作未通过业务校验，请在 TEMU 工作台核对单据、素材与接口权限")
}

async function requireStoreProduct(storeId: string, productId: string) {
  const [product] = await db.select({ id: temuProducts.id }).from(temuProducts)
    .where(and(eq(temuProducts.storeId, storeId), eq(temuProducts.productId, productId))).limit(1)
  if (!product) throw new OpenApiError(404, "not_found", "本店未同步到该商品")
}

async function verifyStockingSkus(storeId: string, skcId: string, skuIds: string[]) {
  const [product] = await db.select({ id: temuProducts.id }).from(temuProducts)
    .where(and(eq(temuProducts.storeId, storeId), eq(temuProducts.productSkcId, skcId))).limit(1)
  const skus = await db.select({ skuId: temuSkuMaps.skuId }).from(temuSkuMaps)
    .where(and(eq(temuSkuMaps.storeId, storeId), eq(temuSkuMaps.skcId, skcId), inArray(temuSkuMaps.skuId, skuIds)))
  if (!product || skus.length !== skuIds.length) {
    throw new OpenApiError(404, "not_found", "本店未同步到此商品或其选中的 SKU")
  }
}

function shippingRead<T>(store: Store, work: () => Promise<T>) {
  return runAuthorizedTemuQuery({ store, tab: "temu_ship", warehouseRead: false }, work)
}

async function deliveryAddress(store: Store, preferred?: number) {
  const list = checked(await shippingRead(store, () => getMallAddressesAction(store.id))).rows
  const selected = preferred ? list.find(row => row.id === preferred) : list.find(row => row.isDefault) ?? (list.length === 1 ? list[0] : undefined)
  if (!selected) throw new OpenApiError(409, "shipping_address_unavailable", "请选择本店发货地址或在网站设置默认地址")
  return selected.id
}

export async function applyTemuBusinessWrite(action: TemuWriteAction, store: Store, raw: unknown): Promise<BusinessResult> {
  const storeId = store.id

  switch (action) {
    case "temu_apply_stocking": {
      const { productSkcId, skuIds, quantity } = temuWriteActions[action].input.parse(raw)
      await verifyStockingSkus(storeId, String(productSkcId), skuIds)
      const result = checked(await batchApplyTemuStockingAction({ store: storeId, items: [{ productSkcId, skuIds, quantity }] }))
      if (result.results[0]?.ok !== true) throw new OpenApiError(422, "stocking_rejected", "TEMU 未确认该商品的备货申报")
      return { receipt: { productSkcId, skuIds, quantity } }
    }
    case "temu_stage_purchase_orders": {
      const { subPurchaseOrderSns } = temuWriteActions[action].input.parse(raw)
      const result = checked(await addShipStagingAction({ store: storeId, subPurchaseOrderSns }))
      const known = new Set(subPurchaseOrderSns)
      const receipt = { subPurchaseOrderSns, joined: result.joined, rejectedSns: result.errors.map(entry => entry.sn).filter(sn => known.has(sn)) }
      if (result.errors.some(entry => !known.has(entry.sn))) return { receipt: { subPurchaseOrderSns }, awaitingEvidence: true }
      return { receipt, ...(result.joined.length ? {} : {
        rejected: new OpenApiError(422, "staging_rejected", "没有备货单成功加入发货台"),
      }) }
    }
    case "temu_create_ship_order": {
      const input = temuWriteActions[action].input.parse(raw)
      const { order } = input
      const addressId = await deliveryAddress(store, input.deliveryAddressId)
      const result = checked(await shippingRead(store, () => getReceiveAddressesAction({ store: storeId, subPurchaseOrderSns: [order.subPurchaseOrderSn] })))
      const matched = result.groups.filter(group => group.subPurchaseOrderSns.includes(order.subPurchaseOrderSn) &&
        (input.subWarehouseId === undefined || group.subWarehouseId === input.subWarehouseId))
      if (matched.length !== 1) throw new OpenApiError(409, "receiving_warehouse_unavailable", "请先加入本店发货台，并在多仓时指定正确的收货仓")
      const { subWarehouseId, receiveAddress } = matched[0]!
      const created = checked(await createShipOrderAction({ store: storeId, groups: [{
        subWarehouseId, deliveryAddressId: addressId, orders: [order],
        receiveAddressInfo: {
          receiverName: receiveAddress.receiverName ?? "", phone: receiveAddress.phone ?? "",
          provinceName: receiveAddress.provinceName ?? "", provinceCode: receiveAddress.provinceCode ?? 0,
          cityName: receiveAddress.cityName ?? "", cityCode: receiveAddress.cityCode ?? 0,
          districtName: receiveAddress.districtName ?? "", districtCode: receiveAddress.districtCode ?? 0,
          detailAddress: receiveAddress.detailAddress ?? "",
        },
      }] }))
      return { receipt: { subPurchaseOrderSn: order.subPurchaseOrderSn, deliveryOrderSns: created.deliveryOrderSns,
        followUpRequired: !!created.warning } }
    }
    case "temu_confirm_shipment": {
      const { deliveryOrderSns, deliveryAddressId, payload, predictPackageVolume } = temuWriteActions[action].input.parse(raw)
      const rows = await db.select({
        status: temuShipOrders.status, addressId: temuShipOrders.deliveryAddressId,
        factoryDirect: temuShipOrders.factoryDirect, reconcileState: temuShipOrders.inventoryReconcileState,
      }).from(temuShipOrders).where(and(eq(temuShipOrders.storeId, storeId), inArray(temuShipOrders.deliveryOrderSn, deliveryOrderSns)))
      if (rows.length !== deliveryOrderSns.length) throw new OpenApiError(404, "not_found", "本店缺少所选发货单，请先同步发货单")
      if (rows.some(row => row.status !== 0 || row.reconcileState === "submitted" || row.reconcileState === "pending")) {
        throw new OpenApiError(409, "shipment_already_submitted", "所选单据中有状态待核实或已推进的发货单，请先查原回执")
      }
      if (rows.some(row => row.addressId !== null && row.addressId !== deliveryAddressId)) {
        throw new OpenApiError(409, "shipping_address_unavailable", "所选发货单与发货地址不一致")
      }
      const factoryDirect = rows.every(row => row.factoryDirect === true)
      if (!factoryDirect && rows.some(row => row.factoryDirect === true)) {
        throw new OpenApiError(409, "mixed_shipments", "工厂直发和普通主仓发货需要分别确认")
      }
      await deliveryAddress(store, deliveryAddressId)
      const response = await sendPackingAction({ store: storeId, deliveryOrderSns, deliveryAddressId, payload, factoryDirect, predictPackageVolume })
      if (!response.ok && "code" in response && response.code === "shipment_already_submitted") {
        throw new OpenApiError(409, response.code, response.error)
      }
      const result = checked(response)
      return { receipt: { deliveryOrderSns, expressBatchSn: result.expressBatchSn, followUpRequired: !!result.warning } }
    }
    case "temu_publish_from_template": {
      const { templateId, overrides } = temuWriteActions[action].input.parse(raw)
      if (store.mallType === "semi") throw new OpenApiError(409, "unsupported_store", "当前模板发品支持全托店铺")
      const result = checked(await publishFromTemplateAction({ storeId, templateId, overrides }))
      return { receipt: { templateId, productId: result.productId ?? null }, awaitingEvidence: !result.productId }
    }
    case "temu_update_carousel": {
      const { productId, imageUrls } = temuWriteActions[action].input.parse(raw)
      await requireStoreProduct(storeId, productId)
      checked(await submitProductCarouselAction({ storeId, productId, imageUrls }))
      return { receipt: { productId, imageCount: imageUrls.length, mediaStatus: "submitted" } }
    }
    case "temu_update_video": {
      const { productId, vid, slot } = temuWriteActions[action].input.parse(raw)
      await requireStoreProduct(storeId, productId)
      const { video } = checked(await runAuthorizedTemuQuery({ store, tab: "temu_products", warehouseRead: false },
        () => getTemuVideoResultAction({ store: storeId, vid })))
      if (!video) throw new OpenApiError(409, "video_processing", "目标店铺的视频尚在转码，请查询状态后再提交挂载")
      checked(await submitProductVideoAction({ storeId, productId, slot, video }))
      return { receipt: { productId, vid, slot, mediaStatus: "submitted" } }
    }
  }
}
