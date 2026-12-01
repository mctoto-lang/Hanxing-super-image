import { describe, expect, it } from "vitest"
import { deliveredTier, referenceSeconds, settledVideoPrice } from "@/lib/video/billing"

describe("视频规格与秒价", () => {
  it("4K、2K 和竖屏以交付规格计费", () => {
    expect(deliveredTier("4k", 2160, 3840)).toBe("4k")
    expect(deliveredTier("4k", 1080, 1920)).toBe("1080p")
    expect(deliveredTier("4k", 1280, 720)).toBe("720p")
    expect(deliveredTier("2k", 2560, 1440)).toBe("2k")
    expect(deliveredTier("2k", 1920, 1080)).toBe("1080p")
  })
  it("参考时长合计取整、交付封顶、未定价档位全额退还", () => {
    const input = {
      videos: [
        { url: "a", seconds: 1.1 },
        { url: "b", seconds: 1.8 },
      ],
    }
    const task = {
      input,
      priceSnapshot: { "720p": { input: 2, output: 5 } },
      requestedSeconds: 6,
      estimatedCredits: 36,
    }
    expect(referenceSeconds(input)).toBe(3)
    expect(settledVideoPrice(task, "720p", 4.99)).toBe(31)
    expect(settledVideoPrice(task, "720p", 8)).toBe(36)
    expect(settledVideoPrice(task, "480p", 5)).toBe(0)
  })
})
