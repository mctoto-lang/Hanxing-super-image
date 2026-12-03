import catalog from "./showcase-catalog.json"
import { videoTemplates } from "./templates"
import type { MarketingStyleId, ReplicateMode } from "./workflows"

export const showcaseCategories = ["全部", "社媒营销", "商品展示", "创意广告", "营销海报"] as const
export type ShowcaseCategory = typeof showcaseCategories[number]
export type ShowcaseItem = {
  id: string
  title: string
  poster: string
  width: number
  height: number
  file?: string
}

const data: {
  items: ShowcaseItem[]
  modes: Record<ReplicateMode, string[]>
  categories: Record<ShowcaseCategory, string[]>
  styles: Partial<Record<MarketingStyleId, string>>
} = catalog

export const showcaseItems = data.items
const byId = new Map<string, ShowcaseItem>([...videoTemplates, ...showcaseItems].map(item => [item.id, item]))

export function showcaseItem(id: string) {
  return byId.get(id)
}

function resolve(ids: string[]) {
  return ids.map(id => byId.get(id)).filter((item): item is ShowcaseItem => !!item)
}

export function modeShowcases(mode: ReplicateMode) {
  return resolve(data.modes[mode]).slice(0, 20)
}

export function categoryShowcases(category: ShowcaseCategory, videosOnly: boolean) {
  const items = resolve(data.categories[category])
  return videosOnly ? items.filter(item => item.file) : items
}

export function styleShowcase(id: MarketingStyleId) {
  const clip = data.styles[id]
  return clip ? byId.get(clip) : undefined
}
