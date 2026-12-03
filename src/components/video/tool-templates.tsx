"use client"

import { useState } from "react"
import Image from "next/image"
import { Check, ChevronDown } from "lucide-react"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { marketingStyles, replication, styleCover, styleFor, type MarketingStyleId, type ReplicateMode } from "@/lib/video/workflows"
import { videoTemplates } from "@/lib/video/templates"
import { modeShowcases, styleShowcase } from "@/lib/video/showcases"
import { LoopingSample, ShowcaseGrid } from "./showcase-gallery"

function StyleGallery({ current, onSelect }: {
  current: string; onSelect: (id: MarketingStyleId) => void
}) {
  return <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
    {marketingStyles.map(style => {
      const sample = styleShowcase(style.id)
      return <button type="button" key={style.id} aria-pressed={current === style.id} onClick={() => onSelect(style.id)}
        className="group min-w-0 space-y-2 rounded-xl text-left focus-visible:outline-2 focus-visible:outline-primary">
        <div className={"relative aspect-[3/4] overflow-hidden rounded-xl bg-muted " + (current === style.id ? "ring-2 ring-foreground" : "")}>
          {sample ? <LoopingSample item={sample} lazy className="absolute inset-0 size-full object-cover" />
            : <Image unoptimized fill src={styleCover(style.id)} alt="" sizes="200px" className="object-cover" />}
          {current === style.id && <Check className="absolute right-2 top-2 size-5 rounded-full bg-foreground p-1 text-background" />}
        </div>
        <span className="block px-0.5 text-sm font-medium">{style.name}</span>
      </button>
    })}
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
    <DialogContent className="scrollbar-hide max-h-[84dvh] gap-5 overflow-y-auto sm:max-w-4xl"><DialogTitle>选择风格</DialogTitle>
      <StyleGallery current={style.id} onSelect={id => { select(id); setOpen(false) }} />
    </DialogContent>
  </Dialog>
}

export function MarketingHero() {
  const items = videoTemplates.filter(t => t.mode === "marketing")
  return <div className="mx-auto flex w-full max-w-4xl items-center justify-center overflow-hidden px-2 py-3 sm:py-5">
    {items.map((t, i) => <div key={t.id} className={"relative aspect-[1.6] min-w-0 shrink-0 overflow-hidden rounded-xl shadow-lg " +
      (i === 2 ? "z-20 w-[30%]" : i === 1 || i === 3 ? "z-10 -mx-[5%] w-[26%]" : "w-[20%]")}>
      <LoopingSample item={t} className="size-full object-cover" />
    </div>)}
  </div>
}

export function ReplicateGallery({ mode }: { mode: ReplicateMode }) {
  const hero = videoTemplates.find(t => t.mode === mode && t.hero)
  if (!hero) return null
  return <section className="min-w-0 pb-6">
    <div className="mx-auto max-w-xl space-y-2 px-3 pb-8 pt-4 text-center md:pb-11">
      <LoopingSample item={hero} className="mx-auto mb-4 aspect-video w-full max-w-[23rem] rounded-2xl bg-black object-cover" />
      <h2 className="text-2xl font-semibold">{replication[mode].name}</h2>
      <p className="text-sm leading-relaxed text-muted-foreground">{replication[mode].videoInstruction}</p>
    </div>
    <ShowcaseGrid items={modeShowcases(mode)} compact />
  </section>
}
