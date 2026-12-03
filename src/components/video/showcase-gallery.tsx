"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import Image from "next/image"
import { MediaViewerDialog } from "@/components/ui/media-viewer-dialog"
import { useMasonryColumns } from "@/hooks/use-masonry-columns"
import { categoryShowcases, showcaseCategories, type ShowcaseCategory, type ShowcaseItem } from "@/lib/video/showcases"
import { templatePlaybackUrl } from "@/lib/video/templates"

export function LoopingSample({ item, className, lazy = false }: { item: ShowcaseItem; className: string; lazy?: boolean }) {
  const element = useRef<HTMLVideoElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!lazy || !element.current) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { setVisible(true); observer.disconnect() }
    })
    observer.observe(element.current)
    return () => observer.disconnect()
  }, [lazy])
  return <video key={item.id} ref={element} src={!lazy || visible ? templatePlaybackUrl(item.id) : undefined} poster={item.poster} aria-label={item.title}
    autoPlay muted loop playsInline disablePictureInPicture disableRemotePlayback preload="metadata"
    className={"pointer-events-none block " + className} />
}

const relativeHeight = (item: ShowcaseItem) => item.height / item.width

export function ShowcaseGrid({ items, compact = false }: { items: ShowcaseItem[]; compact?: boolean }) {
  const { masonryRef, columnLists } = useMasonryColumns(items, true, compact ? 4 : 5, relativeHeight)
  const [view, setView] = useState<{ item: ShowcaseItem; origin: HTMLButtonElement } | null>(null)
  const previewStage = useRef<HTMLDivElement>(null)
  const preview = view?.item
  return <>
    <div ref={masonryRef} className={"flex items-start " + (compact ? "gap-1" : "gap-2")}>
      {columnLists.map((column, i) => <div key={i} className={"flex min-w-0 flex-1 flex-col " + (compact ? "gap-1" : "gap-2")}>
        {column.map(item => <button type="button" key={item.id} aria-label={"预览" + (item.file ? "视频" : "图片") + "：" + item.title}
          onClick={e => setView({ item, origin: e.currentTarget })}
          className={"group relative block w-full overflow-hidden bg-muted text-left focus-visible:z-10 focus-visible:outline-2 " + (compact ? "rounded-md" : "rounded-xl")}>
          <Image unoptimized src={item.poster} alt="" width={item.width} height={item.height} sizes="(min-width: 1024px) 22vw, 48vw"
            className="block h-auto w-full" />
          <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/65 to-transparent px-3 pb-2 pt-7 text-xs text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">{item.title}</span>
        </button>)}
      </div>)}
    </div>
    {!items.length && <p className="py-16 text-center text-sm text-muted-foreground">此分类暂无展示视频</p>}
    {view && preview && <MediaViewerDialog open kind={preview.file ? "video" : "image"} title={preview.title}
      description={preview.file ? "案例视频预览" : "案例图片预览"} count={1} index={0} initialFocus={previewStage} finalFocus={view.origin}
      onOpenChange={open => { if (!open) setView(null) }}>
      <div ref={previewStage} tabIndex={-1} className="flex h-full w-full items-center justify-center bg-black/85 p-4 outline-none sm:p-10"
        onClick={e => { if (e.target === e.currentTarget) setView(null) }}>
        {preview.file
          ? <video src={templatePlaybackUrl(preview.id)} poster={preview.poster} controls autoPlay playsInline aria-label={preview.title} className="max-h-full max-w-full rounded-lg" />
          : <Image unoptimized src={preview.poster} width={preview.width} height={preview.height} alt={preview.title} className="h-auto max-h-full w-auto max-w-full object-contain" />}
      </div>
    </MediaViewerDialog>}
  </>
}

export function ShowcaseGallery({ videosOnly = false }: { videosOnly?: boolean }) {
  const [category, setCategory] = useState<ShowcaseCategory>("全部")
  const items = useMemo(() => categoryShowcases(category, videosOnly), [category, videosOnly])
  return <section className="min-w-0 space-y-3">
    <nav aria-label="案例分类" className="flex flex-wrap gap-1">
      {showcaseCategories.map(name => <button key={name} type="button" aria-pressed={name === category} onClick={() => setCategory(name)}
        className={"rounded-lg px-3 py-1.5 text-sm " + (name === category ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>{name}</button>)}
    </nav>
    <ShowcaseGrid items={items} compact={videosOnly} />
  </section>
}
