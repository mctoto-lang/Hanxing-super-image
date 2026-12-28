import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises, permissionGroups } from "@/db/schema"
import { MODULE_NAMES } from "@/db/schema/_shared"
import { temuStores, temuProducts, temuSkuMaps, temuAds, temuApps } from "@/db/schema/temu"
import { encrypt } from "@/lib/crypto"
import { getTemuOverviewAction, getTemuWorkspaceStoresAction } from "@/server/actions/temu"
import { getTemuPurchaseOrdersAction } from "@/server/actions/temu-fulfillment"
import { getTemuSyncShipOrdersAction, syncTemuShipDeductAction } from "@/server/actions/temu-ship"
import { listPublishTemplatesAction } from "@/server/actions/temu-publish"
import {
  getTemuPriceReviewsAction,
  getTemuAdjustOrdersAction,
  batchApproveTemuAdjustAction,
  getTemuAdPlansAction,
  listTemuAdProductsAction,
  createTemuAdsAction,
  modifyTemuAdAction,
  predictTemuAdRoasAction,
} from "@/server/actions/temu-workbench"

/**
 * 运营工作台实时链路回归：核价单/调价单/广告
 * （官方 API mock fetch 按 type 分发；企业鉴权与 sku_map 商品反查走真库）。
 */

const mockSession = vi.hoisted(() => ({ userId: null as string | null }))
vi.mock("@/lib/auth/config", () => ({
  auth: async () =>
    mockSession.userId ? { user: { id: mockSession.userId } } : null,
}))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))
vi.mock("@/server/services/temu-cache", () => ({
  temuCached: (_key: string, load: () => Promise<unknown>) => load(),
  invalidateTemuCache: () => {},
}))
vi.mock("@/lib/temu-api/app-config", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/temu-api/app-config")>(),
  getTemuAppCredential: async () => ({
    appKey: "test-temu-workbench-app",
    appSecret: "test-app-secret",
    source: "test",
  }),
}))

const PRICE_REVIEWS = {
  total: 1,
  reviewSamplePriceList: [
    {
      orderId: 40211,
      orderStatus: 0,
      supplyPrice: 5000,
      priceCurrency: "CNY",
      suggestSupplyPrice: 4500,
      suggestPriceCurrency: "CNY",
      productSkuIdList: [50001],
      siteIds: [1, 2],
      siteNameList: ["US", "EU"],
      canBargain: true,
    },
  ],
}

const ADJUST_ORDERS = {
  total: 1,
  list: [
    {
      priceOrderSn: "TP20261019001",
      // 行内不返回 status（2026-10-22 探针实证 13 键无 status），行状态由查询入参回填
      skcId: 9001,
      skcExtCode: "SN-9001",
      productId: 7001,
      productName: "测试连衣裙 SKC1",
      orderCreateTime: 1760000000000,
      priceType: 0,
      adjustReason: "爆款降价",
      source: "1",
      // 实测 number（num() 兼容 string 口径）
      newSupplyPrice: 4590,
      priceCurrency: "CNY",
      imageList: ["https://img.example.com/9001.jpg"],
      skuInfoItemList: [
        { productSkuId: 50001, price: 4590, skuExtCode: "SKU-50001", spec: "S" },
      ],
    },
  ],
}

type FetchOverrides = Record<string, unknown>

/** mock fetch：按 body.type 分发（overrides 优先），permissionDenied 时全 7000019 */
function mockWorkbenchFetch(overrides: FetchOverrides = {}, permissionDenied = false) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { type: string }
    if (permissionDenied) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: null, success: false, errorCode: 7000019, errorMsg: "no scope" }),
      } as unknown as Response
    }
    const result =
      body.type in overrides
        ? overrides[body.type]
        : body.type === "bg.price.review.page.query"
          ? PRICE_REVIEWS
          : body.type === "bg.glo.full.adjust.price.page.query"
            ? ADJUST_ORDERS
            : {}
    return {
      ok: true,
      status: 200,
      json: async () => ({ result, success: true, errorCode: 1000000, errorMsg: "" }),
    } as unknown as Response
  })
}

let entId: string
let storeId: string
/** 无广告页权限的成员：写操作按页面权限口径被拒 */
let memberNoAdsId: string
/** 有广告页权限的成员：可创建/修改广告 */
let memberWithAdsId: string

beforeAll(async () => {
  const [ent] = await db
    .insert(enterprises)
    .values({
      name: "temu 工作台测试企业",
      slug: `wb-${randomUUID().slice(0, 8)}`,
      creditsBalance: 0,
      // 写操作校验对应 tab 模块权限（页面可见即可用按钮）：企业先全量开通
      enabledModules: [...MODULE_NAMES],
    })
    .returning()
  entId = ent!.id
  // 多应用模型（0097）：凭证按「店铺→应用」取——夹具企业配一个应用
  // （店铺不挂靠时单应用宽容回落命中）
  await db
    .insert(temuApps)
    .values({ enterpriseId: entId, name: "测试应用", appKey: "test-app", appSecretEncrypted: "enc:v1:t" })

  const [noAdsGroup] = await db
    .insert(permissionGroups)
    .values({ enterpriseId: entId, name: "核价和库存权限组", allowedPages: ["settings", "temu", "temu_price", "inventory"] })
    .returning()
  const [adsGroup] = await db
    .insert(permissionGroups)
    .values({ enterpriseId: entId, name: "广告权限组", allowedPages: ["settings", "temu", "temu_ads"] })
    .returning()

  const [user] = await db
    .insert((await import("@/db/schema")).users)
    .values({
      enterpriseId: entId,
      username: `wb-${randomUUID().slice(0, 8)}`,
      email: `wb-${randomUUID().slice(0, 8)}@test.local`,
      name: "wb 测试用户",
      passwordHash: "x",
      enterpriseRole: "owner",
    })
    .returning()
  mockSession.userId = user!.id

  const [memberNoAds] = await db
    .insert((await import("@/db/schema")).users)
    .values({
      enterpriseId: entId,
      username: `wbm-${randomUUID().slice(0, 8)}`,
      email: `wbm-${randomUUID().slice(0, 8)}@test.local`,
      name: "无广告权限成员",
      passwordHash: "x",
      enterpriseRole: "member",
      groupId: noAdsGroup!.id,
    })
    .returning()
  memberNoAdsId = memberNoAds!.id

  const [memberWithAds] = await db
    .insert((await import("@/db/schema")).users)
    .values({
      enterpriseId: entId,
      username: `wba-${randomUUID().slice(0, 8)}`,
      email: `wba-${randomUUID().slice(0, 8)}@test.local`,
      name: "广告权限成员",
      passwordHash: "x",
      enterpriseRole: "member",
      groupId: adsGroup!.id,
    })
    .returning()
  memberWithAdsId = memberWithAds!.id

  const [store] = await db
    .insert(temuStores)
    .values({
      enterpriseId: entId,
      name: "wb 测试店铺",
      accessTokenEncrypted: encrypt("wb-test-token"),
      tokenState: "active",
      mallType: "full",
    })
    .returning()
  storeId = store!.id

  await db.insert(temuProducts).values({
    storeId,
    productSkcId: "9001",
    productId: "7001",
    productName: "测试连衣裙 SKC1",
    productSn: "SN-9001",
    mainImageUrl: "https://img.example.com/9001.jpg",
    supplierPrice: 4990,
    // 创建广告候选只取在售商品（skcStatus 1/11，同商品页口径）
    skcStatus: 11,
  })
  await db.insert(temuSkuMaps).values({ storeId, skuId: "50001", skcId: "9001" })
})

afterAll(async () => {
  await db.delete(enterprises).where(eq(enterprises.id, entId))
  vi.unstubAllGlobals()
})

describe("核价单实时拉取", () => {
  it("核价成员能选择店铺及查询核价，跨标签的明细、全店查询和补扣均受限", async () => {
    const original = mockSession.userId
    mockSession.userId = memberNoAdsId
    const fetchMock = mockWorkbenchFetch()
    vi.stubGlobal("fetch", fetchMock)
    try {
      const workspace = await getTemuWorkspaceStoresAction()
      expect(workspace.stores.map((s) => s.id)).toContain(storeId)
      expect(workspace.stores[0]).not.toHaveProperty("lastSyncStatus")
      expect(workspace.managementStores).toBeNull()
      await expect(getTemuWorkspaceStoresAction(true)).rejects.toThrow("管理员")
      expect((await getTemuPriceReviewsAction({ store: storeId })).ok).toBe(true)
      fetchMock.mockClear()
      await expect(getTemuOverviewAction(undefined)).rejects.toThrow("销售概览")
      expect(await getTemuAdPlansAction({ store: storeId })).toMatchObject({ ok: false })
      expect(await getTemuPurchaseOrdersAction({})).toMatchObject({ ok: false })
      expect(await listPublishTemplatesAction()).toMatchObject({ ok: false })
      expect(await getTemuSyncShipOrdersAction({ statusGroup: "reconcile" })).toMatchObject({ ok: false })
      expect(await syncTemuShipDeductAction({ orders: [{ storeId, sn: "FH1" }] })).toMatchObject({ ok: false })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      mockSession.userId = original
    }
  })
  it("映射状态/价差/站点并经 sku_map 反查商品", async () => {
    vi.stubGlobal("fetch", mockWorkbenchFetch())
    const r = await getTemuPriceReviewsAction({ store: storeId, status: "pending" })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rows.length).toBe(1)
    const row = r.rows[0]
    expect(row.orderId).toBe(40211)
    expect(row.statusLabel).toBe("待核价")
    expect(row.deltaPct).toBe(10)
    expect(row.siteNames).toEqual(["US", "EU"])
    // siteNameList 官方实测不返回，站点展示走 siteIds → TEMU_SITES 字典
    expect(row.siteIds).toEqual([1, 2])
    expect(row.canBargain).toBe(true)
    expect(row.products[0]?.productSkcId).toBe("9001")
    expect(row.products[0]?.productName).toBe("测试连衣裙 SKC1")
  })

  it("权限错误（7000019）转友好提示", async () => {
    vi.stubGlobal("fetch", mockWorkbenchFetch({}, true))
    const r = await getTemuPriceReviewsAction({ store: storeId })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain("未授权")
  })

  it("跨企业店铺隔离：不存在店铺报错", async () => {
    vi.stubGlobal("fetch", mockWorkbenchFetch())
    const r = await getTemuPriceReviewsAction({ store: randomUUID() })
    expect(r.ok).toBe(false)
  })
})

describe("调价单实时拉取", () => {
  it("STRING 金额数值化 + SKU 明细展开", async () => {
    vi.stubGlobal("fetch", mockWorkbenchFetch())
    const r = await getTemuAdjustOrdersAction({ store: storeId, status: "pending" })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const row = r.rows[0]
    expect(row.priceOrderSn).toBe("TP20261019001")
    expect(row.statusLabel).toBe("待调价")
    expect(row.newSupplyPrice).toBe(4590)
    // 当前申报价：接口不返回，按 skcId 反查 temu_products.supplierPrice
    expect(row.currentSupplyPrice).toBe(4990)
    expect(row.priceType).toBe(0)
    expect(row.skuItems[0]?.skuId).toBe("50001")
    expect(row.image).toContain("9001")
  })

  it("服务端过滤：sn/ext/name 分别映射官方入参（2026-11-12 探针口径）", async () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ["sn", "TP20261019001", { priceOrderSn: ["TP20261019001"] }],
      ["ext", "SN-9001", { extCodes: ["SN-9001"], extCodeType: 1 }],
      ["name", "连衣裙", { productName: "连衣裙" }],
    ]
    for (const [field, kw, expectParams] of cases) {
      const fetchMock = mockWorkbenchFetch()
      vi.stubGlobal("fetch", fetchMock)
      const r = await getTemuAdjustOrdersAction({
        store: storeId,
        status: "pending",
        searchField: field,
        searchKeyword: kw,
      })
      expect(r.ok).toBe(true)
      const reqBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<
        string,
        unknown
      >
      expect(fetchMock.mock.calls[0]?.[0]).toBe("https://openapi-b-partner.temu.com/openapi/router")
      expect(reqBody).toMatchObject({ type: "bg.glo.full.adjust.price.page.query", status: 0, pageNo: 1, pageSize: 50, ...expectParams })
    }
  })

  it("all 模式/空关键词不传过滤参数（前端客户端兜底）", async () => {
    for (const input of [
      { searchField: "all", searchKeyword: "任意词" },
      { searchField: "sn", searchKeyword: "  " },
    ]) {
      const fetchMock = mockWorkbenchFetch()
      vi.stubGlobal("fetch", fetchMock)
      const r = await getTemuAdjustOrdersAction({ store: storeId, status: "pending", ...input })
      expect(r.ok).toBe(true)
      const reqBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<
        string,
        unknown
      >
      expect(reqBody.priceOrderSn).toBeUndefined()
      expect(reqBody.extCodes).toBeUndefined()
      expect(reqBody.productName).toBeUndefined()
    }
  })

  it("人工批量确认使用 PA，未授权时返回店铺重新授权提示", async () => {
    const input = { store: storeId, priceOrderSns: ["TP-1", "TP-2"] }
    const fetchMock = mockWorkbenchFetch()
    vi.stubGlobal("fetch", fetchMock)
    expect(await batchApproveTemuAdjustAction(input)).toEqual({ ok: true })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe("https://openapi-b-partner.temu.com/openapi/router")
    expect(JSON.parse(String(init?.body))).toMatchObject({
      type: "bg.glo.full.adjust.price.batch.review",
      adjustList: [{ result: 1, priceOrderSn: "TP-1" }, { result: 1, priceOrderSn: "TP-2" }],
    })

    const denied = vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: false, errorCode: 7000022, errorMsg: "no scope" }),
    }))
    vi.stubGlobal("fetch", denied)
    const approval = await batchApproveTemuAdjustAction(input)
    const query = await getTemuAdjustOrdersAction({ store: storeId, status: "pending" })
    for (const result of [approval, query]) {
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/7000022.*重新授权/) })
    }
    expect(denied).toHaveBeenCalledTimes(2)
  })
})

/* ─── 广告工作台（注册表 temu_ad + bg.glo.searchrec.ad.* 实时） ─── */

const AD_DETAIL = {
  adsDetail: [
    {
      goodsId: 7001,
      adShowStatus: 2,
      adPhase: 1,
      budget: 1000,
      roas: 350,
      summary: {
        adSpend: { ad: { val: 5000 } },
        orderPayAmt: { ad: { val: 15000 } },
        roas: { ad: { val: 3 } },
      },
    },
  ],
}

const AD_CREATABLE = { goodsInfoList: [{ goodsId: 7001, grayReason: [] }] }

// 官方口径响应（doc-bg.glo.searchrec.ad.create.json）：成功商品 ID 列表是
// successProductIdLists、成功数是 successCreateProductNum（无 alreadyCreatedGoodsNum）
const AD_CREATE_RESULT = {
  successProductIdLists: [7001],
  successCreateProductNum: 1,
  createGoodsFailObjList: [],
}

describe("广告工作台", () => {
  it("候选商品合并官方可投性标记", async () => {
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({ "bg.glo.searchrec.ad.goods.create.query": AD_CREATABLE }),
    )
    const r = await listTemuAdProductsAction({ store: storeId })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rows.length).toBe(1)
    expect(r.rows[0]?.productId).toBe("7001")
    expect(r.rows[0]?.eligible).toBe(true)
    expect(r.rows[0]?.advertised).toBe(false)
  })

  it("候选商品只返回可投（grayReason 不可投被服务端过滤）", { timeout: 30_000 }, async () => {
    await db.insert(temuProducts).values({
      storeId,
      productSkcId: "SKC-7002",
      productId: "7002",
      productName: "不可投测试商品",
      productSn: "SN-7002",
      skcStatus: 11,
    })
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({
        "bg.glo.searchrec.ad.goods.create.query": {
          goodsInfoList: [
            { goodsId: 7001, grayReason: [] },
            { goodsId: 7002, grayReason: [{ type: 1, reason: "库存不足" }] },
          ],
        },
      }),
    )
    const r = await listTemuAdProductsAction({ store: storeId })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // 2026-11-17 口径：不可投完全隐藏；灰名单非空时 grayListEmpty=false
    expect(r.grayListEmpty).toBe(false)
    expect(r.rows.some((x) => x.productId === "7002")).toBe(false)
    expect(r.rows.some((x) => x.productId === "7001")).toBe(true)
  })

  it("非在售商品（skcStatus≠1/11）不出现在候选列表", { timeout: 30_000 }, async () => {
    await db.insert(temuProducts).values({
      storeId,
      productSkcId: "SKC-7003",
      productId: "7003",
      productName: "已下架测试商品",
      productSn: "SN-7003",
      skcStatus: 0,
    })
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({
        "bg.glo.searchrec.ad.goods.create.query": { goodsInfoList: [] },
      }),
    )
    const r = await listTemuAdProductsAction({ store: storeId })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rows.some((x) => x.productId === "7003")).toBe(false)
    expect(r.rows.some((x) => x.productId === "7001")).toBe(true)
  })

  it("灰名单语义：goodsInfoList 为空 = 全部在售候选返回且 grayListEmpty=true", { timeout: 30_000 }, async () => {
    // 官方参数表 grayReason.type 枚举全为不可投原因（未在售/已在线/审核驳回/
    // 审核异常）——名单只含不可投商品；【2026-11-17 五真店实测接口恒空，疑
    // API 通道广告协议未生效】空名单=官方未返回校验数据：在售候选全返回 +
    // grayListEmpty 标记（前端徽章降级「在售」、提示以提交校验为准）
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({
        "bg.glo.searchrec.ad.goods.create.query": { goodsInfoList: [] },
      }),
    )
    const r = await listTemuAdProductsAction({ store: storeId })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.grayListEmpty).toBe(true)
    // 实断言（原 rows.every(eligible) 因实现已 filter(eligible) 恒真）：
    // 在售候选全返回——7001/7002 两行（7003 已下架 skcStatus 0 不入）
    expect(r.rows.length).toBe(2)
    expect(r.rows.some((x) => x.productId === "7001")).toBe(true)
    expect(r.rows.some((x) => x.productId === "7002")).toBe(true)
  })

  it("创建广告按官方口径发 productId/roas×10000 并登记注册表", async () => {
    const fetchMock = mockWorkbenchFetch({ "bg.glo.searchrec.ad.create": AD_CREATE_RESULT })
    vi.stubGlobal("fetch", fetchMock)
    const r = await createTemuAdsAction({
      store: storeId,
      items: [{ productId: "7001", budget: 1000, roas: 3.5 }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.successCount).toBe(1)
    // 请求口径：createAdReqs[{productId, budget, roas(实际值×10000), roasType}]——
    // 官方无 goodsId 请求字段、roas 须为整数（乘 10000 后取整）
    const reqBody = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as {
      createAdReqs: { productId: number; budget: number; roas: number; roasType: number }[]
    }
    expect(reqBody.createAdReqs?.[0]).toEqual({
      productId: 7001,
      budget: 1000,
      roas: 35000,
      roasType: 1,
    })
    const [row] = await db.select().from(temuAds).where(eq(temuAds.productId, "7001"))
    expect(row?.budget).toBe(1000)
    expect(row?.roas).toBe(3.5)
  })

  it("日预算 -1（不限）按官方口径透传", { timeout: 30_000 }, async () => {
    const fetchMock = mockWorkbenchFetch({ "bg.glo.searchrec.ad.create": AD_CREATE_RESULT })
    vi.stubGlobal("fetch", fetchMock)
    const r = await createTemuAdsAction({
      store: storeId,
      items: [{ productId: "7001", budget: -1, roas: 13 }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // -1=不限（docs §8.10 官方口径）；roas 13 → ×10000 = 130000
    const reqBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      createAdReqs: { productId: number; budget: number; roas: number }[]
    }
    expect(reqBody.createAdReqs?.[0]?.budget).toBe(-1)
    expect(reqBody.createAdReqs?.[0]?.roas).toBe(130000)
  })

  it("官方推荐 ROAS：predList 首档、×10000 大值归一", { timeout: 30_000 }, async () => {
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({
        "bg.glo.searchrec.ad.roas.pred": {
          queryAdBidResult: [{ predList: [{ roas: 130000 }] }],
        },
      }),
    )
    const r = await predictTemuAdRoasAction({ store: storeId, productIds: ["7001"] })
    expect(r.roas).toBe(13)
  })

  it("官方推荐 ROAS 失败静默返回 null（前端回落 13）", { timeout: 30_000 }, async () => {
    vi.stubGlobal("fetch", mockWorkbenchFetch({}, true))
    const r = await predictTemuAdRoasAction({ store: storeId, productIds: ["7001"] })
    expect(r.roas).toBeNull()
  })

  it("我的广告 = 注册表 + detail.query 实时状态/指标", async () => {
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({ "bg.glo.searchrec.ad.detail.query": AD_DETAIL }),
    )
    const r = await getTemuAdPlansAction({ store: storeId })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rows.length).toBe(1)
    const row = r.rows[0]
    // detail 实时值优先于注册表快照
    expect(row.budget).toBe(1000)
    expect(row.spendFen).toBe(5000)
    expect(row.orderPayAmtFen).toBe(15000)
    expect(row.roasSummary).toBe(3)
    // 官方枚举（2026-10 参数表）：2 = goods sold out 商品售罄
    expect(row.adShowStatusLabel).toBe("商品售罄")
    expect(row.productName).toBe("测试连衣裙 SKC1")
  })

  it("我的广告官方实时主源：registry 外的在售广告照常返回、注册表行降级补充", { timeout: 30_000 }, async () => {
    // 2026-11-18 升级：detail.query 为主源（后台手建广告 API 可见）——官方返回
    // 的在售广告行即使不在本地注册表也展示；注册表有而官方未返回的（本站
    // 创建、已删除/不在售）降级为补充行（无实时状态）
    await db.insert(temuProducts).values({
      storeId,
      productSkcId: "SKC-7004",
      productId: "7004",
      productName: "官方后台手建广告商品",
      productSn: "SN-7004",
      skcStatus: 11,
    })
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({
        "bg.glo.searchrec.ad.detail.query": {
          adsDetail: [
            {
              productId: 7004,
              adShowStatus: 8, // 官方枚举 8=promoting 推广中
              adPhase: 1,
              budget: -1,
              roas: 17100,
              summary: { adSpend: { ad: { val: 1234 } }, orderPayAmt: { ad: { val: 5000 } } },
            },
          ],
        },
      }),
    )
    const r = await getTemuAdPlansAction({ store: storeId })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const official = r.rows.find((x) => x.productId === "7004")
    const registryRow = r.rows.find((x) => x.productId === "7001")
    // 官方主源行：不在注册表也返回，实时值优先
    expect(official).toBeTruthy()
    expect(official?.adShowStatusLabel).toBe("推广中")
    expect(official?.budget).toBe(-1)
    expect(official?.spendFen).toBe(1234)
    expect(official?.productName).toBe("官方后台手建广告商品")
    // 注册表补充行（官方未返回 7001）：保留但无实时状态
    expect(registryRow).toBeTruthy()
    expect(registryRow?.adShowStatusLabel).toBe("无实时状态")
    // 非在售商品（7003）不参与聚合
    expect(r.rows.some((x) => x.productId === "7003")).toBe(false)
  })

  it("半托管店铺返回空行且不调全托广告接口（对齐同步链路 semi 跳过口径）", { timeout: 30_000 }, async () => {
    const [semiStore] = await db
      .insert(temuStores)
      .values({
        enterpriseId: entId,
        name: "wb 半托测试店铺",
        accessTokenEncrypted: encrypt("wb-semi-token"),
        tokenState: "active",
        mallType: "semi",
      })
      .returning()
    await db.insert(temuProducts).values({
      storeId: semiStore!.id,
      productSkcId: "SKC-9001",
      productId: "9001",
      productName: "半托店铺在售商品",
      productSn: "SN-9001",
      skcStatus: 11,
    })
    const fetchMock = mockWorkbenchFetch({ "bg.glo.searchrec.ad.detail.query": AD_DETAIL })
    vi.stubGlobal("fetch", fetchMock)
    const r = await getTemuAdPlansAction({ store: semiStore!.id })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rows).toEqual([])
    // bg.glo.searchrec.ad.* 对 semi mall 直接报参数错，须在调用前短路
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("真实店铺非数字 productId 净化：detail.query 只发纯数字 ID（230012000 防御）", { timeout: 30_000 }, async () => {
    // 2026-11-19 生产 MISS FIREE 案：官方 LIST<INTEGER> 对非数字入参报
    // bad query params——库里混入脏值（如演示 DPID 串扰）时整批被拒
    await db.insert(temuProducts).values({
      storeId,
      productSkcId: "SKC-7005",
      productId: "DP-STRAY-1",
      productName: "脏值测试商品",
      productSn: "SN-7005",
      skcStatus: 11,
    })
    const fetchMock = mockWorkbenchFetch({ "bg.glo.searchrec.ad.detail.query": AD_DETAIL })
    vi.stubGlobal("fetch", fetchMock)
    const r = await getTemuAdPlansAction({ store: storeId })
    expect(r.ok).toBe(true)
    const detailCall = fetchMock.mock.calls.find((c) => {
      const body = JSON.parse(String(c[1]?.body)) as { type: string }
      return body.type === "bg.glo.searchrec.ad.detail.query"
    })
    // 所有 productIdList 成员均为 number（DP-STRAY-1 被剔除，7001 保留）
    const list = JSON.parse(String(detailCall?.[1]?.body)) as { productIdList: unknown[] }
    expect(list.productIdList.length).toBeGreaterThan(0)
    expect(list.productIdList.every((v) => typeof v === "number" && Number.isSafeInteger(v))).toBe(
      true,
    )
  })

  it("修改广告（改预算）按官方 modifyAdDTO 包装并更新注册表", async () => {
    const fetchMock = mockWorkbenchFetch({})
    vi.stubGlobal("fetch", fetchMock)
    const r = await modifyTemuAdAction({
      store: storeId,
      productId: "7001",
      action: "budget",
      budget: 2000,
    })
    expect(r.ok).toBe(true)
    // 请求口径：{modifyAdDTO:{productId, budget, roas}, status}——商品字段必须
    // 包在 modifyAdDTO 对象内且名为 productId（非顶层平铺 goodsId）
    const reqBody = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as {
      modifyAdDTO: { productId: number; budget: number; roas: number }
      status: number
    }
    expect(reqBody.modifyAdDTO?.productId).toBe(7001)
    expect(reqBody.modifyAdDTO?.budget).toBe(2000)
    expect(reqBody.status).toBe(4)
    const [row] = await db.select().from(temuAds).where(eq(temuAds.productId, "7001"))
    expect(row?.budget).toBe(2000)
  })

  it("权限错误（7000019）转友好提示", async () => {
    vi.stubGlobal("fetch", mockWorkbenchFetch({}, true))
    const r = await listTemuAdProductsAction({ store: storeId })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain("未授权")
  })

  it("无广告页权限的成员创建广告被拒（页面权限口径）", async () => {
    const prev = mockSession.userId
    mockSession.userId = memberNoAdsId
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({ "bg.glo.searchrec.ad.create": AD_CREATE_RESULT }),
    )
    const r = await createTemuAdsAction({
      store: storeId,
      items: [{ productId: "7001", budget: 1000, roas: 3.5 }],
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain("页面权限")
    mockSession.userId = prev
  })

  it("有广告页权限的成员可修改广告（可查看页面即有按钮权限）", async () => {
    const prev = mockSession.userId
    mockSession.userId = memberWithAdsId
    const fetchMock = mockWorkbenchFetch({})
    vi.stubGlobal("fetch", fetchMock)
    const r = await modifyTemuAdAction({
      store: storeId,
      productId: "7001",
      action: "budget",
      budget: 2600,
    })
    expect(r.ok).toBe(true)
    mockSession.userId = prev
  })
})

describe("广告候选搜索下推 SQL（>60 行店铺规模）", () => {
  it("按商品名搜索命中 60 行窗口外的目标商品并按 productId 去重", async () => {
    // 旧实现取 DB 任意 60 行后才在应用层过滤——真实店铺单店全量上千 SKC，
    // 窗口外的目标商品永远搜不到；目标商品插在 80 条填充行之后模拟该场景
    const fillers = Array.from({ length: 80 }, (_, i) => ({
      storeId,
      productSkcId: `8${String(i).padStart(3, "0")}`,
      productId: `6${String(i).padStart(3, "0")}`,
      productName: `填充商品 ${i}`,
      productSn: `SN-8${String(i).padStart(3, "0")}`,
    }))
    await db.insert(temuProducts).values(fillers)
    // 同 productId 双 SKC：验证去重后只出一行候选（候选只取在售，skcStatus 必带）
    await db.insert(temuProducts).values([
      {
        storeId,
        productSkcId: "9900",
        productId: "9901",
        productName: "目标商品-金色皇冠项链",
        productSn: "SN-9901",
        skcStatus: 11,
      },
      {
        storeId,
        productSkcId: "9901",
        productId: "9901",
        productName: "目标商品-金色皇冠项链 B 款",
        productSn: "SN-9902",
        skcStatus: 11,
      },
    ])
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({
        "bg.glo.searchrec.ad.goods.create.query": {
          goodsInfoList: [{ goodsId: 9901, grayReason: [] }],
        },
      }),
    )
    const r = await listTemuAdProductsAction({ store: storeId, q: "金色皇冠" })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rows.length).toBe(1)
    expect(r.rows[0]?.productId).toBe("9901")
    // 同 productId 双 SKC 去重后保留排序最前的一条（lastSeenAt/skcId 倒序）
    expect(r.rows[0]?.productName).toContain("金色皇冠")
    expect(r.rows[0]?.eligible).toBe(true)
    expect(r.rows[0]?.advertised).toBe(false)
  })

  it("货号前缀搜索同样下推命中（SN-9901 精确段）", async () => {
    vi.stubGlobal(
      "fetch",
      mockWorkbenchFetch({
        "bg.glo.searchrec.ad.goods.create.query": {
          goodsInfoList: [{ goodsId: 9901, grayReason: [] }],
        },
      }),
    )
    const r = await listTemuAdProductsAction({ store: storeId, q: "SN-9901" })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rows.length).toBe(1)
    expect(r.rows[0]?.productId).toBe("9901")
  })
})
