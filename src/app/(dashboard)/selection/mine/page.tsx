import Link from "next/link"
import { requireUserContext } from "@/lib/auth/session"
import { NoPermission } from "@/components/shared/no-permission"
import { TablePagination, parsePageParam } from "@/components/shared/table-pagination"
import { Button } from "@/components/ui/button"
import { SelectionMineClient } from "@/components/selection/mine-client"
import { isSelectionPlatform } from "@/lib/selection/platforms"
import { listSelectionBookmarksAction } from "@/server/actions/selection"

export const dynamic = "force-dynamic"

const BASE_PATH = "/selection/mine"

function first(value: string | string[] | undefined) {
  return (Array.isArray(value) ? value[0] : value) ?? ""
}

export default async function SelectionMinePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireUserContext()
  if (!ctx.canAccess("selection")) return <NoPermission module="选品工具" />

  const params = await searchParams
  const shared = first(params.tab) === "shared"
  const platformParam = first(params.platform)
  const platform = isSelectionPlatform(platformParam) ? platformParam : ""
  const q = first(params.q).trim().slice(0, 120)
  const result = await listSelectionBookmarksAction({
    shared,
    platform: platform || undefined,
    q: q || undefined,
    page: parsePageParam(params),
  })

  return (
    <div className="space-y-4">
      <nav aria-label="收藏可见范围" className="flex items-center gap-1 border-b pb-2">
        <Button
          variant={shared ? "ghost" : "secondary"}
          size="sm"
          nativeButton={false}
          aria-current={shared ? undefined : "page"}
          render={<Link href={BASE_PATH} />}
        >
          我的收藏
        </Button>
        <Button
          variant={shared ? "secondary" : "ghost"}
          size="sm"
          nativeButton={false}
          aria-current={shared ? "page" : undefined}
          render={<Link href={BASE_PATH + "?tab=shared"} />}
        >
          企业公开
        </Button>
      </nav>

      {result.ok ? (
        <>
          <SelectionMineClient key={String(shared)} items={result.items} shared={shared} platform={platform} q={q} />
          {result.total > result.pageSize ? (
            <TablePagination
              basePath={BASE_PATH}
              query={{ tab: shared ? "shared" : undefined, platform: platform || undefined, q: q || undefined }}
              page={result.page}
              pageSize={result.pageSize}
              total={result.total}
            />
          ) : null}
        </>
      ) : (
        <p className="text-sm text-destructive">{result.error}</p>
      )}
    </div>
  )
}
