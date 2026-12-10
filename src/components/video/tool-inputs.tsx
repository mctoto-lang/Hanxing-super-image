"use client"

import { TooltipHint } from "@/components/ui/tooltip"
import { useRef, useState } from "react"
import Image from "next/image"
import { ImagePlus, Plus, ShoppingBag, UserRound, Video, X } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { FrameSlot } from "./draft"

export type AssetRole = "productImage" | "characterImage" | "extra" | "video" | FrameSlot
const icons = { productImage: ShoppingBag, characterImage: UserRound, extra: ImagePlus, video: Video, firstFrame: ImagePlus, lastFrame: ImagePlus }

export function ToolUpload({ role, title, hint, compact, tall, urls, multiple, disabled, unavailableMessage, add, remove }: {
  role: AssetRole; title: string; hint?: string; compact?: boolean; tall?: boolean; urls: string[]; multiple?: boolean; disabled?: boolean
  unavailableMessage?: string
  add: (files: File[], role: AssetRole) => void; remove: (url: string, role: AssetRole) => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const [explaining, setExplaining] = useState(false)
  const Icon = icons[role]
  const isVideo = role === "video"
  return <div className={compact ? "relative h-20 w-16 shrink-0 sm:h-24 sm:w-20" : "space-y-2"}>
    <input ref={picker} type="file" hidden disabled={disabled} multiple={multiple} accept={isVideo ? "video/mp4" : "image/jpeg,image/png,image/webp"}
      onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ""; add(files, role) }} />
    <div className={compact ? "relative size-full overflow-hidden rounded-xl" : "relative min-h-24 overflow-hidden rounded-xl border border-dashed border-foreground/15 bg-muted/45"}>
      <TooltipHint text={unavailableMessage ?? (disabled ? "当前模型不支持此类素材" : hint)} disabledTarget={disabled && !unavailableMessage} wrapperClassName={compact ? "size-full" : "w-full"}>
        <button type="button" disabled={disabled && !unavailableMessage} aria-disabled={disabled || undefined} aria-label={(urls.length ? "更换" : "添加") + title}
          onClick={() => { if (unavailableMessage) setExplaining(true); else picker.current?.click() }}
          onDragOver={e => e.preventDefault()}
          onDrop={e => { e.preventDefault(); if (unavailableMessage) setExplaining(true); else if (!disabled) add(Array.from(e.dataTransfer.files), role) }}
          className={"flex w-full flex-col items-center justify-center gap-2 overflow-hidden rounded-xl bg-muted/55 p-2 text-center hover:bg-muted aria-disabled:opacity-45 disabled:opacity-45 " +
            (compact ? "h-full" : tall ? "min-h-28 sm:min-h-[clamp(9rem,21vh,13.25rem)]" : "min-h-28 sm:min-h-36")}>
          {urls.length > 0 ? isVideo ? <video src={urls[0]} muted playsInline preload="metadata" className={compact ? "absolute inset-0 size-full object-cover" : "max-h-28 max-w-full rounded-lg object-contain"} /> :
            <Image unoptimized src={urls[0]!} alt={title} width={160} height={120} className={compact ? "absolute inset-0 size-full object-cover" : "max-h-24 w-auto rounded-lg object-contain"} />
            : <span className={"grid place-items-center rounded-full " + (compact ? "size-6" : "size-11 bg-background/75")}><Icon className="size-5" /></span>}
          <span className={compact && urls.length ? "absolute inset-x-0 bottom-0 bg-black/55 px-1 py-1 text-xs text-white" : "text-xs font-medium"}>{title}</span>
          {!compact && hint && <small className="text-xs text-muted-foreground">{hint}</small>}
        </button>
      </TooltipHint>
      {urls.length > 0 && <button type="button" aria-label={"移除" + title} onClick={() => remove(urls[0]!, role)}
        className="absolute right-1 top-1 grid size-6 place-items-center rounded-full bg-black/65 text-white"><X className="size-3.5" /></button>}
    </div>
    {!compact && urls.length > 1 && <div className="flex flex-wrap gap-2">{urls.slice(1).map((url, index) =>
      <div className="relative" key={url + index}><Image unoptimized src={url} width={52} height={52} alt={title + (index + 2)} className="size-12 rounded-md object-cover" />
        <button type="button" aria-label={"移除" + title + (index + 2)} onClick={() => remove(url, role)} className="absolute -right-1 -top-1 rounded-full bg-black/65 p-1 text-white"><X className="size-3" /></button></div>)}</div>}
    {unavailableMessage && <Dialog open={explaining} onOpenChange={setExplaining}>
      <DialogContent><DialogTitle>参考视频暂不可用</DialogTitle><DialogDescription>{unavailableMessage}</DialogDescription></DialogContent>
    </Dialog>}
  </div>
}

export function ReferenceFiles({ allowImages, allowVideo, images, video, add, remove }: {
  allowImages: boolean; allowVideo: boolean; images: string[]; video?: string
  add: (files: File[]) => void; remove: (url: string, role: AssetRole) => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const accept = [allowImages && "image/jpeg,image/png,image/webp", allowVideo && "video/mp4"].filter(Boolean).join(",")
  return <div className="flex flex-wrap items-center gap-1.5">
    <input ref={picker} type="file" hidden accept={accept} multiple={allowImages} disabled={!accept}
      onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ""; add(files) }} />
    <TooltipHint text="上传参考素材" disabledTarget={!accept}>
      <button type="button" aria-label="添加参考素材" disabled={!accept} onClick={() => picker.current?.click()}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"><Plus className="size-4" /></button>
    </TooltipHint>
    {[...images, ...(video ? [video] : [])].map((url, i) => <div key={url} className="relative size-10">
      {url === video ? <video src={url} muted playsInline preload="metadata" aria-label="已上传参考视频" className="size-full rounded-md object-cover" /> :
        <Image unoptimized src={url} width={40} height={40} alt={"已上传参考图 " + (i + 1)} className="size-full rounded-md object-cover" />}
      <button type="button" aria-label={url === video ? "移除参考视频" : "移除参考图 " + (i + 1)} onClick={() => remove(url, url === video ? "video" : "extra")}
        className="absolute -right-1 -top-1 grid size-4 place-items-center rounded-full bg-black/75 text-white"><X className="size-3" /></button>
    </div>)}
  </div>
}
