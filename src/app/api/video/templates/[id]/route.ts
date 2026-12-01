import { getCurrentUserContext } from "@/lib/auth/session"
import { playTemplate } from "@/lib/video/template-media"

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getCurrentUserContext()
  if (!ctx) return new Response(null, { status: 401 })
  if (!ctx.enterprise || ctx.user.isSuperAdmin || !ctx.canAccess("video")) return new Response(null, { status: 403 })
  try { return await playTemplate((await params).id, req) }
  catch { return new Response(null, { status: 503 }) }
}

export const HEAD = GET
