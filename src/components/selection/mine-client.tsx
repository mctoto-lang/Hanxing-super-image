"use client"

import { useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Search, Star } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { FilterSelect } from "@/components/selection/filter-select"
import { platformLabel } from "@/components/selection/labels"
import { ResultCard } from "@/components/selection/result-card"
import { ResultDetailDialog } from "@/components/selection/result-detail-dialog"
import { SelectionEmpty } from "@/components/selection/empty-state"
import { formatDateTime } from "@/lib/datetime"
import { SELECTION_PLATFORMS } from "@/lib/selection/platforms"
import {
  removeSelectionBookmarkAction,
  setSelectionBookmarkVisibilityAction,
  type listSelectionBookmarksAction,
} from "@/server/actions/selection"

type BookmarkItem = Extract<Awaited<ReturnType<typeof listSelectionBookmarksAction>>, { ok: true }>["items"][number]

export function SelectionMineClient({
  items,
  shared,
  platform,
  q,
}: {
  items: BookmarkItem[]
  shared: boolean
  platform: string
  q: string
}) {
  const router = useRouter()
  const [openId, setOpenId] = useState<string | null>(null)
  const openItem = items.find((item) => item.id === openId)?.result ?? null

  const filter = (nextPlatform: string, nextQuery: string) => {
    const params = new URLSearchParams()
    if (shared) params.set("tab", "shared")
    if (nextPlatform) params.set("platform", nextPlatform)
    if (nextQuery.trim()) params.set("q", nextQuery.trim())
    const query = params.toString()
    router.push(query ? "/selection/mine?" + query : "/selection/mine")
  }

  return (
    <div className="space-y-4">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          filter(platform, String(new FormData(event.currentTarget).get("q") ?? ""))
        }}
      >
        <FilterSelect
          ariaLabel="筛选平台"
          placeholder="全部平台"
          value={platform}
          onChange={(value) => filter(value, q)}
          items={[
            { value: "", label: "全部平台" },
            ...SELECTION_PLATFORMS.map((value) => ({ value, label: platformLabel(value) })),
          ]}
        />
        <div className="flex min-w-40 max-w-xs flex-1 gap-2">
          <Input
            key={q}
            name="q"
            type="search"
            aria-label="搜索选品"
            placeholder="搜索标题或正文"
            defaultValue={q}
            maxLength={120}
          />
          <Button type="submit" size="icon" variant="outline" aria-label="搜索">
            <Search className="size-4" />
          </Button>
        </div>
      </form>

      {items.length ? (
        <div className="grid grid-cols-1 gap-3 min-[410px]:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
          {items.map((item) => (
            <ResultCard
              key={item.id}
              item={item.result}
              onOpen={() => setOpenId(item.id)}
              footnote={shared ? (
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 px-1 text-xs text-muted-foreground">
                  <span className="min-w-0 truncate font-medium text-foreground">{item.publisherName}</span>
                  {item.sharedAt ? <time dateTime={item.sharedAt.toISOString()}>{formatDateTime(item.sharedAt)}</time> : null}
                </div>
              ) : (
                <BookmarkActions item={item} />
              )}
            />
          ))}
        </div>
      ) : (
        <SelectionEmpty
          icon={<Star />}
          title={q || platform ? "没有符合筛选条件的选品" : shared ? "暂无企业公开选品" : "暂无收藏"}
          description={q || platform || shared ? undefined : "在选品发现或市场分析点星标即可收藏。"}
        />
      )}

      <ResultDetailDialog
        item={openItem}
        open={openItem !== null}
        onOpenChange={(open) => { if (!open) setOpenId(null) }}
        readOnly
      />
    </div>
  )
}

function BookmarkActions({ item }: { item: BookmarkItem }) {
  const [pending, start] = useTransition()
  const busy = useRef(false)
  const shared = item.sharedAt != null
  const run = (action: () => Promise<{ ok: true } | { ok: false; error: string }>, message: string) => {
    if (busy.current) return
    busy.current = true
    start(async () => {
      try {
        const result = await action()
        if (result.ok) toast.success(message)
        else toast.error(result.error)
      } catch {
        toast.error("操作失败，请重试")
      } finally {
        busy.current = false
      }
    })
  }

  return (
    <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-2 px-1">
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <Switch
          size="sm"
          aria-label="公开给企业"
          checked={shared}
          disabled={pending}
          onCheckedChange={(next) =>
            run(() => setSelectionBookmarkVisibilityAction({ id: item.id, shared: next }), next ? "已公开到企业" : "已撤回公开")
          }
        />
        {shared ? "企业公开" : "仅自己可见"}
      </label>
      <Button
        variant="ghost"
        size="xs"
        className="text-muted-foreground"
        disabled={pending}
        onClick={() => run(() => removeSelectionBookmarkAction(item.id), "已取消收藏")}
      >
        取消收藏
      </Button>
    </div>
  )
}
