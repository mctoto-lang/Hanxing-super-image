import type { OpenGrantChange } from "@/server/actions/open-platform"

export type GrantTarget = Omit<Extract<OpenGrantChange, { kind: "stock" }>, "connectionId" | "granted">
  | Omit<Extract<OpenGrantChange, { kind: "generation" }>, "connectionId" | "granted">
  | Omit<Extract<OpenGrantChange, { kind: "temu" }>, "connectionId" | "granted">
  | Omit<Extract<OpenGrantChange, { kind: "temu-app" }>, "connectionId" | "granted">

export type DraftGrant = {
  change: OpenGrantChange
  connectionName: string
  scopeLabel: string
  actionLabel: string
}

export function grantCellKey(connectionId: string, target: GrantTarget) {
  if (target.kind === "generation") return [connectionId, target.kind, target.media].join("/")
  if (target.kind === "stock") return [connectionId, target.kind, target.scope].join("/")
  return [connectionId, target.kind, target.kind === "temu" ? target.storeId : target.appId, target.action].join("/")
}

export function stageGrant(current: Record<string, DraftGrant>, entry: DraftGrant, saved: boolean | "legacy") {
  const next = { ...current }
  const key = grantCellKey(entry.change.connectionId, entry.change)
  if (entry.change.granted === saved) delete next[key]
  else next[key] = entry
  return next
}
