import { UPLOAD_ROOT } from "@/lib/storage/upload-root"
import { getReference, referenceIdFromPath, saveWebsiteVideoReference, signedReference } from "@/server/services/open-platform/generation-references"
import type { DbTx } from "@/server/services/credits-service"
import { randomUUID } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { copyFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { imageSize } from "image-size"
import COS from "cos-nodejs-sdk-v5"
import { env } from "@/lib/env"
import { loadStorageConfig, type StorageConfig } from "@/lib/storage/config"
import { checkAllowedDownloadHost } from "@/lib/storage/cos"
import { getStorage } from "@/lib/storage"
import { readImageResult } from "@/lib/storage/generation-result"
import { generationResultPath } from "@/lib/storage/generation-image-path"
import { signUploadToken, signVideoInputToken, VIDEO_INPUT_TOKEN_TTL_SEC } from "@/lib/storage/upload-token"
import { parseMediaPath, VIDEO_COS_PREFIX, VIDEO_MEDIA_ROUTE, videoByteRange } from "./media-key"

type MediaPath = NonNullable<ReturnType<typeof parseMediaPath>>
type MediaMetadata = {
  contentType: string
  size: number
  durationSeconds?: number
  width?: number
  height?: number
}

const mimeExt: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
  "audio/mpeg": "mp3", "video/mp4": "mp4",
}
export const VIDEO_MEDIA_LIMITS = { image: 20 * 1024 ** 2, audio: 30 * 1024 ** 2, video: 250 * 1024 ** 2 }
const run = promisify(execFile)

// Store private files with an unservable extension as an extra guard against /uploads aliases.
function localFile(media: MediaPath) {
  // app (inputs) and worker (outputs) can run with different UIDs on the shared volume.
  return path.resolve(UPLOAD_ROOT, ".video-" + media.kind, media.enterpriseId!, media.userId!, media.id + "." + media.ext + ".bin")
}

export class VideoMediaError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

function cosObject(cfg: StorageConfig, media: MediaPath) {
  if (!cfg.cosSecretId || !cfg.cosSecretKey || !cfg.cosBucket || !cfg.cosRegion) {
    throw new VideoMediaError("视频存储配置不完整", 503)
  }
  const client = new COS({ SecretId: cfg.cosSecretId, SecretKey: cfg.cosSecretKey })
  const params = { Bucket: cfg.cosBucket, Region: cfg.cosRegion, Key: VIDEO_COS_PREFIX + media.key }
  const serverParams = cfg.cosForceInternalEndpoint
    ? { ...params, Domain: `${cfg.cosBucket}.cos.${cfg.cosRegion}.tencentcos.cn` } : params
  return { client, params, serverParams }
}

function mediaOfOwner(raw: string, enterpriseId: string, userId: string) {
  const media = parseMediaPath(raw)
  if (!media || media.enterpriseId !== enterpriseId || media.userId !== userId) {
    throw new VideoMediaError("该素材不属于当前用户", 403)
  }
  return media
}

/** Standalone Windows/macOS development may not have a system ffprobe installation. */
async function probePortable(file: string, contentType: string, size: number): Promise<MediaMetadata> {
  const { mediaInfoFactory, isTrackType } = await import("mediainfo.js")
  const parser = await mediaInfoFactory({ format: "object" })
  const handle = await open(file, "r")
  try {
    const result = await parser.analyzeData(size, async (length, offset) => {
      const bytes = Buffer.alloc(Math.min(length, size - offset))
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
      return bytes.subarray(0, bytesRead)
    })
    const tracks = result.media?.track || []
    const general = tracks.find(t => isTrackType(t, "General"))
    const video = tracks.find(t => isTrackType(t, "Video"))
    const audio = tracks.find(t => isTrackType(t, "Audio"))
    const isVideo = contentType === "video/mp4"
    const track = isVideo ? video : audio
    const durationSeconds = Number(track?.Duration ?? general?.Duration)
    if (!track || !Number.isFinite(durationSeconds) || durationSeconds <= 0 ||
      (isVideo && (general?.Format !== "MPEG-4" || !video?.Width || !video.Height)) ||
      (!isVideo && (general?.Format !== "MPEG Audio" || audio?.Format !== "MPEG Audio"))) {
      throw new VideoMediaError("无法读取有效的媒体时长或画面尺寸", 415)
    }
    return { contentType, size, durationSeconds, ...(isVideo ? { width: video!.Width, height: video!.Height } : {}) }
  } finally {
    parser.close()
    await handle.close()
  }
}

async function probe(file: string, contentType: string): Promise<MediaMetadata> {
  const { size } = await stat(file)
  const video = contentType === "video/mp4"
  if (video) {
    const f = await open(file, "r")
    try {
      const head = Buffer.alloc(12)
      await f.read(head, 0, 12, 0)
      if (head.toString("ascii", 4, 8) !== "ftyp") throw new VideoMediaError("仅支持 MP4 视频", 415)
    } finally { await f.close() }
  }
  try {
    const { stdout } = await run(process.env.FFPROBE_PATH || "ffprobe", [
      "-v", "error", "-protocol_whitelist", "file", "-f", video ? "mov" : "mp3",
      "-select_streams", video ? "V:0" : "a:0",
      "-show_entries", "stream=codec_type,width,height,duration:format=duration", "-of", "json", file,
    ], { timeout: 30_000, maxBuffer: 65536, windowsHide: true })
    const result = JSON.parse(stdout)
    const stream = result.streams?.[0]
    const trackDuration = Number(stream?.duration)
    const durationSeconds = Number.isFinite(trackDuration) && trackDuration > 0
      ? trackDuration : Number(result.format?.duration)
    if (stream?.codec_type !== (video ? "video" : "audio") || !Number.isFinite(durationSeconds) ||
        durationSeconds <= 0 || (video && !(stream.width > 0 && stream.height > 0))) throw new Error()
    return { contentType, size, durationSeconds, ...(video ? { width: stream.width, height: stream.height } : {}) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return probePortable(file, contentType, size)
    }
    throw new VideoMediaError("无法读取有效的媒体时长或画面尺寸", 415)
  }
}

function webStream(body: ReadableStream<Uint8Array>) {
  return Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>)
}

async function writeMedia(
  body: ReadableStream<Uint8Array>, contentType: string, enterpriseId: string, userId: string,
  kind: "input" | "output", id: string,
) {
  const ext = mimeExt[contentType]
  if (!ext) throw new VideoMediaError("支持 JPG、PNG、WebP、MP4 和 MP3 文件", 415)
  const limit = contentType.startsWith("image/") ? VIDEO_MEDIA_LIMITS.image
    : contentType.startsWith("audio/") ? VIDEO_MEDIA_LIMITS.audio : VIDEO_MEDIA_LIMITS.video
  const temp = await mkdtemp(path.join(tmpdir(), "hanxing-video-"))
  const file = path.join(temp, `media.${ext}`)
  try {
    let bytes = 0
    await pipeline(webStream(body), new Transform({
      transform(chunk: Buffer, _enc, callback) {
        bytes += chunk.length
        if (bytes > limit) callback(new VideoMediaError(`文件超过 ${limit / 1024 ** 2} MB 限制`, 413))
        else callback(null, chunk)
      },
    }), createWriteStream(file))
    if (kind === "input" && contentType.startsWith("image/")) {
      const buffer = await readFile(file)
      let image
      try { image = imageSize(buffer) } catch { /* report the same format error */ }
      if (!image?.width || !image.height || image.type !== ext) throw new VideoMediaError("图片内容与声明的格式不匹配", 415)
      const url = await saveWebsiteVideoReference(enterpriseId, userId, buffer, contentType)
      return { url, contentType, size: buffer.length, width: image.width, height: image.height }
    }
    const meta = await probe(file, contentType)
    const cfg = await loadStorageConfig()
    const url = `${VIDEO_MEDIA_ROUTE}${cfg.provider}/${enterpriseId}/${userId}/${kind}/${id}.${ext}`
    const media = mediaOfOwner(url, enterpriseId, userId)
    if (cfg.provider === "cos") {
      const { client, serverParams } = cosObject(cfg, media)
      await client.putObject({
        ...serverParams, Body: createReadStream(file), ContentLength: meta.size, ContentType: contentType,
        ACL: "private", CacheControl: "private, no-store",
        Headers: { "x-cos-meta-mediainfo": Buffer.from(JSON.stringify(meta)).toString("base64") },
      })
    } else {
      const target = localFile(media)
      await mkdir(path.dirname(target), { recursive: true })
      const staged = target + "." + randomUUID()
      try {
        await copyFile(file, staged)
        await writeFile(staged + ".json", JSON.stringify(meta))
        await rename(staged, target)
        await rename(staged + ".json", target + ".json")
      } finally {
        await Promise.all([rm(staged, { force: true }), rm(staged + ".json", { force: true })])
      }
    }
    return { url, ...meta }
  } finally { await rm(temp, { recursive: true, force: true }) }
}

export function uploadVideoInput(body: ReadableStream<Uint8Array>, contentType: string, enterpriseId: string, userId: string) {
  return writeMedia(body, contentType, enterpriseId, userId, "input", randomUUID())
}

async function metadata(media: MediaPath): Promise<MediaMetadata> {
  try {
    if (media.backend === "local") {
      const file = localFile(media)
      const [sidecar, stored] = await Promise.all([readFile(file + ".json", "utf8"), stat(file)])
      const info: MediaMetadata = JSON.parse(sidecar)
      if (!stored.isFile() || stored.size !== info.size) throw new VideoMediaError("素材已不存在", 404)
      return info
    }
    const { client, serverParams } = cosObject(await loadStorageConfig(), media)
    const head = await client.headObject(serverParams)
    const info = head.headers?.["x-cos-meta-mediainfo"]
    if (typeof info !== "string") throw new Error("视频元数据缺失")
    return JSON.parse(Buffer.from(info, "base64").toString())
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as { statusCode?: number }).statusCode === 404) {
      throw new VideoMediaError("素材已不存在", 404)
    }
    throw err
  }
}

export function getVideoInputMetadata(raw: string, enterpriseId: string, userId: string, tx?: DbTx) {
  if (raw.startsWith("/api/open/media/reference/")) {
    const id = referenceIdFromPath(raw)
    if (!id) throw new VideoMediaError("参考图编号无效")
    return getReference(id, enterpriseId, userId, undefined, tx).then(ref => ({
      contentType: ref.contentType!, size: ref.byteSize!,
    }) as MediaMetadata)
  }
  return metadata(mediaOfOwner(raw, enterpriseId, userId))
}

export async function hasStoredVideoOutput(raw: string, enterpriseId: string, userId: string) {
  const media = mediaOfOwner(raw, enterpriseId, userId)
  if (media.kind !== "output") return false
  try {
    await metadata(media)
    return true
  } catch (e) {
    if ((e instanceof VideoMediaError && e.status === 404) || (e as NodeJS.ErrnoException).code === "ENOENT") return false
    throw e
  }
}

export async function getVideoInputUrl(raw: string, enterpriseId: string, userId: string) {
  if (raw.startsWith("/api/open/media/reference/")) {
    const id = referenceIdFromPath(raw)
    if (!id) throw new VideoMediaError("参考图编号无效")
    return signedReference(await getReference(id, enterpriseId, userId))
  }
  const media = mediaOfOwner(raw, enterpriseId, userId)
  if (media.backend === "cos") {
    const { client, params } = cosObject(await loadStorageConfig(), media)
    return client.getObjectUrl({ ...params, Sign: true, Expires: VIDEO_INPUT_TOKEN_TTL_SEC })
  }
  return signVideoInputToken(raw)
}

/** Validate each redirect independently before opening the next connection. */
async function fetchTrusted(source: string, cfg: StorageConfig, trustedHosts: string[], extraHttpsHosts: string[]) {
  let url = new URL(source, env.NEXT_PUBLIC_APP_URL)
  for (let hop = 0; hop < 5; hop++) {
    const allowed = checkAllowedDownloadHost(url, cfg, trustedHosts).ok
      || (url.protocol === "https:" && extraHttpsHosts.some(s => url.hostname === s || url.hostname.endsWith("." + s)))
    if (!allowed || url.username || url.password || !["http:", "https:"].includes(url.protocol)) {
      throw new VideoMediaError("媒体来源域名未经授权")
    }
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(180_000) })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const location = response.headers.get("location")
      if (!location) throw new VideoMediaError("媒体源重定向缺少地址")
      url = new URL(location, url)
      continue
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new VideoMediaError(`媒体源返回 HTTP ${response.status}`, 502)
    }
    return { response, body: response.body }
  }
  throw new VideoMediaError("媒体源重定向次数过多")
}

export async function storeGeneratedVideo(
  sourceUrl: string, enterpriseId: string, userId: string, taskId: string, apiEndpoint: string,
) {
  const cfg = await loadStorageConfig()
  const existingUrl = `${VIDEO_MEDIA_ROUTE}${cfg.provider}/${enterpriseId}/${userId}/output/${taskId}.mp4`
  const existing = mediaOfOwner(existingUrl, enterpriseId, userId)
  try {
    // A worker may finish copying a video just before losing its database lease.
    const meta = await metadata(existing)
    if (meta.durationSeconds && meta.width && meta.height) {
      return { mediaUrl: existingUrl, durationSeconds: meta.durationSeconds, width: meta.width, height: meta.height }
    }
  } catch (e) {
    if (!(e instanceof VideoMediaError && e.status === 404) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e
  }
  const { body } = await fetchTrusted(sourceUrl, cfg,
    [new URL(apiEndpoint).hostname], ["aitohumanize.com", "douyinvod.com"])
  const saved = await writeMedia(body, "video/mp4", enterpriseId, userId, "output", taskId)
  return { mediaUrl: saved.url, durationSeconds: saved.durationSeconds!, width: saved.width!, height: saved.height! }
}

async function videoSourceImage(sourceUrl: string, enterpriseId: string, userId: string, assetTaskId?: string) {
  const app = new URL(env.NEXT_PUBLIC_APP_URL)
  let target = new URL(sourceUrl, app)
  if (assetTaskId && target.origin === app.origin) {
    const index = Number(target.pathname.split("/").at(-1))
    if (Number.isInteger(index) && target.pathname === generationResultPath(assetTaskId, index)) {
      return readImageResult(assetTaskId, index, false, { enterpriseId, userId })
    }
  }
  const cfg = await loadStorageConfig()
  if (target.origin === app.origin && target.pathname === "/api/image/proxy") {
    target = new URL(target.searchParams.get("url") || "", app)
  }
  const hints: string[] = []
  let link = target.href
  if (target.origin === app.origin) {
    if (!target.pathname.startsWith(`/uploads/${enterpriseId}/`)) throw new VideoMediaError("企业图片路径无效")
    link = signUploadToken(target.href)
    hints.push(app.hostname)
  } else if (target.hostname === `${cfg.cosBucket}.cos.${cfg.cosRegion}.myqcloud.com`
    || (cfg.cosBaseUrl && target.hostname === new URL(cfg.cosBaseUrl).hostname)) {
    if (!target.pathname.split("/").includes(enterpriseId)) throw new VideoMediaError("图片属于其他企业", 403)
    const storage = await getStorage()
    link = await storage.presignGet?.(link, 600) || link
  }
  return (await fetchTrusted(link, cfg, hints, ["kwcdn.com", "img.cdnfe.com"])).response
}

/** Asset selections also carry the verified task ID so a private result can be read as its owner. */
export async function importVideoImage(sourceUrl: string, enterpriseId: string, userId: string, assetTaskId?: string) {
  const response = await videoSourceImage(sourceUrl, enterpriseId, userId, assetTaskId)
  const body = response.body
  if (!response.ok || !body) {
    await body?.cancel()
    throw new VideoMediaError("暂时无法读取所选图片", response.ok ? 502 : response.status)
  }
  const type = response.headers.get("content-type")?.split(";")[0]?.toLowerCase() || ""
  if (!["image/png", "image/webp", "image/jpeg"].includes(type)) {
    await body.cancel()
    throw new VideoMediaError("商品图片格式不支持", 415)
  }
  return uploadVideoInput(body, type, enterpriseId, userId)
}

export async function serveVideoMedia(req: Request, media: MediaPath) {
  const info = await metadata(media)
  const range = videoByteRange(req.headers.get("range"), info.size)
  const headers = new Headers({ "Content-Type": info.contentType, "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" })
  if (range === false) {
    headers.set("Content-Range", `bytes */${info.size}`)
    return new Response(null, { status: 416, headers })
  }
  if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${info.size}`)
  headers.set("Content-Length", String(range ? range.end - range.start + 1 : info.size))
  if (new URL(req.url).searchParams.has("download")) {
    headers.set("Content-Disposition", `attachment; filename="${media.id}.${media.ext}"`)
  }
  const init = { headers, status: range ? 206 : 200 }
  if (req.method === "HEAD") return new Response(null, init)
  if (media.backend === "local") {
    const stream = createReadStream(localFile(media), range || {})
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, init)
  }
  const cfg = await loadStorageConfig()
  const { client, serverParams } = cosObject(cfg, media)
  const signed = client.getObjectUrl({ ...serverParams, Sign: true, Expires: 300 })
  const object = await fetch(signed, {
    headers: range ? { Range: `bytes=${range.start}-${range.end}` } : {},
    redirect: "error", signal: req.signal,
  })
  if (object.status !== init.status || !object.body) {
    await object.body?.cancel()
    throw new VideoMediaError("暂时无法读取视频存储", 502)
  }
  return new Response(object.body, init)
}
