"use client"

import { SliderField } from "@/components/ui/slider"
import { TooltipHint } from "@/components/ui/tooltip"
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { Download, Info, Maximize, Pause, Play, RotateCcw, RotateCw, Volume2, VolumeX, ZoomIn, ZoomOut } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { VideoWorkDetails, downloadVideoUrl, type VideoClip } from "./work-details"

const tool = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-white/90 transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-white disabled:opacity-30"
const mediaSlider = "[&_[data-slot=slider-track]]:h-1 [&_[data-slot=slider-track]]:bg-white/35 [&_[data-slot=slider-range]]:bg-white [&_[data-slot=slider-thumb]]:size-3 [&_[data-slot=slider-thumb]]:border-white [&_[data-slot=slider-thumb]]:bg-white"
const divider = "mx-1 h-4 w-px bg-white/25"
const levels = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8]
const seekDirection: Record<string, number | undefined> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }
const clock = (seconds: number) => Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0")

function Tool({ label, children, onClick, disabled, container }: { container: RefObject<HTMLDivElement | null>; label: string; children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return <TooltipHint text={label} portalContainer={container} disabledTarget={!!disabled}>
    <button type="button" aria-label={label} className={tool} disabled={disabled} onClick={onClick}>{children}</button>
  </TooltipHint>
}

export function VideoPreview({ clip, player, start, onPlay, onClose }: {
  clip: VideoClip; player: RefObject<HTMLVideoElement | null>
  start: { time: number; play: boolean; muted: boolean; volume: number }
  onPlay: (element: HTMLVideoElement) => void; onClose: () => void
}) {
  const stage = useRef<HTMLDivElement>(null)
  const tools = useRef<HTMLDivElement>(null)
  const [bounds, setBounds] = useState({ width: 0, height: 0 })
  const [aspect, setAspect] = useState(16 / 9)
  const [angle, setAngle] = useState(0)
  const [zoom, setZoom] = useState(2)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(start.muted)
  const [volume, setVolume] = useState(start.volume)
  const [time, setTime] = useState(start.time)
  const [duration, setDuration] = useState(0)
  const [error, setError] = useState(false)
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const measure = () => setBounds({ width: el.clientWidth, height: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const sideways = angle % 180 !== 0
  const width = Math.min(sideways ? bounds.height : bounds.width, (sideways ? bounds.width : bounds.height) * aspect)
  function togglePlayback() {
    const el = player.current
    if (!el) return
    if (el.paused) void el.play().catch(() => {})
    else el.pause()
  }
  return <>
    <div ref={stage} className="absolute inset-x-2 top-12 bottom-32 flex items-center justify-center overflow-hidden sm:inset-x-14"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <video ref={player} data-studio-media src={clip.url} aria-label={clip.title} playsInline preload="auto"
        className="max-w-none shrink-0 cursor-pointer rounded-md bg-black object-contain" onClick={togglePlayback}
        style={{ width: width || undefined, aspectRatio: aspect, transform: "rotate(" + angle + "deg) scale(" + levels[zoom] + ")" }}
        onError={() => setError(true)} onPlay={e => { setPlaying(true); onPlay(e.currentTarget) }} onPause={() => setPlaying(false)}
        onTimeUpdate={e => setTime(e.currentTarget.currentTime)}
        onVolumeChange={e => { setVolume(e.currentTarget.volume); setMuted(e.currentTarget.muted) }}
        onLoadedMetadata={e => {
          const el = e.currentTarget
          if (el.videoWidth && el.videoHeight) setAspect(el.videoWidth / el.videoHeight)
          setDuration(Number.isFinite(el.duration) ? el.duration : 0)
          el.currentTime = Math.min(start.time, el.duration || start.time)
          el.volume = start.volume
          el.muted = start.muted
          if (start.play) void el.play().catch(() => {})
        }} />
      {error && <p role="alert" className="absolute rounded-md bg-black/75 px-3 py-2 text-sm text-white">视频暂时无法播放，请重新打开预览。</p>}
    </div>
    <div ref={tools} className="absolute inset-x-3 bottom-5 z-10 flex flex-col items-center gap-2">
      <div className="flex h-10 w-full max-w-lg items-center gap-1.5 rounded-full bg-black/60 px-2 text-xs tabular-nums text-white backdrop-blur">
        <Tool container={tools} label={playing ? "暂停" : "播放"} onClick={togglePlayback}>{playing ? <Pause size={16} /> : <Play size={16} />}</Tool>
        <span>{clock(time)}</span>
        <SliderField label="播放进度" valueText={clock(time)} min={0} max={duration || 1} step={0.001} largeStep={1}
          value={time} disabled={!duration} className={"min-w-10 flex-1 " + mediaSlider}
          onKeyDownCapture={event => {
            const direction = seekDirection[event.key]
            if (!direction || !player.current || !duration) return
            event.preventDefault()
            event.stopPropagation()
            // 拖动保留毫秒精度，方向键按进度条长度的 1% 移动。
            const delta = duration * (event.shiftKey ? 0.1 : 0.01) * direction
            player.current.currentTime = Math.min(duration, Math.max(0, player.current.currentTime + delta))
          }}
          onValueChange={value => { if (player.current) player.current.currentTime = value }} />
        <span>{clock(duration)}</span>
        <Tool container={tools} label={muted ? "开启声音" : "静音"} onClick={() => { if (player.current) player.current.muted = !player.current.muted }}>
          {muted || !volume ? <VolumeX size={16} /> : <Volume2 size={16} />}</Tool>
        <SliderField label="音量" valueText={Math.round((muted ? 0 : volume) * 100) + "%"} min={0} max={1} step={0.05}
          value={muted ? 0 : volume} className={"hidden w-12 sm:flex " + mediaSlider}
          onValueChange={value => { if (player.current) { player.current.muted = false; player.current.volume = value } }} />
        <Tool container={tools} label="切换全屏" onClick={() => {
          const dialog = stage.current?.closest<HTMLElement>('[role="dialog"]')
          if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
          else void dialog?.requestFullscreen?.().catch(() => {})
        }}><Maximize size={15} /></Tool>
      </div>
      <div role="toolbar" aria-label="视频预览工具" className="flex items-center gap-0.5 rounded-full bg-black/60 px-2.5 py-1.5 text-white shadow-lg backdrop-blur">
        <Tool container={tools} label="向左旋转 90°" onClick={() => setAngle(a => (a + 270) % 360)}><RotateCcw size={16} /></Tool>
        <Tool container={tools} label="向右旋转 90°" onClick={() => setAngle(a => (a + 90) % 360)}><RotateCw size={16} /></Tool>
        <span className={divider} />
        <Tool container={tools} label="缩小" disabled={zoom === 0} onClick={() => setZoom(z => z - 1)}><ZoomOut size={16} /></Tool>
        <span className="w-11 text-center text-xs tabular-nums">{Math.round(levels[zoom]! * 100)}%</span>
        <Tool container={tools} label="放大" disabled={zoom === levels.length - 1} onClick={() => setZoom(z => z + 1)}><ZoomIn size={16} /></Tool>
        <span className={divider} />
        <TooltipHint text="下载视频" portalContainer={tools}>
          <a href={clip.work ? downloadVideoUrl(clip.url) : clip.url} download aria-label="下载视频" className={tool}><Download size={16} /></a>
        </TooltipHint>
        <Popover><TooltipHint text="详细信息" portalContainer={tools}>
          <PopoverTrigger aria-label="详细信息" className={tool}><Info size={16} /></PopoverTrigger>
        </TooltipHint>
          <PopoverContent portalContainer={tools} side="top" align="end" className="max-h-[60dvh] w-80 max-w-[90vw] overflow-y-auto p-4">
            {clip.work ? <VideoWorkDetails work={clip.work} /> : <p className="text-sm">{clip.title}</p>}
          </PopoverContent></Popover>
      </div>
    </div>
  </>
}
