import { z } from "zod"
import { productionFactoryShipSchema, productionOrderCreateSchema, productionSendMaterialsSchema } from "@/server/schemas/inventory"
import { codeInput } from "./inventory-catalog"
import { temuWriteActions } from "./temu-write-catalog"
import { logisticsTools, type LogisticsTool } from "./shipment-logistics"

const paging = {
  page: z.int().min(1).max(100000).optional().describe("页码，从 1 开始"),
  limit: z.int().min(1).max(100).optional().describe("每页条数，默认 50"),
}
const search = z.string().trim().min(1).max(80).optional().describe("名称或代号关键词")
const pageInfo = { nextPage: z.int().nullable().describe("下一页，末页为空") }
const storeId = z.uuid().describe("已获当前动作授权的店铺 ID")
const sn = z.string().trim().min(1).max(64).describe("已加入发货台的备货子单号")
const ship = temuWriteActions.temu_create_ship_order.input.shape
const read = { group: "TEMU 履约", tab: "temu_ship", readOnly: true } as const
const time = z.string().describe("查询时间 ISO 8601")
const nullable = z.string().nullable()
const num = z.number().nullable()

export const mcpTemuTools = {
  temu_list_stockable_products: {
    ...read, tab: "temu_purchase", permission: "temu.stockable.read", title: "查询可申报商品",
    description: "按店铺查询在售商品与 SKU 申报标记。仅为同步快照，缺失为未知，不探测实时申报上限。",
    input: z.strictObject({ storeId, search, onlyCanPurchase: z.boolean().optional(), ...paging }),
    output: z.object({ storeId, ...pageInfo, items: z.array(z.object({
      productSkcId: z.string(), productName: nullable, productCode: nullable, capturedAt: nullable,
      skus: z.array(z.object({ skuId: z.string(), className: nullable, canPurchase: z.boolean().nullable() })),
    })) }),
  },
  temu_list_ship_staging: {
    ...read, permission: "temu.staging.read", title: "查询发货台",
    description: "按本店子单号、货号查询发货台及 SKU 可发上限。complete 为 false 时请按子单号缩小范围。",
    input: z.strictObject({ storeId, subPurchaseOrderSn: sn.optional(), productCode: codeInput.optional(), ...paging }),
    output: z.object({ storeId, ...pageInfo, queriedAt: time, complete: z.boolean(), items: z.array(z.object({
      subPurchaseOrderSn: sn, productName: nullable, skcExtCode: nullable, subWarehouseName: nullable,
      purchaseQuantity: num, actualDeliveredNum: num, skus: z.array(z.object({
        productSkuId: z.number(), skuDeliveryQuantityMaxLimit: num, productSkuPurchaseQuantity: num,
      })),
    })) }),
  },
  temu_list_receiving_warehouses: {
    ...read, permission: "temu.receiving_warehouses.read", title: "查询可选收货仓",
    description: "按已加入发货台的子单查询平台收货仓编号。与卖家发货地址不同，多仓须明确选择。",
    input: z.strictObject({ storeId, subPurchaseOrderSn: sn }),
    output: z.object({ storeId, subPurchaseOrderSn: sn, queriedAt: time,
      items: z.array(z.object({ subWarehouseId: z.number(), name: nullable })) }),
  },
  temu_precheck_ship_order: {
    ...read, permission: "temu.shipments.precheck", title: "预检发货单",
    description: "使用建单参数核对发货台、可发上限、分箱和地址，不创建单据。无法核实时不能视为通过。",
    input: z.strictObject({ storeId, order: ship.order, subWarehouseId: ship.subWarehouseId, deliveryAddressId: ship.deliveryAddressId }),
    output: z.object({ storeId, queriedAt: time, status: z.enum(["passed","blocked","unknown"]),
      issues: z.array(z.object({ field: z.string(), message: z.string() })) }),
  },
} as const

export const receiptRequestScope = "inventory.production.receipt.request"
export const adviceScope = "inventory.replenishment.read"
const production = { group: "生产管理", readOnly: false } as const
const operationId = z.uuid().describe("本连接的操作号，同一业务重试沿用原编号和参数")
const orderId = z.uuid().describe("本企业生产单 ID")
const editResult = z.object({ operationId, orderId, status: z.string() })
const qty = z.int32().positive()
export const mcpInventoryTools = {
  inventory_get_replenishment_advice: {
    group: "主仓库存", readOnly: true, permission: adviceScope, title: "查询补货建议",
    description: "同时需要查询库存权限。按企业汇总，含 TEMU 净库存及加权日销。仅供参考，不创建生产单。",
    input: z.strictObject({ productCode: codeInput.optional(), bufferDays: z.int().min(0).max(60).optional().describe("缓冲天数，默认 7"), ...paging }),
    output: z.object({ ...pageInfo, bufferDays: z.number(), items: z.array(z.object({
      productCode: codeInput, name: z.string(), totalQty: z.number(), producingQty: z.number(), temuStock: z.number(),
      dailySales: z.number(), leadTimeDays: num, stockUpper: num, moq: num, cartonQty: num, targetQty: num,
      suggestQty: z.number(), confirmationReasons: z.array(z.string()).describe("非空时须逐行确认，不纳入全选"), expectedDate: nullable, stagnant: z.boolean(),
    })) }),
  },
  inventory_list_factories: {
    ...production, readOnly: true, permission: "inventory.factories.read", title: "查询启用工厂",
    description: "按代号或名称查询本企业启用的工厂，返回可用于建单的工厂 ID。",
    input: z.strictObject({ search, ...paging }),
    output: z.object({ ...pageInfo, items: z.array(z.object({ factoryId: z.uuid(), code: z.string(), name: z.string() })) }),
  },
  inventory_create_production_order: {
    ...production, permission: "inventory.production.create", title: "创建生产单",
    description: "用户在对话中确认货号、工厂、数量和生产日期后提交。仅限本企业在产货号及启用工厂。",
    input: productionOrderCreateSchema.omit({ productId: true }).extend({ operationId, productCode: codeInput,
      quantity: qty, productionDate: z.iso.date() }).strict(),
    output: editResult.extend({ expectedDate: nullable }),
  },
  inventory_send_production_materials: {
    ...production, permission: "inventory.production.materials", title: "登记发材料",
    description: "用户在对话中确认辅料后，将待出材料的生产单转为生产中，不扣减主仓成品。",
    input: productionSendMaterialsSchema.extend({ operationId, orderId }).strict(), output: editResult,
  },
  inventory_register_factory_shipment: {
    ...production, permission: "inventory.production.shipment", title: "登记工厂发货",
    description: "用户在对话中确认日期、箱数及运单后登记。重复登记会覆盖，须先核对新旧值。",
    input: productionFactoryShipSchema.extend({ operationId, orderId, shipDate: z.iso.date(), boxQty: qty.nullish() }).strict(),
    output: editResult.extend({ shipDate: z.string(), boxQty: num }),
  },
  inventory_request_production_receipt: {
    ...production, permission: receiptRequestScope, title: "申请生产收货",
    description: "仅提交收货申请，指定成员须在星图生产规划中核对并确认后才入库。不得用普通主仓入库代替。按原操作号回查。",
    input: z.strictObject({ operationId, orderId, qty: qty.describe("本批实收件数"), boxQty: qty.optional(),
      reason: z.string().trim().min(1).max(255).describe("入库原因，建议注明批次") }),
    output: z.object({ operationId, orderId, applicationId: z.uuid(), qty, phase: z.enum(["awaiting_site_review","received","refused","invalidated"]), movementId: z.uuid().optional() }),
  },
} as const

export const businessTools = { ...mcpTemuTools, ...logisticsTools, ...mcpInventoryTools }
export type BusinessTool = keyof typeof businessTools
export type InventoryTool = keyof typeof mcpInventoryTools
export type ProductionWrite = { [K in InventoryTool]: (typeof mcpInventoryTools)[K]["readOnly"] extends false ? K : never }[InventoryTool]
export const businessNames = Object.keys(businessTools) as BusinessTool[]
export function isBusinessTool(name: string): name is BusinessTool { return Object.hasOwn(businessTools, name) }
export function isMcpTemu(name: string): name is keyof typeof mcpTemuTools | LogisticsTool {
  return Object.hasOwn(mcpTemuTools, name) || Object.hasOwn(logisticsTools, name)
}
export function isProductionWrite(name: string): name is ProductionWrite {
  return isBusinessTool(name) && !isMcpTemu(name) && !mcpInventoryTools[name].readOnly
}
export const businessScopes = Object.values(mcpInventoryTools).map(tool => ({ value: tool.permission, label: tool.title }))
export function inboundWarning(scopes: string[]) {
  return scopes.includes("inventory.inbound") && scopes.includes(receiptRequestScope)
}
export const inboundNotice = "该连接还能直接办理普通入库。生产到货请按单申请收货，同一批货不要再做普通入库。"
