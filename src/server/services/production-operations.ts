import { and, eq } from "drizzle-orm"
import type { z } from "zod"
import { inventoryFactories as factories, inventoryProducts as products, inventoryProductionOrders as orders, inventoryWarehouses } from "@/db/schema"
import type { productionFactoryShipSchema, productionOrderCreateSchema, productionReceiptSchema, productionSendMaterialsSchema } from "@/server/schemas/inventory"
import { applyMovements, type InventoryTx } from "./inventory-core"
import { saveOrderWaybill } from "./production-logistics"

export function addDays(dateStr: string, days: number | null | undefined) {
  if (!days) return null
  const date = new Date(dateStr + "T00:00:00Z")
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

export async function createOrder(tx: InventoryTx, enterpriseId: string, userId: string | null,
  input: z.output<typeof productionOrderCreateSchema>) {
  const [product] = await tx.select({ lead: products.leadTimeDays, state: products.productionState }).from(products)
    .where(and(eq(products.enterpriseId, enterpriseId), eq(products.id, input.productId))).for("share")
  if (!product) return { ok: false as const, error: "商品档案不存在" }
  if (product.state !== "active") return { ok: false as const, error: "该货号已停产，恢复生产后才能新建生产单" }
  const [factory] = await tx.select({ id: factories.id }).from(factories)
    .where(and(eq(factories.enterpriseId, enterpriseId), eq(factories.id, input.factoryId), eq(factories.enabled, true))).for("share")
  if (!factory) return { ok: false as const, error: "工厂不存在或已停用" }
  const [order] = await tx.insert(orders).values({ ...input, enterpriseId, createdBy: userId,
    expectedDate: addDays(input.productionDate, product.lead) }).returning()
  return { ok: true as const, order: order! }
}

export async function sendMaterials(tx: InventoryTx, enterpriseId: string, input: z.output<typeof productionSendMaterialsSchema>) {
  const { orderId, ...aux } = input
  const [updated] = await tx.update(orders).set({ ...aux, status: "producing", updatedAt: new Date() })
    .where(and(eq(orders.id, orderId), eq(orders.enterpriseId, enterpriseId), eq(orders.status, "materials_pending")))
    .returning({ id: orders.id })
  return updated ? { ok: true as const } : { ok: false as const, error: "仅「待出材料」状态可发材料" }
}

export async function lockOrder(tx: InventoryTx, enterpriseId: string, orderId: string) {
  const [order] = await tx.select().from(orders)
    .where(and(eq(orders.enterpriseId, enterpriseId), eq(orders.id, orderId))).for("update")
  return order
}

export async function registerShipment(tx: InventoryTx, enterpriseId: string, input: z.output<typeof productionFactoryShipSchema>) {
  const { orderId, logistics } = input
  const order = await lockOrder(tx, enterpriseId, orderId)
  if (!order) return { ok: false as const, error: "生产单不存在" }
  if (!canReceive(order)) return { ok: false as const, error: "仅生产中或工厂已发的生产单可登记工厂出货" }
  if (logistics) {
    const error = await saveOrderWaybill(tx, enterpriseId, orderId, logistics.version, logistics.waybill)
    if (error) return { ok: false as const, error }
  }
  await tx.update(orders).set({ status: "factory_shipped", factoryBoxQty: input.boxQty ?? null,
    factoryShipDate: input.shipDate, updatedAt: new Date() }).where(eq(orders.id, orderId))
  return { ok: true as const }
}

export type ProductionOrder = typeof orders.$inferSelect
export const canReceive = (order: Pick<ProductionOrder, "status">) => order.status === "producing" || order.status === "factory_shipped"
export const remaining = (order: Pick<ProductionOrder, "quantity" | "directQty" | "shippedQty">) =>
  order.quantity - order.directQty - order.shippedQty

export async function mainWarehouse(tx: InventoryTx, enterpriseId: string) {
  const [warehouse] = await tx.select({ id: inventoryWarehouses.id, name: inventoryWarehouses.name })
    .from(inventoryWarehouses).where(and(eq(inventoryWarehouses.enterpriseId, enterpriseId), eq(inventoryWarehouses.code, "main"))).for("share")
  return warehouse
}

// Both callers hold the production order row lock until the stock transaction commits.
export async function receiveOrder(tx: InventoryTx, order: ProductionOrder, warehouseId: string, userId: string,
  input: z.output<typeof productionReceiptSchema>) {
  if (!canReceive(order)) return { ok: false as const, error: "仅生产中或工厂已发的生产单可入库" }
  const due = remaining(order)
  if (input.qty > due) return { ok: false as const, error: `入库量超余量：剩余待入库 ${due} 件，本次 ${input.qty} 件` }
  await tx.update(orders).set({ shippedQty: order.shippedQty + input.qty,
    status: input.qty === due ? "received" : order.status, updatedAt: new Date() })
    .where(and(eq(orders.id, order.id), eq(orders.enterpriseId, order.enterpriseId)))
  const [movementId] = await applyMovements(tx, [{
    enterpriseId: order.enterpriseId, productId: order.productId, warehouseId, type: "production_in",
    qtyChange: input.qty, boxQty: input.boxQty ?? null, refType: "production_order", refId: order.id,
    reason: input.note ?? null, createdBy: userId,
  }])
  return { ok: true as const, movementId: movementId! }
}
