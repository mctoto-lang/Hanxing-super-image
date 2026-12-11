import { eq } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { generationReferences } from "@/db/schema/open-platform"
import { getCurrentUserContext } from "@/lib/auth/session"
import { readGenerationImage } from "@/lib/storage/generation-reference"
import { verifyUploadToken } from "@/lib/storage/upload-token"
import { OpenApiError } from "@/server/services/open-platform/access"
import { requireReadyReference } from "@/server/services/open-platform/generation-references"

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const headers = { "Cache-Control": "private, no-store" }
  const id = z.uuid().safeParse((await params).id)
  if (!id.success) return new Response(null, { status: 404, headers })
  const url = new URL(req.url)
  try {
    const signed = verifyUploadToken(url.pathname, url.searchParams)
    const member = signed ? null : await getCurrentUserContext()
    if (!signed && !member) return new Response(null, { status: 403, headers })
    const [row] = await db.select().from(generationReferences).where(eq(generationReferences.id, id.data)).limit(1)
    if (!row || (!signed && (member?.user.id !== row.userId || member?.enterprise?.id !== row.enterpriseId ||
      !(member.canAccess("create") || member.canAccess("video"))))) return new Response(null, { status: 404, headers })
    requireReadyReference(row)
    return await readGenerationImage(row.objectUrl, req.method === "HEAD", row.contentType!)
  } catch (e) {
    return new Response(null, { status: e instanceof OpenApiError ? e.status : 503, headers })
  }
}
export const HEAD = GET
