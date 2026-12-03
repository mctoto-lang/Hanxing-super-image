import { z } from "zod"
import { getVideoCapabilities } from "./capabilities"

const price = z.number("请输入整积分").int("单价必须为整数").min(0, "单价不能为负").max(1_000_000, "单价最高为 100 万")

export const videoEndpointSchema = z.string().trim().url("请输入完整的 API 地址").max(500).refine((s) => {
  try {
    const url = new URL(s)
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}, "请填写 HTTP 或 HTTPS 基础地址，凭证请填入密钥栏")

export const videoModelFormSchema = z.object({
  name: z.string().trim().min(1, "请选择模型").max(100),
  displayName: z.string().trim().min(1, "请输入展示名称").max(200),
  description: z.string().trim().max(300, "描述最多 300 字").transform((value) => value || null).nullish(),
  badgeText: z.string().trim().max(30, "勋章文字最多 30 字").transform((value) => value || null).nullish(),
  badgeColor: z.string().trim().max(30).transform((value) => value || null).nullish(),
  iconUrl: z.string().trim().max(500, "图标地址最多 500 字").transform((value) => value || null).nullish(),
  protocol: z.enum(["grsai", "jimeng"]),
  apiEndpoint: videoEndpointSchema,
  apiKey: z.string().trim().max(8000),
  prices: z.record(z.string(), z.object({ input: price, output: price })),
  maxConcurrent: z.number().int().min(1, "并发至少为 1").max(9999),
  isActive: z.boolean(),
  sortOrder: z.number().int().min(0).max(999999),
}).superRefine((d, ctx) => {
  const known = getVideoCapabilities(d.protocol, d.name)
  if (!known) {
    ctx.addIssue({ code: "custom", path: ["name"], message: "该协议未支持此模型" })
    return
  }
  const tiers = Object.keys(d.prices)
  if (!tiers.length || tiers.some((t) => !known.resolutions.includes(t))) {
    ctx.addIssue({ code: "custom", path: ["prices"], message: "请至少配置一个模型支持的分辨率及对应秒价" })
  }
})

export type VideoModelForm = z.infer<typeof videoModelFormSchema>
