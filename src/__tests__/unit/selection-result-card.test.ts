import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { ResultCard, type ResultCardProps } from "@/components/selection/result-card"
import { rawPoolRowToItem } from "@/lib/selection/pool-types"

function renderCard(row: Record<string, unknown>, props: Partial<ResultCardProps> = {}) {
  const item = rawPoolRowToItem({ id: "result", task_id: "task", title: "测试结果", ...row })
  return renderToStaticMarkup(createElement(ResultCard, { item, onOpen: vi.fn(), ...props }))
}

describe("Amazon 卡片排名", () => {
  it("显示来源榜单名称和单独的中文销量排名", () => {
    const html = renderCard({
      platform: "amazon",
      task_type: "discover",
      rank: 3,
      raw_data: {
        bestsellerPageData: { position: 3, categoryUrl: "https://www.amazon.com/gp/bestsellers/electronics" },
        bestsellerRanks: [{ rank: 8, category: "Electronics" }],
      },
    })
    expect(html).toContain("畅销榜#3")
    expect(html).toContain("销量排名#8")
    expect(html).not.toContain("BSR #")
  })

  it.each([
    ["https://www.amazon.co.uk/gp/new-releases/kitchen", "新品榜#3"],
    ["https://www.amazon.com/gp/newreleases/electronics", "新品榜#3"],
    [null, "榜单排名#3"],
  ])("渲染扁平榜单行 %s", (categoryUrl, label) => {
    expect(renderCard({ platform: "amazon", task_type: "discover", raw_data: { position: 3, categoryUrl } })).toContain(label)
  })

  it("搜索和监控原始行的顶层 position 不会当成榜单名次", () => {
    const product = { platform: "amazon", rank: 3, raw_data: { position: 3, categoryPageData: { productPosition: 3 } } }
    expect(renderCard({ ...product, task_type: "market" })).toContain("搜索排名#3")
    expect(renderCard({ ...product, task_type: "monitor" })).not.toContain("榜单排名")
    expect(renderCard({
      ...product,
      task_type: "market",
      raw_data: { ...product.raw_data, bestsellerRanks: [{ rank: 3, category: "Electronics" }] },
    })).toContain("销量排名#3")
  })
})

describe("Etsy 卡片指标", () => {
  it("零收藏时置顶店铺评价，评分旁省略重复计数", () => {
    const html = renderCard({ platform: "etsy", likes_count: 0, review_count: 1200, rating: "4.9", raw_data: { favorites: 0 } })
    expect(html).toContain("店铺评价 1.2K")
    expect(html).toContain("4.9")
    expect(html).not.toContain("(1.2K)")
    expect(html).not.toContain("收藏 0")
  })

  it.each([
    [{ favorites_per_day: 2.5, trending_score: 7 }, "日均收藏 2.5"],
    [{ favorites_per_day: 0, trending_score: 7 }, "热度 7"],
  ])("优先展示正数趋势 %j", (raw, label) => {
    const html = renderCard({ platform: "etsy", review_count: 200, raw_data: raw })
    expect(html).toContain(label)
    expect(html).not.toContain("店铺评价 200")
  })

  it("按可用字段回落到收藏、畅销或无指标", () => {
    expect(renderCard({ platform: "etsy", raw_data: { favorites: "1.2K" } })).toContain("收藏 1.2K")
    expect(renderCard({ platform: "etsy", likes_count: 0, tags: ["畅销"] })).toContain("畅销")
    const html = renderCard({ platform: "etsy", likes_count: 0, review_count: 0, raw_data: {} })
    expect(html).not.toMatch(/收藏|热度|店铺评价|畅销/)
  })
})

describe("竞品监控卡片操作", () => {
  it.each(["amazon", "tiktok"])("%s 卡片展示对应状态并在请求中禁用", (platform) => {
    const row = { platform, source_url: "https://example.com/item" }
    const onToggleMonitor = vi.fn()
    expect(renderCard(row, { monitorState: "add", onToggleMonitor })).toContain('aria-label="加入竞品监控"')
    expect(renderCard(row, { monitorState: "remove", onToggleMonitor })).toContain('aria-label="取消监控"')
    expect(renderCard(row, { monitorState: "managed", onToggleMonitor })).toContain('aria-disabled="true"')
    expect(renderCard(row, { monitorState: "remove", monitorPending: true, onToggleMonitor })).toContain('aria-busy="true"')
  })
})
