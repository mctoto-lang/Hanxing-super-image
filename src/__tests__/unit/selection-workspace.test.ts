import { describe, expect, it } from "vitest"
import {
  mergeAnalysisBatches,
  packReviewBatches,
  reviewIdentity,
  validateAnalysisBatch,
} from "@/lib/selection/review-analysis"
import { monitorChangeEvents } from "@/lib/selection/monitor-events"
import { buildCandidateInput, SELECTION_ACTOR_CANDIDATES } from "@/lib/selection/actor-candidates"

describe("review evidence and sample integrity", () => {
  const base = {
    platform: "amazon",
    targetUrl: "https://www.amazon.com/dp/B000000001",
    externalId: "same",
    authorName: "author",
    content: "body",
  }
  it("separates same review IDs by target and platform", () => {
    expect(reviewIdentity(base)).not.toBe(reviewIdentity({ ...base, platform: "etsy" }))
    expect(reviewIdentity(base)).not.toBe(
      reviewIdentity({ ...base, targetUrl: "https://www.amazon.co.uk/dp/B000000001" }),
    )
  })
  it("hashes the complete body when no native ID exists", () => {
    const prefix = "long comment ".repeat(100)
    expect(reviewIdentity({ ...base, externalId: null, content: prefix + "a" })).not.toBe(
      reviewIdentity({ ...base, externalId: null, content: prefix + "b" }),
    )
  })
  it("packs full comments without losing long tails", () => {
    const comments = [
      { content: "a".repeat(1000) },
      { content: "b".repeat(2000) },
      { content: "c".repeat(50) },
    ]
    const batches = packReviewBatches(comments, 1500)
    expect(batches).toHaveLength(3)
    expect(batches.flat()).toEqual(comments)
  })
  it("rejects invented references and computes evidence counts", () => {
    const part = validateAnalysisBatch(
      {
        classifications: [
          { reviewId: "1", sentiment: "negative", purchaseIntent: false, question: true },
          { reviewId: "fake", sentiment: "positive" },
        ],
        themes: [
          {
            title: "难清洗",
            kind: "pain",
            reviewIds: ["1", "1", "fake"],
            count: 900,
            percent: 900,
          },
        ],
      },
      ["1", "2"],
    )
    expect(part.themes[0]).toMatchObject({ count: 1, percent: 100, reviewIds: ["1"] })
    expect(part.classifications).toHaveLength(1)
    expect(part.warnings).toHaveLength(1)
    expect(part.sentiment.negative).toBe(1)
  })
  it("merges evidence without counting repeated reviews twice", () => {
    const part = validateAnalysisBatch(
      {
        classifications: [{ reviewId: "1", sentiment: "positive" }],
        themes: [{ title: "轻便", kind: "strength", reviewIds: ["1"] }],
      },
      ["1"],
    )
    const merged = mergeAnalysisBatches([part, part])
    expect(merged.classifications).toHaveLength(1)
    expect(merged.themes[0]?.count).toBe(1)
  })
  it("handles malformed model payloads", () => {
    expect(validateAnalysisBatch(null, ["1"]).classifications).toEqual([])
    expect(
      validateAnalysisBatch(
        { classifications: [null, "x", { reviewId: "1", sentiment: "invented" }], themes: [null] },
        ["1"],
      ).themes,
    ).toEqual([])
  })
})
describe("comparable monitor changes", () => {
  const point = {
    date: "2026-11-01",
    price: "10",
    currency: "USD",
    likesCount: null,
    commentsCount: 0,
    viewsCount: null,
    stock: null,
  }
  it("does not turn missing values into zero or compare currencies", () => {
    expect(
      monitorChangeEvents([
        point,
        { ...point, date: "2026-11-02", price: "12", currency: "EUR", likesCount: 100 },
      ]),
    ).toEqual([])
  })
  it("applies thresholds to numeric changes but keeps inventory changes", () => {
    const events = monitorChangeEvents(
      [
        { ...point, stock: true },
        { ...point, price: "10.50", stock: false },
      ],
      10,
    )
    expect(events).toHaveLength(1)
    expect(events[0]?.kind).toBe("stock")
  })
})
describe("Apify candidate activation gate", () => {
  it("only activates the Etsy review actor that passed three listing probes", () =>
    expect(SELECTION_ACTOR_CANDIDATES.filter((a) => a.active).map((a) => a.actorId)).toEqual([
      "sourabhbgp/etsy-scraper",
    ]))
  it("uses listing-specific Etsy reviews and caps Reddit comments", () => {
    expect(
      buildCandidateInput("sourabhbgp/etsy-scraper", "https://www.etsy.com/listing/123", 200),
    ).toMatchObject({
      reviewScope: "listing",
      reviewSources: ["https://www.etsy.com/listing/123"],
      maxItems: 200,
    })
    expect(
      buildCandidateInput(
        "trudax/reddit-scraper-lite",
        "https://www.reddit.com/r/test/comments/123",
        200,
      ),
    ).toMatchObject({ maxPostCount: 1, maxComments: 200, skipComments: false })
  })
})
