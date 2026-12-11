import { randomUUID } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { imageSize } from "image-size"
import { db } from "@/db/client"
import { generationReferences } from "@/db/schema/open-platform"
import { env } from "@/lib/env"
import { loadStorageConfig } from "@/lib/storage/config"
import { allocateReferenceObject, providerReferenceUrl, readGenerationImage, writeReferenceObject } from "@/lib/storage/generation-reference"
import { transferSemaphore } from "@/lib/storage/semaphore"
import { signMediaPath, VIDEO_INPUT_TOKEN_TTL_SEC } from "@/lib/storage/upload-token"
import { downloadExternalReference, ReferenceImportError } from "@/lib/upload/external-reference"
import type { DbTx } from "../credits-service"
import { type OpenActor, OpenApiError } from "./access"

export const REFERENCE_PATH = "/api/open/media/reference/"
export const UPLOAD_PATH = "/api/open/media/upload/"
const EXPIRED = "参考图已到期，请重新上传"
type Reference = typeof generationReferences.$inferSelect
type Owner = Pick<Reference, "enterpriseId" | "userId"> & { connectionId: string }

export function referenceOwner(actor: OpenActor): Owner {
  if (!actor.generation?.kinds.length) throw new OpenApiError(403, "permission_denied", "连接无生成权限")
  return { enterpriseId: actor.enterpriseId, userId: actor.generation.member.user.id, connectionId: actor.connectionId }
}

export function inspectReference(bytes: Buffer) {
  let dim
  try { dim = imageSize(bytes) } catch { /* report the same file error */ }
  const type = dim?.type
  const complete = type === "png" ? bytes.subarray(-8, -4).toString("ascii") === "IEND"
    : type === "jpg" ? bytes.subarray(-2).equals(Buffer.from([255, 217]))
    : type === "gif" ? bytes.at(-1) === 59
    : type === "webp" && bytes.length >= 12 && bytes.readUInt32LE(4) + 8 === bytes.length
  if (!complete || !dim?.width || !dim.height || Math.max(dim.width, dim.height) > 8192)
    throw new OpenApiError(415, "invalid_image", "图片损坏、格式不支持或尺寸超过 8192 像素")
  return type === "jpg" ? "image/jpeg" : "image/" + type
}

async function reserve(owner: Owner, contentType: string, byteSize: number) {
  const id = randomUUID()
  const objectUrl = await allocateReferenceObject(owner.enterpriseId, id, contentType)
  const [row] = await db.insert(generationReferences).values({ id, ...owner, contentType, byteSize, objectUrl }).returning()
  return row!
}

export async function prepareReferenceUpload(actor: OpenActor, type: string, size: number) {
  const row = await reserve(referenceOwner(actor), type, size)
  const until = new Date(Date.now() + 10 * 60_000)
  return { referenceId: row.id, expiresAt: null, uploadExpiresAt: until.toISOString(), uploadUrl: signMediaPath(UPLOAD_PATH + row.id, until) }
}

export async function finishReferenceUpload(owner: Owner, id: string, bytes: Buffer, declared: string) {
  const type = inspectReference(bytes)
  if (type !== declared) throw new OpenApiError(415, "invalid_image", "图片内容与声明的类型不符")
  await db.transaction(async tx => {
    const [row] = await tx.select().from(generationReferences).where(and(eq(generationReferences.id, id),
      eq(generationReferences.enterpriseId, owner.enterpriseId), eq(generationReferences.userId, owner.userId),
      eq(generationReferences.connectionId, owner.connectionId))).for("update")
    if (!row) throw new OpenApiError(404, "not_found", "参考图不存在")
    if (row.readyAt) throw new OpenApiError(409, "already_uploaded", "该参考图已经完成上传")
    if (row.contentType !== type || row.byteSize !== bytes.length) throw new OpenApiError(400, "invalid_image", "文件与申请的类型或大小不符")
    await writeReferenceObject(row.objectUrl, bytes, type, tx)
    await tx.update(generationReferences).set({ readyAt: new Date() }).where(eq(generationReferences.id, id))
  })
}

export async function importReference(actor: OpenActor, url: string) {
  const owner = referenceOwner(actor)
  const cfg = await loadStorageConfig()
  const hosts = [new URL(env.NEXT_PUBLIC_APP_URL).hostname, cfg.cosBucket + ".cos." + cfg.cosRegion + ".myqcloud.com",
    cfg.cosBucket + ".cos." + cfg.cosRegion + ".tencentcos.cn"]
  if (cfg.cosBucket) {
    hosts.push(cfg.cosBucket + ".cos.accelerate.myqcloud.com", cfg.cosBucket + ".file.myqcloud.com",
      cfg.cosBucket + ".cos-internal." + cfg.cosRegion + ".myqcloud.com")
  }
  if (cfg.cosBaseUrl) hosts.push(new URL(cfg.cosBaseUrl).hostname)
  await transferSemaphore.acquire()
  try {
    let bytes
    try { bytes = await downloadExternalReference(url, hosts) }
    catch (error) {
      const reason = error instanceof ReferenceImportError ? error.message : "无法连接图片来源，请确认链接可从公网读取"
      throw new OpenApiError(400, "reference_import_failed", reason)
    }
    const type = inspectReference(bytes)
    const row = await reserve(owner, type, bytes.length)
    await finishReferenceUpload(owner, row.id, bytes, type)
    return { referenceId: row.id, expiresAt: null }
  } finally { transferSemaphore.release() }
}

export function referenceIdFromPath(raw: string) {
  const match = /^\/api\/open\/media\/reference\/([a-f0-9-]{36})$/.exec(raw)
  return match?.[1] ?? null
}

/** Native video uploads already passed the video workbench's file and size checks. */
export async function saveWebsiteVideoReference(enterpriseId: string, userId: string, bytes: Buffer, contentType: string) {
  const id = randomUUID()
  const objectUrl = await allocateReferenceObject(enterpriseId, id, contentType)
  await writeReferenceObject(objectUrl, bytes, contentType)
  await db.insert(generationReferences).values({ id, enterpriseId, userId, objectUrl, contentType, byteSize: bytes.length, readyAt: new Date() })
  return REFERENCE_PATH + id
}

export async function getReference(id: string, enterpriseId: string, userId: string, connectionId?: string, executor: typeof db | DbTx = db) {
  const [row] = await executor.select().from(generationReferences).where(and(eq(generationReferences.id, id),
    eq(generationReferences.enterpriseId, enterpriseId), eq(generationReferences.userId, userId),
    connectionId ? eq(generationReferences.connectionId, connectionId) : undefined)).limit(1)
  if (!row) throw new OpenApiError(404, "not_found", "参考图不存在或已过期，请重新上传")
  requireReadyReference(row)
  const head = await readGenerationImage(row.objectUrl, true, row.contentType, executor)
  if (head.status === 404) throw new OpenApiError(410, "reference_expired", EXPIRED)
  if (!head.ok) throw new Error("暂时无法读取参考图存储")
  return row
}

export function requireReadyReference(row: Reference) {
  if (!row.readyAt) throw new OpenApiError(409, "upload_pending", "请先完成参考图上传")
  return row
}

export async function signedReference(row: Reference) {
  requireReadyReference(row)
  const direct = await providerReferenceUrl(row.objectUrl, VIDEO_INPUT_TOKEN_TTL_SEC)
  return direct ?? signMediaPath(REFERENCE_PATH + row.id, new Date(Date.now() + VIDEO_INPUT_TOKEN_TTL_SEC * 1000))
}
