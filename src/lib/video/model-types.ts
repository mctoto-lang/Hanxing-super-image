import type { MarketingStyleId, MarketingTool, ReplicateMode } from "./workflows"

export type VideoProtocol = "grsai" | "jimeng"
export type VideoScenario = "create" | "replicate" | "commerce" | "batch"
export type VideoPrices = Record<string, { input: number; output: number }>

export interface VideoTaskInput {
  images?: string[]
  audios?: string[]
  videos?: Array<{ url: string; seconds: number }>
  firstFrame?: string
  lastFrame?: string
  seed?: number
}

export interface VideoBrief {
  mode?: "references" | "frames"
  product?: string
  sellingPoints?: string
  template?: string
  preset?: string
  replicateMode?: ReplicateMode
  marketingTool?: MarketingTool
  styleId?: MarketingStyleId
  templateId?: string
  productImage?: string
  characterImage?: string
}
