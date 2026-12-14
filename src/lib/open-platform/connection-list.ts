import { platformPaths } from "./catalog"

export const connectionStates = [
  { value: "", label: "全部状态" }, { value: "active", label: "已启用" },
  { value: "disabled", label: "已停用" }, { value: "revoked", label: "已撤销" },
]
type State = { disabledAt: Date | null; revokedAt: Date | null }
export const connectionPageSize = 20
export function connectionState(row: State) {
  return row.revokedAt ? connectionStates[3]! : row.disabledAt ? connectionStates[2]! : connectionStates[1]!
}

export function connectionList<T extends State & { name: string }>(rows: T[], query: URLSearchParams) {
  const q = query.get("q")?.trim().slice(0, 80) || ""
  const status = connectionStates.find(s => s.value === query.get("status"))?.value || ""
  const matches = rows.filter(row => (!status || connectionState(row).value === status)
    && row.name.toLowerCase().includes(q.toLowerCase()))
  const requested = Number(query.get(query.has("tab") ? "listPage" : "page"))
  const page = Number.isSafeInteger(requested) && requested > 0
    ? Math.min(requested, Math.max(1, Math.ceil(matches.length / connectionPageSize))) : 1
  const filters: Record<string, string> = {}
  if (q) filters.q = q
  if (status) filters.status = status
  const listQuery = new URLSearchParams(filters)
  if (page > 1) listQuery.set("page", String(page))
  const back = platformPaths.admin + (listQuery.size ? "?" + listQuery : "")
  const origin = { ...filters, ...(page > 1 ? { listPage: String(page) } : {}) }
  return { filters, page, back, origin, total: matches.length,
    items: matches.slice((page - 1) * connectionPageSize, page * connectionPageSize) }
}

export function connectionHref(origin: Record<string, string>, tab: string, connectionId?: string) {
  return platformPaths.admin + "?" + new URLSearchParams({ tab, ...(connectionId ? { connectionId } : {}), ...origin })
}
