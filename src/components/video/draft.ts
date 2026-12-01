import type { VideoDraft } from "@/server/services/video-tasks"
import type { VideoCapabilities } from "@/lib/video/capabilities"
import { validVideoDuration } from "@/lib/video/capabilities"
import { videoPrice } from "@/lib/video/billing"
import type { StudioModel } from "./common"

export type ReferenceMode = "frames" | "references"
export type FrameSlot = "firstFrame" | "lastFrame"
export type Medium = { url: string; contentType: string; durationSeconds?: number }

export function supportsReferences(cap: VideoCapabilities) {
  return cap.maxImages + cap.maxVideos + cap.maxAudios > 0
}

export function referenceMode(draft: VideoDraft, cap: VideoCapabilities): ReferenceMode {
  if (draft.scenario === "replicate") return "references"
  if (draft.input.firstFrame || draft.input.lastFrame || !supportsReferences(cap)) return "frames"
  return draft.brief?.mode ?? "references"
}

export function materialCount(input: VideoDraft["input"]) {
  return Number(!!input.firstFrame) + Number(!!input.lastFrame) + (input.images?.length ?? 0) +
    (input.videos?.length ?? 0) + (input.audios?.length ?? 0)
}

export function adaptDraft(draft: VideoDraft, model: StudioModel, mode: ReferenceMode): VideoDraft {
  const cap = model.capabilities
  const resolution = model.prices[draft.requestedResolution] && cap.resolutions.includes(draft.requestedResolution)
    ? draft.requestedResolution : cap.resolutions.find((r) => model.prices[r])!
  const images = [...(draft.input.images ?? [])]
  const input: VideoDraft["input"] = {}
  if (cap.supportsSeed && draft.input.seed != null) input.seed = draft.input.seed
  if (mode === "frames") {
    input.firstFrame = draft.input.firstFrame ?? images.shift()
    input.lastFrame = draft.input.lastFrame ?? images.shift()
  } else {
    const frames = [draft.input.firstFrame, draft.input.lastFrame].filter((v): v is string => !!v)
    input.images = [...frames, ...images].slice(0, cap.maxImages)
    input.audios = draft.input.audios?.slice(0, cap.maxAudios)
    input.videos = draft.input.videos?.slice(0, cap.maxVideos)
  }
  return { ...draft, modelId: model.id, input, brief: { ...draft.brief, mode },
    requestedResolution: resolution,
    requestedSeconds: validVideoDuration(model.name, resolution, draft.requestedSeconds, cap) ? draft.requestedSeconds :
      cap.durations.find((d) => validVideoDuration(model.name, resolution, d, cap))!,
    aspectRatio: cap.ratios.includes(draft.aspectRatio) ? draft.aspectRatio : cap.ratios[0]!,
  }
}

export function appendMedium(input: VideoDraft["input"], media: Medium, cap: VideoCapabilities, mode: ReferenceMode, slot?: FrameSlot) {
  const kind = media.contentType.split("/")[0]
  if (mode === "frames") {
    if (kind !== "image") throw new Error("首尾帧需要图片")
    const target = slot ?? (!input.firstFrame ? "firstFrame" : !input.lastFrame ? "lastFrame" : null)
    if (!target) throw new Error("已有首帧和尾帧，请先移除要替换的图片")
    return { ...input, [target]: media.url }
  }
  if (kind === "image" && (input.images?.length ?? 0) < cap.maxImages)
    return { ...input, images: [...(input.images ?? []), media.url] }
  if (kind === "video" && (input.videos?.length ?? 0) < cap.maxVideos)
    return { ...input, videos: [...(input.videos ?? []), { url: media.url, seconds: media.durationSeconds }] }
  if (kind === "audio" && (input.audios?.length ?? 0) < cap.maxAudios)
    return { ...input, audios: [...(input.audios ?? []), media.url] }
  throw new Error("此模型不支持该素材类型，或已达到数量上限")
}

export function estimateVideo(draft: VideoDraft, model?: StudioModel) {
  if (!model || draft.input.videos?.some((v) => !Number.isFinite(v.seconds))) return null
  try {
    return videoPrice(model.prices, draft.requestedResolution, draft.requestedSeconds, {
      ...draft.input, videos: draft.input.videos?.map((v) => ({ ...v, seconds: v.seconds ?? 0 })),
    })
  } catch { return null }
}

export const presets = [
  { name: "商品使用演示", detail: "开盒 · 抽牌 · 翻页",
    prompt: "从桌面开盒开始，跟随手部自然抽牌或翻页，停留在插画、纸张和边缘细节。忠实保留参考商品，画面不加字幕。",
    copy: "A closer look, from the first reveal to the smallest detail." },
  { name: "品牌氛围短片", detail: "桌面 · 侧光 · 材质微距",
    prompt: "商品置于干净的桌面，柔和侧光掠过封面和纸面纹理。由静物全景缓慢推至材质微距，留白收尾，画面不加字幕。",
    copy: "Slow down and explore the details up close." },
] as const

export const commerceTemplates = {
  商品展示: "以全景开场，环绕商品展示外观，以细节特写收尾。",
  使用演示: "呈现典型使用场景，清楚展示操作过程和使用效果。",
  卖点口播: "围绕已确认的卖点撰写简洁口播，镜头依次展示相应的商品细节。",
}

export function applyVideoPreset(draft: VideoDraft, preset: (typeof presets)[number]): VideoDraft {
  const old = presets.find((item) => item.name === draft.brief?.preset)
  const text = draft.prompt.split("\n").filter((line) => line !== old?.prompt && line !== preset.prompt)
  return { ...draft, brief: { ...draft.brief, preset: preset.name },
    prompt: [...text.filter(Boolean), preset.prompt].join("\n"),
    publishCopy: !draft.publishCopy || draft.publishCopy === old?.copy ? preset.copy : draft.publishCopy,
  }
}
