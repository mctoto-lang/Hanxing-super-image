import { createReadStream } from "node:fs"
import { mkdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import COS from "cos-nodejs-sdk-v5"
import { env } from "@/lib/env"
import { buildKey } from "./cos"
import { loadStorageConfig, resolveCosTarget, type StorageConfigReader } from "./config"
import { isCosConfigured } from "./index"
import { getLocalPath, localImageDirectory } from "./local"
import { isPrivateReferencePath } from "./generation-image-path"

export async function allocateReferenceObject(enterpriseId: string, id: string, contentType: string) {
  const cfg = await loadStorageConfig()
  const ext = contentType === "image/jpeg" ? "jpg" : contentType.split("/")[1]
  const name = id + ".private-ref." + ext
  if (!isPrivateReferencePath(name)) throw new Error("参考图格式无效")
  if (cfg.provider !== "cos" || !isCosConfigured(cfg)) {
    // The non-root web process owns this directory even when the worker created the shared volume.
    return "/uploads/.video-input/" + localImageDirectory(enterpriseId, "image") + "/" + name
  }
  const { bucket, prefix } = resolveCosTarget(cfg, "reference")
  return "https://" + bucket + ".cos." + cfg.cosRegion + ".myqcloud.com/" + buildKey(prefix, enterpriseId, name)
}

async function cosLocation(raw: string, reader?: StorageConfigReader) {
  const cfg = await loadStorageConfig(reader)
  const url = new URL(raw)
  if (url.hostname !== cfg.cosBucket + ".cos." + cfg.cosRegion + ".myqcloud.com") throw new Error("图片存储位置不可用")
  const client = new COS({ SecretId: cfg.cosSecretId, SecretKey: cfg.cosSecretKey, Timeout: 15_000 })
  const publicParams = { Bucket: cfg.cosBucket, Region: cfg.cosRegion, Key: decodeURIComponent(url.pathname.slice(1)) }
  const params = { ...publicParams,
    ...(cfg.cosForceInternalEndpoint ? { Domain: cfg.cosBucket + ".cos." + cfg.cosRegion + ".tencentcos.cn" } : {}) }
  return { client, params, publicParams }
}

function localObject(raw: string) {
  const url = new URL(raw, env.NEXT_PUBLIC_APP_URL)
  return url.origin === new URL(env.NEXT_PUBLIC_APP_URL).origin && url.pathname.startsWith("/uploads/") ? getLocalPath(url.pathname) : null
}

export async function writeReferenceObject(raw: string, bytes: Buffer, contentType: string, reader?: StorageConfigReader) {
  if (!isPrivateReferencePath(raw)) throw new Error("参考图路径无效")
  const file = localObject(raw)
  if (file) {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
  } else {
    const { client, params } = await cosLocation(raw, reader)
    await client.putObject({ ...params, Body: bytes, ContentLength: bytes.length, ContentType: contentType, ACL: "private", CacheControl: "private, no-store" })
  }
}

export async function providerReferenceUrl(raw: string, ttlSeconds: number) {
  if (!isPrivateReferencePath(raw)) throw new Error("参考图路径无效")
  if (localObject(raw)) return null
  const { client, publicParams } = await cosLocation(raw)
  return client.getObjectUrl({ ...publicParams, Sign: true, Method: "GET", Expires: ttlSeconds })
}

/** Called with a server-owned object URL, never a caller-supplied location. */
export async function readGenerationImage(raw: string, head: boolean, contentType?: string, reader?: StorageConfigReader) {
  const headers = new Headers({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" })
  const file = localObject(raw)
  if (file) {
    const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (!info) return new Response(null, { status: 404, headers })
    headers.set("Content-Length", String(info.size))
    const type = path.extname(file).slice(1).toLowerCase()
    headers.set("Content-Type", contentType || "image/" + (type === "jpg" ? "jpeg" : type))
    return new Response(head ? null : Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, { headers })
  }
  const { client, params } = await cosLocation(raw, reader)
  if (head) {
    try {
      const response = await client.headObject(params)
      headers.set("Content-Type", contentType || String(response.headers?.["content-type"] || "application/octet-stream"))
      if (response.headers?.["content-length"] != null) headers.set("Content-Length", String(response.headers["content-length"]))
      return new Response(null, { headers })
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 404) return new Response(null, { status: 404, headers })
      throw e
    }
  }
  const upstream = await fetch(client.getObjectUrl({ ...params, Sign: true, Method: "GET", Expires: 60 }), {
    method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30_000),
  })
  if (!upstream.ok) {
    await upstream.body?.cancel()
    return new Response(null, { status: upstream.status === 404 ? 404 : 503, headers })
  }
  headers.set("Content-Type", contentType || upstream.headers.get("content-type") || "application/octet-stream")
  const size = upstream.headers.get("content-length")
  if (size) headers.set("Content-Length", size)
  return new Response(head ? null : upstream.body, { headers })
}
