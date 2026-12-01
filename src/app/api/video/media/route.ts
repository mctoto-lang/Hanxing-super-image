import { getCurrentUserContext } from "@/lib/auth/session"
import { uploadVideoInput, VideoMediaError } from "@/lib/video/media"

export async function POST(request: Request) {
  const ctx = await getCurrentUserContext()
  if (!ctx) return Response.json({ error: "请先登录" }, { status: 401 })
  if (!ctx.enterprise || !ctx.canAccess("video")) return Response.json({ error: "没有视频生成权限" }, { status: 403 })
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || ""
  if (!request.body) return Response.json({ error: "缺少文件内容" }, { status: 400 })
  try {
    const saved = await uploadVideoInput(request.body, type, ctx.enterprise.id, ctx.user.id)
    return Response.json(saved, { status: 201 })
  } catch (e) {
    if (e instanceof VideoMediaError) return Response.json({ error: e.message }, { status: e.status })
    return Response.json({ error: "上传未完成，请检查存储后重试" }, { status: 503 })
  }
}
