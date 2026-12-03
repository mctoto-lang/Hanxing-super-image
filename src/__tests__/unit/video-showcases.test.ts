import { existsSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import catalog from "@/lib/video/showcase-catalog.json"
import { categoryShowcases, modeShowcases, showcaseCategories, showcaseItem, styleShowcase } from "@/lib/video/showcases"
import { marketingStyles, replicateModes } from "@/lib/video/workflows"

describe("即梦展示目录", () => {
  it("每个栏目保留自己的顺序，视频模板只筛除同栏的图片", () => {
    for (const category of showcaseCategories) {
      const mixed = categoryShowcases(category, false)
      expect(mixed.map(item => item.id)).toEqual(catalog.categories[category])
      expect(categoryShowcases(category, true)).toEqual(mixed.filter(item => item.file))
    }
    const all = categoryShowcases("全部", false)
    const poster = all.find(item => item.title === "成分解析海报")
    expect(poster).toBeDefined()
    expect(poster?.file).toBeUndefined()
    expect(all.find(item => item.title === "香水特写广告")?.file).toMatch(/\.mp4$/)
  })

  it("每种模式独立计数并去重，顶部演示另行播放", () => {
    for (const mode of replicateModes) {
      const rows = modeShowcases(mode)
      expect(rows.map(item => item.id)).toEqual(catalog.modes[mode])
      expect(rows.length).toBeGreaterThan(6)
      expect(rows.length).toBeLessThanOrEqual(20)
      expect(new Set(rows.map(item => item.file)).size).toBe(rows.length)
      expect(rows.every(item => item.file && item.id !== mode + "-intro")).toBe(true)
    }
  })

  it("所有案例有本地封面，带示例视频的风格可以从播放目录查到", () => {
    for (const item of catalog.items) {
      expect(showcaseItem(item.id)?.title).toBe(item.title)
      expect(existsSync(path.join("public", item.poster))).toBe(true)
    }
    for (const style of marketingStyles) {
      if (style.id === "general") expect(styleShowcase(style.id)).toBeUndefined()
      else expect(styleShowcase(style.id)?.file).toMatch(/^[a-f0-9]{24}\.mp4$/)
    }
  })
})
