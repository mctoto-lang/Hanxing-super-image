import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest"
import { invalidateTemuCache } from "@/server/services/temu-cache"
import { randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises, permissionGroups, users } from "@/db/schema"
import { MODULE_NAMES } from "@/db/schema/_shared"
import { temuProducts, temuSkuMaps, temuStores, temuApps } from "@/db/schema/temu"
import { encrypt } from "@/lib/crypto"
import { GET as readPurchaseOrders } from "@/app/api/temu/purchase-orders/route"
import {
  getTemuPurchaseOrdersAction,
  cancelTemuPurchaseOrdersAction,
  getStockableProductsAction,
  batchApplyTemuStockingAction,
  getTemuQualityInspectionsAction,
  getTemuQualityInspectionDetailAction,
  autoStockingLinkAction,
} from "@/server/actions/temu-fulfillment"

/**
 * 备货工作台（M5-A）实时链路回归：采购单查询映射/状态过滤/取消参数组装
 * （官方 API mock fetch 按 type 分发；企业鉴权走真库）。
 */

const mockSession = vi.hoisted(() => ({ userId: null as string | null }))
/** 备货单走真实缓存，其他查询只记录键以核对搜索条件。 */
const temuCacheKeys = vi.hoisted(() => [] as string[])
vi.mock("@/lib/auth/config", () => ({
  auth: async () =>
    mockSession.userId ? { user: { id: mockSession.userId } } : null,
}))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))
vi.mock("@/server/services/temu-cache", async importOriginal => {
  const cache = await importOriginal<typeof import("@/server/services/temu-cache")>()
  return {
    ...cache,
    temuCached: (...args: Parameters<typeof cache.temuCached>) => {
      if (args[0].includes(":purchase:")) return cache.temuCached(...args)
      temuCacheKeys.push(args[0])
      return args[1]()
    },
  }
})
// 每个用例模拟独立应用，避免上一条真实 Redis 冷却影响下一条。
let testApp = randomUUID()
vi.mock("@/lib/temu-api/app-config", () => ({
  getTemuAppCredential: async () => ({
    appKey: testApp,
    appSecret: "test-app-secret",
    source: "test",
  }),
}))

const PURCHASE_PAGE = {
  total: 2,
  subOrderForSupplierList: [
    {
      subPurchaseOrderSn: "WB2610210001",
      originalPurchaseOrderSn: "WP2610210001",
      productSkcId: 2282117255,
      productId: 611535736,
      productSn: "B120",
      productName: "测试鸟笼 PROBE",
      productSkcPicture: "https://img.example.com/cage.jpg",
      category: "宠物用品",
      status: 1,
      stockingType: 1,
      isCustomProduct: false,
      urgencyType: 1,
      todayCanDeliver: true,
      supportIncreaseNum: false,
      purchaseTime: 1792542873030,
      deliverInfo: {
        receiveWarehouseName: null,
        expectLatestDeliverTimeOrDefault: 1792802072958,
        expectLatestArrivalTimeOrDefault: 1793061272958,
      },
      skuQuantityDetailList: [
        {
          productSkuId: 6184223696,
          className: "黑色",
          adviceQuantity: 3,
          purchaseQuantity: 2,
          deliverQuantity: 1,
          purchaseUpLimit: 10,
          thumbUrlList: ["https://img.example.com/sku1.jpg"],
        },
        {
          productSkuId: 6184223697,
          className: "白色",
          adviceQuantity: 4,
          purchaseQuantity: 0,
          deliverQuantity: 0,
          purchaseUpLimit: 10,
          thumbUrlList: [],
        },
      ],
      lackOrSoldoutTagList: [{ isLack: true, skuDisplay: "黑色" }],
    },
    {
      subPurchaseOrderSn: "WB2610210002",
      originalPurchaseOrderSn: "WP2610210002",
      productSkcId: 4483447916,
      productName: "定制手链",
      status: 0,
      isCustomProduct: true,
      urgencyType: 0,
      todayCanDeliver: false,
      supportIncreaseNum: true,
      purchaseTime: 1792540000000,
      skuQuantityDetailList: [
        { productSkuId: 70001, className: "均码", adviceQuantity: 1, purchaseQuantity: 1, deliverQuantity: 0 },
      ],
    },
  ],
}

/** mock fetch：按 body.type 分发 */
function mockFulfillmentFetch(overrides: Record<string, unknown> = {}, failTypes: Record<string, { errorCode: number; errorMsg: string }> = {}) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { type: string }
    if (body.type in failTypes) {
      const f = failTypes[body.type]!
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: null, success: false, errorCode: f.errorCode, errorMsg: f.errorMsg }),
      } as unknown as Response
    }
    const result =
      body.type in overrides
        ? overrides[body.type]
        : body.type === "bg.glo.purchaseorder.get"
          ? PURCHASE_PAGE
          : body.type === "bg.glo.purchaseorder.cancel" ? { isSuccess: true } : {}
    return {
      ok: true,
      status: 200,
      json: async () => ({ result, success: true, errorCode: 1000000, errorMsg: "" }),
    } as unknown as Response
  })
}

let entId: string
let ownerId: string
/** 无 TEMU tab 权限的成员（组白名单仅 settings）：写操作按页面权限口径被拒 */
let memberId: string
/** 有备货页权限的成员：可执行写操作（可查看页面即有按钮权限口径） */
let memberWithPermId: string
let storeId: string

beforeAll(async () => {
  const [ent] = await db
    .insert(enterprises)
    .values({
      name: "temu 备货测试企业",
      slug: `po-${randomUUID().slice(0, 8)}`,
      creditsBalance: 0,
      // 写操作校验 tab 模块权限（页面可见即可用）：企业先全量开通
      enabledModules: [...MODULE_NAMES],
    })
    .returning()
  entId = ent!.id
  // 多应用模型（0097）：凭证按「店铺→应用」取——夹具企业配一个应用
  // （店铺不挂靠时单应用宽容回落命中）
  await db
    .insert(temuApps)
    .values({ enterpriseId: entId, name: "测试应用", appKey: "test-app", appSecretEncrypted: "enc:v1:t" })

  const [noPermGroup] = await db
    .insert(permissionGroups)
    .values({ enterpriseId: entId, name: "无 TEMU 权限组", allowedPages: ["settings"] })
    .returning()
  const [stockGroup] = await db
    .insert(permissionGroups)
    .values({ enterpriseId: entId, name: "备货权限组", allowedPages: ["settings", "temu", "temu_purchase"] })
    .returning()

  const [owner] = await db
    .insert(users)
    .values({
      enterpriseId: entId,
      username: `po-${randomUUID().slice(0, 8)}`,
      email: `po-${randomUUID().slice(0, 8)}@test.local`,
      name: "备货管理员",
      passwordHash: "x",
      enterpriseRole: "owner",
    })
    .returning()
  ownerId = owner!.id

  const [member] = await db
    .insert(users)
    .values({
      enterpriseId: entId,
      username: `pom-${randomUUID().slice(0, 8)}`,
      email: `pom-${randomUUID().slice(0, 8)}@test.local`,
      name: "备货普通成员",
      passwordHash: "x",
      enterpriseRole: "member",
      groupId: noPermGroup!.id,
    })
    .returning()
  memberId = member!.id

  const [memberWithPerm] = await db
    .insert(users)
    .values({
      enterpriseId: entId,
      username: `pos-${randomUUID().slice(0, 8)}`,
      email: `pos-${randomUUID().slice(0, 8)}@test.local`,
      name: "备货页权限成员",
      passwordHash: "x",
      enterpriseRole: "member",
      groupId: stockGroup!.id,
    })
    .returning()
  memberWithPermId = memberWithPerm!.id

  const [store] = await db
    .insert(temuStores)
    .values({
      enterpriseId: entId,
      name: "备货测试店铺",
      accessTokenEncrypted: encrypt("po-test-token"),
      tokenState: "active",
      mallType: "full",
    })
    .returning()
  storeId = store!.id
})

afterAll(async () => {
  await db.delete(enterprises).where(eq(enterprises.id, entId))
  vi.unstubAllGlobals()
})

afterEach(() => {
  testApp = randomUUID()
  invalidateTemuCache(entId)
})

describe("备货单查询", () => {
  it("网页查询限单店，保留企业、主体和备货权限校验，不允许空店铺查询全部", async () => {
    const fetcher = mockFulfillmentFetch()
    vi.stubGlobal("fetch", fetcher)
    const read = (query: string) => readPurchaseOrders(new Request("http://localhost/api/temu/purchase-orders?" + query))
    mockSession.userId = ownerId
    expect((await read("status=todo")).status).toBe(400)
    for (const query of ["stockingType=", "stockingType=2", "pageNo=1", "stockingType=0&pageNo=0",
      "stockingType=1&pageNo=1.3", "stockingType=0&pageNo=21", "stockingType=0&stockingType=1",
      "stockingType=0&pageNo=1&pageNo=2"]) {
      const response = await read(`store=${storeId}&${query}`)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ ok: false })
    }
    expect(await getTemuPurchaseOrdersAction({ pageNo: 1, stockingType: 1 })).toMatchObject({ ok: false })
    for (const query of ["store=bad", `store=${randomUUID()}`, `store=${storeId}&app=${randomUUID()}`, `store=${storeId}&status=bad`]) {
      expect(await (await read(query)).json()).toMatchObject({ ok: false })
    }
    mockSession.userId = memberId
    expect(await (await read(`store=${storeId}`)).json()).toMatchObject({ ok: false, error: expect.stringContaining("权限") })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([200, 403])("TEMU HTTP %i 的权限回执原样传递原因、接口和请求号，失败不缓存", async status => {
    mockSession.userId = ownerId
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({
      success: false, errorCode: "7000022", errorMsg: "no scope", requestId: "pa-scope-test",
    }, { status })).mockResolvedValueOnce(Response.json({ success: true, result: PURCHASE_PAGE }))
    vi.stubGlobal("fetch", fetcher)
    const read = () => readPurchaseOrders(new Request(`http://localhost/api/temu/purchase-orders?store=${storeId}`))
    const response = await read()
    expect(response.headers.get("cache-control")).toContain("no-store")
    expect(await response.json()).toMatchObject({
      ok: false, error: expect.stringMatching(/bg\.glo\.purchaseorder\.get.*7000022.*重新授权.*no scope.*pa-scope-test/),
    })
    expect(await (await read()).json()).toMatchObject({ ok: true, total: 2 })
    expect(await (await read()).json()).toMatchObject({ ok: true, total: 2 })
    expect(fetcher).toHaveBeenCalledTimes(2)
  }, 12_000)

  it("备货页连续收到 4000000 时保留平台原因和最后请求号", async () => {
    mockSession.userId = ownerId
    let attempt = 0
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: false, errorCode: 4000000, errorMsg: "批量查询店铺状态失败", requestId: "pa-test-" + ++attempt,
    })))
    const response = await readPurchaseOrders(new Request(`http://localhost/api/temu/purchase-orders?store=${storeId}`))
    expect(await response.json()).toMatchObject({
      ok: false, error: expect.stringMatching(/4000000.*批量查询店铺状态失败.*pa-test-2/),
    })
    expect(attempt).toBe(2)
  }, 12_000)

  it("代理错误页不改变店铺令牌状态，只有明确的 7000007 才提示过期并标记", async () => {
    mockSession.userId = ownerId
    const read = () => readPurchaseOrders(new Request(`http://localhost/api/temu/purchase-orders?store=${storeId}`))
    const state = async () => (await db.select({ state: temuStores.tokenState }).from(temuStores)
      .where(eq(temuStores.id, storeId)))[0]?.state
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response("<html>proxy denied</html>", { status: 403 }))
      .mockResolvedValueOnce(Response.json({ success: false, errorCode: 7000007, requestId: "pa-expired" }, { status: 401 }))
    vi.stubGlobal("fetch", fetcher)
    try {
      const proxy = await (await read()).json()
      expect(proxy.error).toContain("HTTP 403")
      expect(proxy.error).not.toMatch(/重新授权|过期|proxy denied/)
      expect(await state()).toBe("active")
      const expired = await (await read()).json()
      expect(expired.error).toMatch(/过期.*7000007.*重新授权.*bg\.glo\.purchaseorder\.get.*pa-expired/)
      expect(await state()).toBe("invalid")
    } finally {
      await db.update(temuStores).set({ tokenState: "active" }).where(eq(temuStores.id, storeId))
    }
  }, 12_000)

  it("全部店铺和单店同时请求同页只拉一次，失败后立即可补查", async () => {
    mockSession.userId = ownerId
    const failed = mockFulfillmentFetch({}, { "bg.glo.purchaseorder.get": { errorCode: 7000019, errorMsg: "no scope" } })
    vi.stubGlobal("fetch", failed)
    expect((await getTemuPurchaseOrdersAction({ store: storeId, status: "todo" })).ok).toBe(false)
    const fn = mockFulfillmentFetch()
    vi.stubGlobal("fetch", fn)
    const results = await Promise.all([
      getTemuPurchaseOrdersAction({ store: storeId, status: "todo" }),
      getTemuPurchaseOrdersAction({ status: "todo" }),
    ])
    expect(results.map(r => r.ok && r.rows.length)).toEqual([2, 2])
    expect(fn).toHaveBeenCalledOnce()
  }, 15_000)

  it("异常备货页不作为零单缓存，已确认的空列表可以缓存", async () => {
    mockSession.userId = ownerId
    const malformed = mockFulfillmentFetch({ "bg.glo.purchaseorder.get": { total: 5 } })
    vi.stubGlobal("fetch", malformed)
    const get = () => getTemuPurchaseOrdersAction({ store: storeId, status: "todo" })
    expect(await get()).toMatchObject({ ok: false, error: expect.stringContaining("有效列表") })
    const empty = mockFulfillmentFetch({ "bg.glo.purchaseorder.get": { total: 0, subOrderForSupplierList: [] } })
    vi.stubGlobal("fetch", empty)
    expect(await get()).toMatchObject({ ok: true, total: 0, rows: [] })
    expect(await get()).toMatchObject({ ok: true, total: 0, rows: [] })
    expect(empty).toHaveBeenCalledOnce()
  }, 12_000)

  it("拒绝错误总数、零单夹带明细与超长子单号，不缓存或截断后供操作", async () => {
    mockSession.userId = ownerId
    const row = PURCHASE_PAGE.subOrderForSupplierList[0]
    const fetcher = vi.fn()
    vi.stubGlobal("fetch", fetcher)
    for (const result of [
      { total: "invalid", subOrderForSupplierList: [] },
      { total: 0, subOrderForSupplierList: [row] },
      { total: 1, subOrderForSupplierList: [{ ...row, subPurchaseOrderSn: "A".repeat(65) }] },
    ]) {
      fetcher.mockResolvedValueOnce(Response.json({ success: true, result }))
      expect(await getTemuPurchaseOrdersAction({ store: storeId })).toMatchObject({
        ok: false, error: expect.stringContaining("第 1 页"),
      })
    }
    expect(fetcher).toHaveBeenCalledTimes(3)
  }, 12_000)

  it("映射状态/SKU 明细/合计/标记，statusList 预设随请求下发", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch()
    vi.stubGlobal("fetch", fn)
    const r = await getTemuPurchaseOrdersAction({ store: storeId, status: "todo" })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.total).toBe(2)
    expect(r.rows).toHaveLength(2)
    const first = r.rows[0]
    expect(first.subPurchaseOrderSn).toBe("WB2610210001")
    expect(first.productSn).toBe("B120")
    expect(first.statusLabel).toBe("已接单待发货")
    expect(first.skuRows).toHaveLength(2)
    expect(first.adviceTotal).toBe(7)
    expect(first.purchaseTotal).toBe(2)
    expect(first.deliverTotal).toBe(1)
    expect(first.lackTag).toBe(true)
    expect(first.urgencyType).toBe(1)
    expect(first.expectLatestDeliverTime).toBe(1792802072958)
    // 备货类型（2026-11-04 新增出参）：1=海外备货；旧行无字段回落常规(0)
    expect(first.stockingType).toBe(1)
    expect(r.rows[1]?.stockingType).toBe(0)
    expect(r.rows[1]?.statusLabel).toBe("待接单")
    // 状态预设 → statusList（todo=[0,1]）
    const body = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    expect(body.statusList).toEqual([0, 1])
    expect(body.pageNo).toBe(1)
    expect(body.pageSize).toBe(10)
    expect(fn.mock.calls[0]![0]).toBe("https://openapi-b-partner.temu.com/openapi/router")
  })

  it("all 预设不下发 statusList", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch()
    vi.stubGlobal("fetch", fn)
    const r = await getTemuPurchaseOrdersAction({ store: storeId, status: "all" })
    expect(r.ok).toBe(true)
    const body = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    expect(body.statusList).toBeUndefined()
  })

  it("权限错误（7000019）转友好提示；跨企业店铺隔离", async () => {
    mockSession.userId = ownerId
    vi.stubGlobal(
      "fetch",
      mockFulfillmentFetch({}, { "bg.glo.purchaseorder.get": { errorCode: 7000019, errorMsg: "no scope" } }),
    )
    const r = await getTemuPurchaseOrdersAction({ store: storeId })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain("未授权")

    const cross = await getTemuPurchaseOrdersAction({ store: randomUUID() })
    expect(cross.ok).toBe(false)
  })
})

describe("备货单全部店铺视图", () => {
  it(
    "逐店查询保留合并发货可见范围，全店按子单号去重，无令牌店部分失败不阻断",
    { timeout: 30_000 },
    async () => {
      mockSession.userId = ownerId
      const [store2] = await db
        .insert(temuStores)
        .values({
          enterpriseId: entId,
          name: "备货测试店铺B",
          mallName: "Official B",
          accessTokenEncrypted: encrypt("po-test-token-b"),
          tokenState: "active",
          mallType: "full",
        })
        .returning()
      await db.insert(temuStores).values({
        enterpriseId: entId,
        name: "无令牌店铺",
        tokenState: "none",
        mallType: "full",
      })

      const shared = { ...PURCHASE_PAGE.subOrderForSupplierList[0], supplierName: "official b" }
      const fn = mockFulfillmentFetch({
        "bg.glo.purchaseorder.get": { total: 2, subOrderForSupplierList: [shared, PURCHASE_PAGE.subOrderForSupplierList[1]] },
      })
      vi.stubGlobal("fetch", fn)
      const r = await getTemuPurchaseOrdersAction({ status: "todo" })
      expect(r.ok).toBe(true)
      if (!r.ok) return
      // 同一批订单在两家店均可见。本店匹配优先，否则保留排序在前的店铺。
      expect(r.rows).toMatchObject([
        { subPurchaseOrderSn: shared.subPurchaseOrderSn, storeId: store2!.id, isSupplierStore: true },
        { subPurchaseOrderSn: PURCHASE_PAGE.subOrderForSupplierList[1].subPurchaseOrderSn, storeId, isSupplierStore: false },
      ])
      expect(r.total).toBe(2)
      expect(r.errors).toEqual([{ store: "无令牌店铺", error: "未录入 access_token" }])
      const single = await getTemuPurchaseOrdersAction({ store: storeId, status: "todo" })
      expect(single).toMatchObject({ ok: true, total: 2, rows: [
        { subPurchaseOrderSn: shared.subPurchaseOrderSn, storeId, isSupplierStore: false }, { storeId },
      ] })
      // 每家有 token 店各一发查询（无 token 店在调用前被拦）
      const bodies = fn.mock.calls
        .map((c) => (c[1] && c[1]!.body ? JSON.parse(String(c[1]!.body)) : null))
        .filter((b) => b?.type === "bg.glo.purchaseorder.get")
      expect(bodies).toHaveLength(2)
      for (const body of bodies) {
        expect(body).not.toHaveProperty("supplierName")
        expect(body).not.toHaveProperty("supplierIdList")
      }
      await getTemuPurchaseOrdersAction({ status: "todo", batchPage: 2 })
      const secondBatch = fn.mock.calls.slice(2).map(c => JSON.parse(String(c[1]!.body)))
      expect(secondBatch.map(body => body.pageNo)).toEqual([21, 21])
    },
  )
})

describe("备货写操作（管理员）", () => {
  it("cancel：批量单号 + 官方按单失败原因透出", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({
      "bg.glo.purchaseorder.cancel": {
        successInfoList: ["WB2610210001"],
        errorInfoList: [{ id: "WB2610210002", errorMsg: "订单状态不允许取消" }],
        isSuccess: false,
      },
    })
    vi.stubGlobal("fetch", fn)
    const r = await cancelTemuPurchaseOrdersAction({
      store: storeId,
      subPurchaseOrderSns: ["WB2610210001", "WB2610210002"],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.failed).toEqual([{ sn: "WB2610210002", reason: "订单状态不允许取消" }])
    const body = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    expect(body.subPurchaseOrderSnList).toEqual(["WB2610210001", "WB2610210002"])
  })

  it.each([{}, { successInfoList: ["WB1"] }, { isSuccess: false, errorInfoList: [{ id: "WB3" }] },
    { successInfoList: ["WB1", "WB2"], errorInfoList: [{ id: "WB2" }] }])(
    "取消回执缺失、冲突或单号不符时不可推算成功数量 %o", async result => {
      mockSession.userId = ownerId
      vi.stubGlobal("fetch", mockFulfillmentFetch({ "bg.glo.purchaseorder.cancel": result }))
      expect(await cancelTemuPurchaseOrdersAction({ store: storeId, subPurchaseOrderSns: ["WB1", "WB2"] }))
        .toMatchObject({ ok: false, error: expect.stringContaining("核对平台状态") })
    },
  )

  it("无备货页权限的成员写操作被拒（页面权限口径）", async () => {
    mockSession.userId = memberId
    vi.stubGlobal("fetch", mockFulfillmentFetch())
    const r = await cancelTemuPurchaseOrdersAction({
      store: storeId,
      subPurchaseOrderSns: ["WB2610210001"],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain("页面权限")
  })

  it("有备货页权限的成员可取消备货单（可查看页面即有按钮权限）", async () => {
    mockSession.userId = memberWithPermId
    vi.stubGlobal("fetch", mockFulfillmentFetch())
    const r = await cancelTemuPurchaseOrdersAction({
      store: storeId,
      subPurchaseOrderSns: ["WB2610210001"],
    })
    expect(r.ok).toBe(true)
  })
})

describe("可申报备货商品与批量申报", () => {
  it("本地商品池 join 销售行：canPurchase 过滤 + SKU 明细/库存映射", async () => {
    mockSession.userId = ownerId
    const { temuProducts, temuSalesOverviews } = await import("@/db/schema/temu")
    await db.insert(temuProducts).values([
      {
        storeId, productSkcId: "91001", productId: "71001",
        productName: "可备货鸟笼", productSn: "SN-91001",
        mainImageUrl: "https://img.example.com/91001.jpg",
        skcStatus: 1, last7DaysSalesVolume: 42,
      },
      {
        storeId, productSkcId: "91002", productId: "71002",
        productName: "不可备货鸟笼", productSn: "SN-91002",
        skcStatus: 1, last7DaysSalesVolume: 7,
      },
      {
        storeId, productSkcId: "91003", productId: "71003",
        productName: "已下架鸟笼", productSn: "SN-91003",
        skcStatus: 0, last7DaysSalesVolume: 99,
      },
    ])
    await db.insert(temuSalesOverviews).values([
      {
        storeId, skcId: "91001", capturedDay: "2026-10-21", capturedAt: new Date(), contentHash: "t1",
        last7DaysSalesVolume: 21, availableSaleDays: 8.4,
        // 可用库存口径 = 各 SKU inventoryNumInfo.warehouseInventoryNum 求和（50+70；
        // 官方已不在 SKC 顶层返回库存，warehouse_available_stock 列恒空已弃用）
        priceDetail: [
          { productSkuId: 111, className: "黑色", canPurchase: true, inventoryNumInfo: { warehouseInventoryNum: 50 } },
          { productSkuId: 112, className: "白色", canPurchase: false, inventoryNumInfo: { warehouseInventoryNum: 70 } },
        ],
      },
      {
        storeId, skcId: "91002", capturedDay: "2026-10-21", capturedAt: new Date(), contentHash: "t2",
        last7DaysSalesVolume: 3, availableSaleDays: 0.5,
        priceDetail: [{ productSkuId: 113, className: "均码", canPurchase: false }],
      },
    ])

    // 默认仅可备货：91001（canPurchase 任一 SKU true）
    const r = await getStockableProductsAction({ store: storeId })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rows.map((x) => x.productSkcId)).toEqual(["91001"])
    const row = r.rows[0]
    expect(row.canPurchase).toBe(true)
    expect(row.warehouseAvailableStock).toBe(120)
    // 近7日销量取最新销售行（商品表 last7 列是插件时代死列，42 是旧值诱饵）
    expect(row.last7DaysSalesVolume).toBe(21)
    expect(row.skus).toHaveLength(2)
    expect(row.skus[0]).toEqual({ skuId: "111", className: "黑色", canPurchase: true })

    // 全部商品：含 91002（不可备货但展示）；下架 91003 永不出现
    const all = await getStockableProductsAction({ store: storeId, onlyCanPurchase: false })
    expect(all.ok).toBe(true)
    if (!all.ok) return
    expect(all.rows.map((x) => x.productSkcId).sort()).toEqual(["91001", "91002"])

    // 搜索命中货号
    const searched = await getStockableProductsAction({ store: storeId, q: "SN-91002", onlyCanPurchase: false })
    expect(searched.ok).toBe(true)
    if (!searched.ok) return
    expect(searched.rows.map((x) => x.productSkcId)).toEqual(["91002"])
  })

  it("批量申报：逐项展开 purchaseDetailList，官方错误按项透出", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({ "bg.glo.purchaseorder.apply": { applyResult: true } })
    vi.stubGlobal("fetch", fn)
    const r = await batchApplyTemuStockingAction({
      store: storeId,
      items: [
        { productSkcId: 91001, productName: "可备货鸟笼", skuIds: ["111", "112"], quantity: 3 },
      ],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.results).toEqual([{ productSkcId: 91001, productName: "可备货鸟笼", ok: true }])
    const body = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    expect(body.productSkcId).toBe(91001)
    expect(body.purchaseDetailList).toEqual([
      { productSkuId: 111, productSkuPurchaseQuantity: 3 },
      { productSkuId: 112, productSkuPurchaseQuantity: 3 },
    ])
  })

  it("无备货页权限的成员批量申报被拒（页面权限口径）", async () => {
    mockSession.userId = memberId
    vi.stubGlobal("fetch", mockFulfillmentFetch())
    const r = await batchApplyTemuStockingAction({
      store: storeId,
      items: [{ productSkcId: 91001, skuIds: ["111"], quantity: 1 }],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain("页面权限")
  })

  it("有备货页权限的成员可批量申报（可查看页面即有按钮权限）", async () => {
    mockSession.userId = memberWithPermId
    const fn = mockFulfillmentFetch({ "bg.glo.purchaseorder.apply": { applyResult: true } })
    vi.stubGlobal("fetch", fn)
    const r = await batchApplyTemuStockingAction({
      store: storeId,
      items: [{ productSkcId: 91003, productName: "可备货鸟笼", skuIds: ["111"], quantity: 2 }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.results[0]?.ok).toBe(true)
  })

  it("申报失败：官方业务错（定制品 3002）按项原样透出", async () => {
    mockSession.userId = ownerId
    vi.stubGlobal(
      "fetch",
      mockFulfillmentFetch({}, { "bg.glo.purchaseorder.apply": { errorCode: 3002, errorMsg: "定制品不支持(批量)备货" } }),
    )
    const r = await batchApplyTemuStockingAction({
      store: storeId,
      items: [{ productSkcId: 91002, productName: "定制手链", skuIds: ["113"], quantity: 1 }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.results[0]?.ok).toBe(false)
    expect(r.results[0]?.error).toContain("定制品")
  })
})

describe("质检（bg.goods.qualityinspection.*，参数表 docs §8.17）", () => {
  it("列表：pageInfo 包装分页 + skuQcResult 过滤下发，行防御式映射", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({
      "bg.goods.qualityinspection.get": {
        total: 1,
        skuList: [
          {
            qcBillId: 990001,
            productSkuId: 53180679207,
            productSkcId: 2282117255,
            spuId: 611535736,
            skuName: "测试鸟笼 黑色",
            spec: "黑色/大号",
            catName: "宠物用品",
            purchaseNo: "WB2610210001",
            qcResultUpdateTime: "2026-10-21 10:00:00",
            thumbUrl: "https://img.example.com/sku1.jpg",
          },
        ],
      },
    })
    vi.stubGlobal("fetch", fn)
    const r = await getTemuQualityInspectionsAction({ store: storeId, skuQcResult: 2, pageNo: 1 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.total).toBe(1)
    expect(r.rows[0]).toMatchObject({
      qcBillId: 990001,
      productSkuId: "53180679207",
      spec: "黑色/大号",
      purchaseNo: "WB2610210001",
      qcResultUpdateTime: "2026-10-21 10:00:00",
    })
    const body = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    // 12+ 候选全败的破案结构：分页必须 pageInfo 包装
    expect(body.pageInfo).toEqual({ pageNo: 1, pageSize: 20 })
    expect(body.skuQcResult).toBe(2)
  })

  it("货号本地反查：SKC 直查命中 / sku_map 两跳命中 / 未命中 null", async () => {
    mockSession.userId = ownerId
    // 本地档案：SKC 2282117255→B9901（直查命中）；2282117256→B9902（skc 缺失行经 sku_map 两跳）
    await db.insert(temuProducts).values([
      { storeId, productSkcId: "2282117255", productId: "P9901", productSn: "B9901", skcStatus: 1 },
      { storeId, productSkcId: "2282117256", productId: "P9902", productSn: "B9902", skcStatus: 1 },
    ])
    await db.insert(temuSkuMaps).values({ storeId, skuId: "53180679208", skcId: "2282117256" })
    const fn = mockFulfillmentFetch({
      "bg.goods.qualityinspection.get": {
        total: 3,
        skuList: [
          { qcBillId: 990011, productSkuId: 53180679207, productSkcId: 2282117255, skuName: "a", catName: "宠物用品", purchaseNo: "WB2611100001", qcResultUpdateTime: "2026-11-10 09:00:00" },
          { qcBillId: 990012, productSkuId: 53180679208, productSkcId: null, skuName: "b", catName: "宠物用品", purchaseNo: "WB2611100002", qcResultUpdateTime: "2026-11-10 09:00:00" },
          { qcBillId: 990013, productSkuId: 53180679999, productSkcId: 2282117299, skuName: "c", catName: "宠物用品", purchaseNo: "WB2611100003", qcResultUpdateTime: "2026-11-10 09:00:00" },
        ],
      },
    })
    vi.stubGlobal("fetch", fn)
    const r = await getTemuQualityInspectionsAction({ store: storeId, pageNo: 1 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const bySku = new Map(r.rows.map((x) => [x.productSkuId, x.productSn]))
    expect(bySku.get("53180679207")).toBe("B9901")
    expect(bySku.get("53180679208")).toBe("B9902")
    expect(bySku.get("53180679999")).toBeNull()
  })

  it("搜索入参：采购单号/SKU 逗号拆分透传官方数组参数（缓存键含搜索）", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({
      "bg.goods.qualityinspection.get": { total: 0, skuList: [] },
    })
    vi.stubGlobal("fetch", fn)
    temuCacheKeys.length = 0
    const r = await getTemuQualityInspectionsAction({
      store: storeId,
      purchaseNo: "WB1, WB2，WB3",
      skuId: "111,222",
    })
    expect(r.ok).toBe(true)
    const body = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    // 逗号/中文逗号/空白混合拆分去空；ID 族转数字数组；未传字段不下发
    expect(body.purchaseNo).toEqual(["WB1", "WB2", "WB3"])
    expect(body.skuIdList).toEqual([111, 222])
    expect(body.skcIdList).toBeUndefined()
    // Changing either search field must fetch a separate result. Equivalent lists share the cache.
    await getTemuQualityInspectionsAction({ store: storeId, purchaseNo: "WB1,WB2,WB3", skuId: "111,222" })
    await getTemuQualityInspectionsAction({ store: storeId, purchaseNo: "WB1", skuId: "111,222" })
    await getTemuQualityInspectionsAction({ store: storeId, purchaseNo: "WB1,WB2,WB3", skuId: "111" })
    expect(temuCacheKeys[1]).toBe(temuCacheKeys[0])
    expect(new Set(temuCacheKeys).size).toBe(3)
  })

  it("结果更新时间范围：北京日界两端含下发 qcResultUpdateTimeBegin/End（缓存键含日期）", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({
      "bg.goods.qualityinspection.get": { total: 0, skuList: [] },
    })
    vi.stubGlobal("fetch", fn)
    temuCacheKeys.length = 0
    const r = await getTemuQualityInspectionsAction({
      store: storeId,
      dateFrom: "2026-11-17",
      dateTo: "2026-11-23",
    })
    expect(r.ok).toBe(true)
    const body = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    // 起始日北京 00:00 ~ 结束日次日北京 00:00 前 1ms
    expect(body.qcResultUpdateTimeBegin).toBe(Date.parse("2026-11-17T00:00:00+08:00"))
    expect(body.qcResultUpdateTimeEnd).toBe(Date.parse("2026-11-24T00:00:00+08:00") - 1)
    // 缓存键拼入日期：换日期不得命中旧范围缓存
    await getTemuQualityInspectionsAction({ store: storeId, dateFrom: "2026-11-17", dateTo: "2026-11-24" })
    await getTemuQualityInspectionsAction({ store: storeId, dateFrom: "2026-11-18", dateTo: "2026-11-23" })
    expect(new Set(temuCacheKeys).size).toBe(3)

    // 不传日期=全部时间（不下发时间窗）
    fn.mockClear()
    const all = await getTemuQualityInspectionsAction({ store: storeId, pageNo: 2 })
    expect(all.ok).toBe(true)
    const allBody = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    expect(allBody.qcResultUpdateTimeBegin).toBeUndefined()
    expect(allBody.qcResultUpdateTimeEnd).toBeUndefined()

    // 只传一端 / 起始晚于结束：参数错误，不发官方请求
    fn.mockClear()
    const oneSide = await getTemuQualityInspectionsAction({
      store: storeId,
      dateFrom: "2026-11-17",
    })
    expect(oneSide.ok).toBe(false)
    if (!oneSide.ok) expect(oneSide.error).toContain("同时填写")
    const reversed = await getTemuQualityInspectionsAction({
      store: storeId,
      dateFrom: "2026-11-23",
      dateTo: "2026-11-17",
    })
    expect(reversed.ok).toBe(false)
    if (!reversed.ok) expect(reversed.error).toContain("不能晚于")
    expect(fn.mock.calls).toHaveLength(0)
  })

  it("搜索入参：非数字/超量 token 报参数错误，绝不静默丢过滤条件退化为全量", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({
      "bg.goods.qualityinspection.get": { total: 0, skuList: [] },
    })
    vi.stubGlobal("fetch", fn)
    // 全非数字：不能不下发 skuIdList 退化成未过滤全量
    const r1 = await getTemuQualityInspectionsAction({ store: storeId, skuId: "AB123" })
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.error).toContain("SKU ID")
    // 混合输入混入非数字：整体报错而非静默丢弃该 token
    const r2 = await getTemuQualityInspectionsAction({ store: storeId, skcId: "123, AB, 456" })
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.error).toContain("SKC ID")
    // Number 可解析但非纯数字的 token（1e3/0x10）同样拒绝
    const r3 = await getTemuQualityInspectionsAction({ store: storeId, skuId: "1e3" })
    expect(r3.ok).toBe(false)
    // 超过 50 个 token 报错而非静默截断
    const r4 = await getTemuQualityInspectionsAction({
      store: storeId,
      skuId: Array.from({ length: 51 }, (_, i) => i + 1).join(","),
    })
    expect(r4.ok).toBe(false)
    // 校验失败时不发任何官方请求
    expect(fn.mock.calls).toHaveLength(0)
  })

  it("详情：真实结构（qcDetail 内嵌每条 historyVOS），疵点/尺码/SKU 行随单据映射", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({
      "bg.goods.qualityinspectiondetail.get": {
        historyVOS: [
          {
            qcType: 1,
            qcBillNo: "RKZJ2609070916089",
            startTime: "2026-10-20 09:00:00",
            finishTime: "2026-10-20 12:00:00",
            qcDetail: {
              qcType: 3,
              qcResult: 2,
              expectQcQuantity: 100,
              defectiveQcQuantity: 12,
              totalQuantity: 120,
              receiptNo: "RC001",
              flawDTOList: [
                {
                  flawNameDesc: "货不对版",
                  flawDegree: 2,
                  flawDegreeDesc: "中等",
                  remark: "左袖",
                  attachments: ["https://img.example.com/flaw1.jpg"],
                  productSkuId: [53180679207],
                },
              ],
              sizeDTOList: [
                { locationTypeName: "衣长", sizeName: "XL", minQcSize: "70", maxQcSize: "72", expectMinSize: "69", expectMaxSize: "73" },
              ],
              skuDTOList: [
                { productSkuId: 53180679207, sizeName: "XL", expectQcQuantity: 100, defectiveQcQuantity: 12, totalQuantity: 120 },
              ],
            },
          },
        ],
      },
    })
    vi.stubGlobal("fetch", fn)
    const r = await getTemuQualityInspectionDetailAction({ store: storeId, qcBillId: 990001 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.detail.histories).toHaveLength(1)
    const h = r.detail.histories[0]!
    expect(h.qcBillNo).toBe("RKZJ2609070916089")
    expect(h.detailQcType).toBe(3)
    expect(h.qcResult).toBe(2)
    expect(h.defectiveQcQuantity).toBe(12)
    expect(h.receiptNo).toBe("RC001")
    expect(h.flaws[0]).toMatchObject({
      name: "货不对版",
      degreeDesc: "中等",
      images: ["https://img.example.com/flaw1.jpg"],
    })
    expect(h.sizes[0]).toMatchObject({ location: "衣长", sizeName: "XL", maxQcSize: "72" })
    expect(h.skus[0]).toMatchObject({ productSkuId: "53180679207", expectQcQuantity: 100 })
    const body = JSON.parse(String(fn.mock.calls[0]![1]!.body)) as Record<string, unknown>
    expect(body.qcBillId).toBe(990001)
  })
})

describe("自动备货（apply 大数值钓上限）", () => {
  /** 顺序 mock：probe（首次 apply）失败返回上限文案，正式 apply 成功 */
  function seqAutoFetch(limitMsg: string) {
    let applyCalls = 0
    return vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { type: string }
      if (body.type === "bg.glo.purchaseorder.apply") {
        applyCalls += 1
        if (applyCalls === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ result: null, success: false, errorCode: 3000000, errorMsg: limitMsg }),
          } as unknown as Response
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ result: {}, success: true, errorCode: 1000000, errorMsg: "" }),
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: {}, success: true, errorCode: 1000000, errorMsg: "" }),
      } as unknown as Response
    })
  }
  const applyBodies = (fn: ReturnType<typeof seqAutoFetch>) =>
    fn.mock.calls
      .filter((c) => {
        const b = JSON.parse(String(c[1]?.body)) as { type: string }
        return b.type === "bg.glo.purchaseorder.apply"
      })
      .map((c) => JSON.parse(String(c[1]!.body)) as Record<string, unknown>)

  it.each([4000000, 4000004, 4000, 7000019])("异常 %i 的等待秒数不会被回填成申报数量", async errorCode => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({}, { "bg.glo.purchaseorder.apply": { errorCode, errorMsg: "请求达到上限，请等待 120 秒" } })
    vi.stubGlobal("fetch", fn)
    const r = await autoStockingLinkAction({ store: storeId, productSkcId: 2200000000 + errorCode, skuIds: ["111"], minQuantity: 10 })
    expect(r.ok).toBe(false)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it("试跑 dryRun：错误文案解析出各 SKU 上限，不申报", async () => {
    mockSession.userId = ownerId
    const fn = seqAutoFetch("SKU 111 最多可申请300件，SKU 222 最多可申请500件")
    vi.stubGlobal("fetch", fn)
    const r = await autoStockingLinkAction({
      store: storeId,
      productSkcId: 2282117255,
      skuIds: ["111", "222"],
      minQuantity: 100,
      dryRun: true,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.result.dryRun).toBe(true)
    expect(r.result.applied).toEqual([])
    expect(r.result.skuLimits).toEqual([
      { skuId: "111", maxQuantity: 300 },
      { skuId: "222", maxQuantity: 500 },
    ])
    // dryRun 只探测一次，不发起正式申报
    expect(applyBodies(fn)).toHaveLength(1)
  })

  it("达标按最大量备满：探测失败→正式申报各 SKU 各自上限", { timeout: 15_000 }, async () => {
    mockSession.userId = ownerId
    const fn = seqAutoFetch("SKU 111 最多可申请300件，SKU 222 最多可申请500件")
    vi.stubGlobal("fetch", fn)
    const r = await autoStockingLinkAction({
      store: storeId,
      productSkcId: 2282117256,
      skuIds: ["111", "222"],
      minQuantity: 100,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.result.applied).toEqual([
      { skuId: "111", quantity: 300 },
      { skuId: "222", quantity: 500 },
    ])
    const bodies = applyBodies(fn)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]!.purchaseDetailList).toEqual([
      { productSkuId: 111, productSkuPurchaseQuantity: 100000 },
      { productSkuId: 222, productSkuPurchaseQuantity: 100000 },
    ])
    expect(bodies[1]!.purchaseDetailList).toEqual([
      { productSkuId: 111, productSkuPurchaseQuantity: 300 },
      { productSkuId: 222, productSkuPurchaseQuantity: 500 },
    ])
  })

  it("全部低于最低量：不申报并返回回填建议（各 SKU 最大量最小值）", async () => {
    mockSession.userId = ownerId
    const fn = seqAutoFetch("最大可申请50件")
    vi.stubGlobal("fetch", fn)
    const r = await autoStockingLinkAction({
      store: storeId,
      productSkcId: 2282117255,
      skuIds: ["111", "222"],
      minQuantity: 100,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.result.applied).toEqual([])
    expect(r.result.backfillQuantity).toBe(50)
    expect(applyBodies(fn)).toHaveLength(1)
  })

  it.each([true, false])("探测意外被官方接受：仅凭完整取消回执判定回滚 %s", async (isSuccess) => {
    mockSession.userId = ownerId
    const fn = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { type: string }
      if (body.type === "bg.glo.purchaseorder.apply") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: { subPurchaseOrderSn: "WB2610229999" },
            success: true,
            errorCode: 1000000,
            errorMsg: "",
          }),
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: { isSuccess }, success: true, errorCode: 1000000, errorMsg: "" }),
      } as unknown as Response
    })
    vi.stubGlobal("fetch", fn)
    const r = await autoStockingLinkAction({
      store: storeId,
      productSkcId: 2282117257,
      skuIds: ["111"],
      minQuantity: 100,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.result.rolledBack).toBe(isSuccess)
    expect(r.result.applied).toEqual([])
    const cancel = fn.mock.calls
      .map((c) => JSON.parse(String(c[1]?.body)) as Record<string, unknown>)
      .find((b) => b.type === "bg.glo.purchaseorder.cancel")
    expect(cancel!.subPurchaseOrderSnList).toEqual(["WB2610229999"])
    if (!isSuccess) {
      const retry = await autoStockingLinkAction({ store: storeId, productSkcId: 2282117257,
        skuIds: ["111"], minQuantity: 1, dryRun: true })
      expect(retry).toMatchObject({ ok: false, issue: "uncertain" })
      expect(fn).toHaveBeenCalledTimes(2)
    }
  })

  it("申报首项限频即停，同应用后续探测不发出，已拒绝项不标为已受理", async () => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({}, { "bg.glo.purchaseorder.apply": { errorCode: 4000004, errorMsg: "requests too frequently" } })
    vi.stubGlobal("fetch", fn)
    const items = [901, 902, 903].map(productSkcId => ({ productSkcId, skuIds: ["122"], quantity: 2 }))
    const first = await batchApplyTemuStockingAction({ store: storeId, items })
    expect(first).toMatchObject({ ok: true, results: [{ productSkcId: 901, ok: false, issue: "limited", retryAfterMs: 60000 }] })
    const second = await autoStockingLinkAction({ store: storeId, productSkcId: 902, skuIds: ["122"], minQuantity: 1, dryRun: true })
    expect(second).toMatchObject({ ok: false, issue: "limited", error: expect.stringContaining("未发送") })
    expect(fn).toHaveBeenCalledOnce()
  })

  it.each([true, false])("申报回执正常返回 %s，再点同一链接不重发", async (received) => {
    mockSession.userId = ownerId
    const fn = mockFulfillmentFetch({ "bg.glo.purchaseorder.apply": { applyResult: true } })
    if (!received) fn.mockRejectedValueOnce(new TypeError("fetch failed"))
    vi.stubGlobal("fetch", fn)
    const input = { store: storeId, items: [{ productSkcId: received ? 906 : 907, skuIds: ["122"], quantity: 2 }] }
    expect(await batchApplyTemuStockingAction(input)).toMatchObject({ results: [received ? { ok: true } : { ok: false, issue: "uncertain" }] })
    expect(await batchApplyTemuStockingAction(input)).toMatchObject({ results: [{ ok: false, issue: "uncertain" }] })
    expect(fn).toHaveBeenCalledOnce()
  })
})

  it("真实错误形态（1006 备货量不得超过0）：上限 0 视为不可申报，不申报不回填", async () => {
    mockSession.userId = ownerId
    let applyCalls = 0
    const fn = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { type: string }
      if (body.type === "bg.glo.purchaseorder.apply") {
        applyCalls += 1
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: null,
            success: false,
            errorCode: 1006,
            errorMsg: "备货量不得超过0",
          }),
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: {}, success: true, errorCode: 1000000, errorMsg: "" }),
      } as unknown as Response
    })
    vi.stubGlobal("fetch", fn)
    const r = await autoStockingLinkAction({
      store: storeId,
      productSkcId: 2282117255,
      skuIds: ["88504828480"],
      minQuantity: 100,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // 错误码 1006 不被误当上限；官方文案的 0 是真上限
    expect(r.result.skuLimits).toEqual([{ skuId: "88504828480", maxQuantity: 0 }])
    expect(r.result.applied).toEqual([])
    expect(r.result.backfillQuantity).toBeUndefined()
    expect(applyCalls).toBe(1)
  })

it("备货工作台单页预算用完后停止请求，不缓存超时结果", async () => {
  mockSession.userId = ownerId
  const fetcher = vi.fn()
  vi.stubGlobal("fetch", fetcher)
  const timeout = vi.spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(AbortSignal.abort(new DOMException("timeout", "TimeoutError")))
  try {
    const response = await readPurchaseOrders(new Request(
      `http://localhost/api/temu/purchase-orders?store=${storeId}&stockingType=0&pageNo=1`,
    ))
    expect(await response.json()).toMatchObject({ ok: false, pageTimeout: true, error: expect.stringContaining("超时") })
    expect(timeout).toHaveBeenCalledWith(42_000)
    expect(fetcher).not.toHaveBeenCalled()
  } finally {
    timeout.mockRestore()
  }
})

it("工作台按类型和官方页码独立去重缓存，0 不能被省略，切换类型不串单", async () => {
  mockSession.userId = ownerId
  const requests: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    requests.push(body)
    const total = body.stockingType === 0 ? 11 : 1
    const start = (body.pageNo - 1) * 10
    const list = Array.from({ length: Math.min(10, total - start) }, (_, i) => ({
      ...PURCHASE_PAGE.subOrderForSupplierList[0], stockingType: body.stockingType,
      subPurchaseOrderSn: `WB-${body.stockingType}-${start + i}`,
    }))
    return Response.json({ success: true, result: { total, subOrderForSupplierList: list } })
  }))
  const get = async (type: number, page: number) => (await readPurchaseOrders(new Request(
    `http://localhost/api/temu/purchase-orders?store=${storeId}&stockingType=${type}&pageNo=${page}`,
  ))).json()
  const [first, same] = await Promise.all([get(0, 1), get(0, 1)])
  expect(first).toEqual(same)
  expect(first).toMatchObject({ ok: true, total: 11, hasMore: true })
  expect(first.rows).toHaveLength(10)
  expect(await get(0, 2)).toMatchObject({ ok: true, hasMore: false, rows: [{ subPurchaseOrderSn: "WB-0-10", stockingType: 0 }] })
  expect(await get(1, 1)).toMatchObject({ ok: true, total: 1, hasMore: false, rows: [{ subPurchaseOrderSn: "WB-1-0", stockingType: 1 }] })
  expect(await get(0, 1)).toEqual(first)
  expect(requests.map(q => [q.stockingType, q.pageNo, q.pageSize, q.statusList])).toEqual([
    [0, 1, 10, [0, 1]], [0, 2, 10, [0, 1]], [1, 1, 10, [0, 1]],
  ])
}, 30_000)
