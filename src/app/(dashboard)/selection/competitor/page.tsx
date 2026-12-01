import { requireUserContext } from "@/lib/auth/session"
import { NoPermission } from "@/components/shared/no-permission"
import { MonitorWorkspace } from "@/components/selection/monitor-workspace"
import { listSelectionMonitorsAction } from "@/server/actions/selection-monitor"

export const dynamic = "force-dynamic"

export default async function SelectionCompetitorPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireUserContext()
  if (!ctx.canAccess("selection")) return <NoPermission module="选品工具" />
  const sp = await searchParams
  const value = (key: string) => typeof sp[key] === "string" ? sp[key] as string : ""
  const result = await listSelectionMonitorsAction({
    status: ["active", "paused"].includes(value("status")) ? value("status") : undefined,
    platform: value("platform"),
    q: value("q").slice(0, 120),
    mode: ["manual", "interval"].includes(value("mode")) ? value("mode") : undefined,
    errorsOnly: value("errors") === "1",
    sort: ["title", "price", "created"].includes(value("sort")) ? value("sort") : "updated",
    page: Math.max(1, Math.floor(Number(value("page")) || 1)),
  })
  if (!result.ok) return <p className="text-destructive">{result.error}</p>
  return (
    <MonitorWorkspace
      items={result.items}
      total={result.total}
      page={result.page}
      pageSize={result.pageSize}
      currentUserId={ctx.user.id}
      canManageAll={["owner", "admin"].includes(ctx.user.enterpriseRole ?? "")}
    />
  )
}
