import { inventoryScopeOptions, openActions, type OpenAction } from "@/lib/open-platform/catalog"
import { OpenApiError, type OpenRequest } from "./access"
import { getMainWarehouse } from "@/server/services/inventory-core"
import { executeStockWrite, isStockWrite } from "./stock-operations"
import { getOperationReceipt } from "./operation-receipts"
import { queueTemuOperation } from "./temu-operations"
import { isTemuWriteAction } from "@/lib/open-platform/temu-write-catalog"
import { isTemuAction } from "@/lib/open-platform/temu-catalog"
import { executeTemuQuery } from "./temu-queries"
import { readOpenStock, openMovements, openAnalysis } from "./inventory-reads"
import { productionQuery } from "./production-queries"
import { reconcileShipmentStock } from "./shipment-reconciliation"
import { productionReadScope } from "@/lib/open-platform/inventory-catalog"

export async function executeOpenAction(context: OpenRequest, action: OpenAction, input: unknown) {
  context.action = action
  const { actor } = context
  const permission = openActions[action].permission
  if (permission && !actor.scopes.includes(permission)) {
    throw new OpenApiError(403, "permission_denied", "当前密钥未获此操作授权")
  }
  if (action === "access_get_scope") {
    openActions[action].input.parse(input)
    const warehouse = inventoryScopeOptions.some(option => option.value !== productionReadScope && actor.scopes.includes(option.value)) ? await getMainWarehouse(actor.enterpriseId) : null
    return { requestId: context.requestId, data: { name: actor.name, permissions: actor.scopes, warehouse, stores: actor.stores } }
  }
  if (action === "temu_reconcile_shipment_inventory") return { requestId: context.requestId, data: await reconcileShipmentStock(context, input) }
  if (isTemuWriteAction(action)) return { requestId: context.requestId, data: await queueTemuOperation(context, action, input) }
  if (isTemuAction(action)) return { requestId: context.requestId, data: await executeTemuQuery(context, action, input) }
  if (action === "operations_get_receipt") return { requestId: context.requestId, data: await getOperationReceipt(context, input) }
  if (isStockWrite(action)) return { requestId: context.requestId, data: await executeStockWrite(context, action, input) }
  if (action === "inventory_list_movements") return { requestId: context.requestId, data: await openMovements(context, input) }
  if (action === "inventory_get_analysis") {
    openActions[action].input.parse(input)
    return { requestId: context.requestId, data: await openAnalysis(actor.enterpriseId) }
  }
  if (action === "inventory_list_stock" || action === "inventory_get_stock") {
    return { requestId: context.requestId, data: await readOpenStock(context, action, input) }
  }
  return { requestId: context.requestId, data: await productionQuery(context, action, input) }
}
