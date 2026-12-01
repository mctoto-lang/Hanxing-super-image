import { requireUserContext } from "@/lib/auth/session"
import { NoPermission } from "@/components/shared/no-permission"
import { ReviewsWorkspace } from "@/components/selection/reviews-workspace"
import { getReviewWorkspaceAction } from "@/server/actions/selection-workspace"
import { parseUuid } from "@/lib/selection/ids"

export const dynamic = "force-dynamic"
export default async function SelectionReviewsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireUserContext()
  if (!ctx.canAccess("selection")) return <NoPermission module="选品工具" />
  const sp = await searchParams
  const value = (key: string) => (typeof sp[key] === "string" ? (sp[key] as string) : "")
  const data = await getReviewWorkspaceAction({
    objectId: parseUuid(value("object")) ?? undefined,
    monitorId: parseUuid(value("monitor")) ?? undefined,
    targetUrl: value("target") || undefined,
    reportId: parseUuid(value("report")) ?? undefined,
    platform: value("platform") || undefined,
    q: value("q").slice(0, 120),
    page: Math.max(1, Math.min(100000, Math.floor(Number(value("page")) || 1))),
  })
  return <ReviewsWorkspace key={data.object?.id ?? "empty"} data={data} />
}
