import { and, asc, eq, inArray } from "drizzle-orm"
import type { z } from "zod"
import { inventoryMovements as mv, inventoryProducts as products, inventoryWarehouses, temuShipOrders as ship } from "@/db/schema"
import { reconcileAction, reconcileShipmentAction } from "@/lib/open-platform/shipment-reconciliation"
import { assertShipmentStockAggregated, deductShipmentInventory, loadProductMapBySnKey, loadShipmentItems, lockShipmentDeductions,
  shipmentAllowsStockDeduction, shipmentConfirmed, type InventoryTx } from "@/server/services/inventory-core"
import { assertReconcileStores, lockReconcileAuthorization, OpenApiError, type OpenActor, type OpenRequest } from "./access"
import { runLocalOperation } from "./local-operation"

type Input = z.infer<typeof reconcileShipmentAction.input>
type Receipt = z.infer<typeof reconcileShipmentAction.output>
type Entry = Receipt["items"][number]

async function reconcile(tx: InventoryTx, actor: OpenActor, input: Input): Promise<Receipt> {
  const { enterpriseId } = actor
  const ids = [...new Set(input.orders.map(o => o.storeId))]
  await lockReconcileAuthorization(tx, actor, ids)
  const [wh] = await tx.select({ id: inventoryWarehouses.id }).from(inventoryWarehouses).where(and(
    eq(inventoryWarehouses.enterpriseId, enterpriseId), eq(inventoryWarehouses.code, "main")))
  if (!wh) throw new OpenApiError(409, "warehouse_unavailable", "本企业主仓尚未初始化")
  const sns = [...new Set(input.orders.map(o => o.deliveryOrderSn))]
  const snapshots = await tx.select({ storeId: ship.storeId, sn: ship.deliveryOrderSn, status: ship.status,
    direct: ship.factoryDirect, confirmed: shipmentConfirmed(), allowed: shipmentAllowsStockDeduction(enterpriseId) }).from(ship)
    .where(and(inArray(ship.storeId, ids), inArray(ship.deliveryOrderSn, sns)))
  const byPair = new Map(snapshots.map(row => [row.storeId + "|" + row.sn, row]))
  // Validate every supplied pair before reading the enterprise-wide deduction ledger.
  const selected = new Map<string, typeof snapshots[number]>()
  for (const order of input.orders) {
    const row = byPair.get(order.storeId + "|" + order.deliveryOrderSn)
    if (!row) throw new OpenApiError(404, "not_found", "所选操作店铺未找到对应发货单")
    const prev = selected.get(row.sn)
    if (!prev || ((!prev.confirmed || !prev.allowed) && row.confirmed && row.allowed)) selected.set(row.sn, row)
  }
  const previouslyDeducted = await lockShipmentDeductions(tx, enterpriseId, sns)
  const groups = new Map<string, string[]>()
  const items: Entry[] = []
  for (const row of selected.values()) {
    const item: Entry = { storeId: row.storeId, deliveryOrderSn: row.sn, status: "pending_verification", reason: null, movements: [] }
    items.push(item)
    if (previouslyDeducted.has(row.sn)) { item.status = "already_deducted"; continue }
    if (!row.allowed || !row.confirmed) {
      item.status = "skipped"
      item.reason = row.direct ? "工厂直发" : [4, 5].includes(row.status) ? "发货单已退回或取消" :
        !row.allowed ? "该物理发货单已有工厂直发或退回、取消记录" : "尚无发货确认依据"
      continue
    }
    const group = groups.get(row.storeId) ?? []
    group.push(row.sn)
    groups.set(row.storeId, group)
  }
  const candidates = []
  const stockProducts = await loadProductMapBySnKey(enterpriseId, tx)
  for (const [storeId, orders] of groups) {
    const lines = await loadShipmentItems(storeId, orders, tx, true)
    const sns = orders.filter(sn => {
      const parts = lines.filter(line => line.deliveryOrderSn === sn)
      return parts.length && parts.every(line => stockProducts.has(line.snKey))
    })
    if (sns.length) candidates.push({ storeId, sns })
  }
  const check = await assertShipmentStockAggregated(tx, enterpriseId, candidates, wh.id, true)
  if (check.ok) {
    for (const group of candidates) {
      const posted = await deductShipmentInventory(enterpriseId, group.storeId, group.sns, wh.id, null, "开放平台发货对账补扣", group.sns, tx, true)
      if (posted.error) {
        for (const item of items.filter(i => i.storeId === group.storeId && group.sns.includes(i.deliveryOrderSn))) item.reason = posted.error
      }
    }
  }
  const movements = await tx.select({ sn: mv.refId, movementId: mv.id, productCode: products.productCode,
    before: mv.qtyBefore, change: mv.qtyChange, after: mv.qtyAfter }).from(mv)
    .innerJoin(products, and(eq(products.id, mv.productId), eq(products.enterpriseId, enterpriseId)))
    .where(and(eq(mv.enterpriseId, enterpriseId), eq(mv.type, "ship_deduct"), eq(mv.refType, "ship_order"),
      inArray(mv.refId, sns))).orderBy(asc(products.productCode), asc(mv.id))
  for (const item of items) {
    item.movements = movements.filter(m => m.sn === item.deliveryOrderSn).map(({ movementId, productCode, before, change, after }) =>
      ({ movementId, productCode, before, change, after }))
    if (item.movements.length && !previouslyDeducted.has(item.deliveryOrderSn)) { item.status = "deducted"; item.reason = null }
    else if (item.status === "pending_verification") item.reason ??= check.ok ? "请核对发货单的货号、SKU 映射和件数" : "预检库存不足，整批停止"
  }
  const unresolved = items.some(i => i.status === "pending_verification")
  const outcome = !check.ok ? "blocked" : !unresolved ? "completed" : items.some(i => i.movements.length) ? "partial" : "needs_review"
  return { operationId: input.operationId, warehouseId: wh.id, items, outcome, shortages: check.ok ? [] : check.shortages }
}

export async function reconcileShipmentStock(context: OpenRequest, raw: unknown) {
  const input = reconcileShipmentAction.input.parse(raw)
  assertReconcileStores(context.actor, input.orders)
  const ids = [...new Set(input.orders.map(o => o.storeId))]
  context.storeId = ids.length === 1 ? ids[0] : undefined
  context.target = input.orders.length === 1 ? input.orders[0]!.deliveryOrderSn : "发货单 × " + input.orders.length
  const result = await runLocalOperation(context, reconcileAction, input, tx => reconcile(tx, context.actor, input),
    receipt => receipt.outcome === "completed" ? "succeeded" : receipt.outcome === "blocked" ? "rejected" : "uncertain",
    tx => lockReconcileAuthorization(tx, context.actor, ids))
  return reconcileShipmentAction.output.parse(result)
}
