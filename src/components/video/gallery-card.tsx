"use client"

import { TooltipHint } from "@/components/ui/tooltip"
import { Check, Download, Heart } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { useHydrated } from "@/hooks/use-hydrated"
import { cn } from "@/lib/utils"
import { scenarios } from "./common"
import { VideoPlayer } from "./player"
import { WorkOperations, type WorkActions } from "./result-card"
import { downloadVideoUrl, type VideoClip, type Work } from "./work-details"

export function VideoGalleryCard({ row, clips, selecting, selected, onSelect, saving, onFavorite, ...actions }: WorkActions & {
  row: Work; clips: VideoClip[]; selecting: boolean; selected: boolean; saving: boolean
  onSelect: () => void; onFavorite: () => void
}) {
  const ready = useHydrated()
  if (!row.resultUrl) return null
  return <article data-video-task={row.id} className={cn("group relative overflow-hidden rounded-lg border bg-card", selected && "ring-2 ring-primary")}>
    <VideoPlayer thumbnail showPlayIcon={false} clip={{ url: row.resultUrl, title: row.prompt, work: row }} clips={clips} ratio={row.aspectRatio.replace(":", " / ")}
      onSelect={selecting ? onSelect : undefined} selected={selected} />
    {selecting && <span className={cn("pointer-events-none absolute left-2 top-2 z-10 grid size-5 place-items-center rounded-full border border-white/80 bg-black/40 text-white", selected && "border-primary bg-primary")}>{selected && <Check size={13} />}</span>}
    <div className="pointer-events-none absolute inset-0 flex flex-col justify-between bg-gradient-to-t from-black/80 via-transparent to-black/35 p-2 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
      <div className="flex justify-end gap-1">
        <TooltipHint text={row.favoritedAt ? "取消收藏" : "收藏"} disabledTarget={!ready || saving}>
          <Button size="icon" variant="secondary" className="pointer-events-auto size-7" disabled={!ready || saving}
            aria-label={row.favoritedAt ? "取消收藏" : "收藏"} aria-pressed={!!row.favoritedAt} onClick={onFavorite}>
            <Heart size={14} className={cn(row.favoritedAt && "fill-rose-500 text-rose-500")} /></Button>
        </TooltipHint>
        <TooltipHint text="下载视频">
          <Button size="icon" variant="secondary" className="pointer-events-auto size-7" nativeButton={false}
            render={<a href={downloadVideoUrl(row.resultUrl)} download />} aria-label="下载视频"><Download size={14} /></Button>
        </TooltipHint>
      </div>
      <div className="flex items-end justify-between gap-1.5">
        <div className="min-w-0 space-y-1 text-white"><p className="line-clamp-2 text-xs">{row.prompt}</p>
          <div className="flex items-center gap-1"><Badge variant="secondary" className="text-[10px]">{scenarios[row.scenario]}</Badge>
            <span className="truncate text-[10px] text-white/75">{row.modelName}</span></div>
        </div>
        {!selecting && <div className="pointer-events-auto"><WorkOperations row={row} overlay {...actions} /></div>}
      </div>
    </div>
  </article>
}

export async function downloadSelectedVideo(row: Work) {
  if (!row.resultUrl) throw new Error("视频文件不存在")
  const res = await fetch(downloadVideoUrl(row.resultUrl))
  if (!res.ok || res.headers.get("content-type")?.includes("text/html")) throw new Error("视频下载失败")
  const blob = await res.blob()
  if (!blob.size) throw new Error("视频文件为空")
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = "视频-" + row.id + ".mp4"
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
