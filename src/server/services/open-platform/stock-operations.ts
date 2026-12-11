import { and, asc, eq, inArray } from "drizzle-orm"
import { inventoryProducts, inventoryWarehouses } from "@/db/schema/inventory"
import { openActions } from "@/lib/open-platform/catalog"
import { applyMovements, lockStockBalance, type MovementType } from "@/server/services/inventory-core"
import { OpenApiError, type OpenRequest } from "./access"
import { runLocalOperation } from "./local-operation"

export type StockWrite = "inventory_inbound" | "inventory_outbound" | "inventory_stocktake" | "inventory_return_inbound" |
  "inventory_batch_inbound" | "inventory_batch_outbound"

export function isStockWrite(action: string): action is StockWrite {
  return Object.hasOwn(types, action)
}

const types = {
  inventory_inbound: "manual_in", inventory_batch_inbound: "manual_in", inventory_return_inbound: "return_in",
  inventory_outbound: "manual_out", inventory_batch_outbound: "manual_out", inventory_stocktake: "stocktake",
} satisfies Record<StockWrite, MovementType>

export async function executeStockWrite(context: OpenRequest, action: StockWrite, raw: unknown) {
  const input = openActions[action].input.parse(raw)
  const lines = "items" in input ? input.items : [input]
  const enterpriseId = context.actor.enterpriseId
  context.target = lines.length === 1 ? lines[0]!.productCode : "主仓 · " + lines.length + " 行"
  const receipt = await runLocalOperation(context, action, input, async (tx, refId) => {
    const [warehouse] = await tx.select({ id: inventoryWarehouses.id }).from(inventoryWarehouses)
      .where(and(eq(inventoryWarehouses.enterpriseId, enterpriseId), eq(inventoryWarehouses.code, "main"))).limit(1)
    if (!warehouse) throw new OpenApiError(409, "warehouse_unavailable", "本企业主仓尚未初始化")
    const rows = await tx.select({ id: inventoryProducts.id, code: inventoryProducts.productCode }).from(inventoryProducts)
      .where(and(eq(inventoryProducts.enterpriseId, enterpriseId), inArray(inventoryProducts.productCode, lines.map(l => l.productCode))))
      .orderBy(asc(inventoryProducts.id))
    const products = new Map(rows.map(p => [p.code, p.id]))
    const missing = lines.find(line => !products.has(line.productCode))
    if (missing) throw new OpenApiError(404, "not_found", "本企业未找到货号 " + missing.productCode)
    const warehouseId = warehouse.id
    const balances = new Map<string, number>()
    for (const product of rows) {
      const balance = await lockStockBalance(tx, { enterpriseId, warehouseId, productId: product.id })
      balances.set(product.id, balance.qty)
    }
    const items = []
    for (const line of lines) {
      const productId = products.get(line.productCode)!
      const before = balances.get(productId)!
      if ("expectedQuantity" in line && line.expectedQuantity !== before) {
        throw new OpenApiError(409, "balance_changed", "主仓余额已变动，请重新核对余额并用新的操作号提交")
      }
      const type = types[action]
      const after = "countedQuantity" in line ? line.countedQuantity : before + (type === "manual_out" ? -line.quantity : line.quantity)
      if (after < 0) throw new OpenApiError(409, "insufficient_stock", "货号 " + line.productCode + " 库存不足，缺 " + (-after) + " 件")
      const change = after - before
      if (after > 2147483647 || change > 2147483647 || change < -2147483648) throw new OpenApiError(409, "quantity_overflow", "库存数量超过允许范围")
      const ids = change ? await applyMovements(tx, [{ enterpriseId, warehouseId, productId, type, qtyChange: change,
        boxQty: "boxQty" in line ? line.boxQty : null, reason: input.reason, refType: "open_platform", refId }]) : []
      items.push({ operationId: input.operationId, productCode: line.productCode, warehouseId, before, after, change, movementId: ids[0] ?? null })
      balances.set(productId, after)
    }
    return "items" in input ? { operationId: input.operationId, warehouseId, items } : items[0]!
  })
  return openActions[action].output.parse(receipt)
}
