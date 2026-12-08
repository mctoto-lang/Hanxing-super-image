import { AsyncLocalStorage } from "node:async_hooks"
import type { temuStores } from "@/db/schema/temu"
import type { TemuTabModule } from "@/db/schema/_shared"

type Store = typeof temuStores.$inferSelect
type OpenQuery = { store: Store; tab: TemuTabModule; warehouseRead: boolean }
const scope = new AsyncLocalStorage<OpenQuery>()
const overviewScope = new AsyncLocalStorage<{ enterpriseId: string; storeIds: string[] }>()

export function runAuthorizedOverview<T>(enterpriseId: string, storeIds: string[], run: () => Promise<T>) {
  return overviewScope.run({ enterpriseId, storeIds: [...new Set(storeIds)].sort() }, run)
}

export function authorizedOverviewScope() { return overviewScope.getStore() }

// Only the open API dispatcher installs this scope, after checking the connection, tenant, store and exact action.
export function runAuthorizedTemuQuery<T>(query: OpenQuery, run: () => Promise<T>) {
  return scope.run(query, run)
}

export function currentOpenTemuQuery(storeId: string | undefined, tab: TemuTabModule) {
  const query = scope.getStore()
  if (query && (query.store.id !== storeId || query.tab !== tab)) throw new Error("店铺或动作超出当前连接范围")
  return query
}
