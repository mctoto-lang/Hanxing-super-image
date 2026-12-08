import { createHash } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { db } from "@/db/client"
import { inventoryMovements, inventoryProducts, inventoryWarehouses } from "@/db/schema/inventory"
import { openOperations } from "@/db/schema/open-platform"
import { openActions, stockReceiptSchema } from "@/lib/open-platform/catalog"
import { applyMovements, lockStockBalance, type InventoryTx } from "@/server/services/inventory-core"
import { OpenApiError, type OpenRequest } from "./access"
import { operationIdentity } from "./operation-receipts"

export type StockWrite = "inventory_inbound" | "inventory_outbound" | "inventory_stocktake"
type StockInput = ReturnType<(typeof openActions)[StockWrite]["input"]["parse"]>
type Operation = typeof openOperations.$inferSelect

async function changeStock(tx: InventoryTx, enterpriseId: string, refId: string, action: StockWrite, input: StockInput) {
  const [product] = await tx.select({ id: inventoryProducts.id }).from(inventoryProducts)
    .where(and(eq(inventoryProducts.enterpriseId, enterpriseId), eq(inventoryProducts.productCode, input.productCode))).limit(1)
  if (!product) throw new OpenApiError(404, "not_found", "本企业未找到此货号")
  const [warehouse] = await tx.select({ id: inventoryWarehouses.id }).from(inventoryWarehouses)
    .where(and(eq(inventoryWarehouses.enterpriseId, enterpriseId), eq(inventoryWarehouses.code, "main"))).limit(1)
  if (!warehouse) throw new OpenApiError(409, "warehouse_unavailable", "本企业主仓尚未初始化")
  const target = { enterpriseId, productId: product.id, warehouseId: warehouse.id }
  const { qty: before } = await lockStockBalance(tx, target)
  if ("expectedQuantity" in input && before !== input.expectedQuantity) {
    throw new OpenApiError(409, "balance_changed", "主仓余额已变动，请重新核对余额并用新的操作号提交")
  }
  const after = "countedQuantity" in input ? input.countedQuantity : before + (action === "inventory_inbound" ? input.quantity : -input.quantity)
  if (after < 0) throw new OpenApiError(409, "insufficient_stock", "主仓库存不足")
  if (after > 2147483647) throw new OpenApiError(409, "quantity_overflow", "变动后库存超过允许范围")
  const change = after - before
  if (change > 2147483647 || change < -2147483648) throw new OpenApiError(409, "quantity_overflow", "本次变动数量超过允许范围")
  let movementId: string | null = null
  if (change !== 0) {
    const type = action === "inventory_inbound" ? "manual_in" : action === "inventory_outbound" ? "manual_out" : "stocktake"
    await applyMovements(tx, [{ ...target, type, qtyChange: change, reason: input.reason, refType: "open_platform", refId }])
    const [movement] = await tx.select({ id: inventoryMovements.id }).from(inventoryMovements)
      .where(and(eq(inventoryMovements.enterpriseId, enterpriseId), eq(inventoryMovements.refType, "open_platform"), eq(inventoryMovements.refId, refId))).limit(1)
    if (!movement) throw new Error("未找到本操作的库存流水")
    movementId = movement.id
  }
  return { operationId: input.operationId, productCode: input.productCode, warehouseId: warehouse.id, before, after, change, movementId }
}

export async function executeStockWrite(context: OpenRequest, action: StockWrite, raw: unknown) {
  const input = openActions[action].input.parse(raw)
  const { operationId, ...parameters } = input
  const { actor } = context
  context.operationId = operationId
  context.target = input.productCode
  const parameterHash = createHash("sha256").update(JSON.stringify(parameters)).digest("hex")
  const outcome = await db.transaction(async tx => {
    const [claim] = await tx.insert(openOperations).values({ enterpriseId: actor.enterpriseId, connectionId: actor.connectionId,
      operationId, action, parameterHash, state: "pending" }).onConflictDoNothing({
      target: [openOperations.enterpriseId, openOperations.connectionId, openOperations.operationId],
    }).returning({ id: openOperations.id })
    if (!claim) {
      const [previous] = await tx.select().from(openOperations).where(operationIdentity(actor, operationId)).limit(1)
      if (!previous || previous.action !== action || previous.parameterHash !== parameterHash) {
        throw new OpenApiError(409, "operation_conflict", "此操作号已用于其他动作或参数")
      }
      return previous
    }
    let update: Pick<Operation, "state" | "receipt" | "error">
    try {
      // A rejected adjustment rolls back the balance/ledger savepoint but retains its immutable rejection receipt.
      const receipt = await tx.transaction(savepoint => changeStock(savepoint, actor.enterpriseId, claim.id, action, input))
      update = { state: "succeeded", receipt, error: null }
    } catch (error) {
      if (!(error instanceof OpenApiError)) throw error
      update = { state: "rejected", receipt: null, error: { status: error.status, code: error.code, message: error.message } }
    }
    const [saved] = await tx.update(openOperations).set({ ...update, updatedAt: new Date() }).where(eq(openOperations.id, claim.id)).returning()
    return saved!
  })
  if (outcome.error) throw new OpenApiError(outcome.error.status, outcome.error.code, outcome.error.message)
  if (outcome.state !== "succeeded") throw new OpenApiError(409, "operation_pending", "请通过操作编号查询处理结果")
  return stockReceiptSchema.parse(outcome.receipt)
}
