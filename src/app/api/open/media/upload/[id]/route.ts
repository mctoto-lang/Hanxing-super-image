import { Readable } from "node:stream"
import { z } from "zod"
import { verifyUploadToken } from "@/lib/storage/upload-token"
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/limits"
import { boundedImageBytes } from "@/lib/upload/external-reference"
import { transferSemaphore } from "@/lib/storage/semaphore"
import { OpenApiError, withOpenRequest } from "@/server/services/open-platform/access"
import { finishReferenceUpload, referenceOwner } from "@/server/services/open-platform/generation-references"

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return withOpenRequest(req, "mcp", "generation_upload_reference", async context => {
    const url = new URL(req.url)
    if (!verifyUploadToken(url.pathname, url.searchParams)) throw new OpenApiError(403, "invalid_ticket", "上传凭证已失效")
    const id = z.uuid().parse((await params).id)
    const owner = referenceOwner(context.actor)
    if (!req.body || Number(req.headers.get("content-length")) > MAX_IMAGE_UPLOAD_BYTES)
      throw new OpenApiError(413, "invalid_size", "请上传 20 MB 内的原始图片文件")
    await transferSemaphore.acquire()
    try {
      const stream = Readable.fromWeb(req.body as import("node:stream/web").ReadableStream<Uint8Array>, { signal: AbortSignal.timeout(60_000) })
      let bytes
      try { bytes = await boundedImageBytes(stream) } catch { throw new OpenApiError(413, "invalid_size", "文件大小不符或上传中断") }
      await finishReferenceUpload(owner, id, bytes, req.headers.get("content-type")?.split(";")[0]?.trim() ?? "")
      return Response.json({ referenceId: id, ready: true })
    } finally { transferSemaphore.release() }
  })
}
