import { getTemuPurchaseOrdersAction } from "@/server/actions/temu-fulfillment"
import { PURCHASE_PAGES_PER_BATCH } from "@/lib/temu/purchase-orders"

// 一次请求只读一家店，避免慢店铺让整个主体的结果在反向代理超时后一起丢失。
// 复用工作台的企业、备货权限、店铺和主体校验，以及单店缓存和共享限流。
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const store = params.get("store")
  const headers = { "Cache-Control": "private, no-store" }
  if (!store) return Response.json({ ok: false, error: "请选择要查询的店铺" }, { status: 400, headers })
  const type = params.get("stockingType")
  const page = params.get("pageNo")
  // 旧工作台没有传入类型或页码。新请求不得因非法入参退回到全类型查询。
  if (params.getAll("stockingType").length > 1 || params.getAll("pageNo").length > 1 ||
    (type !== null && type !== "0" && type !== "1") ||
    (page !== null && (type === null || !/^[1-9]\d*$/.test(page) || Number(page) > PURCHASE_PAGES_PER_BATCH))) {
    return Response.json({ ok: false, error: "备货类型或页码无效" }, { status: 400, headers })
  }
  try {
    const result = await getTemuPurchaseOrdersAction({
      store,
      app: params.get("app") ?? undefined,
      status: params.get("status") ?? "todo",
      ...(type !== null && { stockingType: type === "1" ? 1 : 0, pageNo: Number(page ?? 1) }),
    })
    return Response.json(result, { headers })
  } catch (err) {
    console.error("[temu-purchase] 单店查询未完成", { error: err instanceof Error ? err.name : "unknown" })
    return Response.json({ ok: false, error: "网站未能完成备货查询，请稍后刷新" }, { status: 500, headers })
  }
}
