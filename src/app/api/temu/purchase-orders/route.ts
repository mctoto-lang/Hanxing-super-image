import { getTemuPurchaseOrdersAction } from "@/server/actions/temu-fulfillment"

// 一次请求只读一家店，避免慢店铺让整个主体的结果在反向代理超时后一起丢失。
// 复用工作台的企业、备货权限、店铺和主体校验，以及单店缓存和共享限流。
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const store = params.get("store")
  const headers = { "Cache-Control": "private, no-store" }
  if (!store) return Response.json({ ok: false, error: "请选择要查询的店铺" }, { status: 400, headers })
  try {
    const result = await getTemuPurchaseOrdersAction({
      store,
      app: params.get("app") ?? undefined,
      status: params.get("status") ?? "todo",
    })
    return Response.json(result, { headers })
  } catch (err) {
    console.error("[temu-purchase] 单店查询未完成", { error: err instanceof Error ? err.name : "unknown" })
    return Response.json({ ok: false, error: "网站未能完成备货查询，请稍后刷新" }, { status: 500, headers })
  }
}
