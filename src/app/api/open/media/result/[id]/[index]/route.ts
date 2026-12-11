import { getCurrentUserContext } from "@/lib/auth/session"
import { z } from "zod"
import { verifyUploadToken } from "@/lib/storage/upload-token"
import { readImageResult } from "@/lib/storage/generation-result"

export async function GET(req: Request, { params }: { params: Promise<{ id: string; index: string }> }) {
  const { pathname, searchParams } = new URL(req.url)
  const { id, index } = await params
  const headers = { "Cache-Control": "private, no-store" }
  let owner: { enterpriseId: string; userId: string } | undefined
  if (!verifyUploadToken(pathname, searchParams)) {
    const member = await getCurrentUserContext()
    if (!member?.enterprise || !member.canAccess("assets")) return new Response(null, { status: 403, headers })
    owner = { enterpriseId: member.enterprise.id, userId: member.user.id }
  }
  if (!z.uuid().safeParse(id).success || !/^\d{1,2}$/.test(index)) return new Response(null, { status: 404, headers })
  try {
    const response = await readImageResult(id, Number(index), req.method === "HEAD", owner)
    response.headers.set("Cache-Control", "private, no-store")
    return response
  } catch (e) { return new Response(null, { status: (e as NodeJS.ErrnoException).code === "ENOENT" ? 410 : 503, headers }) }
}
export const HEAD = GET
