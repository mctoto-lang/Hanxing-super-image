"use server"

import { and, arrayContains, count, desc, eq, exists, isNull, or, sql } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { openConnections as connections, receiptApprovers as approvers, receiptRequests as requests } from "@/db/schema/open-platform"
import { requireInventory } from "@/server/services/inventory-core"
import { OpenApiError } from "@/server/services/open-platform/access"
import { reviewProductionReceipt } from "@/server/services/open-platform/production-review"
import { receiptRequestScope } from "@/lib/open-platform/mcp-business"

const cursorSchema = z.object({ at: z.string().max(48).refine(value => Number.isFinite(Date.parse(value))), id: z.uuid() })
const pageSize = 30

export async function listProductionReviews(after?: z.infer<typeof cursorSchema>) {
  const guard = await requireInventory()
  if (!guard.ok || !guard.ctx.canAccess("inventory") || !guard.ctx.enterprise?.enabledModules.includes("open_platform")) {
    return { items: [], total: 0, next: null }
  }
  const cursor = cursorSchema.optional().parse(after)
  const { enterpriseId, ctx: { user } } = guard
  // 同一人可能同时命中成员和组，在可见性条件内去重，避免分页后再去重。
  const visible = and(eq(requests.enterpriseId, enterpriseId), eq(requests.status, "awaiting_site_review"),
    eq(connections.enterpriseId, enterpriseId), isNull(connections.disabledAt), isNull(connections.revokedAt),
    isNull(connections.deletedAt), arrayContains(connections.scopes, [receiptRequestScope]),
    exists(db.select({ id: approvers.connectionId }).from(approvers).where(and(
      eq(approvers.connectionId, connections.id), eq(approvers.enterpriseId, enterpriseId),
      or(and(eq(approvers.kind, "member"), eq(approvers.subjectId, user.id)),
        user.groupId ? and(eq(approvers.kind, "group"), eq(approvers.subjectId, user.groupId)) : undefined)))))
  const link = eq(connections.id, requests.connectionId)
  return db.transaction(async tx => {
    const [summary] = await tx.select({ total: count() }).from(requests).innerJoin(connections, link).where(visible)
    const rows = await tx.select({
      id: requests.id, connection: connections.name, orderId: requests.orderId, code: requests.productCode,
      qty: requests.qty, createdAt: requests.createdAt, at: sql<string>`${requests.createdAt}::text`,
    }).from(requests).innerJoin(connections, link).where(and(visible,
      cursor ? sql`(${requests.createdAt}, ${requests.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined))
      .orderBy(desc(requests.createdAt), desc(requests.id)).limit(pageSize + 1)
    const last = rows[pageSize - 1]
    return { items: rows.slice(0, pageSize), total: summary?.total ?? 0,
      next: rows.length > pageSize && last ? { at: last.at, id: last.id } : null }
  }, { isolationLevel: "repeatable read", accessMode: "read only" })
}

const input = z.strictObject({
  applicationId: z.uuid(), decision: z.enum(["inspect", "accept", "refuse"]),
  expected: z.strictObject({ stock: z.int(), remaining: z.int(), lastMovement: z.uuid().nullable() }).optional(),
  reason: z.string().trim().max(255).optional(),
})

export async function decideProductionReview(raw: unknown) {
  const guard = await requireInventory()
  const parsed = input.safeParse(raw)
  if (!guard.ok || !parsed.success) return { kind: "error" as const, message: guard.ok ? "申请参数错误" : guard.error }
  try {
    return await db.transaction(tx => reviewProductionReceipt(tx, guard.enterpriseId, guard.ctx.user.id, parsed.data))
  } catch (err) {
    return { kind: "error" as const, message: err instanceof OpenApiError ? err.message : "处理失败，请刷新待办并核对原申请" }
  }
}
