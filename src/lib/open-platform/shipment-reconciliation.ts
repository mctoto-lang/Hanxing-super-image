import { z } from "zod"

export const reconcileAction = "temu_reconcile_shipment_inventory"
export const reconciliationShortages = z.array(z.object({
  productCode: z.string().describe("库存货号"), needed: z.number().describe("整批应扣件数"), available: z.number().describe("主仓可用件数"),
})).describe("整批预检缺口，件")
export const reconciliationEntry = z.object({
  storeId: z.uuid().describe("本单的授权操作店铺"), deliveryOrderSn: z.string().describe("物理发货单号"),
  status: z.enum(["deducted","already_deducted","skipped","pending_verification"]).describe("本次已扣、此前已扣、已跳过或待核实"),
  reason: z.string().nullable().describe("跳过或待核实的原因"),
  movements: z.array(z.object({
    movementId: z.uuid().describe("扣减流水 ID"), productCode: z.string().describe("实际扣减货号"),
    before: z.number().describe("扣减前件数"), change: z.number().describe("有符号扣减量"), after: z.number().describe("扣减后件数"),
  })).describe("本单各货号对应的库存流水"),
})
export const reconciliationOutcome = z.enum(["completed","partial","blocked","needs_review"]).describe("全部已处理、部分完成、库存缺口阻断或需要核实")

export const reconcileShipmentAction = {
  method: "POST", group: "TEMU 履约", tab: "temu_ship", permission: "temu.shipments.reconcile_stock",
  path: "/temu/shipments/reconcile-stock", title: "发货库存补扣",
  description: "同一连接须具备主仓登记出库与每个目标店铺的发货库存补扣授权。只补已确认且应扣库存的物理发货单。支持按原操作号回查逐单结果。",
  input: z.strictObject({ operationId: z.uuid().describe("操作 UUID，重试沿用原编号和参数"),
    orders: z.array(z.strictObject({ storeId: z.uuid().describe("单据所属操作店铺"),
      deliveryOrderSn: z.string().trim().min(1).max(64).describe("完整发货单号") })).min(1).max(100).describe("用户确认的发货单清单") }),
  output: z.object({ operationId: z.uuid().describe("操作号"), warehouseId: z.uuid().describe("主仓 ID"),
    outcome: reconciliationOutcome, shortages: reconciliationShortages,
    items: z.array(reconciliationEntry).describe("每张物理发货单的结果和实际库存流水") }),
} as const
