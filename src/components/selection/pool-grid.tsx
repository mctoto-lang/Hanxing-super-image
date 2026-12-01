"use client"

import * as React from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"
import { canMonitorItem, ResultCard, type ResultMonitorState } from "@/components/selection/result-card"
import { ResultDetailDialog } from "@/components/selection/result-detail-dialog"
import { ResultTable } from "@/components/selection/result-table"
import { toggleSelectionBookmarkAction } from "@/server/actions/selection"
import { addSelectionMonitorAction, removeSelectionMonitorAction } from "@/server/actions/selection-monitor"
import { monitorUrlForPlatform } from "@/lib/selection/monitor-target"
import type { PoolMonitorTarget } from "@/lib/selection/monitor-types"
import type { PoolColumnDef } from "@/lib/selection/platform-views"
import type { PoolSort, SelectionPoolItem } from "@/lib/selection/pool-types"
import { poolQuery, type PoolFilterState } from "@/lib/selection/pool-url"

function monitorKey(item: SelectionPoolItem) {
  return item.sourceUrl ? item.platform + ":" + monitorUrlForPlatform(item.platform, item.sourceUrl) : null
}

export function PoolGrid({
  items,
  filter,
  basePath,
  columns,
  bookmarkedIds,
  monitorTargets,
}: {
  items: SelectionPoolItem[]
  filter: PoolFilterState
  basePath: string
  columns: PoolColumnDef[]
  bookmarkedIds: string[]
  monitorTargets: Record<string, PoolMonitorTarget>
}) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [bookmarked, setBookmarked] = React.useState(() => new Set(bookmarkedIds))
  const [monitors, setMonitors] = React.useState(monitorTargets)
  const [openItem, setOpenItem] = React.useState<SelectionPoolItem | null>(null)
  const [monitorSubmitting, setMonitorSubmitting] = React.useState(false)
  const [monitorRefreshing, refreshMonitors] = React.useTransition()
  const monitorInFlight = React.useRef(false)
  const monitorPending = monitorSubmitting || monitorRefreshing

  React.useEffect(() => setBookmarked(new Set(bookmarkedIds)), [bookmarkedIds])
  React.useEffect(() => setMonitors(monitorTargets), [monitorTargets])

  const toggleBookmark = (id: string) => {
    const wasBookmarked = bookmarked.has(id)
    setBookmarked((current) => {
      const next = new Set(current)
      if (wasBookmarked) next.delete(id)
      else next.add(id)
      return next
    })
    void (async () => {
      try {
        const result = await toggleSelectionBookmarkAction(id)
        if (!result.ok) throw new Error(result.error)
        if (result.bookmarked) toast.success("已加入我的选品")
      } catch (error) {
        setBookmarked((current) => {
          const next = new Set(current)
          if (wasBookmarked) next.add(id)
          else next.delete(id)
          return next
        })
        toast.error(error instanceof Error ? error.message : "操作失败，请重试")
      }
    })()
  }

  const getMonitor = (item: SelectionPoolItem) => {
    const key = monitorKey(item)
    return key ? monitors[key] : undefined
  }

  const changeMonitor = async (item: SelectionPoolItem) => {
    const key = monitorKey(item)
    if (!key || monitorPending || monitorInFlight.current) return
    const current = monitors[key]
    if (current && !current.canRemove) return

    monitorInFlight.current = true
    setMonitorSubmitting(true)
    try {
      if (current) {
        const result = await removeSelectionMonitorAction(current.id)
        if (!result.ok) throw new Error(result.error)
        setMonitors((monitors) => {
          const next = { ...monitors }
          delete next[key]
          return next
        })
        toast.success("已取消监控")
      } else {
        const result = await addSelectionMonitorAction({ resultId: item.id })
        if (!result.ok) throw new Error(result.error)
        setMonitors((monitors) => ({ ...monitors, [key]: { id: result.monitorId, canRemove: result.canRemove } }))
        toast.success("已加入竞品监控")
      }
      refreshMonitors(() => router.refresh())
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "监控操作失败，请重试")
    } finally {
      monitorInFlight.current = false
      setMonitorSubmitting(false)
    }
  }

  const monitorStateFor = (item: SelectionPoolItem): ResultMonitorState | undefined => {
    if (!canMonitorItem(item)) return undefined
    const current = getMonitor(item)
    if (!current) return "add"
    return current.canRemove ? "remove" : "managed"
  }

  const onSort = (sort: PoolSort) => {
    const params = new URLSearchParams(
      Object.entries(poolQuery({ ...filter, sort })).filter(
        (pair): pair is [string, string] => pair[1] != null,
      ),
    )
    const pageSize = searchParams.get("pageSize")
    if (pageSize) params.set("pageSize", pageSize)
    const query = params.toString()
    router.push(query ? basePath + "?" + query : basePath)
  }

  return (
    <>
      {filter.view === "table" && columns.length > 0 ? (
        <ResultTable
          items={items}
          columns={columns}
          sort={filter.sort as PoolSort}
          bookmarkedIds={bookmarked}
          isMonitored={(item) => Boolean(getMonitor(item))}
          onSort={onSort}
          onOpen={setOpenItem}
          onToggleBookmark={toggleBookmark}
          onAddMonitor={(item) => { if (!getMonitor(item)) void changeMonitor(item) }}
        />
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {items.map((item) => (
            <ResultCard
              key={item.id}
              item={item}
              bookmarked={bookmarked.has(item.id)}
              onToggleBookmark={toggleBookmark}
              monitorState={monitorStateFor(item)}
              monitorPending={monitorPending}
              onToggleMonitor={changeMonitor}
              onOpen={setOpenItem}
            />
          ))}
        </div>
      )}

      <ResultDetailDialog
        item={openItem}
        open={openItem !== null}
        onOpenChange={(open) => { if (!open) setOpenItem(null) }}
        bookmarked={openItem != null && bookmarked.has(openItem.id)}
        onToggleBookmark={toggleBookmark}
        monitorState={openItem ? monitorStateFor(openItem) : undefined}
        monitorPending={monitorPending}
        onToggleMonitor={changeMonitor}
      />
    </>
  )
}
