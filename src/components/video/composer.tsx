"use client"

import { Textarea } from "@/components/ui/textarea"
import { Input } from "@/components/ui/input"
import { SelectField } from "@/components/ui/select"
import { TooltipHint } from "@/components/ui/tooltip"
import { useRef, useState, type MouseEvent } from "react"
import Image from "next/image"
import { AudioLines, Check, LoaderCircle, Plus, Sparkle, X } from "lucide-react"
import { toast } from "sonner"
import { useHydrated } from "@/hooks/use-hydrated"
import { GenerationComposer } from "@/components/create/generation-composer"
import { ReferenceUploadButton } from "@/components/create/reference-upload-button"
import { PromptInputBody, PromptInputFooter, PromptInputSubmit, PromptInputTextarea, PromptInputTools } from "@/components/ui/ai-chat-input"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import type { VideoDraft } from "@/server/services/video-tasks"
import { VideoComposerControls, type GenerationCountControl } from "./composer-controls"
import { SourcePicker } from "./inputs"
import { VideoPlayer } from "./player"
import { uploadMedia, type StudioModel, type Source } from "./common"
import { adaptDraft, appendMedium, applyVideoPreset, commerceTemplates, estimateVideo, materialCount, presets, referenceMode, supportsReferences, type ReferenceMode, type FrameSlot, type Medium } from "./draft"

const imageTypes = "image/jpeg,image/png,image/webp"

export function VideoComposer({ draft, models, sources = [], onChange, onSubmit, busy = false, onBusyChange,
  mode: purpose = "generate", library = [], showPresets = true, pinScope, count }: {
  draft: VideoDraft; models: StudioModel[]; sources?: Source[]; onChange: (row: VideoDraft) => void
  onSubmit: () => void; busy?: boolean; onBusyChange?: (busy: boolean) => void; mode?: "generate" | "edit"
  library?: (Medium & { name: string })[]; showPresets?: boolean
  pinScope?: string; count?: GenerationCountControl
}) {
  const model = models.find((m) => m.id === draft.modelId)!
  const cap = model.capabilities
  const mode = referenceMode(draft, cap)
  const [settings, setSettings] = useState(draft.scenario === "commerce" || (purpose === "edit" && library.length > 0))
  const [pending, setPending] = useState<VideoDraft | null>(null)
  const ready = useHydrated()
  const [upload, setUpload] = useState("")
  const [importing, setImporting] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const fileSlot = useRef<FrameSlot | undefined>(undefined)
  const lock = useRef(false)
  const blocked = !ready || busy || !!upload || importing
  const credit = estimateVideo(draft, model)
  const brief = draft.brief ?? {}
  const set = (patch: Partial<VideoDraft>) => onChange({ ...draft, ...patch })
  const copyBrief = (patch: Partial<typeof brief>) => set({ brief: { ...brief, ...patch } })
  const template = brief.template && Object.hasOwn(commerceTemplates, brief.template) ? brief.template as keyof typeof commerceTemplates : "商品展示"
  const images = draft.input.images ?? []
  const videos = draft.input.videos ?? []
  const audios = draft.input.audios ?? []
  const clips = videos.map((v, i) => ({ url: v.url, title: "参考视频 " + (i + 1) }))

  function changeModelOrMode(nextModel: StudioModel, nextMode: ReferenceMode) {
    const next = adaptDraft(draft, nextModel, nextMode)
    if (materialCount(next.input) < materialCount(draft.input) || (draft.input.seed != null && next.input.seed == null)) {
      setPending(next)
    } else onChange(next)
  }
  function chooseFiles(slot?: FrameSlot) {
    fileSlot.current = slot
    picker.current?.click()
  }
  function chooseFrame(event: MouseEvent<HTMLButtonElement>) {
    chooseFiles(event.currentTarget.dataset.frame as FrameSlot)
  }
  async function addFiles(files: File[], slot?: FrameSlot) {
    if (blocked || lock.current || !files.length) return
    const types = accept.split(",")
    let validated = draft.input
    try {
      for (const file of files) {
        if (!types.includes(file.type)) throw new Error("当前模式不支持此文件格式")
        validated = appendMedium(validated, { url: file.name, contentType: file.type }, cap, mode, slot)
      }
    } catch (e) { toast.error(e instanceof Error ? e.message : "素材不兼容"); return }
    lock.current = true
    onBusyChange?.(true)
    let input = draft.input
    try {
      for (const [index, file] of files.entries()) {
        setUpload("上传 " + (index + 1) + "/" + files.length + " · " + file.name)
        input = appendMedium(input, await uploadMedia(file), cap, mode, slot)
      }
    } catch (e) { toast.error(e instanceof Error ? e.message : "素材上传失败") }
    finally {
      if (input !== draft.input) set({ input })
      lock.current = false
      setUpload("")
      onBusyChange?.(false)
    }
  }
  function importMedium(media: Medium, product?: string) {
    try {
      const input = appendMedium(draft.input, media, cap, mode)
      set({ input, brief: product ? { ...brief, product } : brief })
    } catch (e) { toast.error(e instanceof Error ? e.message : "素材不兼容") }
  }
  function removeButton(label: string, remove: () => void) {
    return <button type="button" aria-label={"移除" + label} onClick={remove}
      className="absolute -right-1 -top-1 z-10 grid size-5 place-items-center rounded-full border bg-background shadow-sm hover:bg-accent"><X className="size-3" /></button>
  }
  const accept = [mode === "frames" || cap.maxImages ? imageTypes : "", mode === "references" && cap.maxVideos ? "video/mp4" : "",
    mode === "references" && cap.maxAudios ? "audio/mpeg" : ""].filter(Boolean).join(",")
  const tile = "relative size-14 shrink-0 rounded-lg border bg-muted/40"
  const addClass = "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-dashed px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
  return <>
    <fieldset disabled={blocked} className="min-w-0">
      <GenerationComposer status={busy ? "submitted" : "ready"} resetOnSubmit={false}
        onFiles={(files) => void addFiles(files)} acceptPaste={(file) => /^(image|audio|video)\//.test(file.type)}
        onSubmit={() => { if (!blocked) onSubmit() }}>
        <input ref={picker} hidden type="file" accept={accept} multiple={mode === "references"}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ""
            const slot = fileSlot.current
            fileSlot.current = undefined
            void addFiles(files, slot)
          }} />
        <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 pt-3">
          {mode === "frames" ? (["firstFrame", "lastFrame"] as const).map((slot, i) => {
            const url = draft.input[slot]
            const label = i === 0 ? "首帧" : "尾帧"
            return url ? <div key={slot} className={tile}>
              <TooltipHint text={"替换" + label}>
                <button type="button" data-frame={slot} onClick={chooseFrame} aria-label={"替换" + label}
                  className="group absolute inset-0 overflow-hidden rounded-lg focus-visible:outline-2 focus-visible:outline-ring">
                  <Image src={url} alt={label} fill unoptimized className="object-cover" />
                  <span className="absolute inset-x-0 bottom-0 bg-black/60 text-center text-[10px] text-white group-hover:bg-black/80">{label}</span>
                </button>
              </TooltipHint>
              {removeButton(label, () => set({ input: { ...draft.input, [slot]: undefined } }))}
            </div> : <button type="button" key={slot} className={addClass} data-frame={slot} onClick={chooseFrame} aria-label={"上传" + label}>
              <Plus className="size-3.5" />{label}</button>
          }) : <>
            <ReferenceUploadButton label="上传参考素材" tooltip={accept ? "上传参考素材" : "当前模型无法使用参考素材"}
              disabled={blocked || !accept} uploading={!!upload} onClick={() => chooseFiles()} />
            {images.map((url, i) => <div key={url + i} className={tile}>
              <Image src={url} alt={"参考图 " + (i + 1)} fill unoptimized className="rounded-lg object-cover" />
              {removeButton("参考图 " + (i + 1), () => set({ input: { ...draft.input, images: images.filter((_, index) => i !== index) } }))}
            </div>)}
            {clips.map((clip, i) => <div key={clip.url + i} className={tile}>
              <div className="size-full overflow-hidden rounded-lg"><VideoPlayer clip={clip} clips={clips} thumbnail /></div>
              {removeButton(clip.title, () => set({ input: { ...draft.input, videos: videos.filter((_, index) => i !== index) } }))}
            </div>)}
            {audios.map((url, i) => <div key={url + i} className="relative flex max-w-48 items-center gap-1 rounded-lg border px-2 py-1.5">
              <AudioLines className="size-4 shrink-0" /><audio data-studio-media src={url} controls preload="none" aria-label={"参考音频 " + (i + 1)} className="h-9 w-32" />
              {removeButton("参考音频 " + (i + 1), () => set({ input: { ...draft.input, audios: audios.filter((_, index) => i !== index) } }))}
            </div>)}
          </>}
          {upload && <span role="status" className="inline-flex items-center gap-1 text-xs text-muted-foreground"><LoaderCircle className="size-3 animate-spin" />{upload}</span>}
        </div>
        <PromptInputBody><PromptInputTextarea aria-label="视频提示词" maxLength={16000} value={draft.prompt}
          onChange={(e) => set({ prompt: e.target.value })} placeholder={draft.scenario === "replicate" ?
            "描述想保留的镜头、节奏，以及要替换的主体…" : "描述你想拍的画面、主体动作和镜头运动…"} /></PromptInputBody>
        {purpose === "edit" && settings && <div className="mx-4 mb-2 max-h-56 space-y-3 overflow-y-auto rounded-xl bg-muted/45 p-3">
          {draft.scenario === "commerce" && <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-xs">商品名称<Input value={brief.product ?? ""} maxLength={300}
              onChange={(e) => copyBrief({ product: e.target.value })} /></label>
            <label className="space-y-1 text-xs">已确认的商品卖点<Input value={brief.sellingPoints ?? ""} maxLength={2000}
              onChange={(e) => copyBrief({ sellingPoints: e.target.value })} /></label>
            <label className="space-y-1 text-xs">带货镜头模板<SelectField
              label="带货镜头模板" className="w-full" value={template} onValueChange={value => copyBrief({ template: value })}
              items={Object.keys(commerceTemplates).map(name => ({ value: name, label: name }))} /></label>
            <button type="button" className="w-fit self-end rounded-md px-1 py-2 text-xs text-primary hover:underline" disabled={!brief.product?.trim() || !brief.sellingPoints?.trim()}
              onClick={() => set({ prompt: [brief.product, brief.sellingPoints, commerceTemplates[template]].join("。") })}>将模板写入提示词</button>
          </div>}
          {showPresets && <div className="flex flex-wrap gap-2">{presets.map((p) => <Button key={p.name} type="button" size="sm" variant="outline"
            onClick={() => onChange(applyVideoPreset(draft, p))}>{p.name}</Button>)}</div>}
          <label className="block space-y-1 text-xs">英文发布文案<span className="ml-2 text-muted-foreground">单独保存，用于商品页或社媒</span>
            <Textarea lang="en" maxLength={4000} className="mt-1 min-h-14" value={draft.publishCopy ?? ""}
              onChange={(e) => set({ publishCopy: e.target.value })} placeholder="Write a caption for this video…" /></label>
          {cap.supportsSeed && <label className="flex items-center gap-2 text-xs">随机种子<Input type="number" aria-label="随机种子"
            min={0} max={2147483647} placeholder="随机" className="max-w-32"
            value={draft.input.seed ?? ""} onChange={(e) => set({ input: { ...draft.input, seed: e.target.value ? Number(e.target.value) : undefined } })} /></label>}
          <SourcePicker sources={sources} onBusy={(value) => { setImporting(value); onBusyChange?.(value) }} select={(name, url) => {
            if (url) importMedium({ url, contentType: "image/jpeg" }, name)
            else { if (name) copyBrief({ product: name }); toast.info("此商品没有主图，请上传商品图") }
          }} />
          {!!library.length && <label className="block text-xs">已上传的批次素材<SelectField
            label="已上传的批次素材" className="w-full" value=""
            items={[{ value: "", label: "选择素材" }, ...library.map(a => ({ value: a.url, label: a.name }))]}
            onValueChange={url => { const asset = library.find(a => a.url === url); if (asset) importMedium(asset) }} /></label>}
        </div>}
        <PromptInputFooter>
          <PromptInputTools className="flex-1 gap-0.5 overflow-x-auto whitespace-nowrap scrollbar-hide [&>*]:shrink-0">
            <VideoComposerControls draft={draft} model={model} models={models} disabled={blocked}
              reference={{ mode, onChange: choice => changeModelOrMode(model, choice) }}
              pinScope={pinScope} count={count} settings={settings} onToggleSettings={purpose === "edit" ? () => setSettings(!settings) : undefined}
              onChange={onChange} onModelChange={next => changeModelOrMode(next, supportsReferences(next.capabilities) ? mode : "frames")} />
          </PromptInputTools>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <TooltipHint text="预计积分，提交前按秒报价" focusable>
              <span className="inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
                <Sparkle className="size-3.5 fill-primary text-primary" />{credit == null ? "待报价" : credit * (count?.value ?? 1) + " 积分"}</span>
            </TooltipHint>
            {purpose === "edit" ? <Button size="sm" type="submit" disabled={!draft.prompt.trim()}><Check className="size-3.5" />保存本行</Button> :
              <TooltipHint text="查看报价" disabledTarget={blocked || !draft.prompt.trim()}>
                <PromptInputSubmit aria-label="查看视频生成报价" disabled={blocked || !draft.prompt.trim()} />
              </TooltipHint>}
          </div>
        </PromptInputFooter>
      </GenerationComposer>
    </fieldset>
    <ConfirmDialog open={!!pending} onOpenChange={(open) => { if (!open) setPending(null) }} title="调整素材和参数"
      description={pending ? "当前选择将移除 " + (materialCount(draft.input) - materialCount(pending.input)) + " 个不兼容素材" +
        (draft.input.seed != null && pending.input.seed == null ? "，并清除随机种子" : "") + "。其余设置将保留。" : ""}
      confirmText="确认切换" onConfirm={() => { if (pending) onChange(pending); setPending(null) }} />
  </>
}
