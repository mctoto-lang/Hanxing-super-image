import type { VideoProtocol } from "./model-types"

export interface VideoCapabilities {
  resolutions: string[]
  ratios: string[]
  durations: number[]
  maxImages: number
  maxAudios: number
  maxVideos: number
  frames: "pair" | "optional"
  supportsSeed: boolean
}

const ratios = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]
const seconds = (min: number, max: number) =>
  Array.from({ length: max - min + 1 }, (_, index) => min + index)

const grsai: Record<string, VideoCapabilities> = {
  "minimax-h3": {
    resolutions: ["480p", "768p", "1080p"], ratios: ["16:9", "9:16"],
    durations: seconds(1, 15), maxImages: 9, maxAudios: 3, maxVideos: 0,
    frames: "pair", supportsSeed: true,
  },
  "agnes-video-2.5": {
    resolutions: ["720p", "1080p", "2k"], ratios, durations: seconds(4, 12),
    maxImages: 5, maxAudios: 3, maxVideos: 1, frames: "optional", supportsSeed: true,
  },
  "wan-3.0": {
    resolutions: ["480p", "720p", "1080p"], ratios, durations: seconds(2, 30),
    maxImages: 10, maxAudios: 5, maxVideos: 5, frames: "optional", supportsSeed: true,
  },
}

function jimengModel(durations: number[], resolutions = ["720p"]): VideoCapabilities {
  return { resolutions, ratios, durations, maxImages: 0, maxAudios: 0, maxVideos: 0,
    frames: "optional", supportsSeed: false }
}

const seedance2 = jimengModel(seconds(4, 15))
const jimeng: Record<string, VideoCapabilities> = {
  "jimeng-video-seedance-2.0": seedance2,
  "jimeng-video-seedance-2.0-fast": seedance2,
  "jimeng-video-seedance-2.0-mini": seedance2,
  "jimeng-video-seedance-2.0-fast-vip": seedance2,
  "jimeng-video-seedance-2.0-vip": jimengModel(seconds(4, 15), ["720p", "1080p", "4k"]),
  "jimeng-video-seedance-2.5": jimengModel([5, 10]),
  "jimeng-video-seedance-1.5-pro": jimengModel([5, 10]),
  "jimeng-video-3.0": jimengModel([5, 10]),
  "jimeng-video-3.0-pro": jimengModel([5, 10], ["1080p"]),
  "jimeng-video-3.0-fast": jimengModel([5, 10], ["720p", "1080p"]),
  "jimeng-video-s2.0": jimengModel([5]),
  "jimeng-video-2.0-pro": jimengModel([5]),
}

export function knownVideoModels(protocol: VideoProtocol): string[] {
  return Object.keys(protocol === "grsai" ? grsai : jimeng)
}

export function getVideoCapabilities(protocol: VideoProtocol, name: string): VideoCapabilities | null {
  const catalog = protocol === "grsai" ? grsai : jimeng
  return Object.hasOwn(catalog, name) ? catalog[name]! : null
}

export function validVideoDuration(
  name: string, resolution: string, duration: number, capabilities: VideoCapabilities,
) {
  return capabilities.resolutions.includes(resolution) && capabilities.durations.includes(duration)
    && !(name === "minimax-h3" && resolution === "1080p" && duration > 10)
}
