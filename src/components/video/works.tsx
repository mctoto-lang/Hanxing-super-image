"use client"

import { TooltipHint } from "@/components/ui/tooltip"
import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { CheckSquare, Download, Film, ListFilter, RotateCw, Search } from "lucide-react"
import { format, parseISO } from "date-fns"
import { toast } from "sonner"
import type { DateRange } from "react-day-picker"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue, SelectField } from "@/components/ui/select"
import { HistoryDateRangePicker } from "@/components/product-v2/history-date-range-picker"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useMasonryColumns } from "@/hooks/use-masonry-columns"
import { listVideoWorksAction, setVideoFavoriteAction } from "@/server/actions/video"
import { VideoResultCard, terminal, type Work } from "./result-card"
import { scenarios, statusNames, type StudioModel } from "./common"
import { workClips } from "./work-details"
import { downloadSelectedVideo, VideoGalleryCard } from "./gallery-card"

const emptyFilters = { scenario: "", status: "", modelId: "", from: "", to: "" }
type Filter = typeof emptyFilters
type Props = {
  models: Pick<StudioModel, "id" | "displayName">[]
  batchId?: string
  scenario?: "commerce" | "replicate"
  initial?: Work[]
  refresh: number
  onEdit: (row: Work) => void
  onRetry?: (row: Work) => void
}

export function VideoWorks({ models, batchId, scenario, initial, refresh, onEdit, onRetry }: Props) {
  const gallery = !batchId && !scenario
  const [filter, setFilter] = useState<Filter>(emptyFilters)
  const [search, setSearch] = useState("")
  const [query, setQuery] = useState("")
  const [revision, setRevision] = useState(0)
  const [rows, setRows] = useState<Work[]>(initial?.slice(0, 20) ?? [])
  const [more, setMore] = useState((initial?.length ?? 0) > 20)
  const [loading, setLoading] = useState(!initial)
  const [error, setError] = useState("")
  const [open, setOpen] = useState(false)
  const [onlyFavorites, setOnlyFavorites] = useState(false)
  const [dateRange, setDateRange] = useState<DateRange>()
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [downloading, setDownloading] = useState(false)
  const [savingFavorites, setSavingFavorites] = useState<Set<string>>(new Set())
  const sentinel = useRef<HTMLDivElement>(null)
  const firstPage = useRef(initial)
  const nextPage = useRef<() => void>(() => {})
  const refreshItem = useRef<(id: string) => Promise<void>>(async () => {})
  const { masonryRef, columnLists } = useMasonryColumns(rows, true)
  const [criteria, setCriteria] = useState<Filter>(emptyFilters)
  const count = Object.values(filter).filter(Boolean).length + Number(onlyFavorites)
  const clips = workClips(rows)
  const selectedRows = rows.filter(row => selected.has(row.id))

  async function favorite(row: Work) {
    if (savingFavorites.has(row.id)) return
    setSavingFavorites(prev => new Set(prev).add(row.id))
    try {
      const result = await setVideoFavoriteAction(row.id, !row.favoritedAt)
      if (!result.ok) throw new Error(result.error)
      await refreshItem.current(row.id)
    } catch (e) { toast.error(e instanceof Error ? e.message : "收藏操作失败") }
    finally { setSavingFavorites(prev => { const next = new Set(prev); next.delete(row.id); return next }) }
  }
  function toggleSelection(id: string) {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  async function downloadSelection() {
    if (downloading || !selectedRows.length) return
    setDownloading(true)
    const failed = new Set<string>()
    const notice = toast.loading("正在下载 " + selectedRows.length + " 个视频…")
    try {
      for (const row of selectedRows) {
        try { await downloadSelectedVideo(row) } catch { failed.add(row.id) }
      }
      if (failed.size) {
        setSelected(failed)
        toast.error("已下载 " + (selectedRows.length - failed.size) + "/" + selectedRows.length + " 个视频，失败项已选中，可重试", { id: notice })
      } else toast.success("已下载 " + selectedRows.length + " 个视频", { id: notice })
    } finally { setDownloading(false) }
  }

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
      ...(scenario ? { scenario } : {}), query, batchId, completedOnly: gallery, favoritesOnly: onlyFavorites }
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
    refreshItem.current = id => updateItems([id])
    if (filter !== emptyFilters || onlyFavorites || query || refresh || revision) firstPage.current = undefined
    if (firstPage.current) {
      appendPage(firstPage.current)
      setLoading(false)
    } else { setRows([]); void fetchPage() }
    return () => { active = false; clearTimeout(timer) }
  }, [filter, scenario, query, batchId, refresh, revision, gallery, onlyFavorites])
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
    setSelected(new Set())
    setFilter(next); setOpen(false)
  }
  function select(key: keyof Filter, title: string, options: [string, string][]) {
    return <label className="grid gap-1.5 text-xs font-medium">{title}
      <SelectField label={title} className="w-full" value={criteria[key]}
        items={[{ value: "", label: "全部" + title }, ...options.map(([value, label]) => ({ value, label }))]}
        onValueChange={value => setCriteria({ ...criteria, [key]: value })} />
    </label>
  }
  return <section className={gallery ? "min-w-0 space-y-4" : "min-w-0 space-y-5"} aria-label={scenario ? "本工具生成历史" : "我的视频作品"}>
    {gallery ? <div className="flex flex-wrap items-center gap-2">
      <Select value={onlyFavorites ? "favorites" : filter.scenario || "all"} onValueChange={value => {
        setOnlyFavorites(value === "favorites")
        apply({ ...filter, scenario: value && value !== "favorites" && value !== "all" ? value : "" })
      }}>
        <SelectTrigger size="sm" className="w-[124px]" aria-label="筛选视频分类"><SelectValue>{onlyFavorites ? "仅收藏" : scenarios[filter.scenario as keyof typeof scenarios] ?? "全部"}</SelectValue></SelectTrigger>
        <SelectContent><SelectItem value="all">全部</SelectItem>
          {Object.entries(scenarios).filter(([key]) => key !== "works").map(([key, name]) => <SelectItem key={key} value={key}>{name}</SelectItem>)}
          <SelectSeparator /><SelectItem value="favorites">仅收藏</SelectItem>
        </SelectContent>
      </Select>
      <div className="relative w-[220px] max-w-full"><Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input aria-label="搜索视频" placeholder="搜索提示词或模型名称" className="h-7 pl-8 text-xs" value={search} maxLength={200} onChange={e => { setSelected(new Set()); setSearch(e.target.value) }} /></div>
      <HistoryDateRangePicker clearable value={dateRange} size="sm" onChange={range => {
        setDateRange(range)
        apply({ ...filter, from: range?.from ? format(range.from, "yyyy-MM-dd") : "", to: range?.to ? format(range.to, "yyyy-MM-dd") : "" })
      }} />
      {models.length > 1 && <Select value={filter.modelId || "all"} onValueChange={value => apply({ ...filter, modelId: value === "all" ? "" : value ?? "" })}>
        <SelectTrigger size="sm" aria-label="筛选视频模型"><SelectValue>{models.find(m => m.id === filter.modelId)?.displayName ?? "全部模型"}</SelectValue></SelectTrigger>
        <SelectContent><SelectItem value="all">全部模型</SelectItem>{models.map(m => <SelectItem key={m.id} value={m.id}>{m.displayName}</SelectItem>)}</SelectContent>
      </Select>}
      <Button variant={selecting ? "default" : "outline"} size="sm" className="h-7 text-xs" disabled={downloading} onClick={() => { setSelecting(!selecting); setSelected(new Set()) }}>
        <CheckSquare size={14} />{selecting ? "取消选择" : "批量选择"}
      </Button>
      <span className="ml-auto text-xs text-muted-foreground">{more ? "已加载 " : "共 "}{rows.length} 个</span>
      <TooltipHint text="刷新作品">
        <Button size="icon-sm" variant="ghost" aria-label="刷新作品" onClick={() => setRevision(n => n + 1)}><RotateCw size={14} /></Button>
      </TooltipHint>
    </div> : <div className="flex flex-wrap items-center gap-2">
      <label className="relative min-w-32 max-w-sm flex-1">
        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input value={search} maxLength={200} onChange={e => setSearch(e.target.value)}
          aria-label="搜索视频" placeholder="搜索提示词、商品或模型" className="h-9 rounded-full pl-9" /></label>
      <Popover open={open} onOpenChange={value => { if (value) setCriteria(filter); setOpen(value) }}>
        <PopoverTrigger className="inline-flex h-9 items-center gap-2 rounded-full border px-3 text-sm hover:bg-muted">
          <ListFilter className="size-4" />筛选{count > 0 && <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground">{count}</span>}
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 space-y-2 p-4">
          {!scenario && select("scenario", "来源", Object.entries(scenarios).filter(([id]) => id !== "works"))}
          {select("status", "状态", Object.entries(statusNames))}
          {select("modelId", "模型", models.map(m => [m.id, m.displayName]))}
          <HistoryDateRangePicker clearable allowOpenEnded resetOnSelect className="w-full justify-start"
            value={criteria.from || criteria.to ? { from: criteria.from ? parseISO(criteria.from) : undefined, to: criteria.to ? parseISO(criteria.to) : undefined } : undefined}
            onChange={range => setCriteria({ ...criteria, from: range?.from ? format(range.from, "yyyy-MM-dd") : "", to: range?.to ? format(range.to, "yyyy-MM-dd") : "" })} />
          <div className="flex justify-between"><Button size="sm" variant="ghost" onClick={() => apply(emptyFilters)}>重置</Button>
            <Button size="sm" disabled={!!(criteria.from && criteria.to && criteria.from > criteria.to)} onClick={() => apply(criteria)}>应用筛选</Button></div>
        </PopoverContent>
      </Popover>
      <TooltipHint text="刷新">
        <Button size="icon-sm" variant="ghost" aria-label="刷新作品" onClick={() => setRevision(n => n + 1)}><RotateCw className="size-4" /></Button>
      </TooltipHint>
      {batchId && <Link className="text-xs text-primary underline" href="/video/works">退出批次筛选</Link>}
    </div>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div ref={masonryRef} className="flex items-start gap-2 sm:gap-3">
      {columnLists.map((column, i) => <div key={i} className="flex min-w-0 flex-1 flex-col gap-3">
        {column.map(row => gallery ? <VideoGalleryCard key={row.id} row={row} clips={clips} selecting={selecting} selected={selected.has(row.id)}
          onSelect={() => { if (!downloading) toggleSelection(row.id) }} saving={savingFavorites.has(row.id)} onFavorite={() => void favorite(row)}
          onEdit={onEdit} onRetry={onRetry} onRefresh={() => refreshItem.current(row.id)} /> :
          <VideoResultCard key={row.id} row={row} clips={clips} onEdit={onEdit} onRetry={onRetry} onRefresh={() => refreshItem.current(row.id)} />)}
      </div>)}
    </div>
    {!rows.length && !error && <div role="status" className="grid min-h-56 place-content-center justify-items-center gap-3 text-sm text-muted-foreground">
      <Film className="size-7" />{loading ? "正在读取作品…" : query || count ? "没有符合筛选条件的作品" : "还没有视频作品"}</div>}
    {more && <div ref={sentinel} className="py-3 text-center"><Button variant="ghost" size="sm" disabled={loading} onClick={() => nextPage.current()}>
      {loading ? "正在加载…" : "加载更多作品"}</Button></div>}
    {gallery && selecting && <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-3">
      <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-full border bg-background/95 px-3 py-1.5 text-xs shadow-lg backdrop-blur">
        <span>已选 {selectedRows.length} 个</span>
        <Button size="sm" variant="ghost" disabled={downloading || !rows.length} onClick={() => setSelected(selectedRows.length === rows.length ? new Set() : new Set(rows.map(row => row.id)))}>
          {rows.length > 0 && selectedRows.length === rows.length ? "取消全选" : "全选已加载"}</Button>
        <Button size="sm" disabled={!selectedRows.length || downloading} onClick={() => void downloadSelection()}><Download size={14} />{downloading ? "下载中…" : "下载所选"}</Button>
        <Button size="sm" variant="ghost" disabled={downloading} onClick={() => { setSelecting(false); setSelected(new Set()) }}>完成</Button>
      </div>
    </div>}
  </section>
}
