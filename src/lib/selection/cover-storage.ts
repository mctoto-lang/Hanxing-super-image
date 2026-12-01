import { imageSize } from "image-size"
import { readBodyBounded } from "@/lib/net/read-body-bounded"
import { isCosConfigured } from "@/lib/storage"
import { loadStorageConfig, type StorageConfig } from "@/lib/storage/config"
import { checkAllowedDownloadHost, createCosAdapter, type CosAdapter } from "@/lib/storage/cos"
import { transferSemaphore } from "@/lib/storage/semaphore"
import { isDirectVideoUrl } from "./raw-utils"

// These CDN families are trusted only for selection covers, over HTTPS.
const imageHosts = [
  "media-amazon.com", "ssl-images-amazon.com", "etsystatic.com", "kwcdn.com", "img.temu.com", "img.cdnfe.com",
  "cdn.shopify.com", "myshopify.com", "cdninstagram.com", "fbcdn.net", "pinimg.com",
  "tiktokcdn.com", "tiktokcdn-us.com", "tiktokcdn-eu.com", "tiktokcdn-eu.net",
  "tiktokcdn-us.net", "tiktok.com", "redd.it", "redditmedia.com", "twimg.com", "api.apify.com",
]
const coverLimit = 8 * 1024 * 1024

async function downloadCover(source: string, cfg: StorageConfig) {
  let url = new URL(source)
  const signal = AbortSignal.timeout(15_000)
  for (let hop = 0; hop < 5; hop++) {
    const cdn = url.protocol === "https:" && imageHosts.some(host =>
      url.hostname === host || url.hostname.endsWith("." + host))
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        (!cdn && !checkAllowedDownloadHost(url, cfg).ok)) throw new Error("封面来源域名不受信任")
    if (isDirectVideoUrl(url.pathname)) throw new Error("封面地址指向视频")
    const response = await fetch(url, { signal, redirect: "manual" })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const location = response.headers.get("location")
      if (!location) throw new Error("封面跳转地址缺失")
      url = new URL(location, url)
      continue
    }
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
    if (!response.ok || Number(response.headers.get("content-length")) > coverLimit ||
        (type && !type.startsWith("image/") && type !== "application/octet-stream")) {
      await response.body?.cancel()
      throw new Error(`封面响应无效（HTTP ${response.status}，类型或大小不符）`)
    }
    const buffer = await readBodyBounded(response, coverLimit)
    let image: ReturnType<typeof imageSize>
    try {
      image = imageSize(buffer)
    } catch {
      throw new Error("封面内容无法识别为图片")
    }
    if (!image.width || !image.height || !image.type || !["jpg", "png", "webp", "gif", "avif"].includes(image.type)) {
      throw new Error("封面不是可展示的图片")
    }
    return { buffer, ext: image.type }
  }
  throw new Error("封面跳转次数过多")
}

type CoverRow = { images: string[] | null; videos: string[] | null }

/** Only the normalized first image is mirrored. Raw data and source gallery/video URLs stay intact. */
export async function mirrorSelectionCovers(task: { id: string; enterpriseId: string }, rows: CoverRow[]) {
  const sources = new Map<string, CoverRow[]>()
  for (const row of rows) {
    const cover = row.images?.[0]
    if (!cover || row.videos?.includes(cover)) continue
    const group = sources.get(cover) ?? []
    group.push(row)
    sources.set(cover, group)
  }
  if (!sources.size) return
  let cfg: StorageConfig
  let storage: CosAdapter
  try {
    cfg = await loadStorageConfig()
    if (cfg.provider !== "cos") return
    if (!isCosConfigured(cfg)) throw new Error()
    storage = createCosAdapter(cfg)
  } catch {
    console.warn(`[selection-cover] 任务 ${task.id} 存储配置不可用，${sources.size} 个封面保留原链接`)
    return
  }
  await Promise.all(Array.from(sources, async ([source, group]) => {
    await transferSemaphore.acquire()
    let stage = "下载封面"
    try {
      const { buffer, ext } = await downloadCover(source, cfg)
      stage = "COS 写入"
      const saved = await storage.saveFromBuffer(buffer, task.enterpriseId, ext, "selection-cover")
      for (const row of group) row.images = [saved.url, ...row.images!.slice(1)]
    } catch (err) {
      // CDN query strings and COS errors can contain credentials. Log only the host and failure class.
      const host = URL.canParse(source) ? new URL(source).hostname : "无效地址"
      const reason = err instanceof Error && err.message.startsWith("封面") ? err.message
        : err instanceof Error ? err.name : "Error"
      console.warn(`[selection-cover] 任务 ${task.id} ${stage}失败，保留原链接（${host}，${reason}）`)
    } finally {
      transferSemaphore.release()
    }
  }))
}
