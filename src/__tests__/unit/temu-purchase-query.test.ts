import { afterEach, describe, expect, it, vi } from "vitest"
import { loadPurchaseView, purchaseRequestError } from "@/components/temu/purchase-query"

const stores = [{ id: "a", name: "店铺甲" }, { id: "b", name: "店铺乙" }, { id: "c", name: "店铺丙" }]
const input = () => ({ stores, status: "todo", app: "group", signal: new AbortController().signal })
const ok = (storeId: string, purchaseTime: number) => Response.json({
  ok: true, total: 1, rows: [{ storeId, purchaseTime, skuRows: [], subPurchaseOrderSn: "WB" + storeId }],
})
const permission = "店铺未授权 PA 备货接口 bg.glo.purchaseorder.get（7000019），请重新授权（请求号 pa-test）"

afterEach(() => vi.unstubAllGlobals())

describe("备货列表和批量加入发货的分店查询", () => {
  it("慢店超时、权限失败和成功店同时存在时，保留成功单和每家店的原因", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ok: false, error: permission }))
      .mockResolvedValueOnce(new Response("<html>gateway timeout</html>", { status: 504 }))
      .mockResolvedValueOnce(ok("c", 30))
    vi.stubGlobal("fetch", fetcher)
    const onErrors = vi.fn()
    const r = await loadPurchaseView({ ...input(), onErrors })
    expect(onErrors.mock.calls[0]?.[0]).toEqual([{ store: "店铺甲", error: permission }])
    expect(r).toMatchObject({
      rows: [{ storeId: "c" }], total: 1, error: null,
      errors: [{ store: "店铺甲", error: permission }, { store: "店铺乙", error: expect.stringMatching(/超时.*504/) }],
    })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(stores.map(({ id }) =>
      `/api/temu/purchase-orders?store=${id}&status=todo&app=group`))
  })

  it("只查选择的店铺，不扩大主体范围，失效的筛选条件也不能回退成全部店铺", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(ok("b", 20))
    vi.stubGlobal("fetch", fetcher)
    expect((await loadPurchaseView({ ...input(), store: "b" })).total).toBe(1)
    expect((await loadPurchaseView({ ...input(), store: "outside" })).error).toContain("当前主体")
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher.mock.calls[0]?.[0]).toContain("store=b")
  })

  it("单店查询丢失服务端响应时仅展示可操作的提示，不能变成空单或越出页面", async () => {
    const message = "An unexpected response was received from the server."
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(message)))
    const r = await loadPurchaseView({ ...input(), store: "a" })
    expect(r.error).toContain("加载失败")
    expect(r.errors[0]?.error).toContain("检查网络")
    expect(purchaseRequestError(new Error(message))).toContain("刷新页面")
    expect(purchaseRequestError(new Error(message), true)).toContain("避免重复提交")
    expect(purchaseRequestError(new Error(permission))).toBe(permission)
  })

  it("店铺查询超时不终止剩余查询，保留按备货时间倒序的已确认结果", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(new AbortController().signal)
      .mockReturnValueOnce(AbortSignal.abort(new DOMException("timeout", "TimeoutError")))
    try {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(ok("a", 1))
        .mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"))
        .mockResolvedValueOnce(ok("c", 5)))
      const result = await loadPurchaseView(input())
      expect(result.error).toBeNull()
      expect(result.errors).toEqual([{ store: "店铺乙", error: expect.stringContaining("超时") }])
      expect(result.rows.map(r => r.storeId)).toEqual(["c", "a"])
      expect(result.total).toBe(2)
    } finally {
      timeout.mockRestore()
    }
  })

  it("拒绝 HTML、损坏的 JSON 和错店结果，不泄漏原始响应", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("<html>伪响应</html>"))
      .mockResolvedValueOnce(new Response("{", { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(ok("a", 40)))
    const r = await loadPurchaseView(input())
    expect(r.rows).toHaveLength(0)
    expect(r.error).toBeTruthy()
    expect(r.errors).toHaveLength(3)
    expect(r.errors.every(e => e.error.includes("未返回有效"))).toBe(true)
    expect(JSON.stringify(r)).not.toContain("伪响应")
  })

  it.each([401, 403])("网站 HTTP %i 与 TEMU 令牌错误分开，停止后续店铺查询", async status => {
    const fetcher = vi.fn().mockResolvedValueOnce(ok("a", 1)).mockResolvedValueOnce(new Response(null, { status }))
    vi.stubGlobal("fetch", fetcher)
    const r = await loadPurchaseView(input())
    expect(r.error).toContain(status === 401 ? "重新登录" : "页面权限")
    expect(r.error).not.toContain("重新授权")
    expect(r.rows).toEqual([])
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it("切换筛选条件后停止请求剩余店铺，过期响应不覆盖新一轮错误提示", async () => {
    const controller = new AbortController()
    const fetcher = vi.fn(async () => {
      controller.abort()
      return Response.json({ ok: false, error: permission })
    })
    vi.stubGlobal("fetch", fetcher)
    const onErrors = vi.fn()
    await loadPurchaseView({ ...input(), signal: controller.signal, onErrors })
    expect(fetcher).toHaveBeenCalledOnce()
    expect(onErrors).not.toHaveBeenCalled()
  })
})
