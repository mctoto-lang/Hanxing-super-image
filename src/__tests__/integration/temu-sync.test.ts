import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { and, desc, eq } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises } from "@/db/schema"
// 新表直接从模块文件导入：turbopack 对 * barrel 的陈旧缓存会解析为 undefined
import {
  temuStores,
  temuProducts,
  temuSkuMaps,
  temuSalesOverviews,
  temuMetricSnapshots,
  temuIngestLogs,
  temuAdsDailies,
  temuAdsProductDailies,
  temuApps,
} from "@/db/schema/temu"
import { syncStore, syncStorePreflight, syncDueStores, verifyStoreToken } from "@/server/services/temu-sync"
import { refreshTemuStoresAction, syncTemuStoreAction } from "@/server/actions/temu"
import { encrypt } from "@/lib/crypto"
import { productSyncIssues } from "@/server/services/temu-sync-issues"

/**
 * TEMU 官方 API 同步集成测试（真库写读 + mock fetch 按 type 分发）
 *
 * 覆盖：
 * 1. 全源链路 upsert：goods-list → temu_product（含类目/主图）、
 *    product-image-mirror → 主图转存回写 cos 两列、product.search →
 *    hasSkcSelected、salesv2 → sales_overview + sku_map + 标识回填、
 *    soldout → metric_snapshot；temu_ingest_log 落各源审计；
 *    lastSyncStatus.ok = true；重跑幂等（已转存图不再重转）；
 * 2. token 过期（7000007）：余下源中止，店铺标记 invalid；
 * 3. verifyStoreToken：mall.info 半托回写。
 */

// app 凭证固定注入（不打真库 system_setting，也不发真实请求）
vi.mock("@/lib/auth/session", () => ({
  requireEnterpriseAdmin: async () => ({ canAccess: () => true }),
  getCurrentEnterpriseScope: () => ({ enterpriseId: entId }),
}))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))
vi.mock("@/lib/temu-api/app-config", () => ({
  getTemuAppCredential: async () => ({
    appKey: "test-temu-sync-app",
    appSecret: "test-app-secret",
    source: "test",
  }),
}))
vi.mock("@/server/services/temu-cache", () => ({
  invalidateTemuCache: () => {},
}))
// 主图转存走 mock 存储：不打真库 system_setting、不写本地 uploads 目录；
// 返回 URL 取源 URL 尾 8 字符（9001.jpg），断言可区分两张图
const storageMock = vi.hoisted(() => ({
  saveFromUrl: vi.fn(
    async (
      url: string,
      _enterpriseId: string,
      _category: string,
      _trustedHostHints?: string[],
    ) => ({
      url: `https://cos.example.com/temu/${url.slice(-8)}`,
      width: null,
      height: null,
    }),
  ),
}))
vi.mock("@/lib/storage", () => ({ getStorage: async () => storageMock }))

/** 官方接口响应夹具 */
const GOODS_LIST_PAGE = {
  data: [
    {
      productSkcId: 9001,
      productId: 7001,
      productName: "测试连衣裙 SKC1",
      extCode: "SN-9001",
      mainImageUrl: "https://img.example.com/9001.jpg",
      createdAt: 1760000000,
      skcSiteStatus: 11,
      categories: {
        cat1: { catId: 1, catName: "女装" },
        leafCat: { catId: 99, catName: "连衣裙" },
      },
      productSkuSummaries: [{ productSkuId: 50001 }],
    },
    {
      productSkcId: 9002,
      productId: 7001,
      productName: "测试连衣裙 SKC2",
      extCode: "SN-9002",
      mainImageUrl: "https://img.example.com/9002.jpg",
      categories: { cat1: { catId: 1, catName: "女装" }, leafCat: { catId: 99, catName: "连衣裙" } },
      productSkuSummaries: [{ productSkuId: 50002 }],
    },
  ],
  totalCount: 2,
}
const LIFECYCLE_PAGE = {
  dataList: [
    {
      productId: 7001,
      // 实测口径（probe）：bg.glo.product.search 行顶层无 skuList（键不存在），
      // 真身嵌在 skcList[].skuList——skcId 即所在 skc 项
      skcList: [
        { skcId: 9001, selectStatus: 1, skuList: [{ skuId: 50001 }] },
        { skcId: 9002, selectStatus: 0, skuList: [{ skuId: 50002 }] },
      ],
    },
  ],
  total: 1,
}
const SALES_PAGE = {
  subOrderList: [
    {
      productSkcId: 9001,
      productId: 7001,
      skcExtCode: "SN-9001",
      productName: "测试连衣裙 SKC1",
      category: "女装/连衣裙",
      productSkcPicture: "https://img.example.com/9001.jpg",
      // 实测口径（probe）：SKC 行已不返回顶层 inventoryNumInfo，
      // 仓库库存 = 各 SKU 行 inventoryNumInfo.warehouseInventoryNum 求和
      skuQuantityDetailList: [
        {
          productSkuId: 50001,
          skuExtCode: "SKU-50001",
          className: "S",
          todaySaleVolume: 3,
          lastSevenDaysSaleVolume: 21,
          lastThirtyDaysSaleVolume: 90,
          inventoryNumInfo: { warehouseInventoryNum: 42, waitDeliveryInventoryNum: 12 },
          availableSaleDays: "14.0",
        },
      ],
    },
  ],
  total: 1,
}
const SOLDOUT = {
  sellOutProducts: [
    {
      sellOutProductId: "G-1",
      productName: "售罄爆款",
      productPicture: "https://img.example.com/soldout.jpg",
      categories: { leafCat: { catId: 9, catName: "卫衣" } },
      bindSites: [{ siteId: 1, siteName: "US" }],
    },
  ],
}
const PRICE_LIST = {
  // 故意只覆盖 9002：9001 无价格源（salesv2 已不返回 supplierPrice，实测 0/10）
  // → supplierPrice 为 null；9002 只能来自 price-list（2590）——单一价格源行为验证
  productSkuSupplierPriceList: [
    { productSkuId: 50002, productSkcId: 9002, productId: 7001, supplierPrice: 2590, currencyType: "CNY" },
  ],
}

/** 广告报表（四维口径指标；金额分）：mall 店铺级 + goods 商品级天级行 */
const AD_METRIC = (val: number) => ({
  total: { val: val + 8000 },
  ad: { val },
  netTotal: { val: val + 7000 },
  netAd: { val: val - 1000 },
})
const ADS_MALL = {
  reportInfo: {
    reportsItemList: [
      {
        ts: Date.now(),
        adSpend: AD_METRIC(12000),
        orderPayAmt: AD_METRIC(36000),
        imprCnt: AD_METRIC(1000),
        clkCnt: AD_METRIC(50),
        orderPayCnt: AD_METRIC(3),
        goodsNum: AD_METRIC(4),
      },
    ],
    summary: { adSpendAll: { val: 12000 } },
  },
}
const ADS_GOODS = {
  reportInfo: {
    reportsItemList: [
      {
        ts: Date.now(),
        productId: 7001,
        adSpend: AD_METRIC(12000),
        orderPayAmt: AD_METRIC(36000),
        imprCnt: AD_METRIC(1000),
        clkCnt: AD_METRIC(50),
        cartCnt: AD_METRIC(8),
        orderPayCnt: AD_METRIC(3),
        goodsNum: AD_METRIC(4),
        roas: AD_METRIC(300),
        acos: AD_METRIC(33),
        transactionCost: AD_METRIC(4000),
      },
    ],
  },
}

type AnyRecord = Record<string, unknown>

/** mock fetch：按 body.type 分发夹具；tokenExpired=true 时全部 7000007 */
function mockTemuFetch(opts: { tokenExpired?: boolean; semiMall?: boolean } = {}) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { type: string }
    if (opts.tokenExpired) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: null, success: false, errorCode: 7000007, errorMsg: "expired" }),
      } as unknown as Response
    }
    const result: Record<string, AnyRecord | AnyRecord[] | number | boolean | undefined> =
      body.type === "bg.glo.goods.list.get"
        ? GOODS_LIST_PAGE
        : body.type === "bg.glo.product.search"
          ? LIFECYCLE_PAGE
          : body.type === "bg.goods.salesv2.get"
            ? SALES_PAGE
            : body.type === "bg.glo.goods.topselling.soldout.get"
              ? SOLDOUT
              : body.type === "bg.glo.goods.price.list.get"
                ? PRICE_LIST
                : body.type === "bg.glo.searchrec.ad.reports.mall.query"
                  ? ADS_MALL
                  : body.type === "bg.glo.searchrec.ad.reports.goods.query"
                    ? ADS_GOODS
                    // 商品级报表依赖 detail.query 先取在投清单（2026-11-18 链路）
                    : body.type === "bg.glo.searchrec.ad.detail.query"
                      ? { adsDetail: [{ productId: 7001, adShowStatus: 8 }] }
                      : body.type === "bg.mall.info.get"
                      ? { semiManagedMall: opts.semiMall === true }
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

beforeAll(async () => {
  const [ent] = await db
    .insert(enterprises)
    .values({
      name: "temu-sync 测试企业",
      slug: `sync-${randomUUID().slice(0, 8)}`,
      creditsBalance: 0,
    })
    .returning()
  entId = ent!.id
  // 多应用模型（0097）：凭证按「店铺→应用」取——夹具企业配一个应用
  // （店铺不挂靠时单应用宽容回落命中）
  await db
    .insert(temuApps)
    .values({ enterpriseId: entId, name: "测试应用", appKey: "test-app", appSecretEncrypted: "enc:v1:t" })

  const [store] = await db
    .insert(temuStores)
    .values({
      enterpriseId: entId,
      name: "sync 测试店铺",
      accessTokenEncrypted: encrypt("integration-test-token"),
      tokenState: "active",
    })
    .returning()
  storeId = store!.id
})

afterAll(async () => {
  await db.delete(enterprises).where(eq(enterprises.id, entId))
  vi.unstubAllGlobals()
})

describe("syncStore 全源链路", () => {
  it("同一链接跨价格批次部分失败时保留原价，主图与价格分别恢复", { timeout: 30_000 }, async () => {
    const [app] = await db.select().from(temuApps).where(eq(temuApps.enterpriseId, entId))
    const [shop] = await db.insert(temuStores).values({ enterpriseId: entId, appId: app.id, name: "价格批次",
      syncEnabled: false, mallType: "semi", accessTokenEncrypted: encrypt("price-fixture") }).returning()
    const old = new Date("2026-11-01T03:00:00Z")
    const [product] = await db.insert(temuProducts).values({ storeId: shop.id, productSkcId: "710",
      supplierPrice: 1050, priceDataAt: old, mainImageUrl: "https://img.kwcdn.com/new.jpg",
      mainImageCosUrl: "old.jpg", mainImageCosSource: "old-source", imageDataAt: old }).returning()
    await db.insert(temuSkuMaps).values(Array.from({ length: 51 }, (_, i) =>
      ({ storeId: shop.id, skcId: "710", skuId: String(8000+i), supplierPrice: 1050 })))
    let fail = true
    storageMock.saveFromUrl.mockRejectedValueOnce(new Error("图片下载超时"))
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      const b = JSON.parse(init.body)
      const ids: number[] = b.productSkuIds ?? []
      const denied = fail && b.type === "bg.glo.goods.price.list.get" && ids.includes(8050)
      return Response.json({ success: !denied, errorCode: denied ? 230016701 : 1000000,
        errorMsg: denied ? "has no permission" : "", result: { productSkuSupplierPriceList: ids.map(id => ({
          productSkuId: id, productSkcId: 710, supplierPrice: 3000,
        })) } })
    }))
    await syncStore(shop.id)
    const issues = (await productSyncIssues(entId, [product.id])).get(product.id)!
    expect(issues.map(i => i.source)).toEqual(["api-price-list","product-image-mirror"])
    expect(issues.every(i => i.dataAt === old.toISOString())).toBe(true)
    const read = () => db.select().from(temuProducts).where(eq(temuProducts.id, product.id))
    expect((await read())[0].supplierPrice).toBe(1050)
    fail = false
    await syncStore(shop.id)
    expect((await productSyncIssues(entId, [product.id])).size).toBe(0)
    expect((await read())[0].supplierPrice).toBe(3000)
    await db.delete(temuStores).where(eq(temuStores.id, shop.id))
    storageMock.saveFromUrl.mockClear()
  })

  it("广告整店失败、半托跳过、按商品失败和零行恢复分别更新对应提示", { timeout: 100_000 }, async () => {
    const [app] = await db.select().from(temuApps).where(eq(temuApps.enterpriseId, entId))
    const [shop] = await db.insert(temuStores).values({ enterpriseId: entId, appId: app.id, name: "范围验证",
      syncEnabled: false, mallType: "full", accessTokenEncrypted: encrypt("scope-fixture") }).returning()
    const old = new Date("2026-11-11T10:00:00Z")
    await db.insert(temuAdsDailies).values({ storeId: shop.id, date: "2026-11-10", updatedAt: old })
    const products = await db.insert(temuProducts).values(["11","12","13"].map((id,i) => ({
      storeId: shop.id, productSkcId: id, productId: id, skcStatus: i === 2 ? 0 : 1,
    }))).returning()
    let phase: "mall" | "detail" | "goods" | "healthy" = "mall"
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      const b = JSON.parse(init.body)
      const denied = (phase === "mall" && b.type.endsWith("reports.mall.query")) ||
        (phase === "goods" && b.type.endsWith("reports.goods.query") && Number(b.productId) === 11) ||
        (phase === "detail" && b.type.endsWith("ad.detail.query"))
      const result = b.type.endsWith("ad.detail.query") ? { adsDetail: [{ productId: 11 },{ productId: 12 }] }
        : b.type.includes(".reports.") ? { reportInfo: { reportsItemList: [] } } : {}
      return Response.json({ success: !denied, errorCode: denied ? 230016701 : 1000000,
        errorMsg: denied ? "has no permission" : "", result })
    }))
    const issues = () => productSyncIssues(entId, products.map(p => p.id))
    await syncStore(shop.id)
    expect([...(await issues()).values()].every(list => list.length === 1 && list[0].dataAt === old.toISOString())).toBe(true)
    await db.update(temuStores).set({ mallType: "semi" }).where(eq(temuStores.id, shop.id))
    await syncStore(shop.id)
    expect((await issues()).size).toBe(3)
    await db.update(temuStores).set({ mallType: "full" }).where(eq(temuStores.id, shop.id))
    phase = "goods"
    expect((await syncStore(shop.id)).status?.sources["api-ads-reports"].ok).toBe(false)
    const partial = await issues()
    expect([...partial.keys()]).toEqual([products[0].id])
    expect(partial.get(products[0].id)?.[0]).toMatchObject({ source:"ads-goods", hasData:false, dataAt:null })
    phase = "detail"
    await syncStore(shop.id)
    const batch = await issues()
    expect(batch.get(products[0].id)?.map(i=>i.source)).toEqual(["ads-detail","ads-goods"])
    expect(batch.get(products[1].id)?.map(i=>i.source)).toEqual(["ads-detail"])
    expect(batch.has(products[2].id)).toBe(false)
    phase = "healthy"
    await syncStore(shop.id)
    expect((await issues()).size).toBe(0)
    const [daily] = await db.select().from(temuAdsDailies).where(eq(temuAdsDailies.storeId, shop.id))
    expect(daily.updatedAt.toISOString()).toBe(old.toISOString())
    await db.delete(temuStores).where(eq(temuStores.id, shop.id))
  })

  it("upsert 四张表 + 主图转存并落审计与状态", { timeout: 60_000 }, async () => {
    vi.stubGlobal("fetch", mockTemuFetch())
    const outcome = await syncStore(storeId)
    expect(outcome.skipped).toBeUndefined()
    expect(outcome.status?.ok).toBe(true)
    expect(Object.keys(outcome.status?.sources ?? {})).toEqual([
      "api-goods-list",
      "product-image-mirror",
      "api-lifecycle",
      "api-sales-overview",
      "api-soldout",
      "api-price-list",
      "api-ads-reports",
      "api-ship-orders",
    ])

    // goods-list：temu_product 基础字段（类目叶名 / 主图 / 货号）+ SKU 映射
    const [p1] = await db
      .select()
      .from(temuProducts)
      .where(and(eq(temuProducts.storeId, storeId), eq(temuProducts.productSkcId, "9001")))
    expect(p1).toBeTruthy()
    expect(p1?.productName).toBe("测试连衣裙 SKC1")
    expect(p1?.leafCategoryName).toBe("连衣裙")
    expect(p1?.cat1Name).toBe("女装")
    expect(p1?.productSn).toBe("SN-9001")
    expect(p1?.mainImageUrl).toContain("9001")

    // 主图转存源：kwcdn/外链 → 自有存储（temu 类别 + kwcdn 可信提示），两列回写
    expect(p1?.mainImageCosUrl).toBe("https://cos.example.com/temu/9001.jpg")
    expect(p1?.mainImageCosSource).toBe("https://img.example.com/9001.jpg")
    expect(storageMock.saveFromUrl).toHaveBeenCalledTimes(2)
    const [mirroredUrl, mirroredEnt, mirroredCategory, mirroredHints] =
      storageMock.saveFromUrl.mock.calls[0]!
    expect(mirroredUrl).toContain("img.example.com")
    expect(mirroredEnt).toBe(entId)
    expect(mirroredCategory).toBe("temu")
    expect(mirroredHints).toContain("img.kwcdn.com")

    // lifecycle：selectStatus=1 → 选中
    const [p2] = await db
      .select()
      .from(temuProducts)
      .where(and(eq(temuProducts.storeId, storeId), eq(temuProducts.productSkcId, "9002")))
    expect(p2?.hasSkcSelected).toBe(false)
    expect(p1?.hasSkcSelected).toBe(true)

    // salesv2：快照行 + sku_map；仓库库存 = 各 SKU inventoryNumInfo 求和（probe 实测口径）
    const salesRows = await db
      .select()
      .from(temuSalesOverviews)
      .where(eq(temuSalesOverviews.storeId, storeId))
    expect(salesRows.length).toBeGreaterThanOrEqual(1)
    expect(salesRows[0]?.todaySalesVolume).toBe(3)
    expect(salesRows[0]?.last7DaysSalesVolume).toBe(21)
    expect(salesRows[0]?.warehouseAvailableStock).toBe(42)
    // 待发货库存同口径落库（0089；TEMU 净库存 = 仓内 − 待发货）
    expect(salesRows[0]?.waitDeliveryStock).toBe(12)
    const [skuMap] = await db
      .select()
      .from(temuSkuMaps)
      .where(eq(temuSkuMaps.skuId, "50001"))
    expect(skuMap?.skcId).toBe("9001")
    // 申报价仅 price.list.get 为源（salesv2 已不返回 supplierPrice，probe 实测 0/10）：
    // 9001 无 price-list 覆盖 → null（sales 夹具不再回填）；9002 来自 price-list（2590）
    expect(p1?.supplierPrice).toBeNull()
    const [p2After] = await db
      .select()
      .from(temuProducts)
      .where(and(eq(temuProducts.storeId, storeId), eq(temuProducts.productSkcId, "9002")))
    expect(p2After?.supplierPrice).toBe(2590)

    // soldout：metric snapshot
    const [soldout] = await db
      .select()
      .from(temuMetricSnapshots)
      .where(eq(temuMetricSnapshots.storeId, storeId))
    expect(soldout?.source).toBe("api-soldout")
    expect(soldout?.alreadySoldOutNumber).toBe(1)

    // ads-reports：店铺级日表（元口径 12000 分 → 120）+ 商品级日表（分口径）
    const [adDay] = await db
      .select()
      .from(temuAdsDailies)
      .where(eq(temuAdsDailies.storeId, storeId))
    expect(adDay?.adSpend).toBe(120)
    expect(adDay?.gmv).toBe(360)
    expect(adDay?.impressions).toBe(1000)
    const [adProduct] = await db
      .select()
      .from(temuAdsProductDailies)
      .where(eq(temuAdsProductDailies.storeId, storeId))
    expect(adProduct?.productId).toBe("7001")
    expect(adProduct?.adSpend).toBe(12000)
    expect(adProduct?.orderPayAmt).toBe(36000)
    expect(adProduct?.roas).toBe(300)

    // 审计 + 店铺状态
    const logs = await db
      .select()
      .from(temuIngestLogs)
      .where(eq(temuIngestLogs.storeId, storeId))
    expect(logs.map((l) => l.source).sort()).toEqual([
      "api-ads-reports",
      "api-goods-list",
      "api-lifecycle",
      "api-price-list",
      "api-sales-overview",
      "api-ship-orders",
      "api-soldout",
      "product-image-mirror",
    ])
    const [storeAfter] = await db.select().from(temuStores).where(eq(temuStores.id, storeId))
    expect(storeAfter?.lastSyncAt).not.toBeNull()
    expect(storeAfter?.lastSyncStatus?.ok).toBe(true)
    expect(storeAfter?.tokenState).toBe("active")
  })

  it("幂等重跑不产生重复行，内容未变商品仍留在最新批次（已转存图不重转）", { timeout: 30_000 }, async () => {
    vi.stubGlobal("fetch", mockTemuFetch())
    const callsBefore = storageMock.saveFromUrl.mock.calls.length
    await syncStore(storeId)
    // 主图未变（cos_source == main_image_url）→ 转存源零调用
    expect(storageMock.saveFromUrl.mock.calls.length).toBe(callsBefore)
    const salesRows = await db
      .select()
      .from(temuSalesOverviews)
      .where(eq(temuSalesOverviews.storeId, storeId))
    // 每 (店, SKC, 日) 一行：重跑不增长
    expect(salesRows.filter((r) => r.skcId === "9001").length).toBe(1)
    // 回归（今日销量漏统计根因）：内容与上轮完全相同的行也要续期到最新批次，
    // 原 contentHash 去重会把它们从「当日最新批次」里丢掉
    const [latest] = await db
      .select({ capturedAt: temuSalesOverviews.capturedAt })
      .from(temuSalesOverviews)
      .where(eq(temuSalesOverviews.storeId, storeId))
      .orderBy(desc(temuSalesOverviews.capturedAt))
      .limit(1)
    const batchRows = await db
      .select({ skcId: temuSalesOverviews.skcId })
      .from(temuSalesOverviews)
      .where(
        and(
          eq(temuSalesOverviews.storeId, storeId),
          eq(temuSalesOverviews.capturedAt, latest!.capturedAt),
        ),
      )
    expect(batchRows.some((r) => r.skcId === "9001")).toBe(true)
  })
})

describe("token 失效路径", () => {
  it.each([false, true])("运行中重复手动同步合并，旧凭证失效后核对待执行回执（已换凭证 %s）", { timeout: 30_000 }, async (changed) => {
    const [shop] = await db.insert(temuStores).values({
      enterpriseId: entId, name: "同步中追加申请", syncEnabled: false, mallType: "semi",
      accessTokenEncrypted: encrypt("old-token"), tokenState: "active",
    }).returning()
    const id = shop.id
    const first = await syncTemuStoreAction({ id })
    const expired = mockTemuFetch({ tokenExpired: true })
    let appended: Awaited<ReturnType<typeof syncTemuStoreAction>>[] = []
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (changed) await db.update(temuStores).set({ accessTokenEncrypted: encrypt("new-token") }).where(eq(temuStores.id, id))
      appended = await Promise.all([syncTemuStoreAction({ id }), syncTemuStoreAction({ id })])
      return expired(url, init)
    })
    expect((await syncStore(id)).status?.ok).toBe(false)
    expect(first.requestId).toBeTruthy()
    const pendingId = appended[0]?.requestId
    expect(pendingId).toBeTruthy()
    expect(pendingId).not.toBe(first.requestId)
    expect(appended).toEqual(Array(2).fill({ ok: true, queued: true, appended: true, requestId: pendingId }))
    const receipts = async (request: string) => (await refreshTemuStoresAction([request])).receipts
    expect(await receipts(first.requestId!)).toMatchObject([{ storeId: id, status: { ok: false } }])
    const [after] = await db.select().from(temuStores).where(eq(temuStores.id, id))
    expect(after.syncRunningId).toBeNull()
    if (changed) {
      expect(after).toMatchObject({ tokenState: "active", syncPendingId: pendingId })
      expect(await receipts(pendingId!)).toHaveLength(0)
      vi.stubGlobal("fetch", mockTemuFetch({ semiMall: true }))
      expect((await syncStore(id)).status?.ok).toBe(true)
      expect(await receipts(pendingId!)).toMatchObject([{ storeId: id, status: { ok: true } }])
    } else {
      expect(after).toMatchObject({ tokenState: "invalid", syncPendingId: null, syncRequestedAt: null })
      expect(await receipts(pendingId!)).toMatchObject([{ storeId: id, status: {
        ok: false, sources: { fatal: { error: expect.stringContaining("未执行") } },
      } }])
    }
  })

  it("7000007 → 标记店铺 invalid 并中止余下源", async () => {
    // 单独店铺，避免污染上面的 active 店
    const [store2] = await db
      .insert(temuStores)
      .values({
        enterpriseId: entId,
        name: "sync 失效店铺",
        accessTokenEncrypted: encrypt("expired-token"),
        tokenState: "active",
      })
      .returning()
    vi.stubGlobal("fetch", mockTemuFetch({ tokenExpired: true }))
    const outcome = await syncStore(store2!.id)
    expect(outcome.status?.ok).toBe(false)
    expect(outcome.status?.sources["api-goods-list"]?.ok).toBe(false)
    // 余下源被中止，不再出现
    expect(outcome.status?.sources["api-sales-overview"]).toBeUndefined()
    const [after] = await db.select().from(temuStores).where(eq(temuStores.id, store2!.id))
    expect(after?.tokenState).toBe("invalid")
  })
})

describe("半托店铺跳过全托销售/广告源", () => {
  it("mallType=semi 时 sales-overview 与 ads-reports 标记 skipped 且整体 ok", async () => {
    const [store3] = await db
      .insert(temuStores)
      .values({
        enterpriseId: entId,
        name: "sync 半托店铺",
        accessTokenEncrypted: encrypt("semi-store-token"),
        tokenState: "active",
        mallType: "semi",
      })
      .returning()
    vi.stubGlobal("fetch", mockTemuFetch())
    const outcome = await syncStore(store3!.id)
    expect(outcome.status?.ok).toBe(true)
    expect(outcome.status?.sources["api-sales-overview"]).toMatchObject({
      ok: true,
      skipped: true,
    })
    expect(outcome.status?.sources["api-ads-reports"]).toMatchObject({
      ok: true,
      skipped: true,
    })
    // 其余源正常执行（半托发品数据同样走货品API组）
    expect(outcome.status?.sources["api-goods-list"]?.ok).toBe(true)
    expect(outcome.status?.sources["api-soldout"]?.ok).toBe(true)
    // 销售表无半托店铺数据
    const salesRows = await db
      .select()
      .from(temuSalesOverviews)
      .where(eq(temuSalesOverviews.storeId, store3!.id))
    expect(salesRows.length).toBe(0)
    const adRows = await db
      .select()
      .from(temuAdsDailies)
      .where(eq(temuAdsDailies.storeId, store3!.id))
    expect(adRows.length).toBe(0)
  })
})

describe("verifyStoreToken", () => {
  it("半托店铺回写 mallType=semi 并置 active", async () => {
    vi.stubGlobal("fetch", mockTemuFetch({ semiMall: true }))
    const r = await verifyStoreToken(storeId)
    expect(r.ok).toBe(true)
    expect(r.mallType).toBe("semi")
    const [store] = await db.select().from(temuStores).where(eq(temuStores.id, storeId))
    expect(store?.mallType).toBe("semi")
    expect(store?.tokenState).toBe("active")
  })
})

describe("ads 报表真实行形态落库（2026-11-18 jsonb 铁证）", () => {
  /**
   * 真实店铺天级行：无前缀（推广维）指标官方恒 null，值落在前缀字段——
   * 净推广维 net*（订单/件数/每笔成交花费）与全域维 total*（曝光/点击无 net*）；
   * 唯 adSpend 以单层 {val} 返回。adMetric 候选链（指定维→total→单层→平铺→
   * net* 前缀→total* 前缀）须全部取到，否则六指标恒空（线上事故形态）。
   */
  const ADS_GOODS_REAL = {
    reportInfo: {
      reportsItemList: [
        {
          ts: Date.now(),
          // 逐商品查询官方不回填 productId（同步内部注入查询 pid）
          productId: null,
          adSpend: { val: 5856 },
          imprCnt: null,
          clkCnt: null,
          orderPayAmt: null,
          orderPayCnt: null,
          goodsNum: null,
          transactionCost: null,
          roas: null,
          cartCnt: null,
          netAdSpend: { val: 5856 },
          netOrderPayAmt: { val: 87580 },
          netOrderPayCnt: { val: 43 },
          netGoodsNum: { val: 58 },
          netTransactionCost: { val: 137 },
          netRoas: { val: 14955 },
          totalImprCnt: { val: 14812 },
          totalClkCnt: { val: 665 },
        },
        // 花费 0 行：netRoas 官方除零哨兵 5e15（不落库）+ 全域曝光仍可取
        {
          ts: Date.now() - 86400_000,
          productId: null,
          adSpend: { val: 0 },
          imprCnt: null,
          clkCnt: null,
          orderPayAmt: null,
          orderPayCnt: null,
          goodsNum: null,
          transactionCost: null,
          roas: null,
          netRoas: { val: 5e15 },
          netOrderPayAmt: { val: 12000 },
          totalImprCnt: { val: 123 },
        },
      ],
    },
  }
  const ADS_MALL_REAL = {
    reportInfo: {
      reportsItemList: [
        {
          ts: Date.now(),
          adSpend: { val: 5856 },
          imprCnt: null,
          clkCnt: null,
          orderPayAmt: null,
          orderPayCnt: null,
          netOrderPayAmt: { val: 87580 },
          netOrderPayCnt: { val: 43 },
          totalImprCnt: { val: 14812 },
          totalClkCnt: { val: 665 },
        },
      ],
    },
  }

  it("无前缀 null + net*/total* 前缀有值 → 十列全部解析落库；哨兵不落库", { timeout: 60_000 }, async () => {
    const [realStore] = await db
      .insert(temuStores)
      .values({
        enterpriseId: entId,
        name: "sync 真实行形态店铺",
        accessTokenEncrypted: encrypt("real-shape-token"),
        tokenState: "active",
      })
      .returning()
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { type: string }
      const result =
        body.type === "bg.glo.goods.list.get"
          ? GOODS_LIST_PAGE
          : body.type === "bg.glo.product.search"
            ? LIFECYCLE_PAGE
            : body.type === "bg.goods.salesv2.get"
              ? SALES_PAGE
              : body.type === "bg.glo.searchrec.ad.reports.mall.query"
                ? ADS_MALL_REAL
                : body.type === "bg.glo.searchrec.ad.reports.goods.query"
                  ? ADS_GOODS_REAL
                  : body.type === "bg.glo.searchrec.ad.detail.query"
                    ? { adsDetail: [{ productId: 7001, adShowStatus: 8 }] }
                    : {}
      return {
        ok: true,
        status: 200,
        json: async () => ({ result, success: true, errorCode: 1000000, errorMsg: "" }),
      } as unknown as Response
    })
    vi.stubGlobal("fetch", fetchMock)
    const outcome = await syncStore(realStore!.id)
    expect(outcome.status?.sources["api-ads-reports"]?.ok).toBe(true)

    const prodRows = await db
      .select()
      .from(temuAdsProductDailies)
      .where(eq(temuAdsProductDailies.storeId, realStore!.id))
    // 有花费行：十列全部解析
    const row = prodRows.find((r) => r.adSpend === 5856)
    expect(row?.orderPayAmt).toBe(87580) // net* 前缀
    expect(row?.orderPayCnt).toBe(43)
    expect(row?.goodsNum).toBe(58)
    expect(row?.transactionCost).toBe(137)
    expect(row?.roas).toBe(14955)
    expect(row?.imprCnt).toBe(14812) // total* 前缀（无 net*）
    expect(row?.clkCnt).toBe(665)
    // 花费 0 行：netRoas 5e15 哨兵不落库，全域曝光仍解析
    const zero = prodRows.find((r) => r.adSpend === 0)
    expect(zero?.roas).toBeNull()
    expect(zero?.orderPayAmt).toBe(12000)
    expect(zero?.imprCnt).toBe(123)

    const [mall] = await db
      .select()
      .from(temuAdsDailies)
      .where(eq(temuAdsDailies.storeId, realStore!.id))
    expect(mall?.adSpend).toBeCloseTo(58.56) // 元口径
    expect(mall?.gmv).toBeCloseTo(875.8)
    expect(mall?.orders).toBe(43)
    expect(mall?.impressions).toBe(14812)
    expect(mall?.clicks).toBe(665)

    // detail.query 在投清单批（2026-11-19 净化）：productIdList 恒纯数字
    // （官方 LIST<INTEGER>，非数字整批 230012000）
    const detailCalls = fetchMock.mock.calls.filter((c) => {
      const body = JSON.parse(String(c[1]?.body)) as { type: string }
      return body.type === "bg.glo.searchrec.ad.detail.query"
    })
    expect(detailCalls.length).toBeGreaterThan(0)
    for (const c of detailCalls) {
      const body = JSON.parse(String(c[1]?.body)) as { productIdList: unknown[] }
      expect(body.productIdList.every((v) => typeof v === "number")).toBe(true)
    }
  })
})

describe("手动同步排队（sync_requested_at 认领，2026-11-20）", () => {
  it("syncStorePreflight：不存在/停用/演示/无 token 各自 skip 原因", () => {
    expect(syncStorePreflight(undefined)).toEqual({ ok: false, reason: "店铺不存在" })
    expect(
      syncStorePreflight({ enabled: false, isDemo: false, accessTokenEncrypted: "x" }),
    ).toEqual({ ok: false, reason: "店铺已停用" })
    expect(
      syncStorePreflight({ enabled: true, isDemo: true, accessTokenEncrypted: "x" }),
    ).toEqual({ ok: false, reason: "演示店铺为内置虚拟数据，不参与同步" })
    expect(
      syncStorePreflight({ enabled: true, isDemo: false, accessTokenEncrypted: null }),
    ).toEqual({ ok: false, reason: "未录入 access_token" })
    expect(
      syncStorePreflight({ enabled: true, isDemo: false, accessTokenEncrypted: "x" }),
    ).toEqual({ ok: true })
  })

  it("flag 置位 → syncDueStores 认领执行并在结束时清空（syncEnabled=false 仍可手动触发）", { timeout: 60_000 }, async () => {
    vi.stubGlobal("fetch", mockTemuFetch())
    // 本文件前面的用例刚全源同步过（lastSyncAt 新），常规轮不 due；
    // 关掉定时同步再置手动排队标记——手动语义不受 syncEnabled 限制
    await db
      .update(temuStores)
      .set({ syncEnabled: false, syncRequestedAt: new Date() })
      .where(eq(temuStores.id, storeId))
    const outcomes = await syncDueStores(15 * 60 * 1000, { enterpriseId: entId })
    const mine = outcomes.filter((o) => o.storeId === storeId)
    expect(mine).toHaveLength(1)
    expect(mine[0]?.skipped).toBeUndefined()
    expect(mine[0]?.status?.ok).toBe(true)
    // 认领（进循环即清）+ syncStore 收尾兜底清，最终 flag 为空
    const [after] = await db
      .select({ flag: temuStores.syncRequestedAt })
      .from(temuStores)
      .where(eq(temuStores.id, storeId))
    expect(after?.flag).toBeNull()
    // 还原定时同步开关，不影响后续用例
    await db.update(temuStores).set({ syncEnabled: true }).where(eq(temuStores.id, storeId))
  })

  it("无 flag 且未到间隔 → 不触发（并发认领由 UPDATE ... WHERE flag IS NOT NULL 原子保证）", { timeout: 30_000 }, async () => {
    const outcomes = await syncDueStores(15 * 60 * 1000, { enterpriseId: entId })
    expect(outcomes.filter((o) => o.storeId === storeId)).toHaveLength(0)
  })
})
