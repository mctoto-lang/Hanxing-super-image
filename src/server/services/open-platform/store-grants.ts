import { and, asc, eq, exists, inArray, isNull, ne, or } from "drizzle-orm"
import { changeLogistics } from "@/lib/open-platform/shipment-logistics"
import { db } from "@/db/client"
import { openStoreGrants, openTemuAppGrants } from "@/db/schema/open-platform"
import { temuApps, temuStores } from "@/db/schema/temu"
import { isTemuAction, type StoreAccess, type StoreGrant, type TemuAction } from "@/lib/open-platform/temu-catalog"

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type AppGrantChange = { connectionId: string; appId: string | null; action: TemuAction; granted: boolean }

export const temuStoreAppJoin = and(eq(temuApps.id, temuStores.appId),
  eq(temuApps.enterpriseId, temuStores.enterpriseId), eq(temuStores.isDemo, false))

export function temuStoreGrantRows(enterpriseId: string, connectionId: string, actions: TemuAction[], storeId?: string, reader: Pick<Tx, "select"> = db) {
  const storeScope = and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.enabled, true),
    storeId ? eq(temuStores.id, storeId) : undefined)
  const legacy = reader.select({ id: temuStores.id, name: temuStores.name, action: openStoreGrants.action }).from(openStoreGrants)
    .innerJoin(temuStores, and(eq(temuStores.id, openStoreGrants.storeId), eq(temuStores.enterpriseId, openStoreGrants.enterpriseId)))
    .where(and(storeScope, eq(openStoreGrants.enterpriseId, enterpriseId), eq(openStoreGrants.connectionId, connectionId),
      or(ne(openStoreGrants.action, changeLogistics), eq(temuStores.isDemo, false)),
      inArray(openStoreGrants.action, actions)))
  const inherited = reader.select({ id: temuStores.id, name: temuStores.name, action: openTemuAppGrants.action }).from(openTemuAppGrants)
    .innerJoin(temuApps, and(eq(temuApps.id, openTemuAppGrants.appId), eq(temuApps.enterpriseId, openTemuAppGrants.enterpriseId)))
    .innerJoin(temuStores, temuStoreAppJoin)
    .where(and(storeScope, eq(temuApps.enabled, true), eq(openTemuAppGrants.enterpriseId, enterpriseId),
      eq(openTemuAppGrants.connectionId, connectionId), inArray(openTemuAppGrants.action, actions)))
  return legacy.union(inherited)
}

export async function authorizedStores(enterpriseId: string, connectionId: string, actions: TemuAction[]): Promise<StoreAccess[]> {
  if (!actions.length) return []
  const grants = temuStoreGrantRows(enterpriseId, connectionId, actions).as("temu_grants")
  const rows = await db.select().from(grants).orderBy(asc(grants.name), asc(grants.id), asc(grants.action))
  const stores = new Map<string, StoreAccess>()
  for (const row of rows) {
    if (!isTemuAction(row.action)) continue
    const store = stores.get(row.id) ?? { id: row.id, name: row.name, actions: [] }
    store.actions.push(row.action)
    stores.set(store.id, store)
  }
  return [...stores.values()]
}

export class StoreGrantError extends Error {}

// The caller holds the affected connection row locks.
export async function applyTemuAppGrantChanges(tx: Tx, enterpriseId: string, changes: AppGrantChange[], grantable: TemuAction[]) {
  if (!changes.length) return
  const added = changes.filter(change => change.granted)
  if (added.some(change => !change.appId || !grantable.includes(change.action))) {
    throw new StoreGrantError("当前账号无权授予所选 TEMU 应用或动作")
  }

  const appIds = [...new Set(changes.flatMap(change => change.appId ? [change.appId] : []))]
  if (appIds.length) {
    const apps = await tx.select({ id: temuApps.id, enabled: temuApps.enabled }).from(temuApps)
      .where(and(eq(temuApps.enterpriseId, enterpriseId), inArray(temuApps.id, appIds)))
      .orderBy(asc(temuApps.id)).for("share")
    if (apps.length !== appIds.length) throw new StoreGrantError("请选择本企业的 TEMU 自研应用")
    const enabled = new Set(apps.filter(app => app.enabled).map(app => app.id))
    if (added.some(change => !enabled.has(change.appId!))) throw new StoreGrantError("应用已停用，无法新增授权")
  }

  // An explicit edit replaces the old store grants for this connection, app and action only.
  const legacyTargets = changes.map(({ connectionId, appId, action }) => and(
    eq(openStoreGrants.connectionId, connectionId), eq(openStoreGrants.action, action),
    appId ? eq(temuApps.id, appId) : isNull(temuApps.id),
  ))
  const matchingStores = tx.select({ id: temuStores.id }).from(temuStores).leftJoin(temuApps, temuStoreAppJoin)
    .where(and(eq(temuStores.id, openStoreGrants.storeId), eq(temuStores.enterpriseId, openStoreGrants.enterpriseId), or(...legacyTargets)))
  await tx.delete(openStoreGrants).where(and(eq(openStoreGrants.enterpriseId, enterpriseId),
    inArray(openStoreGrants.connectionId, [...new Set(changes.map(change => change.connectionId))]), exists(matchingStores)))

  const removed = changes.filter(change => !change.granted && change.appId !== null)
  if (removed.length) {
    await tx.delete(openTemuAppGrants).where(and(eq(openTemuAppGrants.enterpriseId, enterpriseId),
      or(...removed.map(({ connectionId, appId, action }) => and(eq(openTemuAppGrants.connectionId, connectionId),
        eq(openTemuAppGrants.appId, appId!), eq(openTemuAppGrants.action, action))))))
  }
  if (added.length) {
    await tx.insert(openTemuAppGrants).values(added.map(({ connectionId, appId, action }) => ({
      enterpriseId, connectionId, appId: appId!, action,
    }))).onConflictDoNothing()
  }
}

export async function assertStoreGrantChanges(
  tx: Tx,
  enterpriseId: string,
  changes: (StoreGrant & { granted: boolean })[],
  grantable: TemuAction[],
) {
  if (changes.some(row => row.granted && !grantable.includes(row.action))) {
    throw new StoreGrantError("当前账号无权授予所选 TEMU 动作")
  }
  if (!changes.length) return

  const ids = [...new Set(changes.map(row => row.storeId))]
  const stores = await tx.select({ id: temuStores.id, enabled: temuStores.enabled }).from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), inArray(temuStores.id, ids)))
    .orderBy(asc(temuStores.id)).for("share")
  if (stores.length !== ids.length) throw new StoreGrantError("请选择本企业店铺")
  const enabled = new Set(stores.filter(store => store.enabled).map(store => store.id))
  if (changes.some(row => row.granted && !enabled.has(row.storeId))) {
    throw new StoreGrantError("店铺已停用，无法新增授权")
  }
}

// The caller holds the connection row lock. Existing grants can be removed even after a module has been disabled.
export async function replaceStoreGrants(tx: Tx, enterpriseId: string, connectionId: string, next: StoreGrant[], grantable: TemuAction[]) {
  const conditions = and(eq(openStoreGrants.enterpriseId, enterpriseId), eq(openStoreGrants.connectionId, connectionId))
  const current = await tx.select({ storeId: openStoreGrants.storeId, action: openStoreGrants.action }).from(openStoreGrants).where(conditions)
  const known = new Set(current.map(row => row.storeId + "/" + row.action))
  const newGrants = next.filter(row => !known.has(row.storeId + "/" + row.action))
  await assertStoreGrantChanges(tx, enterpriseId, newGrants.map(grant => ({ ...grant, granted: true })), grantable)
  await tx.delete(openStoreGrants).where(conditions)
  if (next.length) await tx.insert(openStoreGrants).values(next.map(row => ({ ...row, enterpriseId, connectionId })))
}
