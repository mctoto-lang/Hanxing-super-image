import type { VideoPrices, VideoTaskInput } from "./model-types"

export function referenceSeconds(input: VideoTaskInput) {
  return Math.ceil((input.videos ?? []).reduce((sum, v) => sum + v.seconds, 0))
}

export function videoPrice(
  prices: VideoPrices,
  resolution: string,
  seconds: number,
  input: VideoTaskInput,
) {
  const rate = prices[resolution]
  if (!rate) throw new Error("该分辨率尚未定价")
  const cost = referenceSeconds(input) * rate.input + seconds * rate.output
  if (!Number.isSafeInteger(cost) || cost < 0 || cost > 2147483647)
    throw new Error("任务费用超出支持范围")
  return cost
}

// Providers encode a resolution tier using the short edge, including portrait video.
// 2K is used for both QHD and cinema-wide 2048px output.
export function deliveredTier(requested: string, width: number, height: number) {
  const short = Math.min(width, height)
  const long = Math.max(width, height)
  const tier = requested.toLowerCase()
  const pixels = tier === "4k" ? 2160 : tier === "2k" ? 1440 : Number.parseInt(requested)
  if (short >= pixels || (requested.toLowerCase() === "2k" && long >= 2048 && short >= 1080))
    return requested
  for (const tier of [1440, 1080, 768, 720, 540, 480, 360]) {
    if (short >= tier) return tier === 1440 ? "2k" : tier + "p"
  }
  return short + "p"
}

export function settledVideoPrice(
  task: {
    priceSnapshot: VideoPrices
    input: VideoTaskInput
    estimatedCredits: number
    requestedSeconds: number
  },
  tier: string,
  seconds: number,
) {
  if (!task.priceSnapshot[tier]) return 0
  const billedSeconds = Math.min(task.requestedSeconds, Math.max(0, Math.round(seconds)))
  return Math.min(task.estimatedCredits, videoPrice(task.priceSnapshot, tier, billedSeconds, task.input))
}
