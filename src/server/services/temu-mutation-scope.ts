import { AsyncLocalStorage } from "node:async_hooks"
import type { temuStores } from "@/db/schema/temu"
import type { TemuCallContext } from "@/lib/temu-api/client"
import type { QueuedTemuAction } from "@/lib/open-platform/temu-write-catalog"

type Scope = {
  action: QueuedTemuAction
  store: typeof temuStores.$inferSelect
  monitor: NonNullable<TemuCallContext["mutation"]>
}

const scope = new AsyncLocalStorage<Scope>()

export function runAuthorizedTemuMutation<T>(input: Scope, work: () => Promise<T>) {
  return scope.run(input, work)
}

export function authorizedTemuMutation(action: QueuedTemuAction, storeId: string) {
  const current = scope.getStore()
  if (current && (current.action !== action || current.store.id !== storeId)) throw new Error("TEMU 写入超出当前授权")
  return current
}

export function temuMutationMonitor(storeId: string) {
  const current = scope.getStore()
  if (current && current.store.id !== storeId) throw new Error("TEMU 写入店铺不匹配")
  return current?.monitor
}
