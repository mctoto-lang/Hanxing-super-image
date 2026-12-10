"use client"

import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import { useRef, useState } from "react"
import { Plus, Trash2, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { importVideoBatchDrafts, materialProblem, type BatchAsset } from "./batch-import"
import { VideoComposer } from "./composer"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import { adaptDraft, estimateVideo, materialCount, referenceMode } from "./draft"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { VideoDraft } from "@/server/services/video-tasks"
import { uploadMedia, type StudioModel } from "./common"

export function VideoBatchEditor({ models, rows, defaults, onChange, onBusyChange }: {
  models: StudioModel[]; rows: VideoDraft[]; defaults: VideoDraft
  onChange: (rows: VideoDraft[]) => void; onBusyChange?: (value: boolean) => void
}) {
  const [editing, setEditing] = useState<{ index: number; draft: VideoDraft } | null>(null)
  const [replacement, setReplacement] = useState<VideoDraft[] | null>(null)
  const [rowBusy, setRowBusy] = useState(false)
  const [text, setText] = useState("")
  const [assets, setAssets] = useState<BatchAsset[]>([])
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const csvRef = useRef<HTMLInputElement>(null)
  function update(i: number, row: VideoDraft) { onChange(rows.map((r, index) => index === i ? row : r)) }
  function append(value: string) {
    try {
      const next = importVideoBatchDrafts(value, models, defaults, assets)
      const existing = rows.length === 1 && !rows[0]!.prompt && !Object.values(rows[0]!.input).some(Boolean) ? [] : rows
      if (existing.length + next.length > 100) throw new Error("每批最多 100 条任务")
      onChange([...existing, ...next])
      setText("")
      setMessage("已导入 " + next.length + " 行")
    } catch (e) { setMessage(e instanceof Error ? e.message : "导入失败") }
  }
  async function upload(files: File[]) {
    if (!files.length) return
    const saved = [...assets]
    setBusy(true); onBusyChange?.(true)
    try {
      if (new Set([...saved.map((f) => f.name), ...files.map((f) => f.name)]).size !== saved.length + files.length) {
        throw new Error("存在重名文件，请先更名，或使用已上传的素材")
      }
      for (const file of files) {
        setMessage("正在上传 " + file.name)
        saved.push({ ...await uploadMedia(file), name: file.name })
      }
      setMessage("已上传 " + files.length + " 个素材，可以在各行选择或按文件名导入")
    } catch (e) { setMessage(e instanceof Error ? e.message : "上传失败") }
    finally { setAssets(saved); setBusy(false); onBusyChange?.(false) }
  }
  function applyDefaults() {
    const model = models.find((m) => m.id === defaults.modelId)
    if (!model) return
    const next = rows.map((row) => adaptDraft({ ...row, requestedSeconds: defaults.requestedSeconds,
      requestedResolution: defaults.requestedResolution, aspectRatio: defaults.aspectRatio }, model, referenceMode(row, model.capabilities)))
    if (next.some((row, i) => materialCount(row.input) < materialCount(rows[i]!.input) ||
      (rows[i]!.input.seed != null && row.input.seed == null))) setReplacement(next)
    else onChange(next)
  }
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={() => fileRef.current?.click()}><Upload />上传本地素材</Button>
        <Button type="button" variant="outline" onClick={() => csvRef.current?.click()}>导入 CSV</Button>
        <Button type="button" variant="outline" disabled={!rows.length} onClick={applyDefaults}>向所有行套用公共参数</Button>
        <input ref={fileRef} type="file" accept="image/*,video/*,audio/*" multiple hidden
          onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; void upload(files) }} />
        <input ref={csvRef} type="file" accept=".csv,.tsv,text/csv" hidden onChange={async (e) => {
          const file = e.target.files?.[0]; e.target.value = ""
          if (!file) return
          try { append(await file.text()) } catch { setMessage("无法读取表格，请使用 UTF-8 CSV") }
        }} />
      </div>
      <details className="rounded-lg border p-3">
        <DisclosureSummary className="text-sm font-medium">粘贴多条提示词或表格</DisclosureSummary>
        <p className="my-2 text-xs text-muted-foreground">每行一条提示词。CSV 可用列为提示词、模型、分辨率、时长、画幅、首帧、尾帧、参考图、参考视频、参考音频。素材填写已上传文件名，多文件用 | 分隔。</p>
        <Textarea aria-label="批量提示词或表格" value={text} onChange={(e) => setText(e.target.value)} />
        <Button className="mt-2" size="sm" type="button" variant="outline" onClick={() => append(text)}>加入批次</Button>
      </details>
      {message && <p role="status" className="text-sm">{message}</p>}
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full min-w-[580px] text-left text-sm">
          <thead className="bg-muted/50 text-xs text-muted-foreground"><tr>
            {["任务", "提示词", "规格", "素材", "预计积分", "操作"].map((label) => <th key={label} className="px-3 py-2 font-medium">{label}</th>)}
          </tr></thead>
          <tbody>{rows.map((row, index) => {
            const model = models.find((m) => m.id === row.modelId)
            const problem = model && materialProblem(row, model)
            return <tr key={index} className="border-t align-middle">
              <td className="px-3 py-2 tabular-nums">{index + 1}</td>
              <td className="max-w-64 px-3 py-2"><p className="line-clamp-2">{row.prompt || "待填写提示词"}</p>
                {problem && <p className="text-xs text-destructive">{problem}</p>}</td>
              <td className="px-3 py-2 text-xs">{model?.displayName}<br />{row.aspectRatio} · {row.requestedResolution} · {row.requestedSeconds} 秒</td>
              <td className="px-3">{materialCount(row.input)}</td><td className="px-3">{estimateVideo(row, model) ?? "待报价"}</td>
              <td className="whitespace-nowrap px-2"><Button type="button" size="sm" variant="ghost" onClick={() => setEditing({ index, draft: row })}>编辑</Button>
                <Button type="button" size="sm" variant="ghost" aria-label={"删除任务 " + (index + 1)} onClick={() => onChange(rows.filter((_, i) => i !== index))}><Trash2 /></Button></td>
            </tr>
          })}</tbody>
        </table>
      </div>
      <ConfirmDialog open={!!replacement} onOpenChange={(open) => { if (!open) setReplacement(null) }}
        title="套用公共参数" description="部分任务的素材数量、类型或随机种子超出所选模型的支持范围。确认后将保留兼容的素材和设置。"
        confirmText="确认套用" onConfirm={() => { if (replacement) onChange(replacement); setReplacement(null) }} />
      <Dialog open={!!editing} onOpenChange={(open) => { if (!open && !rowBusy) setEditing(null) }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl"><DialogHeader>
          <DialogTitle>编辑任务 {(editing?.index ?? 0) + 1}</DialogTitle>
          <DialogDescription>保存后可在批次中统一确认报价。</DialogDescription></DialogHeader>
          {editing && <VideoComposer models={models} library={assets} draft={editing.draft} mode="edit"
            onBusyChange={(value) => { setRowBusy(value); onBusyChange?.(value) }}
            onChange={(draft) => setEditing({ ...editing, draft })}
            onSubmit={() => { update(editing.index, editing.draft); setEditing(null) }} />}
        </DialogContent>
      </Dialog>
      <Button type="button" variant="outline" disabled={rows.length >= 100} onClick={() => { const row: VideoDraft = { ...defaults, scenario: "batch", prompt: "", input: {} }; onChange([...rows, row]); setEditing({ index: rows.length, draft: row }) }}><Plus />添加任务</Button>
    </fieldset>
  )
}
