import { createHash } from "node:crypto"
import { eq } from "drizzle-orm"
import { db } from "@/db/client"
import { openOperations } from "@/db/schema/open-platform"
import type { ProductionWrite } from "@/lib/open-platform/mcp-business"
import type { OpenAction } from "@/lib/open-platform/catalog"
import type { InventoryTx } from "@/server/services/inventory-core"
import { OpenApiError, type OpenRequest } from "./access"
import { operationIdentity } from "./operation-receipts"

type Operation = typeof openOperations.$inferSelect

export async function runLocalOperation<T extends Record<string, unknown>>(context: OpenRequest, action: OpenAction | ProductionWrite | "generation_submit_image" | "generation_submit_video", input: { operationId: string } & Record<string, unknown>,
  apply: (tx: InventoryTx, claimId: string) => Promise<T>,
  receiptState: (receipt: T) => Operation["state"] = () => "succeeded",
  authorizeReplay?: (tx: InventoryTx) => Promise<void>,
  beforeClaim?: (tx: InventoryTx) => Promise<void>) {
  const { actor } = context
  const { operationId, ...parameters } = input
  context.operationId = operationId
  const parameterHash = createHash("sha256").update(JSON.stringify(parameters)).digest("hex")
  const outcome = await db.transaction(async tx => {
    await beforeClaim?.(tx)
    const [claim] = await tx.insert(openOperations).values({ enterpriseId: actor.enterpriseId, connectionId: actor.connectionId,
      operationId, action, parameterHash, payload: action === "temu_reconcile_shipment_inventory" ? parameters : null, state: "pending" }).onConflictDoNothing({
      target: [openOperations.enterpriseId, openOperations.connectionId, openOperations.operationId],
    }).returning({ id: openOperations.id })
    if (!claim) {
      const [previous] = await tx.select().from(openOperations).where(operationIdentity(actor, operationId)).limit(1)
      if (!previous || previous.action !== action || previous.parameterHash !== parameterHash) {
        throw new OpenApiError(409, "operation_conflict", "此操作号已用于其他动作或参数")
      }
      if (previous.receipt) await authorizeReplay?.(tx)
      return previous
    }
    let update: Pick<Operation, "state" | "receipt" | "error">
    try {
      // A rejected adjustment rolls back the balance/ledger savepoint but retains its immutable rejection receipt.
      const receipt = await tx.transaction(savepoint => apply(savepoint, claim.id))
      update = { state: receiptState(receipt), receipt, error: null }
    } catch (error) {
      if (!(error instanceof OpenApiError)) throw error
      update = { state: "rejected", receipt: null, error: { status: error.status, code: error.code, message: error.message } }
    }
    const [saved] = await tx.update(openOperations).set({ ...update, updatedAt: new Date() }).where(eq(openOperations.id, claim.id)).returning()
    return saved!
  })
  if (action === "inventory_request_production_receipt" && outcome.receipt) return outcome.receipt
  if (outcome.error) throw new OpenApiError(outcome.error.status, outcome.error.code, outcome.error.message)
  if (outcome.state === "pending" || !outcome.receipt) throw new OpenApiError(409, "operation_pending", "请通过操作编号查询处理结果")
  return outcome.receipt
}
