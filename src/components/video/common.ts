import type { ModelPickerOption } from "@/components/create/model-picker-popover"
import type { VideoCapabilities } from "@/lib/video/capabilities"
import type { VideoPrices, VideoProtocol, VideoScenario } from "@/lib/video/model-types"
import type { VideoDraft } from "@/server/services/video-tasks"
export type StudioModel = ModelPickerOption & {
  protocol: VideoProtocol
  prices: VideoPrices
  capabilities: VideoCapabilities
}
export type StudioPage = Exclude<VideoScenario, "batch"> | "works"
export const scenarios = {
  create: "视频创作",
  replicate: "视频复刻",
  commerce: "营销工具",
  batch: "历史批量",
  works: "我的作品",
} as const
export const statusNames = {
  queued: "排队中",
  submitting: "正在提交",
  processing: "生成中",
  transferring: "转存中",
  uncertain: "结果待核对",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
} as const
export const fieldClass =
  "h-9 min-w-0 w-full rounded-md border border-input bg-background px-2.5 text-sm outline-none focus:ring-2 focus:ring-ring/40"
export const sourcesLabel = { asset: "我的图片", inventory: "库存货号", temu: "TEMU 商品" } as const
export type Source = keyof typeof sourcesLabel
export async function uploadMedia(file: File) {
  const response = await fetch("/api/video/media", {
    method: "POST",
    headers: { "content-type": file.type },
    body: file,
  })
  const data = await response.json()
  if (!response.ok || typeof data.url !== "string") throw new Error(data.error || "素材上传失败")
  return data as { url: string; contentType: string; durationSeconds?: number }
}
export function makeDraft(model: StudioModel, scenario: VideoScenario): VideoDraft {
  const caps = model.capabilities
  return {
    modelId: model.id,
    scenario,
    prompt: "",
    requestedResolution: caps.resolutions.find((x) => model.prices[x]) || caps.resolutions[0] || "",
    requestedSeconds: caps.durations.includes(5) ? 5 : (caps.durations[0] ?? 5),
    aspectRatio: caps.ratios[0] || "",
    input: {},
  }
}
