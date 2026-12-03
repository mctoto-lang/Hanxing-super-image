import type { VideoDraft } from "@/server/services/video-tasks"
import { makeDraft, type StudioModel } from "./common"
import { adaptDraft, materialCount, type FrameSlot } from "./draft"
import { styleFor, marketing, marketingNeedsSourceVideo, replication, type ReplicateMode } from "@/lib/video/workflows"

export type ToolPage = "commerce" | "replicate"
export function applyReplicateMode(draft: VideoDraft, mode: ReplicateMode): VideoDraft {
  if (draft.brief?.replicateMode === mode) return draft
  return { ...draft, prompt: replication[mode].prompt, brief: { ...draft.brief, replicateMode: mode, templateId: undefined } }
}

export function toolDraft(page: ToolPage, model?: StudioModel, saved?: VideoDraft): VideoDraft {
  const draft = saved ?? (model ? makeDraft(model, page) : { scenario: page, modelId: "", prompt: "", requestedSeconds: 5,
    requestedResolution: "", aspectRatio: "16:9", input: {} } satisfies VideoDraft)
  const brief = draft.brief
  if (page === "replicate") {
    const mode = brief?.replicateMode ?? (saved ? "creative" : "subject")
    return { ...draft, prompt: saved?.prompt ?? replication[mode].prompt, brief: { ...brief, replicateMode: mode } }
  }
  const { product, sellingPoints, ...savedBrief } = brief ?? {}
  return { ...draft,
    prompt: [draft.prompt, product && "商品名称：" + product, sellingPoints && "商品卖点：" + sellingPoints].filter(Boolean).join("\n"),
    brief: { ...savedBrief, marketingTool: brief?.marketingTool ?? "ad", styleId: brief?.styleId ?? "general",
      productImage: brief?.productImage ?? draft.input.firstFrame ?? draft.input.images?.[0] } }
}

export function changeToolModel(draft: VideoDraft, model: StudioModel) {
  const mode = model.capabilities.maxImages > 0 ? "references" : "frames"
  const next = adaptDraft(draft, model, mode)
  if (materialCount(next.input) < materialCount(draft.input) ||
    (draft.brief?.characterImage && !next.input.images?.includes(draft.brief.characterImage)) ||
    (draft.brief?.productImage && draft.brief.productImage !== next.input.firstFrame && !next.input.images?.includes(draft.brief.productImage))) {
    throw new Error("该模型无法容纳当前素材，请先移除不兼容的素材再切换")
  }
  return next
}

function prepareReferences(draft: VideoDraft, model?: StudioModel) {
  return model?.capabilities.maxImages && (draft.input.firstFrame || draft.input.lastFrame)
    ? changeToolModel(draft, model) : draft
}

export function attachToolVideo(draft: VideoDraft, model: StudioModel | undefined, video: { url: string; seconds?: number }, templateId?: string): VideoDraft {
  const next = prepareReferences(draft, model)
  return { ...next, input: { ...next.input, videos: [video] }, brief: { ...next.brief, templateId } }
}

export function attachToolImage(draft: VideoDraft, model: StudioModel | undefined, role: "productImage" | "characterImage" | "extra" | FrameSlot, url: string | undefined): VideoDraft {
  if (role === "firstFrame" || role === "lastFrame") {
    return { ...draft, input: { ...draft.input, [role]: url } }
  }
  const next = url ? prepareReferences(draft, model) : draft
  const brief = { ...next.brief }
  const input = { ...next.input }
  const previous = role === "extra" ? undefined : brief[role]
  if (role !== "extra") brief[role] = url
  if (previous && ![brief.productImage, brief.characterImage].includes(previous)) {
    if (input.firstFrame === previous) delete input.firstFrame
    input.images = input.images?.filter(v => v !== previous)
  }
  if (url && model && !model.capabilities.maxImages) {
    if (role !== "productImage" && !(draft.scenario === "replicate" && role === "extra" && model.capabilities.frames === "optional"))
      throw new Error("所选模型不支持这种参考图片")
    input.firstFrame = url
  } else if (url && !input.images?.includes(url)) {
    if ((input.images?.length ?? 0) >= (model?.capabilities.maxImages ?? 10)) throw new Error("参考图数量已达模型上限")
    input.images = [...(input.images ?? []), url]
  }
  return { ...next, input, brief }
}

export function validateTool(draft: VideoDraft, model?: StudioModel) {
  const brief = draft.brief
  if (!model) return "暂无支持当前工具的视频模型"
  if (draft.input.lastFrame && !draft.input.firstFrame) return "请添加首帧，或移除尾帧"
  const tool = brief?.marketingTool ?? "ad"
  if (draft.scenario === "commerce" && marketingNeedsSourceVideo(tool) && !draft.input.videos?.length) return "请添加源视频"
  if (model.name === "wan-3.0" && Math.ceil((draft.input.videos ?? []).reduce((n, v) => n + (v.seconds ?? 0), 0)) > 15)
    return "Wan 参考视频总时长最多 15 秒，请更换素材或模型"
  if (draft.scenario === "commerce" && !brief?.productImage) return "请添加商品图"
  if (draft.scenario === "replicate" && !draft.prompt.trim()) return "请填写复刻提示词"
  if (draft.prompt.trim().length > 16000) return "补充要求最多 16000 个字符"
  return ""
}

export function forToolSubmission(draft: VideoDraft) {
  const brief = draft.brief
  const title = draft.scenario === "commerce" ? marketing[brief?.marketingTool ?? "ad"].name + " · " + styleFor(brief?.styleId).name
    : replication[brief?.replicateMode ?? "subject"].name
  return { ...draft, prompt: draft.prompt.trim() || title }
}
