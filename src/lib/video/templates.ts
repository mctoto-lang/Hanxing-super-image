import catalog from "./template-catalog.json"
import type { ReplicateMode } from "./workflows"

export type StudioTemplate = {
  id: string; title: string; mode: ReplicateMode | "marketing"; hero: boolean
  width: number; height: number; poster: string; file: string; sourceFile?: string; seconds?: number
}

// Published Jimeng AI Tools and Marketing Studio originals. Preview and input can be different videos.
export const videoTemplates = catalog as StudioTemplate[]
export function templatePlaybackUrl(id: string) { return "/api/video/templates/" + encodeURIComponent(id) }
