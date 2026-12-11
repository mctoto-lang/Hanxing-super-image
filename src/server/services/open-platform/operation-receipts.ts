import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { openOperations } from "@/db/schema/open-platform"
import { temuShipOrders } from "@/db/schema/temu"
import { reconcileAction, reconcileShipmentAction } from "@/lib/open-platform/shipment-reconciliation"
import { isOpenAction, openActions } from "@/lib/open-platform/catalog"
import { isTemuWriteAction } from "@/lib/open-platform/temu-write-catalog"
import { shipmentConfirmed } from "@/server/services/inventory-core"
import { assertReconcileStores, lockReconcileAuthorization, OpenApiError, type OpenActor, type OpenRequest } from "./access"

export type OperationRow = typeof openOperations.$inferSelect

export function operationIdentity(actor: Pick<OpenActor, "enterpriseId" | "connectionId">, id: string) {
  return and(eq(openOperations.enterpriseId, actor.enterpriseId), eq(openOperations.connectionId, actor.connectionId),
    eq(openOperations.operationId, id))
}

export function operationResponse(row: OperationRow) {
  return { operationId: row.operationId, action: row.action, ...(row.storeId ? { storeId: row.storeId } : {}),
    state: row.state, receipt: row.receipt, error: row.error }
}

export async function getOperationReceipt(context: OpenRequest, raw: unknown) {
  const { operationId } = openActions.operations_get_receipt.input.parse(raw)
  context.operationId = operationId
  const [row] = await db.select().from(openOperations).where(operationIdentity(context.actor, operationId)).limit(1)
  if (!row || !isOpenAction(row.action)) throw new OpenApiError(404, "not_found", "本连接没有该操作")
  const scope = openActions[row.action].permission
  if (scope && !context.actor.scopes.includes(scope)) throw new OpenApiError(403, "permission_denied", "当前连接无此业务的授权")

  if (row.action === reconcileAction) {
    const input = reconcileShipmentAction.input.safeParse({ ...row.payload, operationId })
    if (!input.success) throw new OpenApiError(403, "store_permission_denied", "无法核实回执的操作店铺")
    assertReconcileStores(context.actor, input.data.orders)
    const ids = [...new Set(input.data.orders.map(order => order.storeId))]
    await db.transaction(tx => lockReconcileAuthorization(tx, context.actor, ids))
  }
  if (isTemuWriteAction(row.action)) {
    const { action, storeId } = row
    if (!storeId || !context.actor.stores.some(store => store.id === storeId && store.actions.includes(action))) {
      throw new OpenApiError(403, "store_permission_denied", "当前连接在此店铺无此动作授权")
    }
    context.storeId = storeId
  }

  const response = operationResponse(row)
  if (row.storeId && row.receipt && row.state !== "pending" && row.state !== "rejected" &&
    (row.action === "temu_create_ship_order" || row.action === "temu_confirm_shipment")) {
    const sns = Array.isArray(row.receipt.deliveryOrderSns)
      ? row.receipt.deliveryOrderSns.filter((sn): sn is string => typeof sn === "string").slice(0, 50) : []
    const purchaseSn = typeof row.receipt.subPurchaseOrderSn === "string" ? row.receipt.subPurchaseOrderSn : null
    if (sns.length || purchaseSn) {
      const observed = await db.select({
        deliveryOrderSn: temuShipOrders.deliveryOrderSn, status: temuShipOrders.status, capturedAt: temuShipOrders.capturedAt,
        confirmed: shipmentConfirmed(), inventoryReconcileState: temuShipOrders.inventoryReconcileState,
      }).from(temuShipOrders).where(and(eq(temuShipOrders.storeId, row.storeId),
        sns.length ? inArray(temuShipOrders.deliveryOrderSn, sns) : eq(temuShipOrders.subPurchaseOrderSn, purchaseSn!),
      )).limit(50)
      return { ...response, receipt: { ...row.receipt, shipmentSnapshots: observed.map(item => ({
        ...item, confirmed: item.confirmed === true, capturedAt: item.capturedAt.toISOString(),
      })) } }
    }
  }
  return response
}
