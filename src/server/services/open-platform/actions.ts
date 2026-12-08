import { and, asc, eq, gt } from "drizzle-orm"
import { db } from "@/db/client"
import { inventoryProducts, inventoryStocks } from "@/db/schema"
import { inventoryScopeOptions, openActions, type OpenAction } from "@/lib/open-platform/catalog"
import { OpenApiError, type OpenRequest } from "./access"
import { getMainWarehouse } from "@/server/services/inventory-core"
import { executeStockWrite } from "./stock-operations"
import { getOperationReceipt } from "./operation-receipts"
import { queueTemuOperation } from "./temu-operations"
import { isTemuWriteAction } from "@/lib/open-platform/temu-write-catalog"
import { isTemuAction } from "@/lib/open-platform/temu-catalog"
import { executeTemuQuery } from "./temu-queries"

export async function executeOpenAction(context: OpenRequest, action: OpenAction, input: unknown) {
  context.action = action
  const { actor } = context
  const permission = openActions[action].permission
  if (permission && !actor.scopes.includes(permission)) {
    throw new OpenApiError(403, "permission_denied", "当前密钥未获此操作授权")
  }
  if (action === "access_get_scope") {
    openActions[action].input.parse(input)
    const warehouse = inventoryScopeOptions.some(option => actor.scopes.includes(option.value)) ? await getMainWarehouse(actor.enterpriseId) : null
    return { requestId: context.requestId, data: { name: actor.name, permissions: actor.scopes, warehouse, stores: actor.stores } }
  }
  if (isTemuWriteAction(action)) return { requestId: context.requestId, data: await queueTemuOperation(context, action, input) }
  if (isTemuAction(action)) return { requestId: context.requestId, data: await executeTemuQuery(context, action, input) }
  if (action === "operations_get_receipt") return { requestId: context.requestId, data: await getOperationReceipt(context, input) }
  if (action === "inventory_inbound" || action === "inventory_outbound" || action === "inventory_stocktake") {
    return { requestId: context.requestId, data: await executeStockWrite(context, action, input) }
  }
  const warehouse = await getMainWarehouse(actor.enterpriseId)
  if (!warehouse) throw new OpenApiError(409, "warehouse_unavailable", "本企业主仓尚未初始化")
  const base = db.select({ productCode: inventoryProducts.productCode, name: inventoryProducts.name,
    quantity: inventoryStocks.qty }).from(inventoryProducts)
    .leftJoin(inventoryStocks, and(eq(inventoryStocks.enterpriseId, actor.enterpriseId),
      eq(inventoryStocks.productId, inventoryProducts.id), eq(inventoryStocks.warehouseId, warehouse.id)))
  const tenant = eq(inventoryProducts.enterpriseId, actor.enterpriseId)
  if (action === "inventory_get_stock") {
    const { productCode } = openActions[action].input.parse(input)
    const [row] = await base.where(and(tenant, eq(inventoryProducts.productCode, productCode))).limit(1)
    if (!row) throw new OpenApiError(404, "not_found", "本企业未找到该货号")
    context.target = row.productCode
    return { requestId: context.requestId, data: { warehouse, item: { ...row, quantity: row.quantity ?? 0 } } }
  }
  const { cursor, limit = 50 } = openActions[action].input.parse(input)
  const rows = await base.where(and(tenant, cursor ? gt(inventoryProducts.productCode, cursor) : undefined))
    .orderBy(asc(inventoryProducts.productCode)).limit(limit + 1)
  const items = rows.slice(0, limit).map(row => ({ ...row, quantity: row.quantity ?? 0 }))
  context.target = warehouse.id
  const nextCursor = rows.length > limit ? items[items.length - 1]!.productCode : null
  return { requestId: context.requestId, data: { warehouse, items, nextCursor } }
}
