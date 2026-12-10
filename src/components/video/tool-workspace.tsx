"use client"

import { Textarea } from "@/components/ui/textarea"
import { TooltipHint } from "@/components/ui/tooltip"
import { useLayoutEffect, useRef, useState } from "react"
import Image from "next/image"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { ArrowUp, ChevronDown, Film, LoaderCircle } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { ModelPickerPopover } from "@/components/create/model-picker-popover"
import { videoWorkspaceUrl } from "@/lib/video/workspace-url"
import { marketing, marketingNeedsSourceVideo, replicateModes, replication, type MarketingStyleId, type ReplicateMode } from "@/lib/video/workflows"
import { uploadMedia, type StudioModel } from "./common"
import { VideoComposerControls } from "./composer-controls"
import { estimateVideo } from "./draft"
import { workDraft, type Work } from "./result-card"
import { useVideoSubmission } from "./submission"
import { VideoWorks } from "./works"
import { applyReplicateMode, attachToolImage, attachToolVideo, changeToolModel, forToolSubmission, toolDraft, validateTool, type ToolPage } from "./tool-draft"
import { ReferenceFiles, ToolUpload, type AssetRole } from "./tool-inputs"
import { MarketingHero, ReplicateGallery, StylePicker } from "./tool-templates"
import { ShowcaseGallery } from "./showcase-gallery"

type View = "home" | "studio" | "demo" | "templates" | "history"
const shortcuts = [
  { mode: null, name: "视频创作", cover: marketing.ad.cover },
  ...replicateModes.map(mode => ({ mode, name: replication[mode].name,
    cover: "/video-studio/templates/" + mode + "-intro.webp" })),
]

export function VideoToolWorkspace({ page, userId, models, historyModels, initialEdit, showModelSettings, toolHistory }: {
  page: ToolPage; userId: string; models: StudioModel[]; historyModels: Pick<StudioModel, "id" | "displayName">[]
  initialEdit?: Work; showModelSettings: boolean; toolHistory?: boolean
}) {
  const commerce = page === "commerce"
  const router = useRouter()
  const search = useSearchParams()
  const initial = initialEdit?.scenario === page && initialEdit.id === search.get("edit") ? initialEdit : undefined
  const requested = search.get("view")
  let view: View = commerce ? "home" : "demo"
  if (requested === "history" || (search.has("c") && toolHistory)) view = "history"
  else if (requested === "templates") view = "templates"
  else if (commerce && (requested === "studio" || initial)) view = "studio"
  const home = view === "home"
  const showHistory = view === "history" || view === "studio"
  const [newDraft, setNewDraft] = useState(() => toolDraft(page, models[0]))
  const [recordDraft, setRecordDraft] = useState(() => initial && toolDraft(page, undefined, workDraft(initial)))
  const linkedMode = replicateModes.find(id => id === search.get("mode")) ?? "subject"
  const draft = initial && recordDraft ? recordDraft : commerce ? newDraft : applyReplicateMode(newDraft, linkedMode)
  const setDraft = initial ? setRecordDraft : setNewDraft
  const [uploading, setUploading] = useState("")
  const [refresh, setRefresh] = useState(0)
  const operation = useRef(false)
  const editor = useRef<HTMLElement>(null)
  const rightCard = useRef<HTMLElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const brief = draft.brief ?? {}
  const tool = brief.marketingTool ?? "ad"
  const mode = brief.replicateMode ?? "subject"
  const needsSource = commerce && marketingNeedsSourceVideo(tool)
  const allowed = needsSource ? models.filter(m => m.capabilities.maxVideos > 0) : models
  const model = allowed.find(m => m.id === draft.modelId)
  const usesFrameSlots = !commerce && model?.capabilities.maxImages === 0 && model.capabilities.frames === "optional"
  const canUploadVideo = model ? model.capabilities.maxVideos > 0 : commerce
  const allowExtraVideo = commerce && (!needsSource || home) && !!model?.capabilities.maxVideos
  useLayoutEffect(() => {
    panel.current?.scrollTo({ top: 0 })
    if (commerce && (view === "history" || view === "templates") && !window.matchMedia("(min-width: 64rem)").matches) {
      rightCard.current?.scrollIntoView({ block: "start" })
    } else if (view !== "home") {
      editor.current?.scrollTo({ top: 0 })
    }
  }, [commerce, view, mode])

  function navigate(next: Exclude<View, "home">, replace = false, nextMode = mode) {
    const params = new URLSearchParams()
    if (next !== "demo") params.set("view", next)
    if (initial && nextMode === mode) params.set("edit", initial.id)
    else if (!commerce) params.set("mode", nextMode)
    const path = "/video/" + page + "?" + params.toString()
    if (window.location.pathname + window.location.search !== path) {
      if (replace) window.history.replaceState(null, "", path)
      else window.history.pushState(null, "", path)
    }
  }
  const { request, busy, dialog } = useVideoSubmission(() => { setRefresh(n => n + 1); navigate("history", true) })
  const locked = busy || !!uploading
  const quote = estimateVideo(draft, model)
  const missing = validateTool(draft, model)
  function changeModel(next: StudioModel) {
    if (locked) return
    try { setDraft(changeToolModel(draft, next)) } catch (e) { toast.error((e as Error).message) }
  }
  function chooseMode(next: ReplicateMode) {
    if (locked) return
    if (next !== mode) setNewDraft(applyReplicateMode(draft, next))
    navigate("demo", true, next)
  }
  function chooseStyle(styleId: MarketingStyleId) {
    if (!locked) setDraft({ ...draft, brief: { ...brief, styleId } })
  }
  function edit(row: Work) {
    if (locked) return
    if (initial?.id !== row.id) {
      router.push(videoWorkspaceUrl(page, null, row.id), { scroll: false })
      return
    }
    const source = models.find(m => m.id === row.modelId)
    setDraft(toolDraft(page, source, workDraft(row)))
    navigate(commerce ? "studio" : "demo")
  }
  async function add(files: File[], role: AssetRole | "references") {
    if (operation.current || busy || !files.length) return
    const entries = files.map(file => {
      const target: AssetRole = role === "references" ? (file.type === "video/mp4" ? "video" : "extra") : role
      return { file, role: target }
    })
    if (entries.some(e => e.role === "video" ? e.file.type !== "video/mp4" : !["image/png", "image/webp", "image/jpeg"].includes(e.file.type))) {
      toast.error("请选择支持的 JPG、PNG、WebP 图片或 MP4 视频"); return
    }
    const videos = entries.filter(e => e.role === "video").length
    const extra = entries.filter(e => e.role === "extra").length
    if (videos && (!canUploadVideo || (role === "references" && !allowExtraVideo))) {
      toast.error("当前模型或上传位置不支持参考视频"); return
    }
    if (videos > 1 || ((role === "productImage" || role === "characterImage" || usesFrameSlots) && files.length > 1)) {
      toast.error("此位置每次选择一份素材"); return
    }
    if (extra && (draft.input.images?.length ?? 0) + extra > (model?.capabilities.maxImages ?? 10)) {
      toast.error("参考图数量已达模型上限"); return
    }
    operation.current = true
    let next = draft
    try {
      for (const { file, role: target } of entries) {
        setUploading("正在上传 " + file.name)
        const uploaded = await uploadMedia(file)
        if (target === "video") {
          next = attachToolVideo(next, model, { url: uploaded.url, seconds: uploaded.durationSeconds })
        } else next = attachToolImage(next, model, target, uploaded.url)
      }
    } catch (e) { toast.error(e instanceof Error ? e.message : "上传失败") }
    finally { setDraft(next); setUploading(""); operation.current = false }
  }
  function remove(url: string, role: AssetRole) {
    if (locked) return
    if (role === "video") {
      setDraft({ ...draft, input: { ...draft.input, videos: [] }, brief: { ...brief, templateId: undefined } })
    } else if (role === "extra") setDraft({ ...draft, input: { ...draft.input, images: draft.input.images?.filter(v => v !== url) } })
    else setDraft(attachToolImage(draft, model, role, undefined))
  }
  const otherImages = (draft.input.images ?? []).filter(v => v !== brief.productImage && v !== brief.characterImage)
  function tile(role: AssetRole, title: string, compact = false, hint?: string) {
    let urls: string[]
    if (role === "video") urls = (draft.input.videos ?? []).map(v => v.url)
    else if (role === "extra") urls = otherImages
    else {
      const url = role === "firstFrame" || role === "lastFrame" ? draft.input[role] : brief[role]
      urls = url ? [url] : []
    }
    const videoUnavailable = role === "video" && !canUploadVideo
    const message = !commerce && videoUnavailable ? (model ? "当前模型不支持参考视频。请切换到支持参考视频的模型，或继续编辑当前草稿。" : "请先选择支持参考视频的模型。") : undefined
    return <ToolUpload role={role} title={title} hint={hint} urls={urls} compact={compact} tall={!commerce} multiple={role === "extra"}
      unavailableMessage={message} disabled={videoUnavailable || (!!model && (role === "characterImage" || role === "extra") && model.capabilities.maxImages === 0)}
      add={(files, role) => void add(files, role)} remove={remove} />
  }
  const pinScope = "video:" + userId
  const settings = <div className="flex min-w-0 flex-wrap items-center gap-0.5">{model
    ? <VideoComposerControls models={allowed} model={model} draft={draft} pinScope={pinScope} disabled={locked} onChange={setDraft} onModelChange={changeModel} />
    : !!allowed.length && <ModelPickerPopover label="视频模型" models={allowed} value="" pinScope={pinScope} disabled={locked}
        onChange={id => { const next = allowed.find(m => m.id === id); if (next) changeModel(next) }} />}</div>
  const cta = <TooltipHint text="查看按秒报价" disabledTarget={locked || !!missing}>
    <Button type="button" disabled={locked || !!missing} onClick={() => void request([forToolSubmission(draft)])}
      className={home ? "h-10 rounded-xl px-4 sm:h-24 sm:w-24 sm:flex-col" : "h-11 w-full rounded-xl"}>
      {locked ? <LoaderCircle className="size-4 animate-spin" /> : <ArrowUp className="size-4" />}生成
      {model && <span className="text-xs opacity-80">{quote == null ? "待报价" : quote + " 积分"}</span>}</Button>
  </TooltipHint>
  const status = uploading || (!model ? (allowed.length ? "请选择当前可用的视频模型" : missing) : "")
  const notice = status && <div role="status" className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">{status}
    {!uploading && !allowed.length && showModelSettings && <Link href="/admin/video-models" className="text-primary hover:underline">配置视频模型</Link>}</div>
  const prompt = <Textarea aria-label="补充要求" maxLength={16000} value={draft.prompt}
    onChange={e => setDraft({ ...draft, prompt: e.target.value })} placeholder={commerce ? "补充要求：填写商品名称、卖点和拍摄要求…" : "描述主体、动作和想拍的镜头…"}
    className={"min-h-20 min-w-0 resize-y rounded-xl bg-muted/60 p-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring " + (home ? "w-full flex-1" : "w-full")} />
  const picker = <StylePicker id={brief.styleId} select={chooseStyle} compact={home} />
  const references = <ReferenceFiles allowImages={!model || model.capabilities.maxImages > 0} allowVideo={allowExtraVideo}
    images={otherImages} video={home || !needsSource ? draft.input.videos?.[0]?.url : undefined}
    add={files => void add(files, "references")} remove={remove} />
  return <main className="absolute inset-x-0 top-16 bottom-0 overflow-y-auto" ref={editor}>
    {home ? <div className="mx-auto max-w-[106rem] space-y-6 px-4 py-5 sm:px-7 lg:py-7">
      <MarketingHero />
      <h2 className="text-center text-2xl font-semibold tracking-tight sm:text-3xl">创作你的营销视频</h2>
      <fieldset disabled={locked} className="mx-auto max-w-[76rem] space-y-3 rounded-3xl border bg-card p-3 shadow-sm sm:p-4">
        <div className="flex flex-wrap items-stretch gap-2 sm:flex-nowrap">{picker}{tile("productImage", "商品", true)}{tile("characterImage", "角色", true)}
          <div className="order-1 flex basis-full sm:order-none sm:min-w-0 sm:flex-1">{prompt}</div><div className="order-2 ml-auto self-center sm:order-none">{cta}</div></div>
        <div className="flex flex-wrap items-center gap-2"><span className="inline-flex items-center gap-1 text-xs font-medium text-primary"><Film className="size-4" />视频生成</span>{references}{settings}{notice}</div>
      </fieldset>
      <nav aria-label="营销工具入口" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        <Link href="/video/commerce?view=history" onNavigate={event => { event.preventDefault(); navigate("history") }}
          className="col-span-2 flex min-h-24 flex-col items-start justify-between gap-2 overflow-hidden rounded-xl border bg-muted/50 px-3 py-2 text-sm font-medium hover:bg-muted sm:col-span-1 sm:p-3">
          <span className="inline-flex items-center gap-1">生成历史<ChevronDown className="size-3.5 -rotate-90" /></span>
          <Image unoptimized src="/video-studio/tools/history.webp" width={265} height={64} alt="" className="h-10 w-auto max-w-full self-center object-contain sm:h-12" />
        </Link>
        {shortcuts.map(card => <Link key={card.name} href={card.mode ? "/video/replicate?mode=" + card.mode : "/video/commerce?view=studio"} aria-disabled={locked || undefined}
          onNavigate={event => {
            if (locked || !card.mode) event.preventDefault()
            if (!locked && !card.mode) navigate("studio")
          }}
          className="group relative min-h-24 overflow-hidden rounded-xl text-left aria-disabled:opacity-50 sm:min-h-28">
          <Image unoptimized fill src={card.cover} alt="" sizes="(min-width: 1024px) 20vw, 50vw" className="object-cover transition-transform group-hover:scale-105" />
          <span className="absolute inset-0 flex flex-col justify-end bg-gradient-to-t from-black/85 via-black/15 to-transparent p-3 text-white">
            <strong className="text-sm">{card.name}</strong></span></Link>)}
      </nav>
      <ShowcaseGallery />
    </div> : <div className="grid min-h-full gap-4 p-3 sm:p-5 lg:h-full lg:grid-cols-[minmax(18rem,25rem)_minmax(0,1fr)]">
      <fieldset disabled={locked} className="flex min-h-0 min-w-0 flex-col gap-4 rounded-3xl border bg-card p-3 sm:p-4">
        {!commerce && <div role="group" aria-label="复刻方式" className="flex rounded-xl bg-muted p-1">{replicateModes.map(id =>
            <button type="button" key={id} onClick={() => chooseMode(id)} aria-pressed={mode === id} className={"min-w-0 flex-1 rounded-lg py-2 text-sm font-medium " + (id === mode ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground")}>{replication[id].name}</button>)}</div>}
        <div className="min-h-0 flex-1 space-y-4 lg:overflow-auto">
          {commerce && picker}
          {needsSource && tile("video", "源视频", false, "上传 MP4 作为源视频")}
          {!commerce && tile("video", "参考视频", false, "上传 MP4 作为动作和节奏参考")}
          {commerce ? <div className="grid grid-cols-2 gap-2">{tile("productImage", "商品图")}{tile("characterImage", "角色图")}</div> :
            usesFrameSlots ? <div className="grid grid-cols-2 gap-2">{tile("firstFrame", "首帧")}{tile("lastFrame", "尾帧")}</div> :
              tile("extra", replication[mode].image, false, replication[mode].hint)}
          <label className="grid gap-2 text-sm font-medium">补充要求{prompt}</label>
          {commerce && references}
        </div>
        <div className="mt-auto space-y-2">{settings}{notice}{model && missing && !(commerce && !brief.productImage) && <p className="text-xs text-muted-foreground">{missing}</p>}{cta}</div>
      </fieldset>
      <section ref={rightCard} aria-label={commerce ? "营销工具内容" : "视频复刻内容"}
        className={"flex min-w-0 scroll-mt-3 flex-col overflow-hidden rounded-3xl border bg-card sm:scroll-mt-5 " + (commerce ? "min-h-[calc(100dvh-4rem)] lg:min-h-0" : "min-h-0")}>
        <div className="flex shrink-0 items-center gap-1 px-3 pt-3 pb-2">
          <Button size="sm" variant={showHistory ? "secondary" : "ghost"} onClick={() => navigate("history")} aria-pressed={showHistory}>生成历史</Button>
          <Button size="sm" variant={view === "templates" ? "secondary" : "ghost"} onClick={() => navigate("templates")} aria-pressed={view === "templates"}>模板</Button>
        </div>
        <div ref={panel} className="scrollbar-hide min-h-0 flex-1 px-3 pb-3 lg:overflow-y-auto">
          {showHistory ? <VideoWorks scenario={page} models={historyModels} refresh={refresh} onEdit={edit} onRetry={row => void request([workDraft(row)])} /> :
            view === "demo" ? <ReplicateGallery mode={mode} /> : <ShowcaseGallery videosOnly />}
        </div>
      </section>
    </div>}
    {dialog}
  </main>
}
