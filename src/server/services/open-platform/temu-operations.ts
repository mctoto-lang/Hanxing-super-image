import { createHash } from "node:crypto"
import { and, eq, exists, isNull } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises } from "@/db/schema/enterprise"
import { openConnections, openOperations } from "@/db/schema/open-platform"
import { temuStores } from "@/db/schema/temu"
import { temuWriteActions, type TemuWriteAction } from "@/lib/open-platform/temu-write-catalog"
import { OpenApiError, type OpenRequest } from "./access"
import { operationIdentity, operationResponse, type OperationRow } from "./operation-receipts"
import { temuStoreGrantRows } from "./store-grants"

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

export async function queueTemuOperation(context: OpenRequest, action: TemuWriteAction, raw: unknown) {
  const input = temuWriteActions[action].input.parse(raw)
  const { operationId: originalId, storeId: originalStore, ...parameters } = input
  const operationId = originalId.toLowerCase()
  const storeId = originalStore.toLowerCase()
  const { actor } = context
  if (!actor.stores.some(store => store.id === storeId && store.actions.includes(action))) {
    throw new OpenApiError(403, "store_permission_denied", "当前连接在此店铺无此动作授权")
  }
  context.storeId = storeId
  context.operationId = operationId
  context.target = temuOperationTarget(input)
  const payload = { ...parameters, storeId, operationId }
  const parameterHash = createHash("sha256").update(canonical({ ...parameters, storeId })).digest("hex")
  const [created] = await db.insert(openOperations).values({
    enterpriseId: actor.enterpriseId, connectionId: actor.connectionId, operationId, storeId, action, parameterHash,
    state: "pending", payload, receipt: { phase: "queued" },
  }).onConflictDoNothing({ target: [openOperations.enterpriseId, openOperations.connectionId, openOperations.operationId] }).returning()
  const row = created ?? (await db.select().from(openOperations).where(operationIdentity(actor, operationId)).limit(1))[0]
  if (!row || row.action !== action || row.parameterHash !== parameterHash) {
    throw new OpenApiError(409, "operation_conflict", "此操作号已用于其他动作或参数")
  }
  if (row.state === "pending") context.status = 202
  return operationResponse(row)
}

export async function loadTemuOperationStore(job: Pick<OperationRow, "enterpriseId" | "connectionId" | "storeId">, action: TemuWriteAction) {
  if (!job.storeId) throw new OpenApiError(403, "store_permission_denied", "未选定店铺")
  const [row] = await db.select({ store: temuStores, modules: enterprises.enabledModules }).from(temuStores)
    .innerJoin(openConnections, and(eq(openConnections.id, job.connectionId), eq(openConnections.enterpriseId, temuStores.enterpriseId)))
    .innerJoin(enterprises, eq(enterprises.id, temuStores.enterpriseId))
    .where(and(eq(temuStores.enterpriseId, job.enterpriseId), eq(temuStores.id, job.storeId),
      exists(temuStoreGrantRows(job.enterpriseId, job.connectionId, [action], job.storeId)),
      eq(enterprises.status, "active"), isNull(openConnections.revokedAt), isNull(openConnections.disabledAt),
      isNull(openConnections.deletedAt))).limit(1)
  if (!row || !row.modules.includes("open_platform") || !row.modules.includes("temu") || !row.modules.includes(temuWriteActions[action].tab)) {
    throw new OpenApiError(403, "store_permission_denied", "连接、企业或店铺授权已变更")
  }
  return row.store
}
