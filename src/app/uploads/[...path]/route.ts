import { promises as fs } from "node:fs"
import { auth } from "@/lib/auth/config"
import { env } from "@/lib/env"
import { getLocalPath } from "@/lib/storage/local"
import { isGenerationImagePath, isPrivateReferencePath } from "@/lib/storage/generation-image-path"
import { verifyUploadToken } from "@/lib/storage/upload-token"

/**
 * 本地存储模式的 /uploads 静态托管（COS 模式不经此路由，图片直连 COS）。
 *
 * 此前本地模式返回的图片 URL 没有任何 serving 机制（Next standalone 只托管
 * public/），图片一律 404。本路由补齐托管，并保持存储层的安全约束：
 *   - 路径经 getLocalPath 困在 uploads 根内（防穿越，越界 404）；
 *   - 仅放行白名单图片扩展名并按扩展名设置 Content-Type（拒绝 html/svg 等，
 *     从根本上杜绝把用户上传内容当同源脚本执行的存储型 XSS）；
 *   - 已授权内容禁止共享缓存。
 *
 * 鉴权（登录会话 或 短时效 HMAC 令牌，二选一）：
 *   - 浏览器 <img> 同源请求自带会话 cookie，走会话校验（不再「URL 泄露
 *     即永久可访问」）；
 *   - 无法带 cookie 的机器消费方（上游 AI 拉参考图 / 导出打包 / 样机设计稿
 *     中转 / 图片代理回源）由调用方在 fetch 前用 signUploadToken 追加
 *     ?e&s 令牌（默认 15 分钟）；
 *   - 仅固定切换日期前已存在且登记了完整路径的普通素材可短期兼容旧链接。
 *
 * 租户校验（会话路径）：本地存储 key 规范 uploads/<enterpriseId>/...，
 * 首段即租户段——非本企业且非超管 → 403（口径对齐 /api/image/proxy 的
 * extractTenantSegment）；_platform 段为平台资产（头像等）放行。HMAC
 * 令牌由服务端签发（机器消费方），不做会话租户校验。
 */

const CONTENT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  // SVG 图标（仅 /api/upload/config 清洗后落盘）：强制 attachment——
  // 直接导航变下载而非执行（防同源存储型 XSS），<img> 渲染不受影响
  svg: "image/svg+xml",
  // TEMU 说明书 PDF（category=temu，local 模式同样落 uploads/ 由本路由托管）：
  // application/pdf + nosniff 由浏览器 PDF 查看器渲染，无同源脚本执行面
  pdf: "application/pdf",
}

export const dynamic = "force-dynamic"

/** 宽限期无签名访问的低频告警计数（每 200 次打一条，避免日志刷屏） */
let unsignedHits = 0

function fixedDate(raw: string | undefined) {
  if (!raw || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/.test(raw)) return NaN
  const time = Date.parse(raw)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === raw.slice(0, 10) ? time : NaN
}

async function legacyAsset(pathname: string) {
  const start = fixedDate(env.UPLOADS_UNSIGNED_GRACE_START)
  const end = Math.min(fixedDate(env.UPLOADS_UNSIGNED_GRACE_END), start + 30 * 86400_000)
  const now = Date.now()
  if (!(start <= now && now < end)) return false
  const listed = env.UPLOADS_UNSIGNED_GRACE_PATHS?.split(",").some(item => item.trim() === pathname)
  if (!listed) return false
  const file = getLocalPath(pathname)
  if (!file) return false
  const stat = await fs.stat(file).catch(() => null)
  return !!stat?.isFile() && stat.mtimeMs < start && stat.birthtimeMs < start
}

async function authorized(
  req: Request,
  pathname: string,
  tenantSegment: string,
): Promise<{ ok: true } | { ok: false; status: 401 | 403 }> {
  // 1) 短时效令牌（机器消费方，服务端签发）
  const { searchParams } = new URL(req.url)
  if (verifyUploadToken(pathname, searchParams)) return { ok: true }
  // 2) 登录会话（浏览器同源 <img> 自带 cookie）+ 租户段校验
  const session = await auth()
  if (session?.user) {
    if (
      tenantSegment === "_platform" || // 平台资产（头像等）
      session.user.enterpriseId === tenantSegment ||
      session.user.isSuperAdmin
    ) {
      return { ok: true }
    }
    // 他企业对象：知道 URL 也不可读（对齐 /api/image/proxy 口径）
    return { ok: false, status: 403 }
  }
  // 3) 宽限期放行无签名访问（到期后 fail-closed）
  if (!searchParams.has("e") && !searchParams.has("s") && await legacyAsset(pathname)) {
    unsignedHits++
    if (unsignedHits === 1 || unsignedHits % 200 === 0) {
      console.warn(`[uploads] 旧素材过渡访问 ${unsignedHits} 次，请在截止日前迁移调用方`)
    }
    return { ok: true }
  }
  return { ok: false, status: 401 }
}

export async function GET(
  req: Request,
  ctx: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path: segments } = await ctx.params
  // Private video objects use the authenticated media route, including reference images.
  if (segments[0]?.toLowerCase().startsWith(".video-")) return new Response(null, { status: 404 })

  // 入口即拒绝可疑段（防御纵深：getLocalPath 内部另有 resolve+困根校验，
  // 这里在拼路径之前就把 ..、盘符、反斜杠等越界形态挡掉）
  if (
    segments.some(
      (segment) => !segment || segment === "." || segment === ".." || segment.includes("\\") || segment.includes("/"),
    )
  ) {
    return new Response("not found", { status: 404 })
  }

  const filename = segments[segments.length - 1] ?? ""
  const ext = filename.includes(".")
    ? filename.split(".").pop()!.toLowerCase()
    : ""
  const contentType = CONTENT_TYPES[ext]
  if (!contentType) return new Response("not found", { status: 404 })

  const pathname = `/uploads/${segments.join("/")}`

  if (isGenerationImagePath(pathname) || isPrivateReferencePath(pathname)) {
    return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
  }
  const authz = await authorized(req, pathname, segments[0] ?? "")
  if (!authz.ok) {
    return new Response(authz.status === 403 ? "forbidden" : "unauthorized", {
      status: authz.status, headers: { "Cache-Control": "private, no-store" },
    })
  }

  // getLocalPath 内部 resolve 并困在 UPLOAD_ROOT 内，越界（含 .. 段）→ 404
  const abs = getLocalPath(pathname)
  if (!abs) return new Response("not found", { status: 404 })

  try {
    const data = await fs.readFile(abs)
    return new Response(new Uint8Array(data), {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        ...(ext === "svg"
          ? { "Content-Disposition": "attachment" }
          : {}),
      },
    })
  } catch {
    return new Response("not found", { status: 404 })
  }
}
