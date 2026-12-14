import { Suspense } from "react"
import Link from "next/link"
import { redirect } from "next/navigation"
import { TablePagination } from "@/components/shared/table-pagination"
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from "@/components/ui/table"
import { connectionList, connectionHref, connectionState, connectionPageSize } from "@/lib/open-platform/connection-list"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { CallFilters } from "@/components/open-platform/call-filters"
import { CallResults } from "@/components/open-platform/call-results"
import { Connections, ConnectionFilters, CreateOpenConnection } from "@/components/open-platform/connections"
import { ConnectionPermissions } from "@/components/open-platform/permission-matrix"
import { PlatformWorkspace } from "@/components/open-platform/workspace-navigation"
import { NoPermission } from "@/components/shared/no-permission"
import { buttonVariants } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { isEnterpriseAdmin } from "@/lib/auth/permissions"
import { getCurrentUserContext } from "@/lib/auth/session"
import { readCallFilters } from "@/lib/open-platform/call-filters"
import { businessNames } from "@/lib/open-platform/mcp-business"
import { permissionSummary } from "@/server/services/open-platform/permission-summary"
import { generationToolNames } from "@/lib/open-platform/generation-catalog"
import { actionNames, platformPaths } from "@/lib/open-platform/catalog"
import { getReceiptSettings, listOpenCallConnections, listOpenCalls, listOpenConnections, listOpenStoreOptions, listOpenTemuAppOptions } from "@/server/actions/open-platform"

export const dynamic = "force-dynamic"

const actionOptions = [...actionNames, ...businessNames, ...generationToolNames, "generation_upload_reference", "tools/list", "initialize", "server/discover"]

function WorkspaceSkeleton() {
  return <div role="status" aria-busy="true" className="min-w-0 space-y-3">
    <span className="sr-only">正在加载 MCP 工具</span>
    <Skeleton className="h-12 w-full max-w-xl" />
    {[0, 1, 2, 3].map(row => <Skeleton key={row} className="h-12 w-full" />)}
  </div>
}

const beijingDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
})

async function PlatformContent({ query, canGrantStock }: { query: URLSearchParams; canGrantStock: boolean }) {
  const rows = await listOpenConnections()
  const list = connectionList(rows, query)
  const { origin, back } = list
  const selected = rows.find(row => row.id === query.get("connectionId"))
  const tab = query.get("tab") ?? (selected ? "permissions" : null)
  if (tab === "matrix") redirect(selected ? connectionHref(origin, "permissions", selected.id) : back)
  if (tab === "calls" && !selected) return <div className="space-y-4">
    <Link className="text-sm text-muted-foreground hover:text-foreground" href={back}>← 返回连接列表</Link>
    <Calls query={query} origin={origin} />
  </div>
  const options = await listOpenTemuAppOptions()
  if (!selected || (tab !== "permissions" && tab !== "connections" && tab !== "calls")) {
    return <section className="min-w-0 space-y-4" aria-label="MCP 工具">
      <ConnectionFilters key={JSON.stringify(list.filters)} filters={list.filters} history={connectionHref(origin, "calls")}>
        {rows.length > 0 && <CreateOpenConnection canGrantStock={canGrantStock} options={options} empty={false} />}
      </ConnectionFilters>
      {!rows.length ? <CreateOpenConnection canGrantStock={canGrantStock} options={options} empty /> :
        <div className="min-w-0 overflow-hidden rounded-xl border bg-card">
          <Table aria-label="企业连接">
            <TableHeader><TableRow>
              <TableHead className="pl-4">连接名称</TableHead>
              <TableHead>状态</TableHead>
              <TableHead className="hidden sm:table-cell">已配置授权</TableHead>
              <TableHead className="hidden lg:table-cell">最近调用</TableHead>
              <TableHead className="hidden xl:table-cell">创建时间</TableHead>
              <TableHead className="pr-4 text-right">操作</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {list.items.map(row => {
                const state = connectionState(row)
                const grants = row.scopes.length + row.generationKinds.length + row.appGrants.length + row.legacyAppGrants.length
                const last = row.lastCallAt ? beijingDate.format(new Date(row.lastCallAt)) : "暂无调用"
                const created = beijingDate.format(row.createdAt)
                return <TableRow key={row.id}>
                  <TableCell className="max-w-64 whitespace-normal break-all py-3 pl-4 font-medium">
                    {row.name}
                    <div className="mt-1 space-y-0.5 text-xs font-normal text-muted-foreground xl:hidden">
                      <p className="sm:hidden">已配置 {grants} 项</p>
                      <p className="lg:hidden">{row.lastCallAt ? "最近调用 " + last : last}</p>
                      <p>创建于 {created}</p>
                    </div>
                  </TableCell>
                  <TableCell><span className={state.value === "active" ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}>{state.label}</span></TableCell>
                  <TableCell className="hidden tabular-nums sm:table-cell">{grants} 项</TableCell>
                  <TableCell className="hidden tabular-nums text-muted-foreground lg:table-cell">{last}</TableCell>
                  <TableCell className="hidden tabular-nums text-muted-foreground xl:table-cell">{created}</TableCell>
                  <TableCell className="pr-4">
                    <div className="flex flex-col items-end justify-end gap-x-4 sm:flex-row">
                      {([["permissions", "工具权限"], ["connections", "接入配置"], ["calls", "调用记录"]] as const).map(([view,label]) =>
                        <Link key={view} className="inline-flex min-h-9 items-center text-sm text-primary hover:underline" prefetch={false}
                          href={connectionHref(origin, view, row.id)}>{label}</Link>)}
                    </div>
                  </TableCell>
                </TableRow>
              })}
              {!list.total && <TableRow><TableCell colSpan={6} className="py-10 text-center text-muted-foreground">没有符合条件的连接</TableCell></TableRow>}
            </TableBody>
          </Table>
          <TablePagination basePath={platformPaths.admin} page={list.page} pageSize={connectionPageSize} total={list.total} query={list.filters} />
        </div>}
    </section>
  }
  const ctx = await getCurrentUserContext()
  if (!ctx?.enterprise) return null
  const [summary, reviewers] = tab === "calls" ? [null, null] : await Promise.all([
    permissionSummary(selected, ctx.enterprise.id, ctx.enterprise.enabledModules),
    canGrantStock ? getReceiptSettings(selected.id) : null,
  ])
  return <Connections key={selected.id} selected={selected} options={options} tab={tab}
    back={back} origin={origin} summary={summary} reviewers={reviewers}>
    {tab === "calls" ? <Calls query={query} origin={origin} /> : tab === "permissions" && summary
      ? <ConnectionPermissions connection={selected} options={options} canGrantStock={canGrantStock} summary={summary} /> : null}
  </Connections>
}

async function Calls({ query, origin }: { query: URLSearchParams; origin: Record<string, string> }) {
  const page = Math.min(100000, Math.max(1, Math.floor(Number(query.get("page")) || 1)))
  const filters = readCallFilters(query)
  const [connections, options, calls] = await Promise.all([
    listOpenCallConnections(), listOpenStoreOptions(),
    filters.input ? listOpenCalls({ ...filters.input, page }) : null,
  ])

  function pageLink(n: number) {
    const params = new URLSearchParams(query)
    params.set("page", String(n))
    return platformPaths.admin + "?" + params
  }
  return <section className="min-w-0 space-y-4" aria-label="调用记录">
    <h2 className="text-lg font-semibold">调用记录</h2>
    <CallFilters key={filters.key} origin={origin} basePath={platformPaths.admin} values={filters.values} errors={filters.errors}
      connections={connections.map(({ id, name, deletedAt }) => ({ id, name: deletedAt ? name + "（已删除）" : name }))}
      stores={options.stores.map(({ id, name }) => ({ id, name }))} actions={actionOptions} />
    {calls ? <CallResults key={filters.key + "/" + page} rows={calls.rows} filtered={Object.keys(filters.values).length > 0} />
      : <p className="rounded-lg border border-dashed p-5 text-sm text-muted-foreground">修正标出的条件后，点击「筛选」查看调用记录。</p>}
    {calls && (page > 1 || calls.hasMore) && <nav aria-label="调用记录分页" className="flex items-center justify-end gap-2">
      {page > 1 && <Link scroll={false} href={pageLink(page - 1)} className={buttonVariants({ variant: "ghost", size: "sm" })}><ChevronLeft />上一页</Link>}
      <span className="text-xs text-muted-foreground">第 {page} 页</span>
      {calls.hasMore && page < 100000 && <Link scroll={false} href={pageLink(page + 1)} className={buttonVariants({ variant: "ghost", size: "sm" })}>下一页<ChevronRight /></Link>}
    </nav>}
  </section>
}

export default async function PlatformPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getCurrentUserContext()
  if (!ctx?.enterprise) return <NoPermission module="开放平台" description="请使用企业管理员账号进入。平台超级管理员可在企业管理中开通开放平台。" />
  if (!ctx.enterprise.enabledModules?.includes("open_platform")) return <NoPermission module="开放平台" description="当前企业尚未开通开放平台，请联系平台超级管理员开通。" />
  if (!isEnterpriseAdmin(ctx)) return <NoPermission module="开放平台" description="请联系本企业管理员管理连接和授权。接入说明可在页头的开发文档中查看。" />
  if (!ctx.canAccess("open_platform")) return <NoPermission module="开放平台" description="当前账号缺少开放平台权限，请联系企业管理员核对权限组。" />

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(await searchParams)) if (typeof value === "string" && value) query.set(key, value)
  return <PlatformWorkspace>
    <Suspense key={(query.get("tab") ?? "") + (query.get("connectionId") ?? "")} fallback={<WorkspaceSkeleton />}>
      <PlatformContent query={query} canGrantStock={ctx.canAccess("inventory")} />
    </Suspense>
  </PlatformWorkspace>
}
