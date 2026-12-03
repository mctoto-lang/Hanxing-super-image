"use client"

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ArrowUp, AtSign, CircleAlert } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { BeamWrapper } from "@/components/create/beam-wrapper"
import { ResultPrompt } from "@/components/create/result-prompt"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { generationComposerWidths } from "@/components/create/generation-composer"
import { deleteVideoConversationBatchAction, listVideoConversationGroupsAction } from "@/server/actions/video"
import { formatDateTime, formatDayLabel } from "@/lib/datetime"
import { VideoResultCard, type Work } from "./result-card"
import { summarizeVideoBatch, terminal, workClips } from "./work-details"

export type ConversationPage = Extract<Awaited<ReturnType<typeof listVideoConversationGroupsAction>>, { ok: true }>["data"]

function BatchHeading({ row, createdAt, summary }: { row: Work; createdAt: Date; summary: ReturnType<typeof summarizeVideoBatch> }) {
  const [open, setOpen] = useState(false)
  const detailsId = useId()
  const divider = <span aria-hidden className="h-3 w-px shrink-0 bg-current opacity-25" />
  return <div className="min-w-0">
    <ResultPrompt prompt={row.prompt} />
    <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
      <span className="truncate">{row.modelName}</span>{divider}<span>{row.aspectRatio}</span>{divider}
      <TooltipProvider><Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger type="button" aria-describedby={open ? detailsId : undefined} onClick={() => setOpen(true)}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-sm hover:text-foreground focus-visible:outline-ring">
          <CircleAlert className="size-3" />详细信息
        </TooltipTrigger>
        <TooltipContent id={detailsId} role="tooltip" className="max-w-none flex-nowrap whitespace-nowrap text-xs">
          <span>生成时间 <time dateTime={new Date(createdAt).toISOString()}>{formatDateTime(createdAt).slice(11, 16)}</time></span>{divider}
          <span>生成耗时 {summary.ended ? (summary.seconds == null ? "—" : summary.seconds + " 秒") : "待完成"}</span>{divider}
          <span>消耗积分 {summary.credits ?? "待结算"}</span>
        </TooltipContent>
      </Tooltip></TooltipProvider>
    </div>
  </div>
}

export function VideoConversation({ id, initial, composer, refresh, reveal, onEdit, onRetry }: {
  id: string; initial: ConversationPage; composer: ReactNode; refresh: number; reveal: number
  onEdit: (r: Work) => void; onRetry: (r: Work) => void
}) {
  const [groups, setGroups] = useState(initial.groups)
  const [more, setMore] = useState(initial.more)
  const [pages, setPages] = useState(1)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [removeId, setRemoveId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const [dockHeight, setDockHeight] = useState(160)
  const scroll = useRef<HTMLDivElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const preserve = useRef<{ id: string; offset: number } | null>(null)
  const bottom = useRef(true)
  const newest = groups[0]?.id
  const firstPage = useRef(initial)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const items: ConversationPage["groups"] = []
        let hasMore = false
        for (let i = 0; i < pages; i++) {
          const last = items.at(-1)
          const result = await listVideoConversationGroupsAction(id, last && { id: last.id, createdAt: last.createdAt })
          if (!live) return
          if (!result.ok) throw new Error(result.error)
          items.push(...result.data.groups)
          hasMore = result.data.more
          if (!hasMore) break
        }
        setGroups(items)
        setMore(hasMore)
        setError("")
        if (items.some(group => group.rows.some(row => !terminal.has(row.status)))) timer = setTimeout(load, 5500)
      } catch (e) {
        if (!live) return
        setError(e instanceof Error ? e.message : "读取会话失败")
        timer = setTimeout(load, 6000)
      } finally { if (live) setBusy(false) }
    }
    if (pages === 1 && !refresh && !revision) {
      if (firstPage.current.groups.some(group => group.rows.some(row => !terminal.has(row.status)))) {
        timer = setTimeout(load, 5500)
      }
    } else {
      setBusy(true)
      void load()
    }
    return () => { live = false; clearTimeout(timer) }
  }, [id, pages, refresh, revision])

  useLayoutEffect(() => {
    if (bottom.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [newest, dockHeight])
  useLayoutEffect(() => {
    const anchor = preserve.current
    if (busy || !anchor || !scroll.current) return
    const node = document.getElementById(anchor.id)
    if (node) scroll.current.scrollTop += node.getBoundingClientRect().top - anchor.offset
    preserve.current = null
  }, [groups, busy])
  useEffect(() => {
    const el = dock.current
    if (!el) return
    const observer = new ResizeObserver(() => { if (el.offsetHeight) setDockHeight(el.offsetHeight) })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const goToComposer = useCallback(() => {
    const el = scroll.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: "instant" })
    bottom.current = true
    setExpanded(true)
    requestAnimationFrame(() => dock.current?.querySelector("textarea")?.focus({ preventScroll: true }))
  }, [])
  useEffect(() => { if (reveal) goToComposer() }, [reveal, goToComposer])

  const ordered = [...groups].reverse()
  const clips = workClips(ordered.flatMap(group => group.rows))
  return <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
    <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-4" style={{ paddingBottom: dockHeight + 40 }}
      onScroll={e => {
        const el = e.currentTarget
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight
        bottom.current = distance < 5
        setExpanded(distance < dockHeight + 48)
      }}>
      <div className={"mx-auto w-full space-y-6 py-5 " + generationComposerWidths.existingConversation}>
        {more && <Button size="sm" variant="outline" disabled={busy} onClick={() => {
          const first = document.getElementById("video-group-" + ordered[0]?.id)
          if (first) preserve.current = { id: first.id, offset: first.getBoundingClientRect().top }
          setPages(n => n + 1)
        }}>加载更早的视频</Button>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {ordered.map((group, index) => {
          const row = group.rows[0]!
          const summary = summarizeVideoBatch(group.rows)
          const label = formatDayLabel(new Date(group.createdAt))
          const first = !index || label !== formatDayLabel(new Date(ordered[index - 1]!.createdAt))
          const [w, h] = row.aspectRatio.split(":").map(Number)
          return <section key={group.id} id={"video-group-" + group.id} data-video-group={group.id} className="@container space-y-2.5">
            {first && <h2 className="pb-2 text-lg font-semibold">{label}</h2>}
            <BatchHeading row={row} createdAt={group.createdAt} summary={summary} />
            <div className={"grid items-start gap-3 " + (group.rows.length > 1 ? "@min-[25rem]:grid-cols-2 " : "") +
              (group.rows.length === 3 ? "@min-[40rem]:grid-cols-3" : group.rows.length >= 4 ? "@min-[48rem]:grid-cols-4" : "")}
              style={group.rows.length === 1 ? { maxWidth: "min(32rem, max(14rem, " + (42 * (w || 1) / (h || 1)) + "dvh))" } : undefined}>
              {group.rows.map(item => <VideoResultCard key={item.id} row={item} clips={clips}
                batchRemoval={{ enabled: summary.ended && !deleting, request: () => setRemoveId(group.id) }}
                onEdit={onEdit} onRetry={onRetry} onRefresh={() => setRevision(n => n + 1)} />)}
            </div>
          </section>
        })}
      </div>
    </div>
    <ConfirmDialog open={!!removeId} onOpenChange={open => { if (!open && !deleting) setRemoveId(null) }}
      title="删除该批次结果？" description="该批次会从对话和「我的作品」中移除，包括已收藏的视频。"
      destructive confirmText="删除该批次结果" pending={deleting} onConfirm={async () => {
        if (!removeId || deleting) return
        setDeleting(true)
        try {
          const result = await deleteVideoConversationBatchAction(id, removeId)
          if (!result.ok) throw new Error(result.error)
          setGroups(items => items.filter(group => group.id !== removeId))
          setRemoveId(null)
          toast.success("已删除该批次结果")
        } catch (e) { toast.error(e instanceof Error ? e.message : "删除失败") }
        finally { setDeleting(false); setRevision(n => n + 1) }
      }} />
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-30 p-4">
      <div ref={dock} hidden={!expanded} className={"pointer-events-auto mx-auto max-h-[55dvh] w-full overflow-y-auto rounded-[22px] " + generationComposerWidths.existingConversation}>{composer}</div>
      {!expanded && <div className="pointer-events-auto mx-auto max-w-md">
        <BeamWrapper active colorVariant="colorful" size="md" borderRadius={22}>
          <button type="button" onClick={goToComposer} aria-label="回到底部并展开视频创作框" className="flex h-11 w-full items-center gap-3 rounded-full border bg-card/95 px-4 text-sm text-muted-foreground shadow-sm backdrop-blur hover:bg-accent">
            <AtSign size={16} /><span className="flex-1 text-left">继续输入提示词，@ 可上传参考素材</span><ArrowUp size={16} />
          </button>
        </BeamWrapper>
      </div>}
    </div>
  </div>
}
