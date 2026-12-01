import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { VideoBillDetails } from "@/components/admin/video-bill-details"
import type { VideoLedgerBill } from "@/server/services/video-ledger"

const bill: VideoLedgerBill = {
  taskId: "test", userId: "member", modelName: "视频模型", status: "completed",
  referenceSeconds: 3, requestedSeconds: 10, actualSeconds: 8.4, requestedResolution: "1080p", actualResolution: "720p",
  requestedRate: { input: 3, output: 4 }, actualRate: { input: 2, output: 3 },
  estimatedCredits: 49, refundedCredits: 19, actualCredits: 30,
}

describe("视频流水展开明细", () => {
  it("降档交付展示各自单价、实际时长、结算秒数和退款", () => {
    const html = renderToStaticMarkup(createElement(VideoBillDetails, { bill }))
    for (const value of ["<details", "视频计费明细", "8.4 秒 · 720p", "8 秒", "参考 3 / 生成 4", "参考 2 / 生成 3", "49 积分", "19 积分", "30 积分"]) {
      expect(html).toContain(value)
    }
  })
  it("待核对任务仅显示实际发生的预扣与退款", () => {
    const html = renderToStaticMarkup(createElement(VideoBillDetails, { bill: { ...bill, status: "uncertain",
      actualSeconds: null, actualResolution: null, actualRate: null, refundedCredits: 0, actualCredits: 0 } }))
    expect(html).toContain("待结算")
    expect(html).not.toContain("30 积分")
  })
})
