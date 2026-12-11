import { isGenerationImagePath, isPrivateReferencePath } from "./generation-image-path"
import COS from "cos-nodejs-sdk-v5"
import { createHash, randomUUID } from "node:crypto"
import type { StorageAdapter } from "./index"
import { describeFetchError } from "@/lib/fetch-error"
import { transferSemaphore } from "./semaphore"
import {
  type StorageConfig,
  type ImageCategory,
  type DownloadHostCheck,
  resolveCosTarget,
  buildDownloadRefusalError,
  DOWNLOAD_REFUSAL_URL_MAX,
  datePath,
  extFromUrl,
  contentTypeFromExt,
  keyFromUrl,
  matchesAllowedHost,
  sameSiteAsHost,
  toInternalCosFetchUrl,
  DEFAULT_DOWNLOAD_HOST_SUFFIXES,
} from "./config"
import { parseDataImageUrl } from "./data-url"
import { storedImageMetadata, type SavedImage } from "./image-dim"
import { isPrivateVideoKey } from "@/lib/video/media-key"

/**
 * 腾讯云 COS 存储适配器（双桶 + category 路由）。
 *
 *凭证与桶名均来自 system_setting（loadStorageConfig），不读 env。
 * 参考图（reference）走客户端预签名直传（presignPut）；生成图（generate）走服务器
 * saveFromUrl/saveFromBuffer。过期清理由 COS 生命周期规则按前缀处理，本适配器不做删除。
 */

/** 单次回拉下载上限 50MB / 超时 30s（与 local 一致，防异常上游耗尽内存） */
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 30_000
/** 预签名 PUT URL 有效期 10 分钟 */
const PRESIGN_EXPIRES = 600

/**
 * 不可变对象的浏览器长缓存声明（UUID 键、内容写后不改）。
 * saveFromBuffer 服务端上传直接使用；客户端预签名直传不把它放进签名
 * （SDK 签名行为差异会致 403），由 upload-image.ts 单方面发送同一字面量，
 * COS 同样存为对象元数据。
 */
export const COS_IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"

export interface CosAdapter extends StorageAdapter {
  /** 生成预签名 PUT URL，供浏览器直传到指定 category 的桶/前缀 */
  presignPut(
    enterpriseId: string,
    ext: string,
    category: ImageCategory,
    contentType: string,
    /** 申报字节数：参与签名后 COS 强制 PUT 体积精确等于该值（可选，向后兼容） */
    size?: number,
  ): Promise<{ presignedUrl: string; finalUrl: string; key: string }>
}

/** 拼接对象 key：${前缀}${enterpriseId}/${yyyy}/${mm}/${uuid}.${ext} */
export function buildKey(prefix: string, enterpriseId: string, filename: string): string {
  return `${prefix}${enterpriseId}/${datePath()}/${filename}`
}

/**
 * COS 对象规范访问 URL（按桶名 + Region 推导，不依赖手填 cosBaseUrl）。
 * 与 SDK 生成的 presignedUrl 同源，保证「上传位置 == 显示位置」永不分裂。
 */
function canonicalUrl(bucket: string, region: string, key: string): string {
  return `https://${bucket}.cos.${region}.myqcloud.com/${key}`
}

/**
 * 服务端上传目标域名：开启内网上传时改用 tencentcos.cn 内网域名
 * （仅腾讯云同地域服务器可达，公网不可达），上传免流量费、不占公网出带宽。
 * 展示与预签名仍走 canonicalUrl 公网域名，读写路径分离。
 */
function uploadDomain(cfg: StorageConfig, bucket: string): string | undefined {
  return cfg.cosForceInternalEndpoint
    ? `${bucket}.cos.${cfg.cosRegion}.tencentcos.cn`
    : undefined
}

/**
 * 校验回拉目标 host 是否可信（防 SSRF）。
 * 允许 https + 配置的 COS 桶域名 + 常见云存储/AI 上游后缀
 * + 平台配置的额外可信域名 + 调用方提示域名（模型 API 端点）的同站域名。
 * 显式白名单与端点同站提示放行 http（本机反代/网关回传指向自身的图片地址，
 * 无法挂 https 证书；前者是管理员主动信任，后者的 API 调用本就发往该端点，
 * 图片回拉同 host 不扩大攻击面），其余路径仅 https。
 * 导出供 temu-publish 等服务端回拉入口复用同一白名单口径。
 */
export function checkAllowedDownloadHost(
  url: URL,
  cfg: StorageConfig,
  hostHints: string[] = [],
): DownloadHostCheck {
  const host = url.hostname
  // 额外放行配置的可信上游域名（精确 host，或以 "." 开头的后缀，如 ".dakka.com.cn"）
  if (matchesAllowedHost(host, cfg.allowedDownloadHosts ?? [])) {
    return { ok: true }
  }
  // 调用方提示的可信域名（如模型 API 端点）：同站（同一可注册域）即放行
  if (hostHints.some((hint) => sameSiteAsHost(host, hint))) {
    return { ok: true }
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "protocol", host }
  }
  if (cfg.cosBaseUrl) {
    try {
      if (host === new URL(cfg.cosBaseUrl).hostname) return { ok: true }
    } catch {
      // ignore
    }
  }
  if (DEFAULT_DOWNLOAD_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: true }
  }
  return { ok: false, reason: "host", host }
}

/** isAllowedDownloadHost 的布尔薄包装（保持既有导出签名，temu-publish 等复用无感知） */
export function isAllowedDownloadHost(
  url: URL,
  cfg: StorageConfig,
  hostHints: string[] = [],
): boolean {
  return checkAllowedDownloadHost(url, cfg, hostHints).ok
}

/**
 * URL 是否已是本桶对象（图片中转服务器预转存场景）：
 * canonical 桶域名（或配置的 cosBaseUrl 域名）+ key 含本企业 ID 段。
 * 命中则直接复用原 URL，跳过「下载→重传」双跳。
 * 导出供单测直接验证判定边界。
 */
export function isOwnCosObjectUrl(
  url: URL,
  cfg: StorageConfig,
  enterpriseId: string,
): boolean {
  if (url.protocol !== "https:") return false
  const hosts = new Set<string>()
  if (cfg.cosBucket && cfg.cosRegion) {
    hosts.add(`${cfg.cosBucket}.cos.${cfg.cosRegion}.myqcloud.com`)
  }
  if (cfg.cosBaseUrl) {
    try {
      hosts.add(new URL(cfg.cosBaseUrl).hostname)
    } catch {
      // ignore
    }
  }
  if (!hosts.has(url.hostname)) return false
  // key 规范 <prefix><enterpriseId>/yyyy/mm/<uuid>.<ext>：企业段保证租户归属
  return decodeURIComponent(url.pathname).split("/").includes(enterpriseId)
}

/**
 * 信号量内完成下载（fetch + 流式读取 + 体积上限），拼成 Buffer 返回。
 * 排队等待不计入下载超时；上传（saveFromBuffer）在信号量外执行。
 */
async function downloadBuffered(url: URL): Promise<Buffer> {
  await transferSemaphore.acquire()
  try {
    let resp: Response
    try {
      resp = await fetch(url, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      })
    } catch (err) {
      // 仅包装网络层失败（fetch failed → cause）带目标与原因；超时/中止原样上抛
      const reason = describeFetchError(err)
      if (reason) {
        throw new Error(
          `下载失败: 无法连接 ${url.host}（${reason}，url=${url.toString().slice(0, DOWNLOAD_REFUSAL_URL_MAX)}）`,
        )
      }
      throw err
    }
    if (!resp.ok) throw new Error(`下载失败: HTTP ${resp.status}（${url.host}）`)

    const reader = resp.body?.getReader()
    if (!reader) {
      const buf = Buffer.from(await resp.arrayBuffer())
      if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error("下载失败: 超过最大体积限制")
      }
      return buf
    }
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value!.byteLength
      if (total > MAX_DOWNLOAD_BYTES) {
        try {
          await reader.cancel()
        } catch {
          // ignore
        }
        throw new Error("下载失败: 超过最大体积限制")
      }
      chunks.push(Buffer.from(value!))
    }
    return Buffer.concat(chunks)
  } finally {
    transferSemaphore.release()
  }
}

export function createCosAdapter(cfg: StorageConfig): CosAdapter {
  const cos = new COS({
    SecretId: cfg.cosSecretId,
    SecretKey: cfg.cosSecretKey,
  })

  return {
    async saveFromBuffer(buffer, enterpriseId, extension, category, outputId) {
      const { ext, width, height } = storedImageMetadata(buffer, extension, Boolean(outputId))
      const target = resolveCosTarget(cfg, category)
      if (!target.bucket) throw new Error("COS 上传失败：未配置对应桶名")
      // A replay or concurrent harvest of the same cover writes the same immutable tenant object.
      const key = category === "selection-cover"
        ? `${target.prefix}${enterpriseId}/${createHash("sha256").update(buffer).digest("hex")}.${ext}`
        : buildKey(target.prefix, enterpriseId, `${outputId ?? randomUUID()}.${ext}`)
      const domain = uploadDomain(cfg, target.bucket)
      await cos.putObject({
        Bucket: target.bucket,
        Region: cfg.cosRegion,
        Key: key,
        Body: buffer,
        ContentLength: buffer.length,
        ContentType: contentTypeFromExt(ext),
        // UUID 键对象不可变：声明长缓存，浏览器对原图/缩略的重复访问
        // 直接走本地缓存，不再回源拉流（省 COS 流量与首屏耗时）
        CacheControl: outputId ? "private, no-store" : COS_IMMUTABLE_CACHE_CONTROL,
        ...(outputId ? { ACL: "private" as const } : {}),
        // SVG（模型图标）强制下载：直接导航到 COS URL 变下载而非执行
        // 脚本（防存储型 XSS），<img> 渲染不受 Content-Disposition 影响
        ...(ext === "svg" ? { ContentDisposition: "attachment" } : {}),
        // Domain 缺省时 SDK 走默认公网域名；内网开关开启时强制 tencentcos.cn
        ...(domain ? { Domain: domain } : {}),
      })
      return {
        url: canonicalUrl(target.bucket, cfg.cosRegion, key),
        width,
        height,
      }
    },

    async saveFromUrl(
      sourceUrl,
      enterpriseId,
      category,
      trustedHostHints = [],
      outputId,
    ) {
      let targetUrl: URL
      try {
        targetUrl = new URL(sourceUrl)
      } catch {
        throw new Error("下载失败: 无效 URL")
      }
      // 中转服务器预转存：上游返回的已是本桶对象（key 含本企业段），直接
      // 复用，省去每张图 2×（下载+上传）应用带宽与转存延迟。
      // buffer 不经过应用，无从探测尺寸（null；调用方回退兜底比例）
      if (isOwnCosObjectUrl(targetUrl, cfg, enterpriseId)) {
        const key = keyFromUrl(sourceUrl)
        if (isPrivateReferencePath(key) || isGenerationImagePath("/" + key) || isPrivateVideoKey(key, cfg.configPrefix)) {
          throw new Error("私有媒体不能作为中转站预存成品复用")
        }
        const { prefix } = resolveCosTarget(cfg, category)
        if (!outputId && key.startsWith(prefix + enterpriseId + "/")) {
          return { url: sourceUrl, width: null, height: null } satisfies SavedImage
        }
      }
      // data: URL（模型 b64_json 回传）：内容自包含，直接解码上传，
      // 不走网络下载与域名白名单（data: 非 https 会被白名单误拒）
      const dataImage = parseDataImageUrl(sourceUrl)
      if (dataImage) {
        return this.saveFromBuffer(
          dataImage.buffer,
          enterpriseId,
          dataImage.ext,
          category, outputId,
        )
      }
      const hostCheck = checkAllowedDownloadHost(targetUrl, cfg, trustedHostHints)
      if (!hostCheck.ok) {
        console.warn(
          `[storage] 拒绝下载：${hostCheck.reason === "protocol" ? "非 https 协议" : `域名 ${targetUrl.hostname} 不在可信白名单内`}（url=${sourceUrl.slice(0, 160)}）`,
        )
        throw buildDownloadRefusalError(targetUrl, hostCheck.reason)
      }

      const ext = extFromUrl(sourceUrl)
      // 本桶公网域名 + 内网开关开启 → 下载改走内网域名（同地域免费）
      const buffer = await downloadBuffered(toInternalCosFetchUrl(targetUrl, cfg))
      return this.saveFromBuffer(buffer, enterpriseId, ext, category, outputId)
    },

    async deleteObjects(urls) {
      let n = 0
      for (const url of urls) {
        const key = keyFromUrl(url)
        if (!key || !cfg.cosBucket || isPrivateReferencePath(key) || isGenerationImagePath("/" + key) || isPrivateVideoKey(key, cfg.configPrefix)) continue
        try {
          await cos.deleteObject({
            Bucket: cfg.cosBucket,
            Region: cfg.cosRegion,
            Key: key,
          })
          n++
        } catch {
          // 已不存在或失败，忽略（幂等清理）
        }
      }
      return n
    },

    async presignPut(enterpriseId, ext, category, contentType, size) {
      const target = resolveCosTarget(cfg, category)
      if (!target.bucket) throw new Error("COS 预签名失败：未配置对应桶名")
      const filename = `${randomUUID()}.${ext}`
      const key = buildKey(target.prefix, enterpriseId, filename)
      // getObjectUrl 在 Sign:true 时返回带签名的 URL（同步返回字符串）。
      // 签名绑定了 Content-Type 与申报的 Content-Length：浏览器对 File body
      // 自动携带匹配的 Content-Length；绕过本端点直传的客户端必须精确匹配
      // 申报体积，否则签名校验失败——预签名端点的体积上限由建议变为强制。
      // 注意：Cache-Control 不放进签名——SDK 对自定义 Header 的签名行为
      // 无法在所有网关/CDN 链路下保证逐字一致，签名一旦失配会导致全部
      // 直传 403；未签名的头由客户端照样发送（upload-image.ts），COS 同样
      // 会将其存为对象元数据，缓存效果不变。
      const presignedUrl = cos.getObjectUrl({
        Method: "PUT",
        Bucket: target.bucket,
        Region: cfg.cosRegion,
        Key: key,
        Sign: true,
        Expires: PRESIGN_EXPIRES,
        Headers: {
          "Content-Type": contentType,
          ...(size && size > 0 ? { "Content-Length": String(size) } : {}),
        },
      })
      return {
        presignedUrl,
        finalUrl: canonicalUrl(target.bucket, cfg.cosRegion, key),
        key,
      }
    },

    async presignGet(url, expiresSec = 600): Promise<string | null> {
      try {
        const parsed = new URL(url)
        // 仅允许配置过的桶（hostname 形如 {bucket}.cos.{region}.myqcloud.com）
        const upload = resolveCosTarget(cfg, "reference")
        const generate = resolveCosTarget(cfg, "generate")
        const buckets = new Set(
          [upload.bucket, generate.bucket].filter(Boolean) as string[],
        )
        const m = parsed.hostname.match(/^([^.]+)\.cos\.[^.]+\.myqcloud\.com$/)
        if (!m || !buckets.has(m[1]!)) return null
        const key = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""))
        if (!key || isGenerationImagePath("/" + key) || isPrivateReferencePath(key) || isPrivateVideoKey(key, cfg.configPrefix)) return null
        return cos.getObjectUrl({
          Method: "GET",
          Bucket: m[1]!,
          Region: cfg.cosRegion,
          Key: key,
          Sign: true,
          Expires: expiresSec,
        })
      } catch {
        return null
      }
    },
  }
}

/* ─── 保存设置时的连通性自检 ─── */

/** headBucket 自检超时（防保存动作挂死） */
const VERIFY_TIMEOUT_MS = 10_000

export interface VerifyCosConfigInput {
  cosSecretId: string
  cosSecretKey: string
  cosRegion: string
  cosBucket: string
  /** 开启时自检走 tencentcos.cn 内网域名，顺带验证内网连通性 */
  cosForceInternalEndpoint?: boolean
}

/** SDK 错误体可能是 XML 字符串（restful 错误）或网络错误 message，统一提取 */
function verifyErrorDetail(err: unknown): { status?: number; body: string } {
  if (typeof err === "object" && err !== null) {
    const e = err as { statusCode?: unknown; error?: unknown; message?: unknown }
    return {
      status: typeof e.statusCode === "number" ? e.statusCode : undefined,
      body:
        typeof e.error === "string"
          ? e.error
          : typeof e.message === "string"
            ? e.message
            : JSON.stringify(err),
    }
  }
  return { body: String(err) }
}

/** 把 headBucket 失败翻译成可操作的中文提示（保存动作原样 toast 给超管） */
function describeVerifyError(err: unknown, internal: boolean): string {
  if (err instanceof Error && err.message === "verify-timeout") {
    return `COS 连通性测试超时：请检查 Region 与服务器网络${
      internal ? "；内网域名开关已开启，服务器若不在腾讯云同地域请关闭后重试" : ""
    }`
  }
  const { status, body } = verifyErrorDetail(err)
  const code = body.match(/<Code>([^<]+)<\/Code>/)?.[1] ?? ""

  if (code === "SignatureDoesNotMatch" || /Signature.*invalid/i.test(body)) {
    return "COS 签名校验失败：SecretId/SecretKey 不匹配。更换 SecretId 时必须同时重新输入对应的 SecretKey；并确认是子账号永久密钥（非临时密钥）"
  }
  if (code === "NoSuchBucket" || status === 404) {
    return "COS 桶不存在：请核对 Bucket 名称（需带 APPID 后缀，如 hanxing-1250000000）与 Region"
  }
  if (status === 403 || code === "AccessDenied") {
    return "COS 密钥签名有效，但该子账号无此桶权限：请在 CAM 授予该桶读写权限"
  }
  return `无法连接 COS（${body.slice(0, 160)}）：请检查 Region、服务器网络${
    internal ? "；内网域名开关已开启，服务器若不在腾讯云同地域请关闭后重试" : ""
  }`
}

/**
 * 保存存储设置前的连通性自检：对桶发一次 headBucket（带签名，不读不写内容）。
 * 一次性验证「密钥对签名有效 + 桶存在 + 子账号有权限」，内网开关开启时
 * 同时验证内网域名连通——把密钥/桶名/开关配错在保存当场暴露，而不是
 * 等到生产上传报 The Signature you specified is invalid。
 */
export async function verifyCosConfig(
  cfg: VerifyCosConfigInput,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const internal = cfg.cosForceInternalEndpoint === true
  const cos = new COS({
    SecretId: cfg.cosSecretId,
    SecretKey: cfg.cosSecretKey,
  })
  const domain = internal
    ? `${cfg.cosBucket}.cos.${cfg.cosRegion}.tencentcos.cn`
    : undefined

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("verify-timeout")), VERIFY_TIMEOUT_MS)
  })
  const head = new Promise<void>((resolve, reject) => {
    // 回调风格在各 SDK 版本行为一致；headBucket 幂等、不产生存储费用
    cos.headBucket(
      {
        Bucket: cfg.cosBucket,
        Region: cfg.cosRegion,
        ...(domain ? { Domain: domain } : {}),
      },
      (err) => (err ? reject(err) : resolve()),
    )
  })

  try {
    await Promise.race([head, timeout])
    return { ok: true }
  } catch (err) {
    return { ok: false, error: describeVerifyError(err, internal) }
  } finally {
    clearTimeout(timer)
  }
}
