import { createHash } from "node:crypto"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { openOperations } from "@/db/schema/open-platform"
import { queuedTemuActions, type QueuedTemuAction } from "@/lib/open-platform/temu-write-catalog"
import { changeLogistics, logisticsChangeInput, logisticsChoice } from "@/lib/open-platform/shipment-logistics"
import { readLogisticsPreview } from "./shipment-logistics"
import { OpenApiError, type OpenRequest } from "./access"
import { operationIdentity, operationResponse } from "./operation-receipts"

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, data) => {
    if (data === null || typeof data !== "object" || Array.isArray(data)) return data
    return Object.fromEntries(Object.keys(data).sort().map(key => [key, data[key]]))
  })
}

export function temuOperationTarget(input: Record<string, unknown>) {
  if (typeof input.productId === "string") return input.productId
  if (typeof input.productSkcId === "number") return String(input.productSkcId)
  if (typeof input.templateId === "string") return input.templateId
  if (input.order && typeof input.order === "object" && "subPurchaseOrderSn" in input.order) return String(input.order.subPurchaseOrderSn)
  const sns = input.deliveryOrderSns ?? input.subPurchaseOrderSns
  if (Array.isArray(sns)) return sns.map(String).join(", ").slice(0, 128)
  return String(input.storeId)
}

export async function queueTemuOperation(context: OpenRequest, action: QueuedTemuAction, raw: unknown) {
  const input = queuedTemuActions[action].input.parse(raw)
  const { operationId: originalId, storeId: originalStore, ...parameters } = input
  const operationId = originalId.toLowerCase()
  const storeId = originalStore.toLowerCase()
  const { actor } = context
  if (!actor.stores.some(store => store.id === storeId && store.actions.includes(action) &&
    (action !== changeLogistics || (context.transport === "mcp" && store.actions.includes("temu_list_shipments"))))) {
    throw new OpenApiError(403, "store_permission_denied", "当前连接在此店铺无此动作授权")
  }
  context.storeId = storeId
  context.operationId = operationId
  context.target = temuOperationTarget(input)
  const payload = { ...parameters, storeId, operationId }
  const parameterHash = createHash("sha256").update(canonical({ ...parameters, storeId })).digest("hex")
  const insert = async (writer: Pick<typeof db, "insert">, receipt: Record<string, unknown>) => {
    const [created] = await writer.insert(openOperations).values({
      enterpriseId: actor.enterpriseId, connectionId: actor.connectionId, operationId, storeId, action, parameterHash,
      state: "pending", payload, receipt: { ...receipt, phase: "queued" },
    }).onConflictDoNothing({ target: [openOperations.enterpriseId, openOperations.connectionId, openOperations.operationId] }).returning()
    return created
  }
  const existing = async (reader: Pick<typeof db, "select">) =>
    (await reader.select().from(openOperations).where(operationIdentity(actor, operationId)).limit(1))[0]

  async function insertChange() {
    // Retries must still find the original result after the preview expires.
    const prior = await existing(db)
    if (prior) return prior
    const change = logisticsChangeInput.parse(payload)
    const saved = await readLogisticsPreview(actor, change)
    const { batch, selected, expressDeliverySn } = saved
    const previousBatchSn = batch.expressBatchSn
    context.target = previousBatchSn
    return db.transaction(async tx => {
      // TEMU can mirror one physical batch across stores and connections.
      const lock = actor.enterpriseId + ":logistics:" + previousBatchSn
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`)
      const replay = await existing(tx)
      if (replay) return replay
      const [last] = await tx.select({ state: openOperations.state, receipt: openOperations.receipt }).from(openOperations)
        .where(and(eq(openOperations.enterpriseId, actor.enterpriseId), eq(openOperations.action, changeLogistics),
          inArray(openOperations.state, ["pending", "uncertain", "succeeded"]),
          sql`${openOperations.receipt} ->> 'previousBatchSn' = ${previousBatchSn}`))
        .orderBy(desc(openOperations.createdAt)).limit(1)
      if (last) {
        // A mirror can lag even after a successful change. A second change on
        // the same batch must start from the last verified carrier and time.
        const verified = logisticsChoice.safeParse(last.receipt?.selected)
        if (last.state !== "succeeded" || last.receipt?.expressBatchSn !== previousBatchSn || !verified.success ||
          verified.data.pickupAt !== batch.current.pickupAt || verified.data.expressCompanyId !== batch.current.expressCompanyId) {
          throw new OpenApiError(409, "logistics_already_submitted", "该批次已提交改约，请核对原回执和最新发货单")
        }
      }
      return insert(tx, { confirmed: true, acceptIncompleteFee: selected.feeIncomplete && !!change.acceptIncompleteFee,
        previousBatchSn, previousWaybill: expressDeliverySn, previousCompanyId: batch.current.expressCompanyId,
        previousCompany: batch.current.expressCompanyName, previousPickupAt: batch.current.pickupAt,
        deliveryOrderSns: batch.deliveryOrderSns, packageCount: batch.packageCount, weightKg: batch.weightKg,
        volumeM3: batch.volumeM3, defaultWeight: batch.defaultWeight, defaultVolume: batch.defaultVolume, selected })
    })
  }
  const created = action === changeLogistics ? await insertChange() : await insert(db, {})
  const row = created ?? await existing(db)
  if (!row || row.action !== action || row.parameterHash !== parameterHash) {
    throw new OpenApiError(409, "operation_conflict", "此操作号已用于其他动作或参数")
  }
  if (action === changeLogistics && typeof row.receipt?.previousBatchSn === "string") context.target = row.receipt.previousBatchSn
  if (row.state === "pending") context.status = 202
  return operationResponse(row)
}
