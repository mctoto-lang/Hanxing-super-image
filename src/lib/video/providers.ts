import { extractGrsaiImage } from "@/lib/ai/grsai-image"
import type { VideoProtocol } from "./model-types"
import { getVideoCapabilities, validVideoDuration } from "./capabilities"

export interface VideoProviderModel {
  media?: "image" | "video"
  protocol: VideoProtocol
  apiEndpoint: string
  apiKey: string
  name: string
}

export interface VideoProviderInput {
  prompt: string
  duration: number
  ratio: string
  resolution: string
  images?: string[]
  audios?: string[]
  videos?: { url: string; seconds?: number }[]
  firstFrame?: string
  lastFrame?: string
  seed?: number
}

type VideoUsage = { inputSeconds?: number; outputSeconds?: number; resolution?: string }
type Submission = { kind: "remote"; id: string } | { kind: "ready"; url: string; usage?: VideoUsage }
type Poll = { status: "processing"; progress?: number } | { status: "failed"; error: string } |
  { status: "succeeded"; url: string; usage?: VideoUsage }

export class VideoProviderError extends Error {
  constructor(message: string, readonly uncertain = false) {
    super(message)
  }
}

/** Accept configured reverse-proxy prefixes and the full endpoint saved by older forms. */
function endpoint(model: VideoProviderModel, method: "submit" | "poll") {
  const url = new URL(model.apiEndpoint)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new VideoProviderError("模型接口地址无效")
  }
  const prefix = url.pathname.replace(/\/+$/, "").replace(/\/v1(?:\/api\/(?:generate|result)|\/videos\/generations)?$/, "")
  const path = model.protocol === "jimeng" ? "/v1/videos/generations"
    : method === "submit" ? "/v1/api/generate" : "/v1/api/result"
  url.pathname = prefix + path
  return url
}

export function buildVideoRequest(model: VideoProviderModel, input: VideoProviderInput) {
  const caps = getVideoCapabilities(model.protocol, model.name)
  const { images = [], videos = [], audios = [], firstFrame, lastFrame, seed } = input
  if (!caps || !caps.ratios.includes(input.ratio) ||
      !validVideoDuration(model.name, input.resolution, input.duration, caps)) {
    throw new VideoProviderError("所选模型不支持该时长、画幅或分辨率")
  }
  if (images.length > caps.maxImages || videos.length > caps.maxVideos || audios.length > caps.maxAudios) {
    throw new VideoProviderError("参考素材超出模型能力范围")
  }
  if ((firstFrame || lastFrame) && (images.length || audios.length)) {
    throw new VideoProviderError("首尾帧不能与参考图片、音频同时使用")
  }
  if ((!firstFrame && lastFrame && model.protocol === "jimeng") ||
      (caps.frames === "pair" && Boolean(firstFrame) !== Boolean(lastFrame))) {
    throw new VideoProviderError("首尾帧组合不符合模型要求")
  }
  if (seed != null && (!caps.supportsSeed || !Number.isSafeInteger(seed))) {
    throw new VideoProviderError("当前模型不接受该随机种子")
  }
  const base = { model: model.name, prompt: input.prompt, duration: input.duration, resolution: input.resolution }
  if (model.protocol === "jimeng") return {
    ...base, ratio: input.ratio, file_paths: [firstFrame, lastFrame].filter(Boolean), response_format: "url",
  }
  const aspectRatio = model.name === "minimax-h3"
    ? (input.ratio === "9:16" ? "portrait" : "landscape") : input.ratio
  return {
    ...base, aspectRatio, replyType: "async",
    ...(images.length ? { images } : {}),
    ...(audios.length ? { audios } : {}),
    ...(videos.length ? { videos: videos.map(({ url }) => model.name === "agnes-video-2.5"
      ? { url, requireAudio: "false" } : { url }) } : {}),
    ...(firstFrame ? { firstFrame } : {}),
    ...(lastFrame ? { lastFrame } : {}),
    ...(seed != null ? { seed } : {}),
  }
}

type Payload = { id?: string; status?: string; progress?: number; error?: unknown; code?: number;
  results?: { url?: string }[]; data?: { url?: string }[];
  usage?: { input_video_duration?: number; duration?: number; resolution?: string } }

async function request(model: VideoProviderModel, target: URL, body?: object): Promise<Payload> {
  const posting = body !== undefined
  let response: Response
  try {
    response = await fetch(target, {
      method: posting ? "POST" : "GET",
      headers: { Authorization: `Bearer ${model.apiKey}`, "Content-Type": "application/json" },
      ...(posting ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(posting && model.protocol === "jimeng" ? 120 * 60_000 : 45_000),
      redirect: "error",
    })
  } catch {
    throw new VideoProviderError(posting ? "模型连接中断，提交结果待核对" : "暂时无法查询模型任务", posting)
  }
  if (!response.ok) {
    if (response.status === 400 && model.protocol === "grsai") {
      // This provider also uses a 400 with a terminal task status in its documented contract.
      const failure: Payload | null = await response.json().catch(() => null)
      if (failure?.status === "failed" || failure?.status === "violation") return failure
    }
    // A gateway or timeout can fail after submission. Its body may contain confidential URLs.
    if (!response.bodyUsed) await response.body?.cancel()
    throw new VideoProviderError(`模型服务返回 HTTP ${response.status}`,
      posting && (response.status >= 500 || response.status === 408))
  }
  try {
    const json: unknown = await response.json()
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error()
    return json as Payload
  } catch {
    throw new VideoProviderError("模型返回了无法识别的响应", posting)
  }
}

function normalizeGrs(model: VideoProviderModel, payload: Payload): Payload {
  if (model.media !== "image" || (payload.status && payload.status !== "succeeded")) return payload
  const url = extractGrsaiImage(payload)
  return url ? { ...payload, status: "succeeded", results: [{ url }] } : payload
}

function parseGrs(payload: Payload): Poll {
  if (payload.status === "failed" || payload.status === "violation") {
    return { status: "failed", error: payload.status === "violation" ? "内容未通过模型审核" : "模型生成失败" }
  }
  if (payload.status === "succeeded") {
    const url = payload.results?.[0]?.url
    if (typeof url !== "string" || !url) throw new VideoProviderError("模型任务已完成，暂未取得成片地址", true)
    const usage = payload.usage && { inputSeconds: payload.usage.input_video_duration,
      outputSeconds: payload.usage.duration, resolution: payload.usage.resolution }
    return { status: "succeeded", url, usage }
  }
  if (payload.status !== "running" && payload.status !== "processing" && payload.status !== "queued" && payload.status !== "pending") {
    throw new VideoProviderError("模型返回了未知任务状态", true)
  }
  return { status: "processing", progress: payload.progress }
}

export async function submitVideo(model: VideoProviderModel, input: VideoProviderInput): Promise<Submission> {
  const body = buildVideoRequest(model, input)
  if (model.protocol === "grsai") return submitGrsaiGeneration(model, body)
  const payload = await request(model, endpoint(model, "submit"), body)
  if (payload.code && payload.code < 0) throw new VideoProviderError("即梦未能完成生成")
  const url = payload.data?.[0]?.url
  if (typeof url !== "string" || !url) throw new VideoProviderError("即梦响应缺少成片地址", true)
  return { kind: "ready", url }
}

export async function submitGrsaiGeneration(model: VideoProviderModel, body: object): Promise<Submission> {
  const payload = normalizeGrs(model, await request(model, endpoint(model, "submit"), body))
  // A returned task id is recoverable even when a relay omits its running status.
  if (typeof payload.id === "string" && payload.id.trim()
      && !["failed", "violation", "succeeded"].includes(payload.status || "")) {
    return { kind: "remote", id: payload.id }
  }
  if (payload.status === "succeeded" && !payload.results?.[0]?.url && typeof payload.id === "string" && payload.id.trim()) {
    return { kind: "remote", id: payload.id }
  }
  const result = parseGrs(payload)
  if (result.status === "failed") throw new VideoProviderError(result.error)
  if (result.status === "succeeded") return { kind: "ready", url: result.url, usage: result.usage }
  if (!payload.id || typeof payload.id !== "string") throw new VideoProviderError("中转站未返回任务编号", true)
  return { kind: "remote", id: payload.id }
}

export async function pollVideo(model: VideoProviderModel, id: string): Promise<Poll> {
  if (model.protocol !== "grsai") throw new VideoProviderError("该渠道不提供任务查询")
  const target = endpoint(model, "poll")
  target.searchParams.set("id", id)
  return parseGrs(normalizeGrs(model, await request(model, target)))
}
