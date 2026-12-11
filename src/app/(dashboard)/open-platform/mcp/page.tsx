import { Suspense } from "react"
import Link from "next/link"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { CallFilters } from "@/components/open-platform/call-filters"
import { CallResults } from "@/components/open-platform/call-results"
import { Connections } from "@/components/open-platform/connections"
import { PermissionMatrix } from "@/components/open-platform/permission-matrix"
import { PlatformWorkspace, type PlatformTab } from "@/components/open-platform/workspace-navigation"
import { NoPermission } from "@/components/shared/no-permission"
import { buttonVariants } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { isEnterpriseAdmin } from "@/lib/auth/permissions"
import { getCurrentUserContext } from "@/lib/auth/session"
import { readCallFilters } from "@/lib/open-platform/call-filters"
import { generationToolNames } from "@/lib/open-platform/generation-catalog"
import { actionNames, platformPaths } from "@/lib/open-platform/catalog"
import { listOpenCallConnections, listOpenCalls, listOpenConnections, listOpenStoreOptions, listOpenTemuAppOptions } from "@/server/actions/open-platform"

export const dynamic = "force-dynamic"

const actionOptions = [...actionNames, ...generationToolNames, "generation_upload_reference", "tools/list", "initialize", "server/discover"]

function WorkspaceSkeleton({ tab }: { tab: PlatformTab }) {
  return <div role="status" aria-busy="true" className="min-w-0 space-y-4">
    <span className="sr-only">正在加载{tab === "matrix" ? "授权管理" : tab === "connections" ? "连接与密钥" : "调用记录"}</span>
    <Skeleton className="h-8 w-40" />
    {tab !== "connections" && <Skeleton className="h-9 w-full max-w-sm" />}
    <div className={tab === "matrix" ? "space-y-2" : "grid gap-4 lg:grid-cols-[3fr_2fr]"}>
      <div className="space-y-1 rounded-lg border p-3">
        {[0, 1, 2, 3].map(row => <Skeleton key={row} className="h-10 w-full" />)}
      </div>
      <Skeleton className={tab === "matrix" ? "h-14 w-full" : "hidden h-48 lg:block"} />
    </div>
  </div>
}

async function PlatformContent({ tab, query, canGrantStock }: { tab: PlatformTab; query: URLSearchParams; canGrantStock: boolean }) {
  const focusedId = query.get("connectionId") || undefined
  if (tab !== "calls") {
    const [connections, options] = await Promise.all([listOpenConnections(), listOpenTemuAppOptions()])
    return tab === "matrix"
      ? <PermissionMatrix key={focusedId} connections={connections} canGrantStock={canGrantStock} options={options} focusedId={focusedId} />
      : <Connections key={focusedId} rows={connections} canGrantStock={canGrantStock} options={options} focusedId={focusedId} />
  }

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
    <CallFilters key={filters.key} basePath={platformPaths.admin} values={filters.values} errors={filters.errors}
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
  const value = query.get("tab")
  const tab = value === "calls" || value === "connections" ? value : "matrix"
  return <PlatformWorkspace tab={tab}>
    <Suspense key={tab} fallback={<WorkspaceSkeleton tab={tab} />}>
      <PlatformContent tab={tab} query={query} canGrantStock={ctx.canAccess("inventory")} />
    </Suspense>
  </PlatformWorkspace>
}
