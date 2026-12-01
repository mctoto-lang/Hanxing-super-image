export const VIDEO_MEDIA_ROUTE = "/api/video/media/"
export const VIDEO_COS_PREFIX = "video/"

export function legacyTemplatePrefix(configPrefix: string) {
  const base = configPrefix.replace(/^\/+|\/+$/g, "")
  return (base ? base + "/" : "") + "video-templates/"
}

/** Image helpers must never issue bucket credentials for private video objects. */
export function isPrivateVideoKey(key: string, configPrefix: string) {
  return key.startsWith(VIDEO_COS_PREFIX) || key.startsWith(legacyTemplatePrefix(configPrefix))
}

const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"
const pattern = new RegExp(`^(local|cos)/(${uuid})/(${uuid})/(input|output)/(${uuid})\\.(mp4|mp3|jpg|png|webp)$`)

export function parseMediaPath(path: string) {
  if (!path.startsWith(VIDEO_MEDIA_ROUTE)) return null
  const match = pattern.exec(path.slice(VIDEO_MEDIA_ROUTE.length))
  if (!match) return null
  const [, backend, enterpriseId, userId, kind, id, ext] = match
  return { backend, enterpriseId, userId, kind, id, ext, key: match.slice(2, 6).join("/") + "." + ext }
}

/** A single RFC 9110 byte range, including suffix and open-ended forms. */
export function videoByteRange(raw: string | null, size: number) {
  if (!raw) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(raw)
  if (!m || (!m[1] && !m[2])) return false
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return false
  return { start, end }
}
