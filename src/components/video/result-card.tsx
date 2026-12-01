"use client"

import { useState } from "react"
import Link from "next/link"
import Image from "next/image"
import { Clapperboard, Copy, Download, Ellipsis, FileText, Info, PencilLine, RotateCcw } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ImageGeneration } from "@/components/ui/image-generation"
import { Badge } from "@/components/ui/badge"
import { cancelVideoAction, listVideoWorksAction, updateVideoPublishCopyAction } from "@/server/actions/video"
import { copyText } from "@/lib/utils"
import { formatDateTime } from "@/lib/datetime"
import type { VideoDraft } from "@/server/services/video-tasks"
import { scenarios, statusNames } from "./common"
import { VideoPlayer, type VideoClip } from "./player"

export type Work = Extract<Awaited<ReturnType<typeof listVideoWorksAction>>, { ok: true }>["data"][number]
export const terminal = new Set(["completed", "failed", "cancelled"])

export function workDraft(row: Work): VideoDraft {
  return { modelId: row.modelId, scenario: row.scenario, prompt: row.prompt, requestedSeconds: row.requestedSeconds,
    requestedResolution: row.requestedResolution, aspectRatio: row.aspectRatio, input: row.input,
    brief: row.brief ?? undefined, publishCopy: row.publishCopy ?? undefined }
}

export function VideoResultCard({ row, clips, onEdit, onRetry, onRefresh, timeline = false }: {
  row: Work; clips: VideoClip[]; onEdit: (r: Work) => void; onRetry: (r: Work) => void
  onRefresh: () => void; timeline?: boolean
}) {
  const [panel, setPanel] = useState<"copy" | null>(null)
  const [info, setInfo] = useState(false)
  const [menu, setMenu] = useState(false)
  const ratio = row.aspectRatio.replace(":", " / ")
  const generating = ["queued", "submitting", "processing", "transferring"].includes(row.status)
  const [copy, setCopy] = useState(row.publishCopy ?? "")
  const [saving, setSaving] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const thumb = row.input.firstFrame ?? row.input.images?.[0]
  const finished = terminal.has(row.status)
  const actions = <>
    <Button size="sm" variant={timeline ? "secondary" : "ghost"} onClick={() => onEdit(row)}><PencilLine className="size-3.5" />重新编辑</Button>
    <Button size="sm" variant={timeline ? "secondary" : "ghost"} onClick={() => onRetry(row)}><RotateCcw className="size-3.5" />重新生成</Button>
    {row.resultUrl && <Button size="sm" variant="ghost" nativeButton={false}
      render={<a href={row.resultUrl + (row.resultUrl.includes("?") ? "&" : "?") + "download=1"} download />}>
      <Download className="size-3.5" />下载视频</Button>}
    <Button size="sm" variant="ghost" onClick={() => {
      if (panel !== "copy") setCopy(row.publishCopy ?? "")
      setPanel(panel === "copy" ? null : "copy")
    }}><FileText className="size-3.5" />发布文案</Button>
    {row.status === "queued" && <Button size="sm" variant="ghost" disabled={cancelling} onClick={async () => {
      setCancelling(true)
      try { const result = await cancelVideoAction(row.id); if (!result.ok) toast.error(result.error); onRefresh() }
      catch { toast.error("取消失败，请重试") } finally { setCancelling(false) }
    }}>取消排队</Button>}
  </>
  return <article className={timeline ? "space-y-2.5" : "group flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card"}>
    <div className={"flex min-w-0 items-start gap-3 " + (timeline ? "" : "order-1 p-3")}>
      {timeline && thumb && <Image unoptimized width={42} height={48} src={thumb} alt="生成参考图" className="h-12 w-10 shrink-0 rounded-md border object-cover" />}
      <div className="min-w-0 flex-1"><p className="line-clamp-3 whitespace-pre-wrap break-words text-sm font-medium leading-relaxed" title={row.prompt}>{row.prompt}</p>
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          <span>{row.modelName}</span><span>·</span><span>{row.requestedSeconds} 秒</span><span>·</span><span>{row.aspectRatio}</span><span>·</span>
          <span>{row.requestedResolution.toUpperCase()}</span><Popover open={info} onOpenChange={setInfo}>
            <PopoverTrigger openOnHover delay={150} closeDelay={180} onFocus={e => { if (e.currentTarget.matches(":focus-visible")) setInfo(true) }}
              className="inline-flex items-center gap-1 rounded text-xs hover:text-foreground">详细信息<Info className="size-3.5" /></PopoverTrigger>
            <PopoverContent side="bottom" align="start" className="max-h-[60dvh] w-[min(21rem,90vw)] gap-1.5 overflow-auto p-3 text-xs">
      <div className="flex items-center gap-2"><Badge variant="secondary">{statusNames[row.status]}</Badge>{scenarios[row.scenario]} · {formatDateTime(row.createdAt)}</div>
      <p className="whitespace-pre-wrap break-words">{row.prompt}</p>
      {row.startedAt && row.completedAt && <p>生成耗时 {Math.max(0, Math.round((new Date(row.completedAt).getTime() - new Date(row.startedAt).getTime()) / 1000))} 秒</p>}
      <p>请求 {row.requestedResolution} · {row.requestedSeconds} 秒 · {row.aspectRatio}</p>
      {row.actualSeconds != null && <p>交付 {row.actualResolution} · {row.actualSeconds.toFixed(2)} 秒</p>}
      <p>参考 {Math.ceil((row.input.videos ?? []).reduce((n, v) => n + v.seconds, 0))} 秒 · 输入 {row.priceSnapshot[row.requestedResolution]?.input} 积分/秒 · 输出 {row.priceSnapshot[row.requestedResolution]?.output} 积分/秒</p>
      <p>预扣 {row.estimatedCredits} 积分{finished ? " · 实收 " + row.actualCredits + " · 退回 " + (row.estimatedCredits - row.actualCredits) : " · 待结算"}</p>
      <p className="break-all text-muted-foreground">任务 {row.id}</p>
      {row.scenario === "batch" && <Link className="text-primary underline" href={"/video/works?batch=" + row.batchId}>查看同批任务</Link>}
    </PopoverContent>
          </Popover>
        </p></div>
    </div>
    <div className={timeline ? "w-full max-w-[32rem]" : "relative order-0"}>
      {row.resultUrl ? <VideoPlayer clip={{ url: row.resultUrl, title: row.prompt }} clips={clips} thumbnail={!timeline} ratio={timeline ? undefined : ratio} /> : generating ?
        <div className="relative overflow-hidden rounded-lg" role="status" style={timeline ? { maxWidth: "min(100%, calc(44vh * " + ratio + "))" } : undefined}>
          <ImageGeneration label={statusNames[row.status]} showMeta={false} ratio={ratio} resolution={row.requestedResolution.toUpperCase()} />
          <span className="absolute bottom-2 left-2 rounded-md bg-black/60 px-2 py-1 text-xs text-white">{statusNames[row.status]}{row.progress > 0 ? " · " + row.progress + "%" : ""}</span>
        </div> :
        <div className="flex min-h-24 items-center gap-3 rounded-xl border border-dashed bg-muted/30 px-4 py-3">
          <Clapperboard className="size-5 text-muted-foreground" /><div className="min-w-0">
            <span className="text-sm font-medium">{statusNames[row.status]}</span>
            {row.error && <p className="break-words text-xs text-muted-foreground">{row.error}</p>}
            {!finished && row.progress > 0 && <div className="mt-1 text-xs text-muted-foreground">{row.progress}%</div>}
          </div>
        </div>}
      {!timeline && <Popover open={menu} onOpenChange={setMenu}>
        <PopoverTrigger aria-label="作品操作" title="作品操作" className="absolute right-2 top-2 grid size-8 place-items-center rounded-full bg-black/65 text-white hover:bg-black/85 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 aria-expanded:opacity-100">
          <Ellipsis className="size-4" />
        </PopoverTrigger>
        <PopoverContent align="end" className="w-36 gap-0.5 p-1 [&>*]:justify-start" onClick={() => setMenu(false)}>{actions}</PopoverContent>
      </Popover>}
    </div>
    {timeline && <div className="flex flex-wrap items-center gap-1">{actions}</div>}
    {panel === "copy" && <div className="order-3 max-w-xl space-y-2 rounded-lg border p-3">
      <label className="block text-xs font-medium">英文发布文案<textarea lang="en" value={copy} maxLength={4000}
        onChange={(e) => setCopy(e.target.value)} placeholder="Write a caption for this video…"
        className="mt-2 block min-h-16 w-full rounded-md border bg-background p-2 text-sm" /></label>
      <div className="flex flex-wrap gap-1"><Button size="sm" variant="secondary" disabled={saving} onClick={async () => {
        setSaving(true)
        try {
          const result = await updateVideoPublishCopyAction(row.id, copy)
          if (result.ok) { onRefresh(); toast.success("已保存发布文案") } else toast.error(result.error)
        } catch { toast.error("保存失败，请重试") } finally { setSaving(false) }
      }}>保存文案</Button><Button size="sm" variant="ghost" disabled={!copy} onClick={async () => {
        if (await copyText(copy)) toast.success("已复制文案")
        else toast.error("复制失败，请选中文案复制")
      }}><Copy className="size-3.5" />复制</Button>
      {copy && <Button size="sm" variant="ghost" nativeButton={false} render={<a download={"caption-" + row.id + ".txt"}
        href={"data:text/plain;charset=utf-8," + encodeURIComponent(copy)} />}><Download className="size-3.5" />下载文案</Button>}</div>
    </div>}
  </article>
}
