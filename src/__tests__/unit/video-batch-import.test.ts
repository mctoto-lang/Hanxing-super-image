import { describe, expect, it } from "vitest"
import { importVideoBatchDrafts } from "@/components/video/batch-import"
import { makeDraft, type StudioModel } from "@/components/video/common"
import { getVideoCapabilities } from "@/lib/video/capabilities"

const model: StudioModel = { id: "wan", name: "wan-3.0", displayName: "Wan", protocol: "grsai",
  capabilities: getVideoCapabilities("grsai", "wan-3.0")!, prices: { "720p": { input: 1, output: 3 } } }
const defaults = makeDraft(model, "batch")
const assets = [
  { name: "a.mp4", contentType: "video/mp4", durationSeconds: 2.5, url: "/video/media/a" },
  { name: "b.png", contentType: "image/png", url: "/video/media/b" },
]

describe("视频批量导入", () => {
  it("按行绑定本地文件和参数，保留 CSV 引号内的逗号", () => {
    const rows = importVideoBatchDrafts('提示词,模型,分辨率,时长,画幅,参考视频,首帧\n"产品,特写",Wan,720p,8,9:16,a.mp4,\n旋转,,,,,,b.png', [model], defaults, assets)
    expect(rows[0]).toMatchObject({ prompt: "产品,特写", requestedSeconds: 8, aspectRatio: "9:16",
      input: { videos: [{ url: "/video/media/a", seconds: 2.5 }] } })
    expect(rows[1]!.input).toEqual({ firstFrame: "/video/media/b" })
    expect(rows[1]!.requestedSeconds).toBe(defaults.requestedSeconds)
  })
  it("支持逐行提示词并向错误行反馈缺失素材或模型无法支持的规格", () => {
    expect(importVideoBatchDrafts("远景\n近景", [model], defaults, []).map((r) => r.prompt)).toEqual(["远景", "近景"])
    expect(() => importVideoBatchDrafts("提示词,参考图\n特写,missing.png", [model], defaults, assets)).toThrow("第 2 行找不到素材")
    expect(() => importVideoBatchDrafts("提示词,时长\n特写,999", [model], defaults, [])).toThrow("第 2 行分辨率")
    expect(() => importVideoBatchDrafts("提示词,首帧,参考视频\n特写,b.png,a.mp4", [model], defaults, assets)).toThrow("只能选择一种")
  })
})
