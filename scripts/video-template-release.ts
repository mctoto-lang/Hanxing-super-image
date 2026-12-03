import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { Writable } from "node:stream"
import { finished } from "node:stream/promises"
import type COS from "cos-nodejs-sdk-v5"
import { z } from "zod"
import { videoTemplates } from "@/lib/video/templates"
import { showcaseItems } from "@/lib/video/showcases"

export const templateFiles = [...new Set([
  ...videoTemplates.flatMap(t => t.sourceFile ? [t.file, t.sourceFile] : [t.file]),
  ...showcaseItems.flatMap(t => t.file ? [t.file] : []),
])].sort()

export const stagingPrefix = "video/release-staging/"
const shaHeader = "x-cos-meta-sha256"
const privateVideo = { ACL: "private", ContentType: "video/mp4", CacheControl: "private, max-age=86400" } as const
const maxCopyBytes = 5 * 1024 ** 3
const releaseSchema = z.object({
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]*-[0-9]+$/),
  region: z.string().regex(/^[a-z][a-z0-9-]+$/),
  files: z.array(z.object({
    url: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().positive().max(maxCopyBytes),
    etag: z.string().regex(/^"[a-zA-Z0-9_-]{1,128}"$/),
  }).strict()),
}).strict()

export type VideoRelease = z.infer<typeof releaseSchema>
export type ReleaseFile = VideoRelease["files"][number]
type Digest = Pick<ReleaseFile, "sha256" | "bytes">
type ObjectKey = Pick<COS.ObjectParams, "Bucket" | "Region" | "Key">

export function stagingUrl(bucket: string, region: string, file: string) {
  return `https://${bucket}.cos.${region}.myqcloud.com/${stagingPrefix}${file}`
}

export function parseVideoRelease(raw: unknown, requiredFiles = templateFiles) {
  const release = releaseSchema.parse(raw)
  const missing = new Set(requiredFiles)
  for (const entry of release.files) {
    const file = entry.sha256.slice(0, 24) + ".mp4"
    if (entry.url !== stagingUrl(release.bucket, release.region, file) || !missing.delete(file)) {
      throw new Error("素材清单的来源、文件名或唯一性校验失败 " + file)
    }
  }
  if (missing.size) throw new Error(`素材清单缺少 ${missing.size} 项，如 ${[...missing][0]}`)
  return release
}

export async function inspectOriginal(source: string, file: string) {
  const sha = createHash("sha256")
  const md5 = createHash("md5")
  let bytes = 0
  for await (const chunk of createReadStream(source)) {
    sha.update(chunk)
    md5.update(chunk)
    bytes += chunk.length
  }
  const sha256 = sha.digest("hex")
  if (!bytes || bytes > maxCopyBytes || sha256.slice(0, 24) + ".mp4" !== file) {
    throw new Error("原片大小或 SHA-256 校验失败 " + file)
  }
  return { sha256, bytes, md5: md5.digest("base64") }
}

function hasStatus(error: unknown, status: number) {
  return typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === status
}

// Older production imports lack the SHA header. Read and hash these objects before accepting them.
async function verifyObject(cos: COS, key: ObjectKey, head: COS.HeadObjectResult, expected: Digest, expectedETag: string) {
  if (Number(head.headers?.["content-length"]) !== expected.bytes) throw new Error("COS 对象大小不符 " + key.Key)
  const sha = head.headers?.[shaHeader]
  if (sha && sha !== expected.sha256) throw new Error("COS 对象 SHA-256 元数据不符 " + key.Key)
  if (sha && head.ETag === expectedETag) return
  const hash = createHash("sha256")
  const sink = new Writable({ write(chunk, _encoding, done) { hash.update(chunk); done() } })
  await Promise.all([finished(sink), cos.getObject({ ...key, IfMatch: head.ETag, Output: sink })])
  if (hash.digest("hex") !== expected.sha256) throw new Error("COS 对象内容 SHA-256 不符 " + key.Key)
}

async function ensureObject(cos: COS, key: ObjectKey, expected: Digest, expectedETag: string, create: () => Promise<unknown>) {
  let head: COS.HeadObjectResult
  let created = false
  try {
    head = await cos.headObject(key)
  } catch (err) {
    if (!hasStatus(err, 404)) throw err
    try {
      await create()
      created = true
    } catch (writeError) {
      if (!hasStatus(writeError, 409)) throw writeError
    }
    head = await cos.headObject(key)
  }
  await verifyObject(cos, key, head, expected, expectedETag)
  return { created, etag: head.ETag }
}

export function uploadOriginal(cos: COS, key: ObjectKey, source: string, digest: Awaited<ReturnType<typeof inspectOriginal>>) {
  const singlePartETag = '"' + Buffer.from(digest.md5, "base64").toString("hex") + '"'
  return ensureObject(cos, key, digest, singlePartETag, () => cos.putObject({
    ...key, ...privateVideo, Body: createReadStream(source), ContentLength: digest.bytes,
    Headers: { [shaHeader]: digest.sha256, "Content-MD5": digest.md5, "x-cos-forbid-overwrite": "true" },
  }))
}

export function copyReleaseFile(cos: COS, key: ObjectKey, entry: ReleaseFile) {
  return ensureObject(cos, key, entry, entry.etag, () => cos.putObjectCopy({
    ...key, ...privateVideo, CopySource: entry.url.slice("https://".length),
    CopySourceIfMatch: entry.etag, MetadataDirective: "Replaced",
    Headers: { [shaHeader]: entry.sha256, "x-cos-forbid-overwrite": "true" },
  }))
}
