"use client"

import { TooltipHint } from "@/components/ui/tooltip"
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { Maximize2, Play } from "lucide-react"
import { useHydrated } from "@/hooks/use-hydrated"
import { MediaViewerDialog } from "@/components/ui/media-viewer-dialog"

import { VideoPreview } from "./video-preview"
import type { VideoClip } from "./work-details"

export type { VideoClip } from "./work-details"
type OpenViewer = (clips: VideoClip[], index: number, origin: HTMLButtonElement, player?: HTMLVideoElement | null) => void
const ViewerContext = createContext<OpenViewer | null>(null)

function pauseOthers(active?: HTMLMediaElement) {
  for (const media of document.querySelectorAll<HTMLMediaElement>("[data-studio-media]")) {
    if (media !== active && !media.paused) media.pause()
  }
}

export function VideoPlaybackProvider({ children }: { children: ReactNode }) {
  const ready = useHydrated()
  const [view, setView] = useState<{
    clips: VideoClip[]; index: number; time: number; play: boolean; muted: boolean; volume: number; origin: HTMLButtonElement
  } | null>(null)
  const large = useRef<HTMLVideoElement>(null)
  const clip = view?.clips[view.index]
  function savePosition() {
    const player = large.current
    if (!player || !clip) return
    player.pause()
    if (player.readyState < 1) return
    for (const inline of document.querySelectorAll<HTMLVideoElement>("video[data-inline-video]")) {
      if (inline.getAttribute("src") === clip.url && inline.readyState >= 1) {
        inline.currentTime = player.currentTime
        inline.muted = player.muted
        inline.volume = player.volume
      }
    }
  }
  const open: OpenViewer = (clips, index, origin, player) => {
    if (!clips[index]) return
    const play = !player || !player.paused || player.currentTime === 0
    pauseOthers()
    setView({ clips, index, origin, time: player?.currentTime || 0, play,
      muted: player?.muted ?? false, volume: player?.volume ?? 1 })
  }
  function close() {
    savePosition()
    setView(null)
    const origin = view?.origin
    if (origin) requestAnimationFrame(() => { if (origin.isConnected) origin.focus({ preventScroll: true }) })
  }
  return <ViewerContext.Provider value={ready ? open : null}>
    {children}
    {view && clip && <MediaViewerDialog open kind="video" title="视频预览" description={clip.title}
      count={view.clips.length} index={view.index} finalFocus={view.origin}
      onOpenChange={(next) => { if (!next) close() }}
      onIndexChange={(index) => {
        const muted = large.current?.muted ?? view.muted
        const volume = large.current?.volume ?? view.volume
        savePosition()
        setView({ ...view, index, time: 0, play: true, muted, volume })
      }}>
      <VideoPreview key={clip.url} clip={clip} player={large} start={view} onPlay={pauseOthers} onClose={close} />
    </MediaViewerDialog>}
  </ViewerContext.Provider>
}

export function VideoPlayer({ clip, clips = [clip], thumbnail = false, showPlayIcon = true, ratio, poster, onSelect, selected }: {
  clip: VideoClip; clips?: VideoClip[]; thumbnail?: boolean; showPlayIcon?: boolean; ratio?: string; poster?: string; onSelect?: () => void; selected?: boolean
}) {
  const open = useContext(ViewerContext)
  const inline = useRef<HTMLVideoElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const element = inline.current
    if (!element || !thumbnail) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { setVisible(true); observer.disconnect() }
    }, { rootMargin: "200px" })
    observer.observe(element)
    return () => observer.disconnect()
  }, [thumbnail])
  const enlarge = (origin: HTMLButtonElement) =>
    open?.(clips, Math.max(0, clips.findIndex((item) => item.url === clip.url)), origin, thumbnail ? undefined : inline.current)
  return <div style={ratio ? { aspectRatio: ratio } : undefined}
    className={thumbnail ? "group relative w-full overflow-hidden bg-neutral-900 " + (ratio ? "" : "h-full") : "group relative aspect-video w-full overflow-hidden rounded-xl bg-neutral-950"}>
    <video ref={inline} src={!thumbnail || (visible && !poster) ? clip.url : undefined} poster={poster} aria-label={clip.title} data-inline-video data-studio-media
      onLoadedMetadata={event => {
        const video = event.currentTarget
        if (thumbnail && !poster && video.currentTime === 0 && video.duration > 0) video.currentTime = Math.min(0.08, video.duration / 2)
      }}
      onPlay={(e) => pauseOthers(e.currentTarget)} preload={poster ? "none" : "metadata"} controls={!thumbnail} playsInline
      className={"block size-full " + (poster ? "object-cover" : "object-contain")} />
    <TooltipHint text={onSelect ? "选择视频" : open ? "放大查看视频" : undefined}>
      <button type="button" disabled={!open && !onSelect} aria-label={(onSelect ? "选择视频：" : "放大查看视频：") + clip.title} aria-pressed={onSelect ? selected : undefined}
        className={thumbnail ? "absolute inset-0 grid place-items-center text-white" :
          "absolute inset-x-0 top-0 bottom-14 cursor-zoom-in rounded-t-xl text-white focus-visible:outline-2 focus-visible:outline-primary"}
        onClick={(e) => { if (onSelect) onSelect(); else enlarge(e.currentTarget) }}>
        {onSelect || (thumbnail && !showPlayIcon) ? null : thumbnail ? <span className="grid size-8 place-items-center rounded-full bg-black/45 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"><Play className="size-4 fill-white" /></span> :
          <span className="absolute right-3 top-3 rounded-full bg-black/65 p-2 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
            <Maximize2 className="size-4" />
          </span>}
      </button>
    </TooltipHint>
  </div>
}
