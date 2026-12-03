import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { VideoStudio } from "@/components/video/studio"
import { WorkOperations } from "@/components/video/result-card"
import type { Work } from "@/components/video/work-details"
import { getVideoCapabilities } from "@/lib/video/capabilities"

vi.mock("@/lib/auth/config", () => ({ auth: vi.fn() }))
vi.mock("next/navigation", async original => ({
  ...await original<typeof import("next/navigation")>(),
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams({ edit: "task" }),
}))
// SSR 无浏览器 Portal，直接查看实际传给弹层的菜单项。
vi.mock("@/components/ui/popover", async original => ({
  ...await original<typeof import("@/components/ui/popover")>(),
  PopoverContent: ({ children }: { children: ReactNode }) => children,
}))

const row: Work = {
  id: "task", batchId: "batch", batchCreatedAt: new Date(), conversationId: null, brief: null,
  publishCopy: null, status: "completed", scenario: "batch", prompt: "测试分镜", modelId: "jm",
  modelName: "即梦", input: {}, aspectRatio: "16:9", requestedResolution: "720p", requestedSeconds: 5,
  estimatedCredits: 10, actualCredits: 10, actualResolution: "720p", actualSeconds: 5, priceSnapshot: {},
  resultUrl: "/fixture/result.mp4", favoritedAt: null, error: null, progress: 100,
  createdAt: new Date(), startedAt: null, completedAt: new Date(),
}
const shell = { userId: "viewer", models: [], sources: [], historyModels: [], showModelSettings: false,
  conversations: [], selectedId: null, initialTimeline: [row] }

describe("视频作品和复刻操作", () => {
  it.each([undefined, row.batchId])("我的作品和批次页均移除重新生成、保留重新编辑（%s）", initialBatch => {
    const html = renderToStaticMarkup(createElement(VideoStudio, { ...shell, page: "works", initialBatch }))
    expect(html).toContain("重新编辑")
    expect(html).not.toContain("重新生成")
  })

  it("工具历史和会话提供重新生成操作", () => {
    for (const direct of [true, false]) {
      const html = renderToStaticMarkup(createElement(WorkOperations, { row, direct, onRetry: vi.fn(), onEdit: vi.fn(), onRefresh: vi.fn() }))
      expect(html).toContain("重新生成")
    }
  })

  it("复刻历史里的即梦首尾帧各自显示更换和移除入口", () => {
    const model = { id: "jm", name: "jimeng-video-3.0", displayName: "即梦", protocol: "jimeng" as const,
      capabilities: getVideoCapabilities("jimeng", "jimeng-video-3.0")!, prices: { "720p": { input: 1, output: 2 } } }
    const initialEdit: Work = { ...row, scenario: "replicate", input: { firstFrame: "/first.jpg", lastFrame: "/last.jpg" } }
    const html = renderToStaticMarkup(createElement(VideoStudio, { ...shell, page: "replicate", models: [model], initialEdit }))
    for (const label of ["更换首帧", "移除首帧", "更换尾帧", "移除尾帧"]) {
      expect(html).toContain(`aria-label="${label}"`)
    }
  })
})
