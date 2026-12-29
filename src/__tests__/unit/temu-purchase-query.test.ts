import { afterEach, describe, expect, it, vi } from "vitest"
import { loadInvRef, loadPurchaseView, purchaseRequestError } from "@/components/temu/purchase-query"
import { canJoinStage, prepareJoinRows } from "@/lib/temu/purchase-orders"

const readInventory = vi.hoisted(() => vi.fn())
vi.mock("@/server/actions/temu-ship", () => ({ getShipInventoryRefAction: readInventory }))

const stores = [{ id: "a", name: "店铺甲" }, { id: "b", name: "店铺乙" }, { id: "c", name: "店铺丙" }]
const input = () => ({ stores, status: "todo", app: "group", stockingType: 0 as const, signal: new AbortController().signal })
const ok = (storeId: string, purchaseTime: number) => Response.json({
  ok: true, hasMore: false, total: 1, rows: [{ storeId, stockingType: 0, purchaseTime, skuRows: [], subPurchaseOrderSn: "WB" + storeId }],
})
const permission = "店铺未授权 PA 备货接口 bg.glo.purchaseorder.get（7000019），请重新授权（请求号 pa-test）"

afterEach(() => {
  vi.unstubAllGlobals()
  readInventory.mockReset()
})

describe("备货单库存参考", () => {
  it("跨店结果超过 200 个货号时分批读取，去重后保留末批，不扩大单店范围", async () => {
    const codes = Array.from({ length: 201 }, (_, i) => "P" + i)
    readInventory.mockImplementation(async ({ codes }: { codes: string[] }) => ({
      ok: true, rows: Object.fromEntries(codes.map(snKey => [snKey, { snKey, totalQty: 4, pendingUnpacked: 1 }])),
    }))
    const result = await loadInvRef(undefined, [null, ...codes, codes[0], undefined])
    expect(Object.keys(result)).toEqual(codes)
    expect(readInventory.mock.calls).toEqual([[{ codes: codes.slice(0, 200) }], [{ codes: ["P200"] }]])
    await loadInvRef("a", ["P200"])
    expect(readInventory).toHaveBeenLastCalledWith({ store: "a", codes: ["P200"] })
  })

  it("切换店铺后停止后续库存查询，后续批次出错时不展示部分库存", async () => {
    const codes = Array.from({ length: 201 }, (_, i) => "P" + i)
    const controller = new AbortController()
    readInventory.mockImplementationOnce(async () => {
      controller.abort()
      return { ok: true, rows: {} }
    })
    await expect(loadInvRef("a", codes, controller.signal)).rejects.toMatchObject({ name: "AbortError" })
    expect(readInventory).toHaveBeenCalledOnce()
    readInventory.mockResolvedValueOnce({ ok: true, rows: {} }).mockResolvedValueOnce({ ok: false, error: "权限失效" })
    await expect(loadInvRef("b", codes)).rejects.toThrow("权限失效")
  })

  it("同一库存档案合并需求，未装箱占用只加一次，禁选及海外订单不影响默认勾选", async () => {
    const orders = ["B049", "B49", "B49", "B50", "B51"].map((productSn, i) => ({
      productSn, productSkcId: String(i), storeId: "a", subPurchaseOrderSn: "WB-" + i, skuRows: [],
      status: 1, stockingType: 0, purchaseTotal: 3, isCanJoinDeliverPlatform: true,
    }))
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      ok: true, total: orders.length, hasMore: false, rows: orders,
    })))
    const { rows } = await loadPurchaseView({ ...input(), store: "a" })
    const ref = { snKey: "B49", totalQty: 7, pendingUnpacked: 2 }
    const refs = { B049: ref, B49: ref, B50: { ...ref, snKey: "B50", totalQty: 0 } }
    const all = [...rows, { ...rows[0], stockingType: 1 }, { ...rows[0], stockingType: 2 }]
    const list = prepareJoinRows(all, refs, new Set(["2"]))
    expect(list.shortageRows).toEqual(["B049"])
    expect(list.rows).toMatchObject([
      { block: null, snOrders: 2, snDemand: 6, shortage: 1 },
      { block: null, snOrders: 2, snDemand: 6, shortage: 1 },
      { block: "stopped" }, { block: "nostock" }, { block: "nostock" },
    ])
    ref.totalQty = 8
    const enough = prepareJoinRows(all, refs, new Set(["2"]))
    expect(enough.shortageRows).toEqual([])
    expect(enough.rows.filter(x => !x.block && !x.shortage).map(x => x.subPurchaseOrderSn)).toEqual(["WB-0", "WB-1"])
  })
})

describe("备货列表和批量加入发货的分店查询", () => {
  it("达到 200 单上限后保留已读订单，另一家店中途失败时跳过整店，跨页和跨店重复均只算一次", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const params = new URL(url, "http://localhost").searchParams
      const page = Number(params.get("pageNo"))
      const storeId = params.get("store")
      if (storeId === "b" && page === 2) return Response.json({ ok: false, error: permission })
      const rows = Array.from({ length: storeId === "c" ? 1 : 10 }, (_, i) => ({
        storeId, stockingType: 0, status: 1, isCanJoinDeliverPlatform: true, skuRows: [],
        subPurchaseOrderSn: storeId === "b" ? "B" + i : "A" + ((page - 1) * 10 + i),
        isSupplierStore: storeId === "c", purchaseTotal: 1,
      }))
      if (storeId === "a" && page === 2) rows[0].subPurchaseOrderSn = "A9"
      return Response.json({ ok: true, total: storeId === "c" ? 1 : 201, hasMore: storeId !== "c", rows })
    }))
    const r = await loadPurchaseView(input())
    expect(r.hasMore).toBe(true)
    expect(r.errors).toMatchObject([{ store: "店铺乙", error: expect.stringContaining("第 2 页") }])
    expect(r.rows.filter(canJoinStage)).toHaveLength(199)
    expect(r.rows.find(x => x.subPurchaseOrderSn === "A0")?.storeId).toBe("c")
    expect(r.rows.some(x => x.storeId === "b")).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(23)
  })

  it("海外按页独立计时，第二页超时后只补第二页，不重查第一批或混入其他店", async () => {
    const page = (n: number) => Response.json({
      ok: true, total: 11, hasMore: n === 1,
      rows: Array.from({ length: n === 1 ? 10 : 1 }, (_, i) => ({
        storeId: "b", stockingType: 1, skuRows: [], subPurchaseOrderSn: `WB-${n}-${i}`, purchaseTime: n,
      })),
    })
    const fetcher = vi.fn().mockResolvedValueOnce(page(1))
      .mockResolvedValueOnce(Response.json({ ok: false, pageTimeout: true, error: "超时" }))
      .mockResolvedValueOnce(page(2))
    vi.stubGlobal("fetch", fetcher)
    const onProgress = vi.fn()
    const result = await loadPurchaseView({ ...input(), store: "b", stockingType: 1, onProgress })
    expect(result).toMatchObject({ total: 11, hasMore: false, errors: [], error: null })
    expect(result.rows).toHaveLength(11)
    expect(result.rows[0].subPurchaseOrderSn).toBe("WB-2-0")
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([1, 2, 2].map(n =>
      `/api/temu/purchase-orders?store=b&status=todo&stockingType=1&pageNo=${n}&app=group`))
    expect(new Set(fetcher.mock.calls.map(([, init]) => init.signal)).size).toBe(3)
    expect(onProgress).toHaveBeenLastCalledWith(expect.stringMatching(/重试.*店铺乙.*第 2/))
  })

  it("源缺少总数时用 hasMore，最多 20 页并明确标记尚未读完", async () => {
    const fetcher = vi.fn(async (url: string) => {
      const pageNo = new URL(url, "http://localhost").searchParams.get("pageNo")
      return Response.json({ ok: true, total: 10, sourceTotal: null, hasMore: true,
        rows: Array.from({ length: 10 }, (_, i) => ({
          storeId: "a", stockingType: 0, skuRows: [], subPurchaseOrderSn: `WB-${pageNo}-${i}`,
        })) })
    })
    vi.stubGlobal("fetch", fetcher)
    const result = await loadPurchaseView({ ...input(), store: "a" })
    expect(result).toMatchObject({ total: 200, hasMore: true, errors: [] })
    expect(result.rows).toHaveLength(200)
    expect(fetcher).toHaveBeenCalledTimes(20)
  })

  it("平台已经重试失败时不在浏览器重复发送，残缺店铺不进入操作列表", async () => {
    const first = await ok("a", 5).json()
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ...first, hasMore: true, total: 12 }))
      .mockResolvedValueOnce(Response.json({ ok: false, error: "批量查询店铺状态失败（4000000）（请求号 pa-last）" }))
      .mockResolvedValueOnce(ok("b", 12))
      .mockResolvedValueOnce(Response.json({ ...first, rows: [{ ...first.rows[0], storeId: "c", stockingType: 1 }] }))
    vi.stubGlobal("fetch", fetcher)
    const result = await loadPurchaseView(input())
    expect(result.rows.map(row => row.storeId)).toEqual(["b"])
    expect(result.errors).toMatchObject([
      { store: "店铺甲", error: expect.stringMatching(/第 2 页.*4000000.*pa-last/) },
      { store: "店铺丙", error: expect.stringContaining("未返回有效") },
    ])
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it("切换选择会取消本次补查和后续翻页", async () => {
    const controller = new AbortController()
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 504 }))
    vi.stubGlobal("fetch", fetcher)
    const result = await loadPurchaseView({ ...input(), signal: controller.signal, onProgress: text => {
      if (text.includes("重试")) queueMicrotask(() => controller.abort())
    } })
    expect(result.errors).toEqual([])
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it("合并发货下仅全店视图按子单号去重，保留可加入发货台的整行和独立子单", async () => {
    const shared = {
      originalPurchaseOrderSn: "WP-1", subPurchaseOrderSn: "WB-1", status: 1, stockingType: 0,
      skuRows: [], purchaseTime: 20, productSn: "case",
    }
    const mirror = { ...shared, storeId: "a", isCanJoinDeliverPlatform: false, purchaseTotal: 4 }
    const own = { ...shared, storeId: "b", isCanJoinDeliverPlatform: true, purchaseTotal: 5 }
    const sibling = { ...mirror, subPurchaseOrderSn: "WB-2", purchaseTime: 30 }
    const pageA = () => Response.json({ ok: true, hasMore: false, total: 2, rows: [mirror, sibling] })
    const pageB = () => Response.json({ ok: true, hasMore: false, total: 1, rows: [own] })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(pageA()).mockResolvedValueOnce(pageB())
      .mockResolvedValueOnce(Response.json({ ok: false, error: permission }))
      .mockResolvedValueOnce(pageA()).mockResolvedValueOnce(pageB()).mockResolvedValueOnce(pageA()))
    const all = await loadPurchaseView(input())
    expect(all.rows).toEqual([sibling, own])
    expect(all.total).toBe(2)
    expect(all.errors).toEqual([{ store: "店铺丙", error: "第 1 页 · " + permission }])
    const single = await loadPurchaseView({ ...input(), store: "a" })
    expect(single.rows).toEqual([sibling, mirror])
    expect(single.total).toBe(2)
    const reversed = await loadPurchaseView({ ...input(), stores: [stores[1], stores[0]] })
    expect(reversed.rows).toEqual(all.rows)
  })

  it("权限相同时优先官方店名与供应商相符的记录，未拉完的页不能算作已去重", async () => {
    const order = { subPurchaseOrderSn: "WB-1", status: 1, stockingType: 1, skuRows: [], purchaseTime: 12 }
    const own = { ...order, storeId: "b", isSupplierStore: true }
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, hasMore: false, total: 5, rows: [{ ...order, storeId: "a" }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, hasMore: false, total: 1, rows: [own] })))
    const result = await loadPurchaseView({ ...input(), stockingType: 1, stores: stores.slice(0, 2) })
    expect(result.rows).toEqual([own])
    expect(result.total).toBe(5)
  })

  it("多家店都能操作同一子单时，批量加入只计算一次需求，海外单只展示", async () => {
    const pages = stores.map(({ id }) => {
      const row = {
        storeId: id, isSupplierStore: id === "b", status: 1, isCanJoinDeliverPlatform: true,
        skuRows: [], productSn: "same-code", purchaseTotal: 7,
      }
      return Response.json({ ok: true, hasMore: false, total: 1, rows: [
        { ...row, subPurchaseOrderSn: "WB-regular", stockingType: 0 },
      ] })
    })
    vi.stubGlobal("fetch", vi.fn(async () => pages.shift()))
    const result = await loadPurchaseView(input())
    expect(result.total).toBe(1)
    expect(canJoinStage({ ...result.rows[0]!, stockingType: 1 })).toBe(false)
    const candidates = result.rows.filter(canJoinStage)
    expect(candidates).toMatchObject([{ storeId: "b", subPurchaseOrderSn: "WB-regular" }])
    expect(candidates.reduce((n, row) => n + row.purchaseTotal, 0)).toBe(7)
  })

  it("慢店超时、权限失败和成功店同时存在时，保留成功单和每家店的原因", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ok: false, error: permission }))
      .mockResolvedValueOnce(new Response("<html>gateway timeout</html>", { status: 504 }))
      .mockResolvedValueOnce(new Response(null, { status: 504 }))
      .mockResolvedValueOnce(ok("c", 30))
    vi.stubGlobal("fetch", fetcher)
    const onErrors = vi.fn()
    const r = await loadPurchaseView({ ...input(), onErrors })
    expect(onErrors.mock.calls[0]?.[0]).toEqual([{ store: "店铺甲", error: "第 1 页 · " + permission }])
    expect(r).toMatchObject({
      rows: [{ storeId: "c" }], total: 1, error: null,
      errors: [{ store: "店铺甲", error: "第 1 页 · " + permission }, { store: "店铺乙", error: expect.stringMatching(/超时.*504/) }],
    })
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["a", "b", "b", "c"].map(id =>
      `/api/temu/purchase-orders?store=${id}&status=todo&stockingType=0&pageNo=1&app=group`))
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
        .mockResolvedValueOnce(Response.json({ ok: false, error: "本页备货查询超时", pageTimeout: true }))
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
