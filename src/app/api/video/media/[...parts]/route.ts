import { getCurrentUserContext } from "@/lib/auth/session"
import { verifyUploadToken } from "@/lib/storage/upload-token"
import { parseMediaPath } from "@/lib/video/media-key"
import { serveVideoMedia, VideoMediaError } from "@/lib/video/media"

export async function GET(req: Request) {
  const { pathname, searchParams } = new URL(req.url)
  const media = parseMediaPath(pathname)
  if (!media) return new Response(null, { status: 404 })
  if (!verifyUploadToken(pathname, searchParams)) {
    const ctx = await getCurrentUserContext()
    if (!ctx) return new Response(null, { status: 401 })
    if (!ctx.canAccess("video") || ctx.enterprise?.id !== media.enterpriseId || ctx.user.id !== media.userId) {
      return new Response(null, { status: 403 })
    }
  }
  try {
    return await serveVideoMedia(req, media)
  } catch (e) {
    return new Response(null, { status: e instanceof VideoMediaError ? e.status : 503 })
  }
}

export const HEAD = GET
