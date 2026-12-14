import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { openOperations } from "@/db/schema/open-platform"
import { temuShipOrders } from "@/db/schema/temu"
import { reconcileAction, reconcileShipmentAction } from "@/lib/open-platform/shipment-reconciliation"
import { isProductionWrite, mcpInventoryTools } from "@/lib/open-platform/mcp-business"
import { isOpenAction, openActions } from "@/lib/open-platform/catalog"
import { isTemuWriteAction } from "@/lib/open-platform/temu-write-catalog"
import { changeLogistics, logisticsChoice } from "@/lib/open-platform/shipment-logistics"
import { observeLogistics } from "./shipment-logistics-source"
import { shipmentConfirmed } from "@/server/services/inventory-core"
import { loadTemuOperationStore, assertReconcileStores, lockReconcileAuthorization, OpenApiError, type OpenActor, type OpenRequest } from "./access"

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
  if (row?.action === changeLogistics && context.transport === "mcp") {
    const { storeId, receipt } = row
    if (!storeId || !context.actor.stores.some(s => s.id === storeId && s.actions.includes(changeLogistics)
      && s.actions.includes("temu_list_shipments"))) {
      throw new OpenApiError(403, "store_permission_denied", "需要原店铺的发货单查询与改约授权")
    }
    context.storeId = storeId
    // Reconcile an uncertain response by the original shipment IDs. Never send another change.
    if (row.state === "uncertain" && receipt && Array.isArray(receipt.deliveryOrderSns)) {
      const selected = logisticsChoice.safeParse(receipt.selected)
      const store = await loadTemuOperationStore(row, changeLogistics)
      const sns = receipt.deliveryOrderSns.filter((sn): sn is string => typeof sn === "string")
      const observed = await observeLogistics(store, sns).catch(() => [])
      const batch = observed[0]?.expressBatchSn
      if (selected.success && batch && observed.length === receipt.deliveryOrderSns.length &&
        (receipt.expressBatchSn ? batch === receipt.expressBatchSn : batch !== receipt.previousBatchSn) &&
        observed.every(o => o.expressBatchSn === batch && o.expressCompanyId === selected.data.expressCompanyId && o.pickupAt === selected.data.pickupAt)) {
        const [verified] = await db.update(openOperations).set({ state: "succeeded", error: null, updatedAt: new Date(),
          receipt: { ...receipt, phase: "accepted", expressBatchSn: batch, logisticsSnapshots: observed, followUpRequired: false } })
          .where(and(eq(openOperations.id, row.id), eq(openOperations.state, "uncertain"))).returning()
        if (verified) return operationResponse(verified)
      }
      if (observed.length) return { ...operationResponse(row), receipt: { ...receipt, logisticsSnapshots: observed, followUpRequired: true } }
    }
    return operationResponse(row)
  }
  if (row && context.transport === "mcp" && isProductionWrite(row.action)) {
    if (!context.actor.scopes.includes(mcpInventoryTools[row.action].permission)) {
      throw new OpenApiError(403, "permission_denied", "当前连接无此业务的授权")
    }
    return operationResponse(row)
  }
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
