import { z } from "zod"
import { videoEndpointSchema } from "./model-form"

export const jimengCatalogInput = z.object({
  apiEndpoint: videoEndpointSchema,
  apiKey: z.string().trim().max(8000),
  name: z.string().trim().min(1, "请选择即梦模型").max(100),
  tiers: z.array(z.string().min(1).max(12)).min(1, "请勾选至少一个分辨率").max(12),
})

export class CatalogCheckError extends Error {}

const catalog = z.object({
  data: z.array(z.object({
    id: z.string(), supported_resolutions: z.array(z.string()).optional(), owned_by: z.string().optional(),
    source: z.string().optional(),
  })),
})

export function jimengCatalogUrl(endpoint: string) {
  const url = new URL(endpoint)
  const prefix = url.pathname.replace(/\/+$/, "").replace(/\/v1(?:\/videos\/generations|\/models)?$/, "")
  url.pathname = prefix + "/v1/models"
  url.search = "?type=video"
  return url.href
}

export async function verifyJimengCatalog({ apiEndpoint, apiKey, name, tiers }: z.infer<typeof jimengCatalogInput>) {
  const signal = AbortSignal.timeout(10_000)
  let response: Response
  try {
    response = await fetch(jimengCatalogUrl(apiEndpoint), {
      headers: { Authorization: "Bearer " + apiKey }, signal, redirect: "error", cache: "no-store",
    })
  } catch {
    throw new CatalogCheckError(signal.aborted ? "即梦模型目录请求超时，请核对地址后重试" : "无法连接即梦模型目录，请核对 API 地址和服务状态")
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new CatalogCheckError(`即梦模型目录返回 HTTP ${response.status}，请检查地址与密钥`)
  }
  let parsed: ReturnType<typeof catalog.safeParse>
  try {
    parsed = catalog.safeParse(await response.json())
  } catch {
    throw new CatalogCheckError("即梦模型目录未返回可读取的 JSON")
  }
  if (!parsed.success) throw new CatalogCheckError("即梦模型目录格式无效，无法核对模型和分辨率")
  const model = parsed.data.data.find((item) => item.id === name && item.owned_by !== "jimeng-image")
  if (!model) throw new CatalogCheckError("当前中转部署的目录中没有这个视频模型")
  const available = (model.supported_resolutions ?? []).map((s) => s.toLowerCase())
  if (!available.length) throw new CatalogCheckError("当前中转的模型目录未提供可核对的分辨率")
  const missing = tiers.filter((tier) => !available.includes(tier.toLowerCase()))
  if (missing.length) throw new CatalogCheckError("当前部署未声明以下分辨率：" + missing.join("、"))
  return { source: model.source === "dynamic" ? "dynamic" as const : "static" as const }
}
