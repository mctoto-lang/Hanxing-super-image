"use client"

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { listVideoWorksAction } from "@/server/actions/video"
import { formatDayLabel } from "@/lib/datetime"
import { VideoResultCard, terminal, type Work } from "./result-card"

export function VideoConversation({ id, initial, composer, refresh, reveal, onEdit, onRetry }: {
  id: string; initial: Work[]; composer: ReactNode; refresh: number; reveal: number
  onEdit: (r: Work) => void; onRetry: (r: Work) => void
}) {
  const [rows, setRows] = useState(initial.slice(0, 20))
  const [more, setMore] = useState(initial.length > 20)
  const [pages, setPages] = useState(1)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const scroll = useRef<HTMLDivElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const preserve = useRef<{ id: string; offset: number } | null>(null)
  const bottom = useRef(true)
  const newest = rows[0]?.id
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const items: Work[] = []
        let hasMore = false
        for (let i = 0; i < pages; i++) {
          const last = items.at(-1)
          const response = await listVideoWorksAction({ conversationId: id,
            before: last ? { createdAt: last.createdAt, id: last.id } : undefined })
          if (!live) return
          if (!response.ok) throw new Error(response.error)
          items.push(...response.data.slice(0, 20))
          hasMore = response.data.length > 20
          if (!hasMore) break
        }
        setRows(items)
        setMore(hasMore)
        setError("")
        if (items.some((row) => !terminal.has(row.status))) timer = setTimeout(load, 5500)
      } catch (e) {
        if (!live) return
        setError(e instanceof Error ? e.message : "读取会话失败")
        timer = setTimeout(load, 6000)
      } finally { if (live) setBusy(false) }
    }
    setBusy(true)
    void load()
    return () => { live = false; clearTimeout(timer) }
  }, [id, pages, revision, refresh])
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    if (bottom.current) el.scrollTop = el.scrollHeight
  }, [newest])
  useLayoutEffect(() => {
    const anchor = preserve.current
    if (busy || !anchor || !scroll.current) return
    const node = document.getElementById(anchor.id)
    if (node) scroll.current.scrollTop += node.getBoundingClientRect().top - anchor.offset
    preserve.current = null
  }, [rows, busy])
  useEffect(() => {
    if (!reveal) return
    bottom.current = true
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
    dock.current?.querySelector("textarea")?.focus({ preventScroll: true })
  }, [reveal])
  const ordered = [...rows].reverse()
  const clips = ordered.flatMap((r) => r.resultUrl ? [{ url: r.resultUrl, title: r.prompt }] : [])
  const width = "mx-auto w-full max-w-[62.5rem]"
  return <div className="flex min-h-0 flex-1 flex-col">
    <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-3 sm:px-6" onScroll={(e) => {
      const el = e.currentTarget
      bottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72
    }}>
      <div className={width + " space-y-7 py-6"}>
        {more && <Button size="sm" variant="outline" disabled={busy} onClick={() => {
          const top = document.getElementById("video-" + ordered[0]?.id)
          if (top) preserve.current = { id: top.id, offset: top.getBoundingClientRect().top }
          setPages((n) => n + 1)
        }}>加载更早的视频</Button>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {ordered.map((row, index) => {
          const label = formatDayLabel(new Date(row.createdAt))
          const first = !index || label !== formatDayLabel(new Date(ordered[index - 1]!.createdAt))
          return <div key={row.id} id={"video-" + row.id}>
            {first && <h2 className="mb-5 text-xl font-semibold tracking-tight">{label}</h2>}
            <VideoResultCard timeline row={row} clips={clips} onEdit={onEdit} onRetry={onRetry} onRefresh={() => setRevision((n) => n + 1)} />
          </div>
        })}
      </div>
    </div>
    <div className="max-h-[52dvh] shrink-0 overflow-y-auto px-3 pb-3 pt-2 sm:px-6 sm:pb-5">
      <div ref={dock} className={width}>{composer}</div>
    </div>
  </div>
}
