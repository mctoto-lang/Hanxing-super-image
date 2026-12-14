import { UPLOAD_ROOT } from "@/lib/storage/upload-root"
import path from "node:path"
import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { Readable } from "node:stream"
import COS from "cos-nodejs-sdk-v5"
import { loadStorageConfig, type StorageConfig } from "@/lib/storage/config"
import { legacyTemplatePrefix, VIDEO_COS_PREFIX, videoByteRange } from "./media-key"
import { uploadVideoInput } from "./media"
import { videoTemplates } from "./templates"
import { showcaseItem } from "./showcases"

export function templateObject(cfg: StorageConfig, file: string) {
  return { Bucket: cfg.cosBucket, Region: cfg.cosRegion, Key: VIDEO_COS_PREFIX + "templates/" + file }
}

export function localTemplateFile(file: string) {
  return path.resolve(UPLOAD_ROOT, ".video-templates", file)
}

async function templateResponse(file: string, request?: Request) {
  const cfg = await loadStorageConfig()
  if (cfg.provider === "cos") {
    const client = new COS({ SecretId: cfg.cosSecretId, SecretKey: cfg.cosSecretKey })
    let object = templateObject(cfg, file)
    const server = cfg.cosForceInternalEndpoint
      ? { Domain: `${cfg.cosBucket}.cos.${cfg.cosRegion}.tencentcos.cn` } : {}
    let info
    try {
      info = await client.headObject({ ...object, ...server })
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error
      object = { ...object, Key: legacyTemplatePrefix(cfg.configPrefix) + file }
      info = await client.headObject({ ...object, ...server })
    }
    if (request?.method === "HEAD") {
      return new Response(null, { headers: { "Content-Type": "video/mp4", "Accept-Ranges": "bytes",
        "Content-Length": String(info.headers?.["content-length"]), "Cache-Control": "private, max-age=300" } })
    }
    const url = client.getObjectUrl({ ...object, ...(request ? {} : server), Sign: true, Expires: 900, Protocol: "https:" })
    if (request) return new Response(null, { status: 307, headers: { Location: url, "Cache-Control": "private, no-store" } })
    return fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(120_000) })
  }
  const local = localTemplateFile(file)
  const { size } = await stat(local)
  const range = videoByteRange(request?.headers.get("range") ?? null, size)
  if (range === false) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } })
  const headers = new Headers({ "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=300" })
  headers.set("Content-Length", String(range ? range.end - range.start + 1 : size))
  if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`)
  const body = request?.method === "HEAD" ? null : Readable.toWeb(createReadStream(local, range || {})) as ReadableStream<Uint8Array>
  return new Response(body, { headers, status: range ? 206 : 200 })
}

export async function playTemplate(id: string, req: Request) {
  const item = showcaseItem(id)
  if (!item?.file) return new Response(null, { status: 404 })
  return templateResponse(item.file, req)
}

export async function importTemplate(id: string, enterpriseId: string, userId: string) {
  const item = videoTemplates.find(row => row.id === id)
  if (!item?.sourceFile) throw new Error("此样片没有可用的参考视频")
  const response = await templateResponse(item.sourceFile)
  if (!response.ok || !response.body) throw new Error("模板源视频暂时无法读取")
  return uploadVideoInput(response.body, "video/mp4", enterpriseId, userId)
}
