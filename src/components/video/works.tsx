"use client"

import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { Film, ListFilter, RotateCw, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useMasonryColumns } from "@/hooks/use-masonry-columns"
import { listVideoWorksAction } from "@/server/actions/video"
import { VideoResultCard, terminal, type Work } from "./result-card"
import { fieldClass, scenarios, statusNames, type StudioModel } from "./common"

const emptyFilters = { scenario: "", status: "", modelId: "", from: "", to: "" }
type Filter = typeof emptyFilters
type Props = {
  models: Pick<StudioModel, "id" | "displayName">[]
  batchId?: string
  scenario?: "commerce" | "replicate"
  initial?: Work[]
  refresh: number
  onEdit: (row: Work) => void
  onRetry: (row: Work) => void
}

export function VideoWorks({ models, batchId, scenario, initial, refresh, onEdit, onRetry }: Props) {
  const [filter, setFilter] = useState<Filter>(emptyFilters)
  const [search, setSearch] = useState("")
  const [query, setQuery] = useState("")
  const [revision, setRevision] = useState(0)
  const [rows, setRows] = useState<Work[]>(initial?.slice(0, 20) ?? [])
  const [more, setMore] = useState((initial?.length ?? 0) > 20)
  const [loading, setLoading] = useState(!initial)
  const [error, setError] = useState("")
  const [open, setOpen] = useState(false)
  const sentinel = useRef<HTMLDivElement>(null)
  const firstPage = useRef(initial)
  const nextPage = useRef<() => void>(() => {})
  const refreshItem = useRef<(id: string) => void>(() => {})
  const { masonryRef, columnLists } = useMasonryColumns(rows, true)
  const [criteria, setCriteria] = useState<Filter>(emptyFilters)
  const count = Object.values(filter).filter(Boolean).length
  const clips = rows.flatMap(row => row.resultUrl ? [{ url: row.resultUrl, title: row.prompt }] : [])

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300)
    return () => clearTimeout(timer)
  }, [search])
  useEffect(() => {
    let active = true
    let fetching = false
    let hasMore = true
    let loaded: Work[] = []
    let cursor: Pick<Work, "id" | "createdAt"> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const args = { ...Object.fromEntries(Object.entries(filter).filter(([, value]) => value)),
      ...(scenario ? { scenario } : {}), query, batchId }
    function appendPage(data: Work[]) {
      const page = data.slice(0, 20)
      const last = page.at(-1)
      if (last) cursor = { id: last.id, createdAt: last.createdAt }
      loaded = [...loaded, ...page]
      hasMore = data.length > 20
      setRows(loaded)
      setMore(hasMore)
      setError("")
      schedulePoll()
    }
    function schedulePoll() {
      clearTimeout(timer)
      const pending = loaded.filter(row => !terminal.has(row.status)).map(row => row.id)
      if (active && pending.length) timer = setTimeout(() => void updateItems(pending), 5500)
    }
    async function updateItems(ids: string[]) {
      try {
        const updates = new Map<string, Work>()
        for (let i = 0; i < ids.length; i += 20) {
          const response = await listVideoWorksAction({ ...args, taskIds: ids.slice(i, i + 20) })
          if (!active) return
          if (!response.ok) throw new Error(response.error)
          for (const row of response.data) updates.set(row.id, row)
        }
        const requested = new Set(ids)
        loaded = loaded.flatMap(row => !requested.has(row.id) ? [row] : updates.get(row.id) ?? [])
        setRows(loaded)
        setError("")
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "刷新作品失败")
      } finally { if (active) schedulePoll() }
    }
    async function fetchPage() {
      if (!active || fetching || !hasMore) return
      fetching = true
      setLoading(true)
      try {
        const result = await listVideoWorksAction({ ...args, before: cursor })
        if (!active) return
        if (!result.ok) throw new Error(result.error)
        appendPage(result.data)
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "读取作品失败")
      } finally {
        fetching = false
        if (active) setLoading(false)
      }
    }
    nextPage.current = () => void fetchPage()
    refreshItem.current = id => void updateItems([id])
    if (filter !== emptyFilters || query || refresh || revision) firstPage.current = undefined
    if (firstPage.current) {
      appendPage(firstPage.current)
      setLoading(false)
    } else void fetchPage()
    return () => { active = false; clearTimeout(timer) }
  }, [filter, scenario, query, batchId, refresh, revision])
  useEffect(() => {
    const target = sentinel.current
    if (!target || !more || loading || error) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { observer.disconnect(); nextPage.current() }
    }, { rootMargin: "180px" })
    observer.observe(target)
    return () => observer.disconnect()
  }, [loading, more, error, rows.length])
  function apply(next: Filter) {
    setFilter(next); setOpen(false)
  }
  function select(key: keyof Filter, title: string, options: [string, string][]) {
    return <label className="grid gap-1.5 text-xs font-medium">{title}<select className={fieldClass} value={criteria[key]}
      onChange={event => setCriteria({ ...criteria, [key]: event.target.value })}>
      <option value="">全部{title}</option>{options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select></label>
  }
  return <section className="min-w-0 space-y-5" aria-label={scenario ? "本工具生成历史" : "我的视频作品"}>
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex h-9 min-w-32 max-w-sm flex-1 items-center gap-2 rounded-full border bg-background px-3 text-muted-foreground">
        <Search className="size-4 shrink-0" /><input value={search} maxLength={200} onChange={e => setSearch(e.target.value)}
          aria-label="搜索视频" placeholder="搜索提示词、商品或模型" className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none" /></label>
      <Popover open={open} onOpenChange={value => { if (value) setCriteria(filter); setOpen(value) }}>
        <PopoverTrigger className="inline-flex h-9 items-center gap-2 rounded-full border px-3 text-sm hover:bg-muted">
          <ListFilter className="size-4" />筛选{count > 0 && <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground">{count}</span>}
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 space-y-2 p-4">
          {!scenario && select("scenario", "来源", Object.entries(scenarios).filter(([id]) => id !== "works"))}
          {select("status", "状态", Object.entries(statusNames))}
          {select("modelId", "模型", models.map(m => [m.id, m.displayName]))}
          {(["from", "to"] as const).map((key, i) => <label key={key} className="grid gap-1 text-xs">{i ? "截至日期" : "起始日期"}
            <input type="date" className={fieldClass} value={criteria[key]} onChange={e => setCriteria({ ...criteria, [key]: e.target.value })} /></label>)}
          <div className="flex justify-between"><Button size="sm" variant="ghost" onClick={() => apply(emptyFilters)}>重置</Button>
            <Button size="sm" disabled={!!(criteria.from && criteria.to && criteria.from > criteria.to)} onClick={() => apply(criteria)}>应用筛选</Button></div>
        </PopoverContent>
      </Popover>
      <Button size="icon-sm" variant="ghost" title="刷新" aria-label="刷新作品" onClick={() => setRevision(n => n + 1)}><RotateCw className="size-4" /></Button>
      {batchId && <Link className="text-xs text-primary underline" href="/video/works">退出批次筛选</Link>}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div ref={masonryRef} className="flex items-start gap-2 sm:gap-3">
      {columnLists.map((column, i) => <div key={i} className="flex min-w-0 flex-1 flex-col gap-3">
        {column.map(row => <VideoResultCard key={row.id} row={row} clips={clips} onEdit={onEdit} onRetry={onRetry} onRefresh={() => refreshItem.current(row.id)} />)}
      </div>)}
    </div>
    {!rows.length && !error && <div role="status" className="grid min-h-56 place-content-center justify-items-center gap-3 text-sm text-muted-foreground">
      <Film className="size-7" />{loading ? "正在读取作品…" : query || count ? "没有符合筛选条件的作品" : "还没有视频作品"}</div>}
    {more && <div ref={sentinel} className="py-3 text-center"><Button variant="ghost" size="sm" disabled={loading} onClick={() => nextPage.current()}>
      {loading ? "正在加载…" : "加载更多作品"}</Button></div>}
  </section>
}
