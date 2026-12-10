"use client"

import { TruncateTooltip } from "@/components/ui/truncate-tooltip"
import { Textarea } from "@/components/ui/textarea"
import { TooltipHint } from "@/components/ui/tooltip"
import { useState } from "react"
import Link from "next/link"
import { AlertCircle, Check, Copy, Download, Ellipsis, FileText, Info, PencilLine, RefreshCw, Trash2, XCircle } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ImageGeneration } from "@/components/ui/image-generation"
import { MorphingInfinity } from "@/components/ui/morphing-infinity"
import { cancelVideoAction, updateVideoPublishCopyAction } from "@/server/actions/video"
import type { VideoDraft } from "@/server/services/video-tasks"
import { cn, copyText } from "@/lib/utils"
import { useHydrated } from "@/hooks/use-hydrated"
import { statusNames } from "./common"
import { VideoPlayer } from "./player"
import { VideoWorkDetails, downloadVideoUrl, terminal, type Work, type VideoClip } from "./work-details"

export { terminal } from "./work-details"
export type { Work } from "./work-details"

export function workDraft(row: Work): VideoDraft {
  return { modelId: row.modelId, scenario: row.scenario, prompt: row.prompt, requestedSeconds: row.requestedSeconds,
    requestedResolution: row.requestedResolution, aspectRatio: row.aspectRatio, input: row.input,
    brief: row.brief ?? undefined, publishCopy: row.publishCopy ?? undefined }
}

export type WorkActions = { onEdit: (row: Work) => void; onRetry?: (row: Work) => void; onRefresh: () => void }
const actionClass = "h-8 gap-1.5 rounded-md border-border/60 bg-card/80 px-2 text-xs shadow-sm hover:bg-accent @max-[13rem]/card:gap-1 @max-[13rem]/card:px-1"
const menuItem = "flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-accent focus-visible:bg-accent"

function PublishCopy({ row, onSaved }: { row: Work; onSaved: () => void }) {
  const [copy, setCopy] = useState(row.publishCopy ?? "")
  const [saving, setSaving] = useState(false)
  return <>
    <Textarea aria-label="英文发布文案" lang="en" maxLength={4000} value={copy} onChange={e => setCopy(e.target.value)}
      className="min-h-32 resize-y p-3" placeholder="Write a caption for this video…" />
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={saving} onClick={async () => {
        setSaving(true)
        try {
          const result = await updateVideoPublishCopyAction(row.id, copy)
          if (!result.ok) throw new Error(result.error)
          toast.success("已保存发布文案")
          onSaved()
        } catch (e) { toast.error(e instanceof Error ? e.message : "保存失败") } finally { setSaving(false) }
      }}><Check size={15} />保存文案</Button>
      <Button variant="outline" size="sm" disabled={!copy} onClick={async () => {
        if (await copyText(copy)) toast.success("已复制文案")
        else toast.error("复制失败，请选中文案复制")
      }}><Copy size={15} />复制</Button>
      {copy && <Button variant="outline" size="sm" nativeButton={false} render={<a download={"caption-" + row.id + ".txt"} href={"data:text/plain;charset=utf-8," + encodeURIComponent(copy)} />}><Download size={15} />下载文案</Button>}
    </div>
  </>
}

type BatchRemoval = { enabled: boolean; request: () => void }

export function WorkOperations({ row, direct = false, overlay = false, batchRemoval, onEdit, onRetry, onRefresh }: WorkActions & {
  row: Work; direct?: boolean; overlay?: boolean; batchRemoval?: BatchRemoval
}) {
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState<"copy" | "details" | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const ready = useHydrated()
  const pending = !terminal.has(row.status)
  const edit = () => { setOpen(false); onEdit(row) }
  const retry = () => { setOpen(false); onRetry?.(row) }
  async function cancelQueued() {
    setCancelling(true)
    try {
      const result = await cancelVideoAction(row.id)
      if (!result.ok) throw new Error(result.error)
      setOpen(false)
      onRefresh()
    } catch (e) { toast.error(e instanceof Error ? e.message : "取消失败") }
    finally { setCancelling(false) }
  }
  return <>
    {direct && <>
      <Button type="button" size="sm" variant="outline" className={actionClass} disabled={!ready} onClick={edit}><PencilLine size={14} />重新编辑</Button>
      {onRetry && <Button type="button" size="sm" variant="outline" className={actionClass} disabled={!ready || pending} onClick={retry}><RefreshCw size={14} />重新生成</Button>}
      {batchRemoval && row.status === "queued" && <TooltipHint text="取消排队" disabledTarget={!ready || cancelling}>
        <Button type="button" size="icon-sm" variant="ghost"
          aria-label="取消排队" disabled={!ready || cancelling} onClick={cancelQueued}><XCircle size={14} /></Button>
      </TooltipHint>}
    </>}
    <Popover open={open} onOpenChange={setOpen}>
      <TooltipHint text="更多操作" disabledTarget={!ready}>
        <PopoverTrigger disabled={!ready} aria-label="更多操作" className={cn("inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-card/80 text-muted-foreground shadow-sm hover:bg-accent hover:text-foreground @max-[13rem]/card:w-7", overlay && "size-7 border-none bg-black/60 text-white hover:bg-black/80 hover:text-white")}>
          <Ellipsis size={16} />
        </PopoverTrigger>
      </TooltipHint>
      <PopoverContent side={direct ? "right" : "bottom"} align="start" className="w-36 gap-0.5 p-1">
        {!direct && <><button type="button" className={menuItem} onClick={edit}><PencilLine size={14} />重新编辑</button>
          {onRetry && <button type="button" className={menuItem + " disabled:opacity-40"} onClick={retry} disabled={pending}><RefreshCw size={14} />重新生成</button>}</>}
        {!batchRemoval && <><button type="button" className={menuItem} onClick={() => { setOpen(false); setPanel("details") }}><Info size={14} />详细信息</button>
        <button type="button" className={menuItem} onClick={() => { setOpen(false); setPanel("copy") }}><FileText size={14} />发布文案</button></>}
        {row.resultUrl && <a className={menuItem} href={downloadVideoUrl(row.resultUrl)} download onClick={() => setOpen(false)}><Download size={14} />下载视频</a>}
        {batchRemoval && <>
          {!row.resultUrl && <button type="button" disabled className={menuItem + " opacity-45"}><Download size={14} />下载视频</button>}
          <TooltipHint text={batchRemoval.enabled ? undefined : "请等整批视频结束后再删除"} disabledTarget={!batchRemoval.enabled}>
            <button type="button" disabled={!batchRemoval.enabled}
              className={menuItem + " text-destructive disabled:cursor-not-allowed disabled:opacity-45"} onClick={() => {
                setOpen(false); batchRemoval.request()
              }}><Trash2 size={14} />删除该批次结果</button>
          </TooltipHint>
        </>}
        {!batchRemoval && row.scenario === "batch" && <Link className={menuItem} href={"/video/works?batch=" + row.batchId}>查看同批任务</Link>}
        {!batchRemoval && row.status === "queued" && <button type="button" className={menuItem} disabled={cancelling} onClick={cancelQueued}><XCircle size={14} />取消排队</button>}
      </PopoverContent>
    </Popover>
    <Dialog open={panel !== null} onOpenChange={next => { if (!next) setPanel(null) }}>
      <DialogContent className="max-h-[80dvh] overflow-y-auto sm:max-w-md"><DialogHeader>
        <DialogTitle>{panel === "copy" ? "英文发布文案" : "视频详细信息"}</DialogTitle>
        <DialogDescription className="sr-only">当前视频的生成记录</DialogDescription>
      </DialogHeader>
        {panel === "copy" ? <PublishCopy row={row} onSaved={() => { setPanel(null); onRefresh() }} /> : <VideoWorkDetails work={row} />}
      </DialogContent>
    </Dialog>
  </>
}

export function WorkHeading({ row }: { row: Work }) {
  return <TruncateTooltip text={row.prompt} className="line-clamp-2 min-w-0 whitespace-pre-wrap break-words text-sm font-medium leading-relaxed" />
}

export function VideoResultCard({ row, clips, batchRemoval, ...actions }: WorkActions & {
  row: Work; clips: VideoClip[]; batchRemoval?: BatchRemoval
}) {
  const timeline = !!batchRemoval
  const ratio = row.aspectRatio.replace(":", " / ")
  const running = ["queued", "submitting", "processing", "transferring"].includes(row.status)
  return <article data-video-task={row.id} className={cn("@container/card min-w-0", !timeline && "space-y-2 rounded-xl border bg-card p-2")}>
    {!timeline && <WorkHeading row={row} />}
    <div className="group/clip relative overflow-hidden rounded-lg">
      {row.resultUrl ? <VideoPlayer clip={{ url: row.resultUrl, title: row.prompt, work: row }} clips={clips} ratio={ratio} thumbnail /> :
        running ? <div role="status" className="relative">
          <ImageGeneration label={statusNames[row.status]} showMeta={false} ratio={ratio} resolution={row.requestedResolution.toUpperCase()} />
          <Badge className="absolute bottom-2 left-2 gap-1.5 bg-black/65 text-white"><MorphingInfinity className="size-3" />{statusNames[row.status]}{row.progress > 0 && " · " + row.progress + "%"}</Badge>
        </div> : <div role="status" style={{ aspectRatio: ratio }} className="flex min-h-14 max-h-40 items-center justify-center gap-2 rounded-lg border border-dashed bg-muted/35 p-3 text-xs text-muted-foreground">
          <AlertCircle size={15} />{statusNames[row.status]}
        </div>}
      {!timeline && <Popover><PopoverTrigger openOnHover delay={130} closeDelay={160} aria-label="生成参数摘要"
        className="absolute top-1.5 right-1.5 grid size-7 place-items-center rounded-md bg-black/65 text-white opacity-0 transition-opacity group-hover/clip:opacity-100 group-focus-within/clip:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100"><Info size={14} /></PopoverTrigger>
        <PopoverContent side="top" align="end" className="w-fit max-w-[85vw] gap-1.5 p-3 text-xs">
          <strong className="font-medium">{row.modelName}</strong><span className="text-muted-foreground">{row.aspectRatio} · {row.requestedResolution.toUpperCase()} · {row.requestedSeconds} 秒</span>
        </PopoverContent></Popover>}
    </div>
    {row.error && <TruncateTooltip text={row.error} className="mt-2 line-clamp-2 break-words rounded-md bg-destructive/8 px-2 py-1.5 text-xs text-destructive" />}
    <div className="mt-2 flex flex-wrap items-center gap-1"><WorkOperations row={row} direct batchRemoval={batchRemoval} {...actions} /></div>
  </article>
}
