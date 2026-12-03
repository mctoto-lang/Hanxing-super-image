import type { listVideoWorksAction } from "@/server/actions/video"
import { formatDateTime } from "@/lib/datetime"
import { terminalVideoStatuses as terminal } from "@/lib/video/model-types"
import { scenarios, statusNames } from "./common"

export type Work = Extract<Awaited<ReturnType<typeof listVideoWorksAction>>, { ok: true }>["data"][number]
export type VideoClip = { url: string; title: string; work?: Work }
export { terminal }

export function summarizeVideoBatch(rows: Pick<Work, "status" | "startedAt" | "completedAt" | "actualCredits">[]) {
  const ended = rows.length > 0 && rows.every(row => terminal.has(row.status))
  const starts = rows.flatMap(row => row.startedAt ? [+new Date(row.startedAt)] : [])
  const ends = rows.flatMap(row => row.completedAt ? [+new Date(row.completedAt)] : [])
  const elapsed = ended && starts.length && ends.length === rows.length && rows.every(row => row.status !== "completed" || row.startedAt)
    ? Math.max(...ends) - Math.min(...starts) : null
  return { ended, seconds: elapsed != null && elapsed >= 0 ? Math.round(elapsed / 1000) : null,
    credits: ended ? rows.reduce((sum, row) => sum + row.actualCredits, 0) : null }
}

export function workClips(rows: Work[]): VideoClip[] {
  return rows.flatMap(work => work.resultUrl ? [{ url: work.resultUrl, title: work.prompt, work }] : [])
}

export function downloadVideoUrl(url: string) {
  return url + (url.includes("?") ? "&" : "?") + "download=1"
}

export function VideoWorkDetails({ work }: { work: Work }) {
  const rate = work.priceSnapshot[work.requestedResolution]
  const rows: [string, string][] = [
    ["视频模型", work.modelName], ["来源", scenarios[work.scenario]],
    ["任务状态", statusNames[work.status]], ["生成时间", formatDateTime(work.createdAt)],
    ["生成参数", [work.aspectRatio, work.requestedResolution.toUpperCase(), work.requestedSeconds + " 秒"].join(" · ")],
  ]
  if (work.actualSeconds != null) rows.push(["交付规格", [work.actualResolution?.toUpperCase(), work.actualSeconds + " 秒"].filter(Boolean).join(" · ")])
  if (work.startedAt && work.completedAt) rows.push(["生成耗时", Math.max(0, Math.round((+new Date(work.completedAt) - +new Date(work.startedAt)) / 1000)) + " 秒"])
  if (rate) rows.push(["计价", "输入 " + rate.input + " · 输出 " + rate.output + " 积分/秒"])
  const referenceSeconds = work.input.videos?.reduce((total, clip) => total + clip.seconds, 0)
  if (referenceSeconds) rows.push(["参考视频", Math.ceil(referenceSeconds) + " 秒"])
  rows.push(["积分", "预扣 " + work.estimatedCredits + (terminal.has(work.status) ? " · 实收 " + work.actualCredits + " · 退回 " + (work.estimatedCredits - work.actualCredits) : " · 待结算")])
  if (work.error) rows.push(["任务提示", work.error])
  rows.push(["任务编号", work.id])
  return <div className="min-w-0 space-y-3 text-sm">
    <p className="whitespace-pre-wrap break-words leading-relaxed">{work.prompt}</p>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
      {rows.map(([label, value]) => <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="break-words [overflow-wrap:anywhere]">{value}</dd></div>)}
    </dl>
  </div>
}
