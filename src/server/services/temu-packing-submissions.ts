import { and, eq, inArray, or, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { openOperations, temuPackingSubmissions, temuShipOrders, temuStores } from "@/db/schema"
import { getDeductedShipmentSns, shipmentConfirmed } from "./inventory-core"

type Store = Pick<typeof temuStores.$inferSelect, "id" | "enterpriseId">
type SubmissionState = typeof temuPackingSubmissions.$inferSelect.state

class PackingAlreadySubmitted extends Error {}

export async function claimPackingSubmission(store: Store, sns: string[], attemptId: string) {
  const orderSns = [...new Set(sns)].sort()
  try {
    await db.transaction(async tx => {
      // All orders in a batch are claimed together. Sorting keeps overlapping batches in the same lock order.
      const claimed = await tx.insert(temuPackingSubmissions).values(orderSns.map(deliveryOrderSn => ({
        enterpriseId: store.enterpriseId, deliveryOrderSn, storeId: store.id, attemptId, state: "submitting" as const,
      }))).onConflictDoNothing().returning({ sn: temuPackingSubmissions.deliveryOrderSn })
      if (claimed.length !== orderSns.length) throw new PackingAlreadySubmitted()

      // Respect submissions recorded before the shared guard was installed, including in another store.
      const [shipment] = await tx.select({ sn: temuShipOrders.deliveryOrderSn }).from(temuShipOrders)
        .innerJoin(temuStores, eq(temuStores.id, temuShipOrders.storeId))
        .where(and(eq(temuStores.enterpriseId, store.enterpriseId), eq(temuStores.isDemo, false),
          inArray(temuShipOrders.deliveryOrderSn, orderSns),
          or(eq(temuShipOrders.inventoryReconcileState, "submitted"), shipmentConfirmed()))).limit(1)
      if (shipment || (await getDeductedShipmentSns(store.enterpriseId, orderSns, tx)).size) {
        throw new PackingAlreadySubmitted()
      }

      const [operation] = await tx.select({ id: openOperations.id }).from(openOperations).where(and(
        eq(openOperations.enterpriseId, store.enterpriseId), eq(openOperations.action, "temu_confirm_shipment"),
        inArray(openOperations.state, ["succeeded", "uncertain"]),
        sql`${openOperations.receipt} -> 'deliveryOrderSns' ?| array[${sql.join(orderSns.map(sn => sql`${sn}`), sql`, `)}]::text[]`,
      )).limit(1)
      if (operation) throw new PackingAlreadySubmitted()
    })
    return true
  } catch (error) {
    if (error instanceof PackingAlreadySubmitted) return false
    throw error
  }
}

export async function finishPackingSubmission(enterpriseId: string, attemptId: string, state: Exclude<SubmissionState, "submitting"> | null) {
  const where = and(eq(temuPackingSubmissions.enterpriseId, enterpriseId),
    eq(temuPackingSubmissions.attemptId, attemptId), eq(temuPackingSubmissions.state, "submitting"))
  if (state) await db.update(temuPackingSubmissions).set({ state, updatedAt: new Date() }).where(where)
  else await db.delete(temuPackingSubmissions).where(where)
}
