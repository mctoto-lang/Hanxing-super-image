import { and, eq, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { selectionObjects, selectionResults } from "@/db/schema"
import { resolveMonitorTarget } from "@/lib/selection/monitor-target"
import type { DbTx } from "@/server/services/credits-service"

export async function lockSelectionTarget(tx: DbTx, enterpriseId: string, url: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${enterpriseId + ":object:" + url}))`)
}

export function canonicalObjectUrl(url: string) {
  const resolved = resolveMonitorTarget(url)
  if (resolved.ok) return resolved.target.url
  const parsed = new URL(url)
  if (!["https:", "http:"].includes(parsed.protocol)) throw new Error("来源链接无效")
  parsed.hash = ""
  for (const key of [...parsed.searchParams.keys()])
    if (/^(utm_|ref$|tag$)/i.test(key)) parsed.searchParams.delete(key)
  return parsed.toString()
}

export async function ensureSelectionObject(input: {
  enterpriseId: string
  platform: string
  url: string
  externalId?: string | null
  title?: string | null
  imageUrl?: string | null
  country?: string | null
  latestResultId?: string | null
}) {
  const canonicalUrl = canonicalObjectUrl(input.url)
  const [object] = await db
    .insert(selectionObjects)
    .values({
      enterpriseId: input.enterpriseId,
      platform: input.platform,
      canonicalUrl,
      externalId: input.externalId,
      title: input.title,
      imageUrl: input.imageUrl,
      country: input.country,
      latestResultId: input.latestResultId,
    })
    .onConflictDoUpdate({
      target: [
        selectionObjects.enterpriseId,
        selectionObjects.platform,
        selectionObjects.canonicalUrl,
      ],
      set: {
        title: input.title || sql`${selectionObjects.title}`,
        externalId: input.externalId || sql`${selectionObjects.externalId}`,
        country: input.country || sql`${selectionObjects.country}`,
        imageUrl: input.imageUrl || sql`${selectionObjects.imageUrl}`,
        latestResultId: input.latestResultId || sql`${selectionObjects.latestResultId}`,
        updatedAt: new Date(),
      },
    })
    .returning()
  return object!
}

export async function objectFromResult(enterpriseId: string, resultId: string) {
  const [result] = await db
    .select()
    .from(selectionResults)
    .where(and(eq(selectionResults.id, resultId), eq(selectionResults.enterpriseId, enterpriseId)))
    .limit(1)
  if (!result?.sourceUrl) throw new Error("来源对象不存在或缺少链接")
  return ensureSelectionObject({
    enterpriseId,
    platform: result.platform,
    url: result.sourceUrl,
    externalId: result.externalId,
    title: result.title || result.content,
    imageUrl: result.images?.[0],
    country: result.country,
    latestResultId: result.id,
  })
}
