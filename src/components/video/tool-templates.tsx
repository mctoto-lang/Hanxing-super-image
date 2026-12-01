"use client"

import { useState } from "react"
import Image from "next/image"
import { Check, ChevronDown, Play } from "lucide-react"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { marketingCategories, marketingStyles, replication, styleCover, styleFor, type MarketingStyleId, type ReplicateMode } from "@/lib/video/workflows"
import { templatePlaybackUrl, videoTemplates, type StudioTemplate } from "@/lib/video/templates"
import { VideoPlayer } from "./player"

export function StyleGallery({ current, onSelect, modal = false }: {
  current: string; onSelect: (id: MarketingStyleId) => void; modal?: boolean
}) {
  const [category, setCategory] = useState<typeof marketingCategories[number]>("全部")
  const styles = marketingStyles.filter(style => category === "全部" || style.category === category)
  return <div className="space-y-4">
    {!modal && <nav aria-label="营销视频分类" className="flex flex-wrap gap-1">{marketingCategories.map(c =>
      <button type="button" key={c} aria-pressed={c === category} onClick={() => setCategory(c)}
        className={"rounded-full px-3.5 py-2 text-sm " + (c === category ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted")}>{c}</button>)}</nav>}
    <div className={modal ? "grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" : "grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5 2xl:grid-cols-6"}>
      {styles.map(s => <button type="button" key={s.id} aria-pressed={current === s.id} onClick={() => onSelect(s.id)}
        className="group min-w-0 space-y-2 rounded-xl text-left focus-visible:outline-2 focus-visible:outline-primary">
        <div className={"relative aspect-[3/4] overflow-hidden rounded-xl bg-muted " + (current === s.id && modal ? "ring-2 ring-foreground" : "")}>
          <Image unoptimized fill src={styleCover(s.id)} alt="" sizes="200px" className="object-cover transition-transform duration-300 group-hover:scale-105 motion-reduce:transition-none" />
          {current === s.id && modal && <Check className="absolute right-2 top-2 size-5 rounded-full bg-foreground p-1 text-background" />}
          {!modal && <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-3 pb-3 pt-9 text-sm font-medium text-white">{s.name}</span>}
        </div>{modal && <span className="block px-0.5 text-sm font-medium">{s.name}</span>}
      </button>)}
    </div>
  </div>
}

export function StylePicker({ id, select, compact }: { id?: string; select: (id: MarketingStyleId) => void; compact?: boolean }) {
  const [open, setOpen] = useState(false)
  const style = styleFor(id)
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger className={compact ? "relative h-20 w-16 shrink-0 overflow-hidden rounded-xl sm:h-24 sm:w-20" : "flex w-full items-center gap-3 rounded-xl bg-muted/50 p-2 text-left"}>
      <Image unoptimized src={styleCover(style.id)} alt="" width={90} height={108} className={compact ? "size-full object-cover" : "h-14 w-12 rounded-lg object-cover"} />
      <span className={compact ? "absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent px-1 py-2 text-xs text-white" : "flex-1 text-sm font-medium"}>
        {style.name}{!compact && <small className="mt-1 block text-xs font-normal text-muted-foreground">更换风格</small>}</span>
      {!compact && <ChevronDown className="mr-2 size-4" />}
    </DialogTrigger>
    <DialogContent className="max-h-[84dvh] gap-5 sm:max-w-4xl"><DialogTitle>选择风格</DialogTitle>
      <StyleGallery modal current={style.id} onSelect={id => { select(id); setOpen(false) }} />
    </DialogContent>
  </Dialog>
}

export function MarketingHero() {
  const items = videoTemplates.filter(t => t.mode === "marketing")
  const clips = items.map(t => ({ url: templatePlaybackUrl(t.id), title: t.title }))
  return <div className="mx-auto flex w-full max-w-4xl items-center justify-center overflow-hidden px-2 py-3 sm:py-5">
    {items.map((t, i) => <div key={t.id} className={"relative aspect-[1.6] min-w-0 shrink-0 overflow-hidden rounded-xl shadow-lg " +
      (i === 2 ? "z-20 w-[30%]" : i === 1 || i === 3 ? "z-10 -mx-[5%] w-[26%]" : "w-[20%]")}>
      <VideoPlayer thumbnail clip={clips[i]!} clips={clips} poster={t.poster} />
    </div>)}
  </div>
}

export function ReplicateGallery({ mode, selected, choose, updating }: {
  mode: ReplicateMode; selected?: string; choose: (t: StudioTemplate) => void; updating: boolean
}) {
  const items = videoTemplates.filter(t => t.mode === mode)
  const current = items.find(t => t.id === selected) ?? items.find(t => t.hero)
  const [errorId, setErrorId] = useState("")
  if (!current) return null
  return <section className="min-w-0 pb-6">
    <div className="mx-auto max-w-xl space-y-2 px-3 pb-8 pt-4 text-center md:pb-11">
      <video key={current.id} src={templatePlaybackUrl(current.id)} poster={current.poster} controls playsInline muted preload="metadata"
        aria-label={current.title} data-studio-media onError={() => setErrorId(current.id)}
        className="mx-auto mb-4 aspect-video w-full max-w-[23rem] rounded-2xl bg-black object-contain" />
      {errorId === current.id && <p role="alert" className="text-xs text-destructive">样片暂时无法播放，请重试或选择其他模板。</p>}
      <h2 className="text-2xl font-semibold">{current.hero ? replication[mode].name : current.title}</h2>
      <p className="text-sm leading-relaxed text-muted-foreground">{replication[mode].instruction}</p>
    </div>
    <div className="columns-2 gap-2 lg:columns-3 2xl:columns-4">
      {items.filter(t => !t.hero).map(t => <button type="button" key={t.id} aria-label={"选择模板：" + t.title}
        aria-pressed={t.id === selected} disabled={updating} onClick={() => choose(t)}
        className={"group relative mb-2 block w-full break-inside-avoid overflow-hidden rounded-xl bg-muted text-left " + (t.id === selected ? "ring-2 ring-primary ring-inset" : "")}>
        <Image unoptimized src={t.poster} alt={t.title} width={t.width} height={t.height} className="h-auto w-full transition-transform duration-300 group-hover:scale-105" />
        <span className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-1 bg-gradient-to-t from-black/80 to-transparent px-3 pb-3 pt-8 text-xs font-medium text-white">
          {t.title}<span className="inline-flex items-center gap-1"><Play className="size-3" />{Math.round(t.seconds ?? 0)}s</span></span>
      </button>)}
    </div>
  </section>
}
