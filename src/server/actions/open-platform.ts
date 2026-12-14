"use server"

import { and, arrayContains, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, notExists, notInArray, or, sql, type SQL } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { openCalls, openConnections, openOperations, openStoreGrants, openTemuAppGrants } from "@/db/schema/open-platform"
import { temuApps, temuStores } from "@/db/schema/temu"
import { requireEnterpriseAdmin } from "@/lib/auth/session"
import { decrypt, encrypt } from "@/lib/crypto"
import { receiptApprovers } from "@/db/schema/open-platform"
import { receiptRequestScope, businessScopes, isMcpTemu } from "@/lib/open-platform/mcp-business"
import { invalidateReceipts, reviewOptions, reviewScope } from "@/server/services/open-platform/production-review"
import { managedInventoryScopes } from "@/lib/open-platform/catalog"
import { keyDigest, newConnectionKey } from "@/server/services/open-platform/access"
import { enabledTemuActions, isTemuAction, managedTemuActions, type StoreGrant, type TemuAppGrant } from "@/lib/open-platform/temu-catalog"
import { applyTemuAppGrantChanges, assertStoreGrantChanges, replaceStoreGrants, StoreGrantError, temuStoreAppJoin } from "@/server/services/open-platform/store-grants"

import { users } from "@/db/schema/auth"
import { permissionGroups } from "@/db/schema/enterprise"
import { computeAccessibleModules } from "@/lib/auth/user-context"
import { generationKinds, generationModule } from "@/lib/open-platform/generation-catalog"

const nameSchema = z.string().trim().min(1).max(80)
const grantId = z.uuid().transform(id => id.toLowerCase())
const stockScopeSchema = z.enum(managedInventoryScopes.map(option => option.value))
const scopesSchema = z.array(stockScopeSchema).max(managedInventoryScopes.length)
  .refine(scopes => new Set(scopes).size === scopes.length)
const storesSchema = z.array(z.strictObject({ storeId: grantId, action: z.enum(managedTemuActions) })).max(2000)
  .refine(rows => new Set(rows.map(r => r.storeId + "/" + r.action)).size === rows.length)
const appsSchema = z.array(z.strictObject({ appId: grantId, action: z.enum(managedTemuActions) }))
  .refine(rows => new Set(rows.map(row => row.appId + "/" + row.action)).size === rows.length)
const grantSchema = z.strictObject({ name: nameSchema, scopes: scopesSchema, storeGrants: storesSchema.optional(), appGrants: appsSchema.optional(),
  generationUserId: grantId.optional(), generationKinds: z.array(z.enum(generationKinds)).max(2).optional() })
const grantCell = { connectionId: grantId, granted: z.boolean() }
const grantChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...grantCell, kind: z.literal("generation"), media: z.enum(generationKinds) }),
  z.strictObject({ ...grantCell, kind: z.literal("stock"), scope: stockScopeSchema }),
  z.strictObject({ ...grantCell, kind: z.literal("temu"), storeId: grantId, action: z.enum(managedTemuActions) }),
  z.strictObject({ ...grantCell, kind: z.literal("temu-app"), appId: grantId.nullable(), action: z.enum(managedTemuActions) }),
])
export type OpenGrantChange = z.infer<typeof grantChangeSchema>

const grantChangesSchema = z.array(grantChangeSchema).min(1).refine(changes => {
  const cells = changes.map(change => {
    if (change.kind === "generation") return [change.connectionId, change.kind, change.media].join("/")
    if (change.kind === "stock") return [change.connectionId, change.kind, change.scope].join("/")
    const target = change.kind === "temu" ? change.storeId : change.appId
    return [change.connectionId, change.kind, target, change.action].join("/")
  })
  return new Set(cells).size === cells.length
})
const logFiltersSchema = z.object({
  connectionId: z.uuid().optional(), requestId: z.uuid().optional(), storeId: z.uuid().optional(), operationId: z.uuid().optional(),
  action: z.string().max(80).optional(), result: z.enum(["ok", "denied", "failed"]).optional(),
  from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
  page: z.number().int().min(1).max(100000).default(1),
})

async function adminContext() {
  const ctx = await requireEnterpriseAdmin()
  if (!ctx.canAccess("open_platform")) throw new Error("需要已开通的开放平台管理权限")
  return { enterpriseId: ctx.user.enterpriseId!, enterpriseModules: ctx.enterprise!.enabledModules, userId: ctx.user.id, generation: generationKinds.filter(kind => ctx.canAccess(generationModule[kind])), canGrantStock: ctx.canAccess("inventory"), temuActions: enabledTemuActions(ctx.canAccess) }
}

function manageableConnection(id: string, enterpriseId: string) {
  return and(
    eq(openConnections.id, id), eq(openConnections.enterpriseId, enterpriseId),
    isNull(openConnections.revokedAt), isNull(openConnections.deletedAt),
  )
}

type AdminContext = Awaited<ReturnType<typeof adminContext>>
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

function coversKeyGrants(ctx: AdminContext) {
  function outsidePermissions(grants: typeof openStoreGrants | typeof openTemuAppGrants) {
    return db.select({ id: grants.connectionId }).from(grants).where(and(
      eq(grants.enterpriseId, ctx.enterpriseId), eq(grants.connectionId, openConnections.id),
      notInArray(grants.action, ctx.temuActions),
    ))
  }
  return sql<boolean>`${and(
    ctx.canGrantStock ? undefined : sql`cardinality(${openConnections.scopes}) = 0`,
    ...generationKinds.filter(kind => !ctx.generation.includes(kind)).map(kind => sql`not (${kind} = any(${openConnections.generationKinds}))`),
    notExists(outsidePermissions(openStoreGrants)), notExists(outsidePermissions(openTemuAppGrants)),
  )}`
}

async function withKeyPermission<T>(ctx: AdminContext, id: string,
  action: (tx: Transaction, scope: SQL, encryptedKey: string | null) => T | Promise<T>) {
  if (!z.uuid().safeParse(id).success) return { ok: false as const, error: "连接无效" }
  const scope = manageableConnection(id, ctx.enterpriseId)!
  return db.transaction(async tx => {
    // Grant edits take this same lock. Read the grant tables after acquiring it.
    const [row] = await tx.select({ encryptedKey: openConnections.encryptedKey }).from(openConnections)
      .where(scope).for("update")
    if (!row) return { ok: false as const, error: "连接不可用或不存在" }
    const [allowed] = await tx.select({ id: openConnections.id }).from(openConnections)
      .where(and(scope, coversKeyGrants(ctx)))
    if (!allowed) return { ok: false as const, error: "需要具备该连接的全部业务权限" }
    return action(tx, scope, row.encryptedKey)
  })
}

async function assertGenerationMember(tx: Transaction, ctx: AdminContext, userId: string) {
  const [member] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, userId),
    eq(users.enterpriseId, ctx.enterpriseId), eq(users.status, "active"), eq(users.isSuperAdmin, false))).for("share")
  if (!member || !ctx.generation.length) throw new StoreGrantError("请选择本企业有效成员并确认生成模块权限")
}

export async function bindOpenGenerationMember(id: string, userId: string) {
  const ctx = await adminContext()
  if (![id, userId].every(v => grantId.safeParse(v).success)) return { ok: false as const, error: "连接或成员无效" }
  try {
    return await db.transaction(async tx => {
      await assertGenerationMember(tx, ctx, userId)
      const [row] = await tx.update(openConnections).set({ generationUserId: userId }).where(and(
        manageableConnection(id, ctx.enterpriseId), isNull(openConnections.generationUserId))).returning({ id: openConnections.id })
      if (!row) throw new StoreGrantError("已有绑定或连接不可用，交接请新建连接")
      return { ok: true as const }
    })
  } catch (e) {
    if (e instanceof StoreGrantError) return { ok: false as const, error: e.message }
    throw e
  }
}

export async function createOpenConnection(input: unknown) {
  const ctx = await adminContext()
  const parsed = grantSchema.safeParse(input)
  if (!parsed.success) return { ok: false as const, error: "请填写连接名称并选择有效权限" }
  if (parsed.data.scopes.length && !ctx.canGrantStock) return { ok: false as const, error: "当前账号无库存授权权限" }
  const key = newConnectionKey()
  try {
    const id = await db.transaction(async tx => {
      const { storeGrants, appGrants, ...connection } = parsed.data
      const kinds = connection.generationKinds ?? []
      if (kinds.some(kind => !ctx.generation.includes(kind)) || (kinds.length && !connection.generationUserId)) {
        throw new StoreGrantError("生成授权需要绑定本企业成员及相应模块权限")
      }
      if (connection.generationUserId) await assertGenerationMember(tx, ctx, connection.generationUserId)
      const [row] = await tx.insert(openConnections).values({
        ...connection, keyHash: keyDigest(key), encryptedKey: encrypt(key),
        enterpriseId: ctx.enterpriseId, createdBy: ctx.userId,
      }).returning({ id: openConnections.id })
      if (storeGrants?.length) await replaceStoreGrants(tx, ctx.enterpriseId, row!.id, storeGrants, ctx.temuActions)
      if (appGrants?.length) {
        await applyTemuAppGrantChanges(tx, ctx.enterpriseId,
          appGrants.map(grant => ({ ...grant, connectionId: row!.id, granted: true })), ctx.temuActions)
      }
      return row!.id
    })
    return { ok: true as const, id, key }
  } catch (err) {
    if (err instanceof StoreGrantError) return { ok: false as const, error: err.message }
    throw err
  }
}

export async function setOpenConnectionScopes(id: string, scopes: unknown, storeGrants?: unknown) {
  const ctx = await adminContext()
  const parsed = scopesSchema.safeParse(scopes)
  const grants = storesSchema.optional().safeParse(storeGrants)
  if (!z.uuid().safeParse(id).success || !parsed.success || !grants.success) return { ok: false as const, error: "连接或权限无效" }
  try {
    return await db.transaction(async tx => {
      const [current] = await tx.select({ scopes: openConnections.scopes }).from(openConnections)
        .where(manageableConnection(id, ctx.enterpriseId)).for("update")
      if (!current) throw new StoreGrantError("连接不可用")
      // Legacy whole-form updates cannot revoke MCP-only cells they cannot display.
      const preserved = current.scopes.filter(scope => businessScopes.some(s => s.value === scope))
      const rows = await tx.update(openConnections).set({ scopes: [...new Set([...parsed.data, ...preserved])] }).where(and(
        manageableConnection(id, ctx.enterpriseId),
        !ctx.canGrantStock && parsed.data.length ? arrayContains(openConnections.scopes, parsed.data) : undefined,
      )).returning({ id: openConnections.id })
      if (!rows.length) throw new StoreGrantError("连接不可用或当前账号无权授予所选权限")
      if (grants.data) {
        const old = await tx.select().from(openStoreGrants).where(and(eq(openStoreGrants.enterpriseId, ctx.enterpriseId), eq(openStoreGrants.connectionId, id)))
        const next = [...grants.data]
        for (const row of old) {
          if (isMcpTemu(row.action) && !next.some(g => g.storeId === row.storeId && g.action === row.action)) next.push({ storeId: row.storeId, action: row.action })
        }
        await replaceStoreGrants(tx, ctx.enterpriseId, id, next, ctx.temuActions)
      }
      return { ok: true as const }
    })
  } catch (err) {
    if (err instanceof StoreGrantError) return { ok: false as const, error: err.message }
    throw err
  }
}

export async function revokeOpenConnection(id: string) {
  const { enterpriseId } = await adminContext()
  if (!z.uuid().safeParse(id).success) return { ok: false as const, error: "连接无效" }
  const row = await db.transaction(async tx => {
    const [updated] = await tx.update(openConnections).set({ revokedAt: new Date(), encryptedKey: null })
      .where(manageableConnection(id, enterpriseId)).returning({ id: openConnections.id })
    if (updated) await invalidateReceipts(tx, { enterpriseId, connectionId: id })
    return updated
  })
  return row ? { ok: true as const } : { ok: false as const, error: "连接已撤销或不存在" }
}

export async function revealOpenConnectionKey(id: string) {
  return withKeyPermission(await adminContext(), id, (_tx, _scope, encryptedKey) => {
    if (!encryptedKey) return { ok: false as const, error: "原密钥只保存了摘要，更新后即可重复查看。" }
    try {
      return { ok: true as const, key: decrypt(encryptedKey) }
    } catch {
      return { ok: false as const, error: "无法读取当前密钥。更新密钥后可查看新密钥。" }
    }
  })
}

export async function rotateOpenConnectionKey(id: string) {
  return withKeyPermission(await adminContext(), id, async (tx, scope) => {
    const key = newConnectionKey()
    await tx.update(openConnections).set({ keyHash: keyDigest(key), encryptedKey: encrypt(key) }).where(scope)
    return { ok: true as const, key }
  })
}

export async function setOpenConnectionEnabled(id: string, enabled: boolean) {
  const ctx = await adminContext()
  if (!z.uuid().safeParse(id).success || typeof enabled !== "boolean") {
    return { ok: false as const, error: "连接或状态无效" }
  }
  if (enabled) return withKeyPermission(ctx, id, async (tx, scope) => {
    await tx.update(openConnections).set({ disabledAt: null }).where(scope)
    return { ok: true as const }
  })
  const [row] = await db.update(openConnections).set({ disabledAt: new Date() })
    .where(manageableConnection(id, ctx.enterpriseId)).returning({ id: openConnections.id })
  return row ? { ok: true as const } : { ok: false as const, error: "连接不可用或不存在" }
}

export async function deleteOpenConnection(id: string) {
  const { enterpriseId } = await adminContext()
  if (!z.uuid().safeParse(id).success) return { ok: false as const, error: "连接无效" }
  // Keep the connection row because it owns historical calls and operation receipts.
  const row = await db.transaction(async tx => {
    const [updated] = await tx.update(openConnections).set({ deletedAt: new Date(), encryptedKey: null }).where(and(
      eq(openConnections.id, id), eq(openConnections.enterpriseId, enterpriseId), isNull(openConnections.deletedAt),
    )).returning({ id: openConnections.id })
    if (updated) await invalidateReceipts(tx, { enterpriseId, connectionId: id })
    return updated
  })
  return row ? { ok: true as const } : { ok: false as const, error: "连接已删除或不存在" }
}

export async function updateOpenGrantMatrix(input: unknown) {
  const ctx = await adminContext()
  const parsed = grantChangesSchema.safeParse(input)
  if (!parsed.success) return { ok: false as const, error: "授权项无效或重复" }
  const media = parsed.data.filter(change => change.kind === "generation")
  const inventory = parsed.data.filter(change => change.kind === "stock")
  const temu = parsed.data.filter(change => change.kind === "temu")
  const apps = parsed.data.filter(change => change.kind === "temu-app")
  if (!ctx.canGrantStock && inventory.some(change => change.granted)) {
    return { ok: false as const, error: "当前账号无库存授权权限" }
  }

  const { enterpriseId } = ctx
  try {
    await db.transaction(async tx => {
      const ids = [...new Set(parsed.data.map(change => change.connectionId))]
      const connections = await tx.select({ id: openConnections.id, scopes: openConnections.scopes, member: openConnections.generationUserId,
        kinds: openConnections.generationKinds }).from(openConnections)
        .where(and(eq(openConnections.enterpriseId, enterpriseId), inArray(openConnections.id, ids),
          isNull(openConnections.revokedAt), isNull(openConnections.deletedAt)))
        .orderBy(asc(openConnections.id)).for("update")
      if (connections.length !== ids.length) throw new StoreGrantError("有连接已撤销或不可用，请刷新后重试")
      for (const row of connections) {
        const edits = media.filter(change => change.connectionId === row.id)
        if (!edits.length) continue
        const kinds = new Set(row.kinds)
        for (const change of edits) {
          if (change.granted) {
            if (!row.member || !ctx.generation.includes(change.media)) throw new StoreGrantError("请先绑定成员并确认授权权限")
            await assertGenerationMember(tx, ctx, row.member)
            kinds.add(change.media)
          } else kinds.delete(change.media)
        }
        await tx.update(openConnections).set({ generationKinds: [...kinds] }).where(manageableConnection(row.id, enterpriseId))
      }
      await assertStoreGrantChanges(tx, enterpriseId, temu, ctx.temuActions)

      // Apply cell changes to the locked current values so concurrent edits to other cells survive.
      const scopesById = new Map(connections.map(connection => [connection.id, new Set(connection.scopes)]))
      for (const change of inventory) {
        const scopes = scopesById.get(change.connectionId)!
        if (change.granted) scopes.add(change.scope)
        else {
          scopes.delete(change.scope)
          if (change.scope === receiptRequestScope) await invalidateReceipts(tx, { enterpriseId, connectionId: change.connectionId })
        }
      }
      for (const id of new Set(inventory.map(change => change.connectionId))) {
        await tx.update(openConnections).set({ scopes: [...scopesById.get(id)!] })
          .where(and(eq(openConnections.enterpriseId, enterpriseId), eq(openConnections.id, id)))
      }

      const removed = temu.filter(change => !change.granted)
      if (removed.length) {
        await tx.delete(openStoreGrants).where(and(eq(openStoreGrants.enterpriseId, enterpriseId),
          or(...removed.map(change => and(eq(openStoreGrants.connectionId, change.connectionId),
            eq(openStoreGrants.storeId, change.storeId), eq(openStoreGrants.action, change.action))))))
      }
      const added = temu.filter(change => change.granted)
      if (added.length) {
        await tx.insert(openStoreGrants).values(added.map(({ connectionId, storeId, action }) => ({
          enterpriseId, connectionId, storeId, action,
        }))).onConflictDoNothing()
      }
      await applyTemuAppGrantChanges(tx, enterpriseId, apps, ctx.temuActions)
    })
  } catch (err) {
    if (err instanceof StoreGrantError) return { ok: false as const, error: err.message }
    throw err
  }
  return { ok: true as const }
}

export async function listOpenConnections() {
  const ctx = await adminContext()
  const { enterpriseId } = ctx
  const connections = db.select({ id: openConnections.id, name: openConnections.name, scopes: openConnections.scopes,
    generationUserId: openConnections.generationUserId, generationKinds: openConnections.generationKinds,
    generationMemberName: sql<string | null>`(select coalesce(u.name,u.username) from "user" u where u.id = ${openConnections.generationUserId} and u.enterprise_id = ${openConnections.enterpriseId})`,
    lastCallAt: sql<string | null>`(select max(c.created_at) from open_platform_call c where c.connection_id = ${openConnections.id} and c.enterprise_id = ${openConnections.enterpriseId})`,
    createdAt: openConnections.createdAt, disabledAt: openConnections.disabledAt, revokedAt: openConnections.revokedAt,
    canRevealKey: sql<boolean>`${openConnections.encryptedKey} is not null`, canManageKey: coversKeyGrants(ctx) })
    .from(openConnections).where(and(eq(openConnections.enterpriseId, enterpriseId), isNull(openConnections.deletedAt)))
    .orderBy(desc(openConnections.createdAt), desc(openConnections.id))
  const storeGrants = db.select({ connectionId: openStoreGrants.connectionId, storeId: openStoreGrants.storeId,
    action: openStoreGrants.action, appId: temuApps.id, enabled: temuStores.enabled }).from(openStoreGrants)
    .innerJoin(temuStores, and(eq(temuStores.id, openStoreGrants.storeId), eq(temuStores.enterpriseId, openStoreGrants.enterpriseId)))
    .leftJoin(temuApps, temuStoreAppJoin).where(eq(openStoreGrants.enterpriseId, enterpriseId))
  const [rows, grants, appGrants] = await Promise.all([
    connections, storeGrants, db.select().from(openTemuAppGrants).where(eq(openTemuAppGrants.enterpriseId, enterpriseId)),
  ])
  type LegacyAppGrant = { appId: string | null; action: TemuAppGrant["action"]; storeCount: number }
  const storesByConnection = new Map<string, StoreGrant[]>()
  const activeLegacy = new Map<string, Set<string>>()
  const legacyByConnection = new Map<string, Map<string, LegacyAppGrant>>()
  const appsByConnection = new Map<string, TemuAppGrant[]>()
  for (const g of grants) {
    if (!isTemuAction(g.action)) continue
    const list = storesByConnection.get(g.connectionId) ?? []
    list.push({ storeId: g.storeId, action: g.action })
    storesByConnection.set(g.connectionId, list)

    const legacy = legacyByConnection.get(g.connectionId) ?? new Map<string, LegacyAppGrant>()
    const key = (g.appId ?? "") + "/" + g.action
    if (g.enabled) {
      const active = activeLegacy.get(g.connectionId) ?? new Set<string>()
      active.add(key)
      activeLegacy.set(g.connectionId, active)
    }
    const summary = legacy.get(key) ?? { appId: g.appId, action: g.action, storeCount: 0 }
    summary.storeCount++
    legacy.set(key, summary)
    legacyByConnection.set(g.connectionId, legacy)
  }
  for (const g of appGrants) {
    if (!isTemuAction(g.action)) continue
    const list = appsByConnection.get(g.connectionId) ?? []
    list.push({ appId: g.appId, action: g.action })
    appsByConnection.set(g.connectionId, list)
  }
  return rows.map(row => ({ ...row, activeLegacy: [...(activeLegacy.get(row.id) ?? [])], storeGrants: storesByConnection.get(row.id) ?? [],
    appGrants: appsByConnection.get(row.id) ?? [], legacyAppGrants: [...(legacyByConnection.get(row.id)?.values() ?? [])] }))
}

export async function getReceiptSettings(connectionId: string) {
  const ctx = await adminContext()
  if (!ctx.canGrantStock || !grantId.safeParse(connectionId).success) return null
  const conn = await db.select({ id: openConnections.id }).from(openConnections).where(manageableConnection(connectionId, ctx.enterpriseId))
  if (!conn.length) return null
  const [options, selected] = await Promise.all([reviewOptions(ctx.enterpriseId), db.select({
    kind: receiptApprovers.kind, subjectId: receiptApprovers.subjectId,
  }).from(receiptApprovers).where(reviewScope({ enterpriseId: ctx.enterpriseId, connectionId }))])
  return { ...options, selected }
}

export async function setReceiptApprovers(connectionId: string, input: unknown) {
  const ctx = await adminContext()
  const parsed = z.array(z.strictObject({ kind: z.enum(["member", "group"]), subjectId: grantId })).max(1000).safeParse(input)
  if (!ctx.canGrantStock || !grantId.safeParse(connectionId).success || !parsed.success) {
    return { ok: false as const, error: "需要库存管理权限和有效的确认人配置" }
  }
  const { enterpriseId } = ctx
  return db.transaction(async tx => {
    const [row] = await tx.select({ id: openConnections.id }).from(openConnections).where(manageableConnection(connectionId, enterpriseId)).for("update")
    if (!row) return { ok: false as const, error: "连接已失效" }
    const { members, groups } = await reviewOptions(enterpriseId, tx)
    const targets = [...new Map(parsed.data.map(s => [s.kind + s.subjectId, s])).values()]
    if (targets.some(s => !(s.kind === "member" ? members : groups).some(m => m.id === s.subjectId))) {
      return { ok: false as const, error: "请重新选择本企业具有库存权限的有效成员或权限组" }
    }
    await tx.delete(receiptApprovers).where(reviewScope({ enterpriseId, connectionId }))
    if (targets.length) await tx.insert(receiptApprovers).values(targets.map(t => ({ ...t, enterpriseId, connectionId, createdBy: ctx.userId })))
    return { ok: true as const }
  })
}

export async function listOpenCallConnections() {
  const { enterpriseId } = await adminContext()
  return db.select({ id: openConnections.id, name: openConnections.name, deletedAt: openConnections.deletedAt })
    .from(openConnections).where(eq(openConnections.enterpriseId, enterpriseId))
    .orderBy(desc(openConnections.createdAt), desc(openConnections.id))
}

export async function listOpenTemuAppOptions() {
  const ctx = await adminContext()
  const grantedApps = db.select({ id: openTemuAppGrants.appId }).from(openTemuAppGrants)
    .where(eq(openTemuAppGrants.enterpriseId, ctx.enterpriseId))
  const legacyApps = db.select({ id: temuStores.appId }).from(openStoreGrants)
    .innerJoin(temuStores, and(eq(temuStores.id, openStoreGrants.storeId), eq(temuStores.enterpriseId, openStoreGrants.enterpriseId)))
    .where(and(eq(openStoreGrants.enterpriseId, ctx.enterpriseId), eq(temuStores.isDemo, false)))
  const apps = await db.select({ id: temuApps.id, name: temuApps.name, enabled: temuApps.enabled, storeCount: count(temuStores.id) })
    .from(temuApps).leftJoin(temuStores, and(temuStoreAppJoin, eq(temuStores.enabled, true)))
    .where(and(eq(temuApps.enterpriseId, ctx.enterpriseId), ctx.temuActions.length ? undefined
      : or(inArray(temuApps.id, grantedApps), inArray(temuApps.id, legacyApps))))
    .groupBy(temuApps.id).orderBy(asc(temuApps.sortOrder), asc(temuApps.createdAt), asc(temuApps.id))
  const rows = ctx.generation.length ? await db.select({
    id: users.id, name: users.name, username: users.username, pages: permissionGroups.allowedPages,
  }).from(users).leftJoin(permissionGroups, and(eq(permissionGroups.id, users.groupId), eq(permissionGroups.enterpriseId, ctx.enterpriseId)))
    .where(and(eq(users.enterpriseId, ctx.enterpriseId), eq(users.status, "active"), eq(users.isSuperAdmin, false)))
    .orderBy(asc(users.username)) : []
  const members = rows.map(({ pages, ...member }) => {
    const access = computeAccessibleModules(false, ctx.enterpriseModules, pages ?? [])
    return { ...member, assets: access.includes("assets"), video: access.includes("video") }
  })
  return { apps, actions: ctx.temuActions, generation: ctx.generation, members }
}

export async function listOpenStoreOptions() {
  const ctx = await adminContext()
  const granted = db.select({ id: openStoreGrants.storeId }).from(openStoreGrants)
    .where(eq(openStoreGrants.enterpriseId, ctx.enterpriseId))
  const called = db.select({ id: openCalls.storeId }).from(openCalls)
    .where(and(eq(openCalls.enterpriseId, ctx.enterpriseId), isNotNull(openCalls.storeId)))
  const stores = await db.select({ id: temuStores.id, name: temuStores.name, enabled: temuStores.enabled })
    .from(temuStores).where(and(eq(temuStores.enterpriseId, ctx.enterpriseId),
      ctx.temuActions.length ? undefined : or(inArray(temuStores.id, granted), inArray(temuStores.id, called))))
    .orderBy(asc(temuStores.name), asc(temuStores.id))
  return { stores, actions: ctx.temuActions }
}

export async function listOpenCalls(input: unknown) {
  const { enterpriseId, canGrantStock } = await adminContext()
  const filters = logFiltersSchema.parse(input)
  const denied = [401, 403, 429]
  const rows = await db.select({
    requestId: openCalls.requestId, name: openConnections.name, action: openCalls.action,
    transport: openCalls.transport, target: openCalls.target, status: openCalls.status,
    errorCode: openCalls.errorCode, operationId: openCalls.operationId, storeId: openCalls.storeId, storeName: temuStores.name, createdAt: openCalls.createdAt,
    operationState: openOperations.state, operationReceipt: openOperations.receipt, operationError: openOperations.error,
  }).from(openCalls).innerJoin(openConnections, and(eq(openConnections.id, openCalls.connectionId),
    eq(openConnections.enterpriseId, openCalls.enterpriseId)))
    .leftJoin(temuStores, and(eq(temuStores.id, openCalls.storeId), eq(temuStores.enterpriseId, openCalls.enterpriseId)))
    .leftJoin(openOperations, and(eq(openOperations.enterpriseId, openCalls.enterpriseId), eq(openOperations.connectionId, openCalls.connectionId),
      sql`${openOperations.storeId} is not distinct from ${openCalls.storeId}`,
      eq(openOperations.operationId, openCalls.operationId),
      canGrantStock ? undefined : sql`${openOperations.action} not like 'inventory\\_%' and ${openOperations.action} <> 'temu_reconcile_shipment_inventory'`,
      or(eq(openOperations.action, openCalls.action), and(eq(openCalls.action, "operations_get_receipt"), lt(openCalls.status, 400)))))
    .where(and(
    eq(openCalls.enterpriseId, enterpriseId),
    filters.connectionId ? eq(openCalls.connectionId, filters.connectionId) : undefined,
    filters.requestId ? eq(openCalls.requestId, filters.requestId) : undefined,
    filters.storeId ? eq(openCalls.storeId, filters.storeId) : undefined,
    filters.operationId ? eq(openCalls.operationId, filters.operationId) : undefined,
    filters.action ? eq(openCalls.action, filters.action) : undefined,
    filters.result === "ok" ? lt(openCalls.status, 400) : undefined,
    filters.result === "denied" ? inArray(openCalls.status, denied) : undefined,
    filters.result === "failed" ? and(gte(openCalls.status, 400), notInArray(openCalls.status, denied)) : undefined,
    filters.from ? gte(openCalls.createdAt, new Date(filters.from)) : undefined,
    filters.to ? lt(openCalls.createdAt, new Date(filters.to)) : undefined,
  )).orderBy(desc(openCalls.createdAt), desc(openCalls.requestId)).offset((filters.page - 1) * 30).limit(31)
  return { rows: rows.slice(0, 30).map(row => !canGrantStock && row.action.startsWith("inventory_")
    ? { ...row, target: null } : row), hasMore: rows.length > 30 }
}
