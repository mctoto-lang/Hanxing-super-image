import { createHash } from "node:crypto"
import {
  THEME_KINDS,
  type EvidenceTheme,
  type ReviewClassification,
  type ReviewReportData,
} from "./workspace-types"

export function reviewIdentity(row: {
  platform: string
  targetUrl: string | null
  externalId: string | null
  content: string | null
  authorName: string | null
}) {
  const identity = row.externalId
    ? `id:${row.externalId}`
    : `sha256:${createHash("sha256")
        .update(`${row.authorName ?? ""}\n${row.content ?? ""}`)
        .digest("hex")}`
  return `${row.platform}|${row.targetUrl ?? ""}|${identity}`
}

/** Never shorten review bodies: pack full comments by text budget. */
export function packReviewBatches<T extends { content: string | null }>(
  rows: T[],
  budget = 24_000,
): T[][] {
  const batches: T[][] = []
  let batch: T[] = [],
    size = 0
  for (const row of rows) {
    const length = (row.content?.length ?? 0) + 160
    if (batch.length && size + length > budget) {
      batches.push(batch)
      batch = []
      size = 0
    }
    batch.push(row)
    size += length
  }
  if (batch.length) batches.push(batch)
  return batches
}

const str = (value: unknown, max: number) =>
  typeof value === "string" ? value.trim().slice(0, max) : ""
/** Ignore invented evidence IDs. Counts/denominators are computed, never taken from AI. */
export function validateAnalysisBatch(raw: unknown, allowedIds: string[]): ReviewReportData {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const allowed = new Set(allowedIds)
  const classified = new Map<string, ReviewClassification>()
  for (const item of Array.isArray(data.classifications) ? data.classifications : []) {
    if (!item || typeof item !== "object") continue
    const r = item as Record<string, unknown>
    if (typeof r.reviewId !== "string" || !allowed.has(r.reviewId)) continue
    if (!["positive", "neutral", "negative"].includes(String(r.sentiment))) continue
    classified.set(r.reviewId, {
      reviewId: r.reviewId,
      sentiment: r.sentiment as ReviewClassification["sentiment"],
      purchaseIntent: r.purchaseIntent === true,
      question: r.question === true,
    })
  }
  const classifications = [...classified.values()]
  const themes: EvidenceTheme[] = []
  for (const item of Array.isArray(data.themes) ? data.themes : []) {
    if (!item || typeof item !== "object") continue
    const t = item as Record<string, unknown>
    if (!(THEME_KINDS as readonly unknown[]).includes(t.kind)) continue
    const reviewIds = [
      ...new Set(
        (Array.isArray(t.reviewIds) ? t.reviewIds : []).filter(
          (id): id is string => typeof id === "string" && classified.has(id),
        ),
      ),
    ]
    if (!reviewIds.length || !str(t.title, 100)) continue
    themes.push({
      id: `theme-${themes.length}`,
      kind: t.kind as EvidenceTheme["kind"],
      title: str(t.title, 100),
      explanation: str(t.explanation, 1000),
      suggestion: str(t.suggestion, 1000),
      reviewIds,
      count: reviewIds.length,
      percent: Math.round((reviewIds.length / classifications.length) * 100),
    })
  }
  return {
    headline: str(data.headline, 500),
    themes,
    classifications,
    sentiment: {
      positive: classifications.filter((r) => r.sentiment === "positive").length,
      neutral: classifications.filter((r) => r.sentiment === "neutral").length,
      negative: classifications.filter((r) => r.sentiment === "negative").length,
    },
    purchaseIntentCount: classifications.filter((r) => r.purchaseIntent).length,
    questionCount: classifications.filter((r) => r.question).length,
    warnings:
      classifications.length < allowedIds.length
        ? [`${allowedIds.length - classifications.length} 条评论未返回有效分类，未计入分析样本`]
        : [],
  }
}

export function mergeAnalysisBatches(parts: ReviewReportData[]): ReviewReportData {
  const classifications = [
    ...new Map(parts.flatMap((p) => p.classifications).map((r) => [r.reviewId, r])).values(),
  ]
  const merged = new Map<string, EvidenceTheme>()
  for (const theme of parts.flatMap((p) => p.themes)) {
    const key = `${theme.kind}:${theme.title.toLocaleLowerCase().replace(/\s/g, "")}`
    const old = merged.get(key)
    const ids = [...new Set([...(old?.reviewIds ?? []), ...theme.reviewIds])]
    merged.set(key, {
      ...theme,
      id: `theme-${merged.has(key) ? old!.id.split("-")[1] : merged.size}`,
      reviewIds: ids,
      count: ids.length,
      percent: classifications.length ? Math.round((ids.length / classifications.length) * 100) : 0,
    })
  }
  return {
    headline: parts
      .map((p) => p.headline)
      .filter(Boolean)
      .slice(0, 3)
      .join("；"),
    themes: [...merged.values()].sort((a, b) => b.count - a.count),
    classifications,
    sentiment: {
      positive: classifications.filter((r) => r.sentiment === "positive").length,
      neutral: classifications.filter((r) => r.sentiment === "neutral").length,
      negative: classifications.filter((r) => r.sentiment === "negative").length,
    },
    purchaseIntentCount: classifications.filter((r) => r.purchaseIntent).length,
    questionCount: classifications.filter((r) => r.question).length,
    warnings: parts.flatMap((p) => p.warnings),
  }
}
