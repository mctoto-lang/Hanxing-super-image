"use client"

import { useRef, useState } from "react"
import Image from "next/image"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { ArrowLeft, ArrowUp, Check, ChevronDown, Film, History, LoaderCircle, ShoppingBag, Sparkles } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { selectVideoTemplateAction } from "@/server/actions/video-sources"
import type { VideoDraft } from "@/server/services/video-tasks"
import type { StudioTemplate } from "@/lib/video/templates"
import { marketing, marketingTools, replicateModes, replication, type MarketingStyleId, type MarketingTool, type ReplicateMode } from "@/lib/video/workflows"
import { SourcePicker } from "./inputs"
import { fieldClass, uploadMedia, type Source, type StudioModel } from "./common"
import { estimateVideo } from "./draft"
import { workDraft, type Work } from "./result-card"
import { useVideoSubmission } from "./submission"
import { VideoWorks } from "./works"
import { attachToolImage, attachToolVideo, changeToolModel, forToolSubmission, needsVideo, toolDraft, validateTool, type ToolPage } from "./tool-draft"
import { AddReferences, ToolSettings, ToolUpload, type AssetRole } from "./tool-inputs"
import { MarketingHero, ReplicateGallery, StyleGallery, StylePicker } from "./tool-templates"

type View = "home" | "templates" | "history"
export function VideoToolWorkspace({ page, models, historyModels, sources, initialEdit, showModelSettings, toolHistory }: {
  page: ToolPage; models: StudioModel[]; historyModels: Pick<StudioModel, "id" | "displayName">[]
  sources: Source[]; initialEdit?: Work; showModelSettings: boolean; toolHistory?: boolean
}) {
  const commerce = page === "commerce"
  const search = useSearchParams()
  const initial = initialEdit?.scenario === page ? initialEdit : undefined
  const view: View = search.get("view") === "history" || (search.has("c") && toolHistory) ? "history" :
    search.get("view") === "studio" || (initial && search.has("edit")) || !commerce ? "templates" : "home"
  const home = commerce && view === "home"
  const [draft, setDraft] = useState<VideoDraft>(() => {
    const model = models.find(m => m.id === initial?.modelId) ?? models.find(m => commerce || m.capabilities.maxVideos > 0)
    const saved = initial ? workDraft(initial) : undefined
    const value = toolDraft(page, model, saved)
    if (!initial && !commerce) value.brief = { replicateMode: "subject" }
    return value
  })
  const [preview, setPreview] = useState(initial?.brief?.templateId)
  const [uploading, setUploading] = useState("")
  const [refresh, setRefresh] = useState(0)
  const operation = useRef(false)
  const editor = useRef<HTMLDivElement>(null)
  const brief = draft.brief ?? {}
  const tool = brief.marketingTool ?? "ad"
  const mode = brief.replicateMode ?? (tool === "swap" ? "subject" : "creative")
  const allowed = models.filter(m => !needsVideo(page, tool) || m.capabilities.maxVideos > 0)
  const model = allowed.find(m => m.id === draft.modelId)
  function navigate(next: View, replace = false) {
    const path = "/video/" + page + (next === "history" ? "?view=history" : next === "templates" && commerce ? "?view=studio" : "")
    if (window.location.pathname + window.location.search !== path) {
      if (replace) window.history.replaceState(null, "", path)
      else window.history.pushState(null, "", path)
    }
    editor.current?.scrollTo({ top: 0 })
  }
  const { request, busy, dialog } = useVideoSubmission(() => { setRefresh(n => n + 1); navigate("history", true) })
  const locked = busy || !!uploading
  const quote = estimateVideo(draft, model)
  const missing = validateTool(draft, model)
  function patchBrief(fields: NonNullable<VideoDraft["brief"]>) { setDraft(d => ({ ...d, brief: { ...d.brief, ...fields } })) }
  function changeModel(id: string) {
    const next = allowed.find(m => m.id === id)
    if (!next || locked) return
    try { setDraft(changeToolModel(draft, next)) } catch (e) { toast.error((e as Error).message) }
  }
  function changeTool(nextTool: MarketingTool) {
    if (locked) return
    const eligible = models.filter(m => !needsVideo(page, nextTool) || m.capabilities.maxVideos > 0)
    const nextModel = eligible.find(m => m.id === draft.modelId) ?? eligible[0]
    try {
      const next = nextModel ? changeToolModel(draft, nextModel) : { ...draft, modelId: "" }
      setDraft({ ...next, brief: { ...next.brief, marketingTool: nextTool } })
      setPreview(undefined); navigate("templates")
    } catch (e) { toast.error((e as Error).message) }
  }
  function chooseMode(next: ReplicateMode) {
    if (locked) return
    if (next !== mode) { patchBrief({ replicateMode: next, templateId: undefined }); setPreview(undefined) }
    navigate("templates", true)
  }
  function chooseStyle(styleId: MarketingStyleId) {
    if (!locked) patchBrief({ styleId })
  }
  function edit(row: Work) {
    if (locked) return
    const source = models.find(m => m.id === row.modelId)
    setDraft(toolDraft(page, source, workDraft(row)))
    setPreview(row.brief?.templateId); navigate("templates")
  }
  async function add(files: File[], role: AssetRole) {
    if (operation.current || busy || !files.length) return
    if (role !== "extra" && files.length > 1) { toast.error("此位置每次选择一份素材"); return }
    const supported = role === "video" ? ["video/mp4"] : ["image/png", "image/webp", "image/jpeg"]
    if (files.some(f => !supported.includes(f.type))) { toast.error(role === "video" ? "请上传 MP4 视频" : "请上传 JPG、PNG 或 WebP 图片"); return }
    if (role === "extra" && (draft.input.images?.length ?? 0) + files.length > (model?.capabilities.maxImages ?? 10)) {
      toast.error("参考图数量已达模型上限"); return
    }
    operation.current = true
    let next = draft
    try {
      for (const file of files) {
        setUploading("正在上传 " + file.name)
        const uploaded = await uploadMedia(file)
        if (role === "video") {
          next = attachToolVideo(next, model, { url: uploaded.url, seconds: uploaded.durationSeconds })
          setPreview(undefined)
        } else next = attachToolImage(next, model, role, uploaded.url)
      }
    } catch (e) { toast.error(e instanceof Error ? e.message : "上传失败") }
    finally { setDraft(next); setUploading(""); operation.current = false }
  }
  function remove(url: string, role: AssetRole) {
    if (locked) return
    if (role === "video") {
      setDraft({ ...draft, input: { ...draft.input, videos: [] }, brief: { ...brief, templateId: undefined } }); setPreview(undefined)
    } else if (role === "extra") setDraft({ ...draft, input: { ...draft.input, images: draft.input.images?.filter(v => v !== url) } })
    else setDraft(attachToolImage(draft, model, role, undefined))
  }
  async function chooseTemplate(item: StudioTemplate) {
    if (operation.current || busy) return
    setPreview(item.id)
    if (!model) { toast.info("启用支持参考视频的模型后可引用此模板"); return }
    if (model.name === "wan-3.0" && Math.ceil(item.seconds ?? 0) > 15) { toast.info("此原片超过 Wan 的 15 秒参考上限，可切换模型或上传较短的源视频"); return }
    if (brief.templateId === item.id && draft.input.videos?.length) return
    operation.current = true; setUploading("正在导入模板源视频…")
    try {
      const result = await selectVideoTemplateAction(item.id)
      if (!result.ok) throw new Error(result.error)
      const { url, durationSeconds } = result.data
      setDraft(attachToolVideo(draft, model, { url, seconds: durationSeconds }, item.id))
      toast.success("已添加模板源视频")
    } catch (e) { toast.error(e instanceof Error ? e.message : "导入失败") }
    finally { setUploading(""); operation.current = false }
  }
  const otherImages = (draft.input.images ?? []).filter(v => v !== brief.productImage && v !== brief.characterImage)
  const fromLibrary = <SourcePicker sources={commerce ? sources : sources.filter(s => s === "asset")}
    onBusy={b => { operation.current = b; setUploading(b ? "正在导入素材…" : "") }} select={(name, url) => {
      try {
        const next = url ? attachToolImage(draft, model, commerce ? "productImage" : "extra", url) : draft
        setDraft({ ...next, brief: { ...next.brief, ...(name && commerce ? { product: name } : {}) } })
        if (!url) toast.info("此商品没有主图，请上传商品图")
      } catch (e) { toast.error((e as Error).message) }
    }} />
  function tile(role: AssetRole, title: string, compact = false, hint?: string) {
    const urls = role === "video" ? (draft.input.videos ?? []).map(v => v.url) : role === "extra" ? otherImages : brief[role] ? [brief[role]!] : []
    return <ToolUpload role={role} title={title} hint={hint} urls={urls} compact={compact} tall={!commerce} multiple={role === "extra"}
      disabled={!!model && ((role === "characterImage" || role === "extra") ? model.capabilities.maxImages === 0 : role === "video" && !model.capabilities.maxVideos)}
      add={(files, role) => void add(files, role)} remove={remove} />
  }
  const settings = <ToolSettings models={allowed} model={model} draft={draft} change={setDraft} changeModel={changeModel} />
  const cta = <Button type="button" title={missing || "查看按秒报价"} disabled={locked || !!missing} onClick={() => void request([forToolSubmission(draft)])}
    className={home ? "h-10 rounded-xl px-4 sm:h-24 sm:w-24 sm:flex-col" : "h-11 w-full rounded-xl"}>
    {locked ? <LoaderCircle className="size-4 animate-spin" /> : <ArrowUp className="size-4" />}生成
    {model && <span className="text-xs opacity-80">{quote == null ? "待报价" : quote + " 积分"}</span>}</Button>
  const status = uploading || (!model ? (allowed.length ? "请选择当前可用的视频模型" : missing) : "")
  const notice = status && <div role="status" className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">{status}
    {!uploading && !allowed.length && showModelSettings && <Link href="/admin/video-models" className="text-primary hover:underline">配置视频模型</Link>}</div>
  const prompt = <textarea aria-label={commerce ? "营销视频要求" : "补充要求"} maxLength={16000} value={draft.prompt}
    onChange={e => setDraft({ ...draft, prompt: e.target.value })} placeholder={commerce ? "描述商品、使用场景和想拍的镜头…" : mode === "creative" ? "描述想保留的创意，以及需要改编的内容…" : "描述希望替换的内容或保留的动作…"}
    className={"min-h-20 min-w-0 resize-y rounded-xl bg-muted/60 p-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring " + (home ? "w-full flex-1" : "w-full")} />
  const picker = <StylePicker id={brief.styleId} select={chooseStyle} compact={home} />
  const library = <AddReferences>{commerce && !needsVideo(page, tool) && !!model?.capabilities.maxVideos && tile("video", "参考视频")}
    {tile("extra", "其他参考图")}{fromLibrary}</AddReferences>
  const toolSelect = <Popover><PopoverTrigger className="flex w-full items-center gap-2 rounded-xl bg-muted/50 px-3 py-2 text-sm font-medium">
    <ShoppingBag className="size-4" />{marketing[tool].name}<ChevronDown className="ml-auto size-4" /></PopoverTrigger>
    <PopoverContent align="start" className="w-64 p-1">{marketingTools.map(id => <button key={id} type="button" onClick={() => changeTool(id)}
      className="flex w-full items-center gap-2 rounded-md p-2 text-left hover:bg-muted">
      <Image unoptimized src={marketing[id].cover} width={68} height={44} alt="" className="h-10 w-16 rounded object-cover" />
      <span className="text-sm">{marketing[id].name}</span>{id === tool && <Check className="ml-auto size-4" />}</button>)}</PopoverContent></Popover>
  return <main className="absolute inset-x-0 top-16 bottom-0 overflow-y-auto" ref={editor}>
    {home ? <div className="mx-auto max-w-[106rem] space-y-6 px-4 py-5 sm:px-7 lg:py-7">
      <MarketingHero />
      <h2 className="text-center text-2xl font-semibold tracking-tight sm:text-3xl">创作你的营销视频</h2>
      <fieldset disabled={locked} className="mx-auto max-w-[76rem] space-y-3 rounded-3xl border bg-card p-3 shadow-sm sm:p-4">
        <div className="flex flex-wrap items-stretch gap-2 sm:flex-nowrap">{picker}{tile("productImage", "商品", true)}{tile("characterImage", "角色", true)}
          <div className="order-1 flex basis-full sm:order-none sm:min-w-0 sm:flex-1">{prompt}</div><div className="order-2 ml-auto self-center sm:order-none">{cta}</div></div>
        <div className="flex flex-wrap items-center gap-2"><span className="inline-flex items-center gap-1 text-xs font-medium text-primary"><Film className="size-4" />视频生成</span>{library}{settings}{notice}</div>
      </fieldset>
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <button type="button" onClick={() => navigate("history")} className="flex min-h-24 flex-col items-start justify-between gap-2 overflow-hidden rounded-xl border bg-muted/50 px-3 py-2 text-sm font-medium hover:bg-muted sm:p-3">
          <span className="inline-flex items-center gap-1">生成历史<ChevronDown className="size-3.5 -rotate-90" /></span>
          <Image unoptimized src="/video-studio/tools/history.webp" width={265} height={64} alt="" className="h-10 w-auto max-w-full self-center object-contain sm:h-12" />
        </button>
        {(["replicate","swap","ad"] as const).map(id => <button key={id} type="button" disabled={locked} onClick={() => changeTool(id)}
          className="group relative min-h-24 overflow-hidden rounded-xl text-left sm:min-h-28">
          <Image unoptimized fill src={marketing[id].cover} alt="" className="object-cover transition-transform group-hover:scale-105" />
          <span className="absolute inset-0 flex flex-col justify-end bg-gradient-to-t from-black/85 via-black/15 to-transparent p-3 text-white">
            <strong className="text-sm">{marketing[id].name}</strong><small>{marketing[id].description}</small></span></button>)}
      </div>
      <StyleGallery current={brief.styleId ?? "general"} onSelect={id => { chooseStyle(id); navigate("templates") }} />
    </div> : <div className="grid min-h-full gap-4 p-3 sm:p-5 lg:h-full lg:grid-cols-[minmax(18rem,25rem)_minmax(0,1fr)]">
      <fieldset disabled={locked} className="flex min-h-0 min-w-0 flex-col gap-4 rounded-3xl border bg-card p-3 sm:p-4">
        {commerce ? <><button type="button" onClick={() => navigate("home")} className="inline-flex w-fit items-center gap-1 text-xs text-muted-foreground"><ArrowLeft className="size-4" />营销工具</button>{toolSelect}</> :
          <div role="group" aria-label="复刻方式" className="flex rounded-xl bg-muted p-1">{replicateModes.map(id =>
            <button type="button" key={id} onClick={() => chooseMode(id)} aria-pressed={mode === id} className={"min-w-0 flex-1 rounded-lg py-2 text-sm font-medium " + (id === mode ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground")}>{replication[id].name}</button>)}</div>}
        <div className="min-h-0 flex-1 space-y-4 lg:overflow-auto">
          {commerce && picker}
          {needsVideo(page, tool) && tile("video", "源视频", false, "上传 MP4，或选择右侧模板")}
          {commerce ? <div className="grid grid-cols-2 gap-2">{tile("productImage", "商品图")}{tile("characterImage", "角色图")}</div> :
            tile("extra", replication[mode].image, false, replication[mode].hint)}
          {commerce && <div className="grid gap-2">
            <input aria-label="商品名称" placeholder="商品名称" value={brief.product ?? ""} maxLength={300} onChange={e => patchBrief({ product: e.target.value })} className={fieldClass} />
            <input aria-label="商品卖点" placeholder="已确认的商品卖点" value={brief.sellingPoints ?? ""} maxLength={2000} onChange={e => patchBrief({ sellingPoints: e.target.value })} className={fieldClass} /></div>}
          <label className="grid gap-2 text-sm font-medium">补充要求{prompt}</label>
          {commerce ? library : fromLibrary}
          {commerce && <details className="space-y-2 text-xs text-muted-foreground"><summary className="cursor-pointer">英文发布文案</summary>
            <textarea lang="en" aria-label="英文发布文案" maxLength={4000} value={draft.publishCopy ?? ""} onChange={e => setDraft({ ...draft, publishCopy: e.target.value })}
              className={fieldClass + " h-16 py-2"} placeholder="Write a caption for this video…" /></details>}
        </div>
        <div className="mt-auto space-y-2">{settings}{notice}{model && missing && <p className="text-xs text-muted-foreground">{missing}</p>}{cta}</div>
      </fieldset>
      <div className="min-w-0 space-y-3 rounded-2xl py-1 lg:overflow-y-auto lg:px-2">
        <div className="flex items-center justify-end gap-1">
          {(["templates","history"] as const).map(v => <Button size="sm" key={v} variant={view === v ? "secondary" : "ghost"} onClick={() => navigate(v)}
            aria-pressed={view === v}>{v === "history" ? <History className="size-3.5" /> : <Sparkles className="size-3.5" />}{v === "history" ? "生成历史" : "模板"}</Button>)}
        </div>
        {view === "history" ? <VideoWorks scenario={page} models={historyModels} refresh={refresh} onEdit={edit} onRetry={row => void request([workDraft(row)])} /> :
          needsVideo(page, tool) ? <ReplicateGallery mode={mode} selected={preview ?? brief.templateId} choose={item => void chooseTemplate(item)} updating={locked} /> :
            <StyleGallery current={brief.styleId ?? "general"} onSelect={chooseStyle} />}
      </div>
    </div>}
    {dialog}
  </main>
}
