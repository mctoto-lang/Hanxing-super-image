import type { VideoBrief, VideoTaskInput } from "./model-types"

export const replicateModes = ["subject", "motion", "creative"] as const
export const marketingTools = ["ad", "replicate", "swap"] as const
export type ReplicateMode = typeof replicateModes[number]
export type MarketingTool = typeof marketingTools[number]

export const replication = {
  subject: { name: "主体替换", image: "替换对象", instruction: "保留参考视频的运镜、节奏和背景，用参考图中的主体替换原片主体。", hint: "添加用于替换的人物、物品或背景图片" },
  motion: { name: "动作模仿", image: "角色图", instruction: "以参考图中的角色为主角，模仿源视频的动作节奏，保持角色外观一致。", hint: "添加要模仿源视频动作的角色图" },
  creative: { name: "创意复刻", image: "参考图片", instruction: "参考源视频的镜头结构和叙事节奏，根据改编要求重新创作。", hint: "按需添加改编使用的参考图" },
} as const

export const marketing = {
  ad: { name: "商品广告", description: "围绕商品卖点编排广告镜头", cover: "/video-studio/tools/ad.webp" },
  replicate: { name: "视频复刻", description: "把参考短片的节奏用在商品上", cover: "/video-studio/tools/replicate.webp" },
  swap: { name: "商品替换", description: "把原片中的商品换成你的商品", cover: "/video-studio/tools/swap.webp" },
} as const

export const marketingCategories = ["全部", "社媒营销", "商品展示", "创意广告"] as const
export const marketingStyles = [
  { id: "general", name: "通用", category: "社媒营销", prompt: "使用自然的光线、清晰的主镜头和连贯的转场来展示商品。" },
  { id: "drama", name: "带货短剧", category: "社媒营销", prompt: "通过人物遇到问题、使用商品和看到结果三个镜头讲一个小故事。" },
  { id: "animate", name: "商品图转视频", category: "商品展示", prompt: "从商品图起镜，缓慢推进并用视差突出轮廓与材质，保持商品结构。" },
  { id: "recommend", name: "口播推荐种草", category: "社媒营销", prompt: "按推荐者介绍、展示使用、总结卖点安排镜头，口播内容仅使用已确认的商品信息。" },
  { id: "creator", name: "达人带货", category: "社媒营销", prompt: "以创作者的第一人称体验展示商品，穿插手部使用和商品近景。" },
  { id: "brand", name: "品牌大片", category: "创意广告", prompt: "用电影感光线、留白与缓慢运镜突出品牌气质，以完整商品定格收尾。" },
  { id: "tvc", name: "产品 TVC", category: "创意广告", prompt: "从有张力的开场切入，以三组广告镜头依次呈现商品外观、使用和核心卖点。" },
  { id: "asmr", name: "解压捏捏", category: "创意广告", prompt: "以微距展示商品的细节，安排有节奏的按压、回弹与纹理特写。" },
  { id: "orbit", name: "产品 360° 展示", category: "商品展示", prompt: "镜头围绕静置商品连贯旋转一周，保持商品比例和光线一致。" },
  { id: "detail", name: "产品细节展示", category: "商品展示", prompt: "逐步靠近商品，依次给材质、边缘和关键部件特写。" },
  { id: "process", name: "制作过程广告", category: "创意广告", prompt: "从原料、工序到成品依次展现制作过程，仅呈现用户提供的产品事实。" },
  { id: "ingredients", name: "原料环绕产品", category: "创意广告", prompt: "使描述中明确给出的原料环绕商品，最后聚焦在成品本身。" },
  { id: "unbox", name: "商品拆盒展示", category: "商品展示", prompt: "从包装外观开始，跟随双手拆盒，停在商品全貌和细节特写。" },
  { id: "scenes", name: "产品场景切换", category: "商品展示", prompt: "保持商品位置和外观一致，连续切换合适的日常使用场景。" },
] as const
export type MarketingStyleId = typeof marketingStyles[number]["id"]

export function styleFor(id?: string) {
  return marketingStyles.find((style) => style.id === id) ?? marketingStyles[0]
}

export function styleCover(id: MarketingStyleId) {
  return "/video-studio/styles/" + id + ".webp"
}

/** Keep the user's editable text separate from model-facing directions, including on retry. */
export function videoWorkflowPrompt(prompt: string, brief: VideoBrief | null | undefined, input: VideoTaskInput) {
  if (!brief?.replicateMode && !brief?.marketingTool) return prompt
  const lines = [prompt]
  if (brief.replicateMode) lines.push(replication[brief.replicateMode].instruction)
  if (brief.marketingTool) {
    if (brief.marketingTool === "swap") lines.push("仅替换源视频中的商品，保持场景、镜头和人物动作连贯。")
    if (brief.marketingTool === "replicate") lines.push("以源视频为分镜和节奏参考，为所选商品拍摄营销短片。")
    if (brief.marketingTool === "ad") lines.push("为参考商品生成一条完整的营销视频。")
    lines.push(styleFor(brief.styleId).prompt)
    if (brief.product) lines.push("商品名称：" + brief.product)
    if (brief.sellingPoints) lines.push("已确认的商品卖点：" + brief.sellingPoints)
    for (const [url, subject] of [[brief.productImage, "商品"], [brief.characterImage, "角色"]]) {
      const index = url ? input.images?.indexOf(url) : undefined
      if (index != null && index >= 0) lines.push("参考图 " + (index + 1) + " 用作" + subject + "参考。")
    }
  }
  return lines.join("\n")
}
