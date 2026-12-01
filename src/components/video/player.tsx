"use client"

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { Maximize2, Play } from "lucide-react"
import { useHydrated } from "@/hooks/use-hydrated"
import { MediaViewerDialog } from "@/components/ui/media-viewer-dialog"

export type VideoClip = { url: string; title: string }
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
  const [aspect, setAspect] = useState(16 / 9)
  const [playbackError, setPlaybackError] = useState(false)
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
    setPlaybackError(false)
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
        setPlaybackError(false)
        setView({ ...view, index, time: 0, play: true, muted, volume })
      }}>
      <div className="absolute inset-0 flex items-center justify-center p-2 sm:px-16"
        onClick={(e) => { if (e.target === e.currentTarget) close() }}>
        <video key={clip.url} ref={large} data-studio-media src={clip.url} aria-label={clip.title}
          controls playsInline preload="auto" className="max-h-[calc(100dvh-6rem)] max-w-full rounded-md bg-black object-contain"
          style={{ width: "min(100%, calc((100dvh - 6rem) * " + aspect + "))", aspectRatio: aspect }}
          onError={() => setPlaybackError(true)}
          onPlay={(e) => pauseOthers(e.currentTarget)}
          onLoadedMetadata={(e) => {
            const player = e.currentTarget
            if (player.videoWidth && player.videoHeight) setAspect(player.videoWidth / player.videoHeight)
            player.currentTime = Math.min(view.time, player.duration || view.time)
            player.muted = view.muted
            player.volume = view.volume
            if (view.play) void player.play().catch(() => {})
          }} />
        {playbackError && <p role="alert" className="absolute rounded-md bg-black/70 px-3 py-2 text-sm text-white">视频暂时无法播放，请关闭后重试。</p>}
      </div>
    </MediaViewerDialog>}
  </ViewerContext.Provider>
}

export function VideoPlayer({ clip, clips = [clip], thumbnail = false, ratio, poster }: {
  clip: VideoClip; clips?: VideoClip[]; thumbnail?: boolean; ratio?: string; poster?: string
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
    <button type="button" disabled={!open} aria-label={"放大查看视频：" + clip.title} title="放大查看视频"
      className={thumbnail ? "absolute inset-0 grid place-items-center text-white" :
        "absolute inset-x-0 top-0 bottom-14 cursor-zoom-in rounded-t-xl text-white focus-visible:outline-2 focus-visible:outline-primary"}
      onClick={(e) => enlarge(e.currentTarget)}>
      {thumbnail ? <span className={"grid size-8 place-items-center rounded-full bg-black/45 " + (poster ? "sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100" : "")}><Play className="size-4 fill-white" /></span> :
        <span className="absolute right-3 top-3 rounded-full bg-black/65 p-2 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
          <Maximize2 className="size-4" />
        </span>}
    </button>
  </div>
}
