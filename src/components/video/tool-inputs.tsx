"use client"

import { useRef, type ReactNode } from "react"
import Image from "next/image"
import { Box, Clock3, ImagePlus, Monitor, Plus, ShoppingBag, UserRound, Video, X } from "lucide-react"
import type { VideoDraft } from "@/server/services/video-tasks"
import { validVideoDuration } from "@/lib/video/capabilities"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { fieldClass, type StudioModel } from "./common"

export type AssetRole = "productImage" | "characterImage" | "extra" | "video"
const icons = { productImage: ShoppingBag, characterImage: UserRound, extra: ImagePlus, video: Video }

export function ToolUpload({ role, title, hint, compact, tall, urls, multiple, disabled, add, remove }: {
  role: AssetRole; title: string; hint?: string; compact?: boolean; tall?: boolean; urls: string[]; multiple?: boolean; disabled?: boolean
  add: (files: File[], role: AssetRole) => void; remove: (url: string, role: AssetRole) => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const Icon = icons[role]
  const isVideo = role === "video"
  return <div className={compact ? "relative h-20 w-16 shrink-0 sm:h-24 sm:w-20" : "space-y-2"}>
    <input ref={picker} type="file" hidden disabled={disabled} multiple={multiple} accept={isVideo ? "video/mp4" : "image/jpeg,image/png,image/webp"}
      onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ""; add(files, role) }} />
    <div className={compact ? "relative size-full overflow-hidden rounded-xl" : "relative min-h-24 overflow-hidden rounded-xl border border-dashed border-foreground/15 bg-muted/45"}>
      <button type="button" disabled={disabled} aria-label={(urls.length ? "更换" : "添加") + title} onClick={() => picker.current?.click()}
        title={disabled ? "当前模型不支持此类素材" : hint} onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); if (!disabled) add(Array.from(e.dataTransfer.files), role) }}
        className={"flex w-full flex-col items-center justify-center gap-2 overflow-hidden rounded-xl bg-muted/55 p-2 text-center hover:bg-muted disabled:opacity-45 " +
          (compact ? "h-full" : tall ? "min-h-28 sm:min-h-[clamp(9rem,21vh,13.25rem)]" : "min-h-28 sm:min-h-36")}>
        {urls.length > 0 ? isVideo ? <video src={urls[0]} muted playsInline preload="metadata" className={compact ? "absolute inset-0 size-full object-cover" : "max-h-28 max-w-full rounded-lg object-contain"} /> :
          <Image unoptimized src={urls[0]!} alt={title} width={160} height={120} className={compact ? "absolute inset-0 size-full object-cover" : "max-h-24 w-auto rounded-lg object-contain"} />
          : <span className={"grid place-items-center rounded-full " + (compact ? "size-6" : "size-11 bg-background/75")}><Icon className="size-5" /></span>}
        <span className={compact && urls.length ? "absolute inset-x-0 bottom-0 bg-black/55 px-1 py-1 text-xs text-white" : "text-xs font-medium"}>{title}</span>
        {!compact && hint && <small className="text-xs text-muted-foreground">{hint}</small>}
      </button>
      {urls.length > 0 && <button type="button" aria-label={"移除" + title} onClick={() => remove(urls[0]!, role)}
        className="absolute right-1 top-1 grid size-6 place-items-center rounded-full bg-black/65 text-white"><X className="size-3.5" /></button>}
    </div>
    {!compact && urls.length > 1 && <div className="flex flex-wrap gap-2">{urls.slice(1).map((url, index) =>
      <div className="relative" key={url + index}><Image unoptimized src={url} width={52} height={52} alt={title + (index + 2)} className="size-12 rounded-md object-cover" />
        <button type="button" aria-label={"移除" + title + (index + 2)} onClick={() => remove(url, role)} className="absolute -right-1 -top-1 rounded-full bg-black/65 p-1 text-white"><X className="size-3" /></button></div>)}</div>}
  </div>
}

function Setting({ label, display, icon, children }: { label: string; display: string; icon: ReactNode; children: ReactNode }) {
  return <Popover><PopoverTrigger aria-label={label} type="button" className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs font-medium hover:bg-muted">
    {icon}<span className="max-w-36 truncate">{display}</span></PopoverTrigger>
    <PopoverContent side="top" align="start" className="w-56 space-y-2 p-3">{children}</PopoverContent></Popover>
}

export function ToolSettings({ models, model, draft, changeModel, change }: {
  models: StudioModel[]; model?: StudioModel; draft: VideoDraft; changeModel: (id: string) => void; change: (draft: VideoDraft) => void
}) {
  if (!model) return models.length ? <select aria-label="选择视频模型" value="" className={fieldClass} onChange={e => changeModel(e.target.value)}>
    <option value="" disabled>选择可用模型</option>{models.map(m => <option key={m.id} value={m.id}>{m.displayName}</option>)}
  </select> : null
  const cap = model.capabilities
  return <div className="flex min-w-0 flex-wrap items-center">
    <Setting label="选择视频模型" display={model.displayName} icon={<Box className="size-3.5" />}>
      <label className="grid gap-1 text-xs">视频模型<select className={fieldClass} value={model.id} onChange={e => changeModel(e.target.value)}>
        {models.map(m => <option key={m.id} value={m.id}>{m.displayName}</option>)}</select></label>
    </Setting>
    <Setting label="画幅与分辨率" display={draft.aspectRatio + " · " + draft.requestedResolution.toUpperCase()} icon={<Monitor className="size-3.5" />}>
      <label className="grid gap-1 text-xs">画幅<select className={fieldClass} value={draft.aspectRatio} onChange={e => change({ ...draft, aspectRatio: e.target.value })}>
        {cap.ratios.map(v => <option key={v}>{v}</option>)}</select></label>
      <label className="grid gap-1 text-xs">分辨率<select className={fieldClass} value={draft.requestedResolution} onChange={e => {
        const res = e.target.value
        const seconds = cap.durations.filter(d => validVideoDuration(model.name, res, d, cap))
        change({ ...draft, requestedResolution: res, requestedSeconds: seconds.includes(draft.requestedSeconds) ? draft.requestedSeconds : seconds[0]! })
      }}>{cap.resolutions.filter(v => model.prices[v]).map(v => <option key={v} value={v}>{v.toUpperCase()}</option>)}</select></label>
    </Setting>
    <Setting label="选择视频时长" display={draft.requestedSeconds + " 秒"} icon={<Clock3 className="size-3.5" />}>
      <label className="grid gap-1 text-xs">视频时长<select className={fieldClass} value={draft.requestedSeconds} onChange={e => change({ ...draft, requestedSeconds: Number(e.target.value) })}>
        {cap.durations.filter(d => validVideoDuration(model.name, draft.requestedResolution, d, cap)).map(v => <option key={v} value={v}>{v} 秒</option>)}</select></label>
    </Setting>
  </div>
}

export function AddReferences({ children }: { children: ReactNode }) {
  return <Popover><PopoverTrigger type="button" className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2 text-xs hover:bg-muted"><Plus className="size-4" />参考内容</PopoverTrigger>
    <PopoverContent align="start" className="max-h-[65dvh] w-72 space-y-2 overflow-auto p-3">{children}</PopoverContent></Popover>
}
