import { parseCsv } from "@/lib/csv/parse"
import { validVideoDuration } from "@/lib/video/capabilities"
import type { VideoDraft } from "@/server/services/video-tasks"
import { makeDraft, type uploadMedia, type StudioModel } from "./common"

export type BatchAsset = Awaited<ReturnType<typeof uploadMedia>> & { name: string }
type Slot = "firstFrame" | "lastFrame" | "images" | "audios" | "videos"
const slots: Record<Slot, string> = { firstFrame: "首帧", lastFrame: "尾帧", images: "参考图", videos: "参考视频", audios: "参考音频" }
const csvHeaders: Record<string, string> = {
  提示词: "prompt", 模型: "model", 分辨率: "resolution", 时长: "seconds", 画幅: "ratio",
  首帧: "firstFrame", 尾帧: "lastFrame", 参考图: "images", 参考视频: "videos", 参考音频: "audios",
}
function kind(slot: Slot) { return slot === "videos" ? "video" : slot === "audios" ? "audio" : "image" }
function bindMedia(row: VideoDraft, slot: Slot, selected: BatchAsset[]) {
  if (selected.some((file) => !file.contentType.startsWith(kind(slot) + "/"))) throw new Error(slots[slot] + "的文件类型不符")
  if (slot === "firstFrame" || slot === "lastFrame") {
    if (selected.length > 1) throw new Error(slots[slot] + "只允许一个文件")
    return { ...row, input: { ...row.input, [slot]: selected[0]?.url } }
  }
  const value = slot === "videos" ? selected.map((v) => ({ url: v.url, seconds: v.durationSeconds })) : selected.map((v) => v.url)
  return { ...row, input: { ...row.input, [slot]: value } }
}

export function materialProblem(row: VideoDraft, model: StudioModel) {
  const input = row.input
  const cap = model.capabilities
  if ((input.images?.length ?? 0) > cap.maxImages || (input.videos?.length ?? 0) > cap.maxVideos ||
    (input.audios?.length ?? 0) > cap.maxAudios) return "参考素材数量超出该模型支持范围"
  if ((input.firstFrame || input.lastFrame) && (input.images?.length || input.videos?.length || input.audios?.length)) {
    return "首尾帧和参考素材只能选择一种输入模式"
  }
  if (input.lastFrame && !input.firstFrame) return "请补齐首帧"
  if (input.firstFrame && !input.lastFrame && cap.frames === "pair") return "该模型需要同时提供首帧和尾帧"
  return null
}

export function importVideoBatchDrafts(text: string, models: StudioModel[], defaults: VideoDraft, assets: BatchAsset[]): VideoDraft[] {
  const parsed = parseCsv(text)
  if (!parsed.length) throw new Error("请输入提示词或选择 CSV 文件")
  const header = parsed[0]!.map((cell) => csvHeaders[cell.trim()] ?? cell.trim())
  const hasHeader = header.includes("prompt")
  const records = hasHeader ? parsed.slice(1) : parsed
  if (!records.length || records.length > 100) throw new Error("每次导入 1 至 100 行")
  return records.map((cells, index) => {
    const line = "第 " + (index + (hasHeader ? 2 : 1)) + " 行"
    const get = (key: string) => (cells[header.indexOf(key)] ?? "").trim()
    const name = hasHeader ? get("model") : ""
    const matches = name ? models.filter((m) => [m.id, m.name, m.displayName].includes(name)) : models.filter((m) => m.id === defaults.modelId)
    if (matches.length !== 1) throw new Error(line + "模型无法唯一匹配，请填写可用模型 ID")
    const model = matches[0]!
    const base = model.id === defaults.modelId ? defaults : makeDraft(model, "batch")
    const prompt = hasHeader ? get("prompt") : cells.join(",").trim()
    if (!prompt) throw new Error(line + "缺少提示词")
    let row: VideoDraft = { ...base, scenario: "batch", prompt, input: {},
      requestedResolution: (hasHeader && get("resolution")) || base.requestedResolution,
      requestedSeconds: hasHeader && get("seconds") ? Number(get("seconds")) : base.requestedSeconds,
      aspectRatio: (hasHeader && get("ratio")) || base.aspectRatio }
    if (!model.prices[row.requestedResolution] || !validVideoDuration(model.name, row.requestedResolution, row.requestedSeconds, model.capabilities)
      || !model.capabilities.ratios.includes(row.aspectRatio)) throw new Error(line + "分辨率、时长或画幅不受该模型支持")
    if (hasHeader) {
      for (const slot of Object.keys(slots) as Slot[]) {
        if (!get(slot)) continue
        const files = get(slot).split("|").map((name) => {
          const file = assets.find((a) => a.name === name.trim())
          if (!file) throw new Error(line + "找不到素材 " + name + "，请先上传同名文件")
          if (!file.contentType.startsWith(kind(slot) + "/")) throw new Error(line + slots[slot] + "的文件类型不符")
          return file
        })
        row = bindMedia(row, slot, files)
      }
    }
    const problem = materialProblem(row, model)
    if (problem) throw new Error(line + "：" + problem)
    return row
  })
}
