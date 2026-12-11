import { and, desc, eq, isNull } from "drizzle-orm"
import { db } from "@/db/client"
import { systemSettings, type SystemSettingValue } from "@/db/schema"
import { decrypt, encrypt } from "@/lib/crypto"
import { SELECTION_COVER_PREFIX } from "@/lib/selection/cover-key"

/**
 * 存储配置与图片分类（单桶 + 文件夹前缀，手册 §10.5）
 *
 * 单个 COS 桶，用前缀（文件夹）区分文件类型并驱动生命周期规则：
 * - ref/        参考图（会过期）       用户上传
 * - config/     配置图（不过期）         logo/图标/模板图
 * - gen/        生成图（会过期）         AI 结果
 * - gen/thumb/  缩略图（会过期）
 * - temu/       TEMU 商品主图转存（不过期）  店铺同步时从 kwcdn 外链增量转存
 *
 * 过期清理由腾讯云 COS 生命周期规则按前缀处理。任务、资产归属与积分流水保留。
 */

export type StorageProvider = "local" | "cos"
export type StorageConfigReader = Pick<typeof db, "select">

/**
 * 图片分类：决定用什么前缀（文件夹）、是否过期。所有 category 落到同一个 COS 桶。
 * - reference：用户上传的参考图（ref/，会过期）
 * - config：管理员上传的 logo/图标/模板图等（config/，不过期）
 * - generate：AI 生成的结果图（gen/，会过期）
 * - thumb：生成图缩略图（gen/thumb/，会过期）
 * - temu：TEMU 长存素材（temu/，不过期；商品主图转存 + 发品素材源
 *   ——压缩衍生图/说明书 PDF，模板长期引用，勿配过期规则）
 */
export type ImageCategory = "reference" | "config" | "generate" | "thumb" | "temu" | "inventory" | "selection-cover"

export interface StorageConfig {
  provider: StorageProvider
  /** COS 凭证（子账号，授予该桶读写权限） */
  cosSecretId: string
  cosSecretKey: string
  cosRegion: string
  /** 单个 COS 桶 + 访问域名 */
  cosBucket: string
  cosBaseUrl: string
  /** key 前缀（对应桶内文件夹 / COS 生命周期规则） */
  refPrefix: string
  configPrefix: string
  generatePrefix: string
  /** TEMU 商品主图转存前缀（不过期，勿配置 COS 生命周期过期规则） */
  temuPrefix: string
  /** 库存商品档案图前缀（不过期——档案长期引用，勿配过期规则） */
  inventoryPrefix: string
  /**
   * 服务器与 COS 之间的流量走内网域名（<bucket>.cos.<region>.tencentcos.cn）：
   * 上传（saveFromBuffer）与服务端拉取（saveFromUrl 下载、图片代理）都会改写。
   * 仅当应用服务器部署在腾讯云且与桶同地域时开启：内网流量免费、不占公网
   * 出带宽，也避免 COS 公网下行流量费。展示/预签名 URL 仍用公网域名，不受影响。
   */
  cosForceInternalEndpoint: boolean
  /** 本地降级目录前缀 */
  localImagePrefix: string
  /** 额外可信下载域名（SSRF 白名单补充）：精确 host，或以 "." 开头的后缀（如 ".dakka.com.cn"） */
  allowedDownloadHosts: string[]
}

/** 存储配置默认值（loadStorageConfig 缺省合并基线；导出供单测断言） */
export const DEFAULT_STORAGE: StorageConfig = {
  provider: "local",
  cosSecretId: "",
  cosSecretKey: "",
  cosRegion: "",
  cosBucket: "",
  cosBaseUrl: "",
  refPrefix: "ref/",
  configPrefix: "config/",
  generatePrefix: "gen/",
  temuPrefix: "temu/",
  inventoryPrefix: "inventory/",
  cosForceInternalEndpoint: false,
  localImagePrefix: "image/",
  allowedDownloadHosts: [],
}

/** 历史配置字段（向后兼容合并到 cosBucket/cosBaseUrl） */
interface LegacyStorageFields {
  /** 最初的单桶字段 */
  cosBucket?: string
  cosBaseUrl?: string
  cosImagePrefix?: string
  /** 曾短暂使用的双桶字段 */
  uploadBucket?: string
  uploadBaseUrl?: string
  generateBucket?: string
  generateBaseUrl?: string
}

/* ─── COS SecretKey 落库加密（AES-256-GCM，同 API Key 策略） ─── */

/** 密文前缀标记：与历史明文可靠区分（COS SecretKey 本身可能是合法 base64） */
const SECRET_ENC_PREFIX = "enc:v1:"

/** 加密敏感凭证用于落库（空串原样，表示未配置） */
export function encryptStorageSecret(plain: string): string {
  if (!plain) return ""
  return SECRET_ENC_PREFIX + encrypt(plain)
}

/**
 * 解密落库凭证。历史明文（无前缀）原样返回，下次保存时自动升级为密文；
 * 解密失败（如 ENCRYPTION_KEY 已轮换）返回空串并打日志——fail-closed，
 * 让 COS 操作显式失败而不是拿着错误密钥打云 API。
 */
export function decryptStorageSecret(stored: string): string {
  if (!stored) return ""
  if (!stored.startsWith(SECRET_ENC_PREFIX)) return stored
  try {
    return decrypt(stored.slice(SECRET_ENC_PREFIX.length))
  } catch (err) {
    console.error(
      "[storage] COS SecretKey 解密失败（ENCRYPTION_KEY 轮换后未重加密？）：",
      err instanceof Error ? err.message : err,
    )
    return ""
  }
}

/** 掩码前缀：maskStorageSecret 生成、normalizeStorageSubmission 识别「未修改」 */
const SECRET_MASK_PREFIX = "••••••"

/** 超管回显掩码：仅保留明文尾 4 位；保存时原样提交则视为「未修改」 */
export function maskStorageSecret(plain: string): string {
  if (!plain) return ""
  return `${SECRET_MASK_PREFIX}${plain.slice(-4)}`
}

/**
 * 保存存储设置出口的规范化与校验（纯函数，供 saveStorageSettingAction 调用、单测覆盖）。
 *
 * - 凭证 / 域名 / 前缀字段一律 trim：粘贴带入的首尾空白会让 COS 签名与域名
 *   匹配静默失效（生产已踩：The Signature you specified is invalid）；
 * - SecretId 与 SecretKey 必须成对更换：换了 SecretId 却保留掩码旧密钥时
 *   硬拦截，避免存下「新 Id + 旧 Key」这种签名必然全部失败且无任何提示的组合；
 * - effectiveSecretKey：掩码 → 保留现值（调用方加密落库，顺带把历史明文升级
 *   为密文）；其余原样（含空串，表示清空、切回 local 存储）。
 */
export function normalizeStorageSubmission(
  input: Partial<StorageConfig>,
  current: StorageConfig,
):
  | { ok: false; error: string }
  | { ok: true; value: StorageConfig; effectiveSecretKey: string } {
  const value: StorageConfig = {
    ...DEFAULT_STORAGE,
    ...input,
    provider: input.provider === "cos" ? "cos" : "local",
    cosSecretId: (input.cosSecretId ?? "").trim(),
    cosSecretKey: (input.cosSecretKey ?? "").trim(),
    cosRegion: (input.cosRegion ?? "").trim(),
    cosBucket: (input.cosBucket ?? "").trim(),
    cosBaseUrl: (input.cosBaseUrl ?? "").trim(),
    refPrefix: (input.refPrefix ?? DEFAULT_STORAGE.refPrefix).trim(),
    configPrefix: (input.configPrefix ?? DEFAULT_STORAGE.configPrefix).trim(),
    generatePrefix: (
      input.generatePrefix ?? DEFAULT_STORAGE.generatePrefix
    ).trim(),
    temuPrefix: (input.temuPrefix ?? DEFAULT_STORAGE.temuPrefix).trim(),
    inventoryPrefix: (input.inventoryPrefix ?? DEFAULT_STORAGE.inventoryPrefix).trim(),
    localImagePrefix: (
      input.localImagePrefix ?? DEFAULT_STORAGE.localImagePrefix
    ).trim(),
    cosForceInternalEndpoint: input.cosForceInternalEndpoint === true,
    allowedDownloadHosts: Array.isArray(input.allowedDownloadHosts)
      ? input.allowedDownloadHosts
          .filter((h): h is string => typeof h === "string")
          .map((h) => h.trim())
          .filter(Boolean)
      : [],
  }

  const keyMasked = value.cosSecretKey.startsWith(SECRET_MASK_PREFIX)
  if (
    keyMasked &&
    value.provider === "cos" &&
    value.cosSecretId !== current.cosSecretId.trim()
  ) {
    return {
      ok: false,
      error:
        "SecretId 已变更，但 SecretKey 未重新输入（当前保留的是旧密钥）。更换密钥对时两个字段必须同时更新。",
    }
  }

  return {
    ok: true,
    value,
    effectiveSecretKey: keyMasked ? current.cosSecretKey : value.cosSecretKey,
  }
}

/**
 * 读取平台级存储配置（system_setting key=storage，enterpriseId=NULL）。
 *
 * 不含鉴权——鉴权由调用方在入口完成（超管 action / 已登录 API 路由）。
 * 供存储层 getStorage()、presign 端点、超管 server action 共用，避免重复查询逻辑。
 *
 * 向后兼容：合并最初的单桶字段（cosBucket/cosBaseUrl）与曾用的双桶字段
 * （uploadBucket/generateBucket 等）到 cosBucket/cosBaseUrl，保证任意历史配置都能读出。
 */
export async function loadStorageConfig(reader: StorageConfigReader = db): Promise<StorageConfig> {
  // 取 updatedAt 最新一行：unique(key, enterpriseId) 对 NULL 不去重，历史上
  // 保存会累积重复的平台级行，按最新优先保证读取确定性
  const [row] = await reader
    .select()
    .from(systemSettings)
    .where(
      and(eq(systemSettings.key, "storage"), isNull(systemSettings.enterpriseId)),
    )
    .orderBy(desc(systemSettings.updatedAt))
    .limit(1)

  const v = (row?.value ?? {}) as Partial<StorageConfig> & LegacyStorageFields &
    SystemSettingValue

  return {
    ...DEFAULT_STORAGE,
    ...v,
    // SecretKey 密文在读取出口统一解密（下游 getStorage/presign 拿到明文）
    cosSecretKey: decryptStorageSecret(v.cosSecretKey ?? ""),
    // 向后兼容：历史单桶 / 双桶字段统一回退到 cosBucket / cosBaseUrl
    cosBucket: v.cosBucket || v.uploadBucket || v.generateBucket || "",
    cosBaseUrl: v.cosBaseUrl || v.uploadBaseUrl || v.generateBaseUrl || "",
    // 内网上传开关：严格布尔（防 jsonb 脏数据）
    cosForceInternalEndpoint: v.cosForceInternalEndpoint === true,
    // 可信下载域名：过滤非字符串项，防御 jsonb 脏数据
    allowedDownloadHosts: Array.isArray(v.allowedDownloadHosts)
      ? v.allowedDownloadHosts.filter(
          (h): h is string => typeof h === "string",
        )
      : [],
  }
}

/** 解析 category → COS 桶 + BaseUrl + key 前缀（单桶，仅前缀随 category 变） */
export function resolveCosTarget(
  cfg: StorageConfig,
  category: ImageCategory,
): { bucket: string; baseUrl: string; prefix: string } {
  const bucket = cfg.cosBucket
  const baseUrl = cfg.cosBaseUrl
  switch (category) {
    case "reference":
      return { bucket, baseUrl, prefix: cfg.refPrefix }
    case "config":
      return { bucket, baseUrl, prefix: cfg.configPrefix }
    case "generate":
      return { bucket, baseUrl, prefix: cfg.generatePrefix }
    case "thumb":
      return { bucket, baseUrl, prefix: `${cfg.generatePrefix}thumb/` }
    case "temu":
      return { bucket, baseUrl, prefix: cfg.temuPrefix }
    case "inventory":
      return { bucket, baseUrl, prefix: cfg.inventoryPrefix }
    case "selection-cover":
      return { bucket, baseUrl, prefix: SELECTION_COVER_PREFIX }
  }
}

/** 当前年月分层路径：yyyy/mm */
export function datePath(): string {
  const now = new Date()
  const yyyy = now.getFullYear()
  const mm = String(now.getMonth() + 1).padStart(2, "0")
  return `${yyyy}/${mm}`
}

/** 从 URL 推断图片扩展名 */
export function extFromUrl(url: string): string {
  const m = url.match(/\.(jpe?g|png|webp|gif|bmp)(?:\?|#|$)/i)
  return m ? m[1]!.toLowerCase() : "png"
}

/* ─── 下载白名单 host 工具（local / cos 适配器共用） ─── */

/** 常见多段后缀 TLD（用于可注册域近似计算，如 dakka.com.cn） */
const MULTI_PART_TLDS = new Set([
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "ac.cn",
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "or.jp",
  "ne.jp",
  "com.br",
  "com.mx",
  "com.hk",
  "com.tw",
  "com.sg",
  "com.my",
])

/** 可注册域近似值（eTLD+1）：无公共后缀库，按常见多段 TLD 启发式取最后 2~3 段 */
export function registrableDomain(hostname: string): string {
  const parts = hostname.toLowerCase().split(".").filter(Boolean)
  if (parts.length <= 2) return parts.join(".")
  const lastTwo = parts.slice(-2).join(".")
  if (MULTI_PART_TLDS.has(lastTwo)) return parts.slice(-3).join(".")
  return lastTwo
}

/** host 是否命中可信条目：精确 host，或以 "." 开头的后缀（如 .dakka.com.cn） */
export function matchesAllowedHost(host: string, entries: string[]): boolean {
  for (const entry of entries) {
    if (!entry) continue
    if (entry.startsWith(".")) {
      if (host.endsWith(entry)) return true
    } else if (host === entry) {
      return true
    }
  }
  return false
}

/**
 * 默认可信下载域名后缀（local / cos 适配器共用）：
 * 常见云存储 + AI 生图上游图片 CDN。
 * 即梦/Dreamina 系图片走 byteimg.com（pXX-dreamina-sign.byteimg.com）与 douyinpic.com 签名 CDN。
 */
export const DEFAULT_DOWNLOAD_HOST_SUFFIXES = [
  ".aliyuncs.com",
  ".myqcloud.com",
  ".amazonaws.com",
  ".blob.core.windows.net",
  ".byteimg.com",
  ".douyinpic.com",
]

/** host 是否与提示域名同站（同一可注册域，如 api.foo.com 与 img.foo.com） */
export function sameSiteAsHost(host: string, hintHost: string): boolean {
  if (!host || !hintHost) return false
  if (host === hintHost) return true
  return registrableDomain(host) === registrableDomain(hintHost)
}

/** 下载白名单校验结果：reason 区分拒绝原因，供报错文案与排障使用 */
export type DownloadHostCheck =
  | { ok: true }
  | { ok: false; reason: "protocol"; host: string }
  | { ok: false; reason: "host"; host: string }

/** 拒绝报错中附带的完整 URL 上限（即梦签名 URL 的 query 很长，防刷屏） */
export const DOWNLOAD_REFUSAL_URL_MAX = 300

/** 上游图片 URL 被白名单拒绝时的统一报错（local / cos 适配器共用，防文案漂移） */
export function buildDownloadRefusalError(
  url: URL,
  reason: "protocol" | "host",
): Error {
  const shownUrl =
    url.toString().length > DOWNLOAD_REFUSAL_URL_MAX
      ? url.toString().slice(0, DOWNLOAD_REFUSAL_URL_MAX) + "…"
      : url.toString()
  if (reason === "protocol") {
    return new Error(
      `下载失败: 上游图片地址非 https（${shownUrl}）；如为可信源站，可在平台「存储设置 → 额外可信下载域名」添加 ${url.hostname} 显式放行`,
    )
  }
  return new Error(
    `下载失败: 目标域名 ${url.hostname} 不在可信白名单内（${shownUrl}）；可在平台「存储设置 → 额外可信下载域名」添加后重试`,
  )
}

/**
 * 服务端拉取的内网域名改写：命中本桶 canonical 公网域名且开启内网开关
 * （cosForceInternalEndpoint）时，把 host 改写为腾讯云内网域名
 * <bucket>.cos.<region>.tencentcos.cn——应用与桶同地域时内网流量免费，
 * 避免 COS 公网下行流量费（约 0.5 元/GB）。
 *
 * 仅改写服务端 fetch 目标（图片代理透传、saveFromUrl 下载）；返回给
 * 浏览器的 URL 保持公网域名（用户无法访问内网域名）。其它 host（含
 * cosBaseUrl 自定义域名、外部 myqcloud.com 桶）原样返回。
 */
export function toInternalCosFetchUrl(url: URL, cfg: StorageConfig): URL {
  if (!cfg.cosForceInternalEndpoint || !cfg.cosBucket || !cfg.cosRegion) {
    return url
  }
  const publicHost = `${cfg.cosBucket}.cos.${cfg.cosRegion}.myqcloud.com`
  if (url.hostname !== publicHost) return url
  try {
    const rewritten = new URL(url.toString())
    rewritten.hostname = `${cfg.cosBucket}.cos.${cfg.cosRegion}.tencentcos.cn`
    return rewritten
  } catch {
    return url
  }
}

/** 扩展名 → Content-Type */
export function contentTypeFromExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case "jpg":
    case "jpeg":
      return "image/jpeg"
    case "png":
      return "image/png"
    case "webp":
      return "image/webp"
    case "gif":
      return "image/gif"
    case "bmp":
      return "image/bmp"
    case "avif":
      return "image/avif"
    case "svg":
      return "image/svg+xml"
    default:
      return "application/octet-stream"
  }
}

/** 从可访问 URL 反解对象 key（URL 的 path 部分，去前导斜杠并 decode） */
export function keyFromUrl(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ""))
  } catch {
    return ""
  }
}
