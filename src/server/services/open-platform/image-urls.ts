import { env } from "@/lib/env"
import { getStorage } from "@/lib/storage"
import { loadStorageConfig, resolveCosTarget } from "@/lib/storage/config"
import { signUploadToken } from "@/lib/storage/upload-token"

/** Give external readers a usable image URL. Only delegate access to this tenant's image objects. */
export function openImageUrls(enterpriseId: string, category: "inventory" | "temu") {
  const app = new URL(env.NEXT_PUBLIC_APP_URL)
  let config: ReturnType<typeof loadStorageConfig> | undefined
  let storage: ReturnType<typeof getStorage> | undefined
  return async (value: string | null | undefined): Promise<string | null> => {
    if (!value) return null
    let url: URL
    try {
      url = new URL(value, app)
    } catch {
      return null
    }
    if (url.username || url.password || /%2f|%5c|%25/i.test(url.pathname)) return null
    if (url.origin === app.origin && url.pathname.startsWith("/uploads/")) {
      const prefix = `/uploads/${enterpriseId}/`
      const ownImage = url.pathname.startsWith(prefix + "image/") || url.pathname.startsWith(prefix + "thumb/")
      return ownImage ? signUploadToken(new URL(url.pathname, app).href) : null
    }
    if (url.protocol !== "https:") return null
    const cfg = await (config ??= loadStorageConfig())
    const target = resolveCosTarget(cfg, category)
    const host = `${target.bucket}.cos.${cfg.cosRegion}.myqcloud.com`
    const isAlias = target.baseUrl && URL.canParse(target.baseUrl) && url.origin === new URL(target.baseUrl).origin
    if (url.hostname !== host && !isAlias) return url.origin === app.origin ? null : url.href
    if (!url.pathname.startsWith(`/${target.prefix}${enterpriseId}/`)) return null
    const adapter = await (storage ??= getStorage())
    const canonical = new URL(url.pathname, "https://" + host)
    return adapter.presignGet ? adapter.presignGet(canonical.href) : url.href
  }
}
