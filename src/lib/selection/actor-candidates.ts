/** Reviewed 2026-11-30. Candidates stay inactive until three public-target probes pass.
 * Historical popularity is a selection signal, not a reliability guarantee.
 */
export const SELECTION_ACTOR_CANDIDATES = [
  {
    platform: "x",
    type: "review",
    actorId: "apidojo/twitter-scraper-lite",
    users: "61K",
    active: false,
    reason: "支持单帖/回复；较大版本禁止该用途",
  },
  {
    platform: "reddit",
    type: "review",
    actorId: "trudax/reddit-scraper-lite",
    users: "55K",
    active: false,
    reason: "修正最低 10 条计费限制后试抓仍无有效评论，保留现有通道",
  },
  {
    platform: "etsy",
    type: "review",
    actorId: "sourabhbgp/etsy-scraper",
    users: "534",
    active: true,
    reason: "支持指定 listing 评论，避免混入店铺其他商品",
  },
  {
    platform: "etsy",
    type: "monitor",
    actorId: "epctex/etsy-scraper",
    users: "6K",
    active: false,
    reason: "三个目标中一个超时，且价格缺少独立币种字段，暂不启用",
  },
] as const

export function buildCandidateInput(
  actorId: string,
  targetUrl: string,
  limit: number,
): Record<string, unknown> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("Invalid sample limit")
  switch (actorId) {
    case "apidojo/twitter-scraper-lite":
      return { startUrls: [targetUrl], maxItems: limit }
    case "trudax/reddit-scraper-lite":
      return {
        startUrls: [{ url: targetUrl }],
        maxItems: Math.max(10, limit),
        maxPostCount: 1,
        maxComments: limit,
        skipComments: false,
        includeMediaLinks: false,
      }
    case "sourabhbgp/etsy-scraper":
      return {
        mode: "reviews",
        reviewScope: "listing",
        reviewSources: [targetUrl],
        reviewSort: "recency",
        maxItems: limit,
      }
    case "epctex/etsy-scraper":
      return { startUrls: [targetUrl], maxItems: 1, proxy: { useApifyProxy: true } }
    default:
      throw new Error("Unreviewed actor candidate")
  }
}
