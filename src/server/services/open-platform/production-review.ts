import { and, asc, desc, eq, isNull } from "drizzle-orm"
import type { z } from "zod"
import { db } from "@/db/client"
import { enterprises, permissionGroups, users, inventoryMovements, inventoryProducts, inventoryStocks } from "@/db/schema"
import { openConnections as connections, openOperations, receiptApprovers as approvers, receiptRequests as requests } from "@/db/schema/open-platform"
import { computeAccessibleModules } from "@/lib/auth/user-context"
import { mcpInventoryTools, receiptRequestScope } from "@/lib/open-platform/mcp-business"
import { lockStockBalance, type InventoryTx } from "../inventory-core"
import { canReceive, lockOrder, mainWarehouse, receiveOrder, remaining } from "../production-operations"
import { OpenApiError } from "./access"
import { operationIdentity } from "./operation-receipts"

type Scope = { enterpriseId: string; connectionId: string }
type Request = typeof requests.$inferSelect
type RequestInput = z.output<typeof mcpInventoryTools.inventory_request_production_receipt.input>
export type Reviewer = { kind: "member" | "group"; subjectId: string }
export const reviewScope = (scope: Scope) => and(eq(approvers.enterpriseId, scope.enterpriseId), eq(approvers.connectionId, scope.connectionId))

export async function lockProductionAccess(tx: InventoryTx, scope: Scope, permission: string) {
  const [connection] = await tx.select({ scopes: connections.scopes, modules: enterprises.enabledModules })
    .from(connections).innerJoin(enterprises, eq(enterprises.id, connections.enterpriseId))
    .where(and(eq(connections.enterpriseId, scope.enterpriseId), eq(connections.id, scope.connectionId),
      isNull(connections.disabledAt), isNull(connections.revokedAt), isNull(connections.deletedAt),
      eq(enterprises.status, "active"))).for("share")
  if (!connection?.scopes.includes(permission) || !connection.modules.includes("inventory") || !connection.modules.includes("open_platform")) {
    throw new OpenApiError(403, "permission_denied", "连接已停用或授权已失效")
  }
  return connection.modules
}

// Store original subjects. Resolve active members and group permissions again for each decision.
export async function reviewOptions(enterpriseId: string, reader: Pick<InventoryTx, "select"> = db) {
  const groupRows = await reader.select({ id: permissionGroups.id, name: permissionGroups.name, pages: permissionGroups.allowedPages })
    .from(permissionGroups).where(eq(permissionGroups.enterpriseId, enterpriseId)).orderBy(asc(permissionGroups.name))
  const groups = groupRows.filter(g => computeAccessibleModules(false, ["inventory"], g.pages).includes("inventory"))
  const ids = new Set(groups.map(g => g.id))
  const members = await reader.select({ id: users.id, name: users.name, username: users.username, groupId: users.groupId })
    .from(users).where(and(eq(users.enterpriseId, enterpriseId), eq(users.status, "active"), eq(users.isSuperAdmin, false)))
    .orderBy(asc(users.username))
  return { members: members.filter(m => !m.groupId || ids.has(m.groupId)), groups: groups.map(({ id, name }) => ({ id, name })) }
}

export async function authorizedReviewers(scope: Scope, tx: InventoryTx) {
  const selected = await tx.select({ kind: approvers.kind, subjectId: approvers.subjectId }).from(approvers).where(reviewScope(scope))
  const { members } = await reviewOptions(scope.enterpriseId, tx)
  return members.filter(m => selected.some(s => s.kind === "member" ? s.subjectId === m.id : s.subjectId === m.groupId))
}

function receipt(row: Request) {
  return { operationId: row.operationId, orderId: row.orderId, applicationId: row.id, qty: row.qty, phase: row.status,
    ...(row.movementId ? { movementId: row.movementId } : {}) }
}

export async function requestProductionReceipt(tx: InventoryTx, scope: Scope, input: RequestInput) {
  if (!(await authorizedReviewers(scope, tx)).length) {
    throw new OpenApiError(409, "no_approver", "请管理员为此连接指定具有库存权限的收货确认人")
  }
  const { enterpriseId, connectionId } = scope
  const order = await lockOrder(tx, enterpriseId, input.orderId)
  if (!order || !canReceive(order) || input.qty > remaining(order)) {
    throw new OpenApiError(409, "not_receivable", "生产单不可收货或待收量不足")
  }
  const warehouse = await mainWarehouse(tx, enterpriseId)
  if (!warehouse) throw new OpenApiError(409, "no_warehouse", "请先在库存总览初始化主仓")
  const [product] = await tx.select({ code: inventoryProducts.productCode }).from(inventoryProducts)
    .where(and(eq(inventoryProducts.enterpriseId, enterpriseId), eq(inventoryProducts.id, order.productId)))
  if (!product) throw new OpenApiError(409, "missing_product", "商品档案不存在")
  const [balance] = await tx.select({ qty: inventoryStocks.qty }).from(inventoryStocks).where(and(
    eq(inventoryStocks.enterpriseId, enterpriseId), eq(inventoryStocks.productId, order.productId), eq(inventoryStocks.warehouseId, warehouse.id)))
  const [request] = await tx.insert(requests).values({
    ...input, enterpriseId, connectionId, productId: order.productId, warehouseId: warehouse.id, productCode: product.code,
    initialStock: balance?.qty ?? 0, initialRemaining: remaining(order),
  }).returning()
  return receipt(request!)
}

async function complete(tx: InventoryTx, row: Request) {
  const accepted = row.status === "received"
  await tx.update(openOperations).set({ state: accepted ? "succeeded" : "rejected", receipt: receipt(row),
    error: accepted ? null : { status: 409, code: "receipt_" + row.status, message: row.decisionReason || "收货申请被拒绝" },
    updatedAt: new Date() }).where(operationIdentity(row, row.operationId))
}

// 调用方已锁定连接或生产单。仅终止待确认申请，已处理的收货与拒绝记录保留。
export async function invalidateReceipts(tx: InventoryTx, scope: Scope | { enterpriseId: string; orderId: string }) {
  const byOrder = "orderId" in scope
  const rows = await tx.update(requests).set({ status: "invalidated",
    decisionReason: byOrder ? "生产单已删除" : "连接或收货授权已撤销", reviewedAt: new Date() })
    .where(and(eq(requests.enterpriseId, scope.enterpriseId),
      byOrder ? eq(requests.orderId, scope.orderId) : eq(requests.connectionId, scope.connectionId),
      eq(requests.status, "awaiting_site_review"))).returning()
  for (const row of rows) await complete(tx, row)
}

export type ReviewInput = {
  applicationId: string
  decision: "inspect" | "accept" | "refuse"
  reason?: string
  expected?: { stock: number; remaining: number; lastMovement: string | null }
}

export async function reviewProductionReceipt(tx: InventoryTx, enterpriseId: string, userId: string, input: ReviewInput) {
  const where = and(eq(requests.id, input.applicationId), eq(requests.enterpriseId, enterpriseId))
  const [scope] = await tx.select({ connectionId: requests.connectionId, enterpriseId: requests.enterpriseId,
    orderId: requests.orderId }).from(requests).where(where)
  if (!scope) throw new OpenApiError(404, "not_found", "申请不存在")
  await lockProductionAccess(tx, scope, receiptRequestScope)
  const [member] = await tx.select({ group: users.groupId }).from(users)
    .where(and(eq(users.id, userId), eq(users.enterpriseId, enterpriseId))).for("share")
  if (member?.group) await tx.select({ id: permissionGroups.id }).from(permissionGroups)
    .where(and(eq(permissionGroups.id, member.group), eq(permissionGroups.enterpriseId, enterpriseId))).for("share")
  if (!(await authorizedReviewers(scope, tx)).some(m => m.id === userId)) {
    throw new OpenApiError(403, "not_reviewer", "当前账号无权确认这条连接的收货申请")
  }
  // 与删单保持相同锁序，避免审批锁住申请后再等待正在删除的生产单。
  const order = await lockOrder(tx, enterpriseId, scope.orderId)
  const [row] = await tx.select().from(requests).where(where).for("update")
  if (!row || row.status !== "awaiting_site_review") throw new OpenApiError(409, "reviewed", "申请已处理，请刷新列表")
  const reviewed = { reviewedAt: new Date(), reviewedBy: userId }
  if (input.decision === "refuse") {
    const [refused] = await tx.update(requests).set({ ...reviewed, status: "refused", decisionReason: input.reason || "站内拒绝收货" })
      .where(where).returning()
    await complete(tx, refused!)
    return { kind: "refused" as const }
  }

  const warehouse = await mainWarehouse(tx, enterpriseId)
  const [product] = await tx.select({ code: inventoryProducts.productCode }).from(inventoryProducts)
    .where(and(eq(inventoryProducts.enterpriseId, enterpriseId), eq(inventoryProducts.id, row.productId))).for("share")
  const due = order ? remaining(order) : 0
  const blocked = !order || !canReceive(order) ? "生产单已不可收货"
    : warehouse?.id !== row.warehouseId || order.productId !== row.productId || product?.code !== row.productCode ? "主仓或货号已变更"
    : due < row.qty ? "待收量不足，不能按原申请入库" : null
  const stockScope = { enterpriseId, warehouseId: row.warehouseId, productId: row.productId }
  const [balance] = input.decision === "accept" && !blocked ? [await lockStockBalance(tx, stockScope)]
    : await tx.select({ qty: inventoryStocks.qty }).from(inventoryStocks).where(and(eq(inventoryStocks.enterpriseId, enterpriseId),
        eq(inventoryStocks.productId, row.productId), eq(inventoryStocks.warehouseId, row.warehouseId)))
  const recent = await tx.select({ id: inventoryMovements.id, type: inventoryMovements.type, change: inventoryMovements.qtyChange,
    date: inventoryMovements.createdAt, refId: inventoryMovements.refId, reason: inventoryMovements.reason })
    .from(inventoryMovements).where(and(eq(inventoryMovements.enterpriseId, enterpriseId),
      eq(inventoryMovements.warehouseId, row.warehouseId), eq(inventoryMovements.productId, row.productId)))
    .orderBy(desc(inventoryMovements.createdAt), desc(inventoryMovements.id)).limit(6)
  const snapshot = { stock: balance?.qty ?? 0, remaining: due, lastMovement: recent[0]?.id ?? null }
  if (!order || blocked || input.decision === "inspect" || !input.expected || input.expected.stock !== snapshot.stock
    || input.expected.remaining !== due || input.expected.lastMovement !== snapshot.lastMovement) {
    return { kind: "review" as const, row, warehouse: warehouse?.name, recent, snapshot, blocked,
      refreshed: input.decision === "accept" || snapshot.stock !== row.initialStock || due !== row.initialRemaining }
  }
  const result = await receiveOrder(tx, order, row.warehouseId, userId, { orderId: row.orderId, qty: row.qty, boxQty: row.boxQty, note: row.reason })
  if (!result.ok) throw new OpenApiError(409, "not_receivable", result.error)
  const [received] = await tx.update(requests).set({ ...reviewed, status: "received", movementId: result.movementId }).where(where).returning()
  await complete(tx, received!)
  return { kind: "received" as const, movementId: result.movementId }
}
