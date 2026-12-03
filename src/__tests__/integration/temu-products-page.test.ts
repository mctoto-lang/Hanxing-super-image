import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises, inventoryProducts, inventoryStocks, inventoryWarehouses, permissionGroups, users } from "@/db/schema"
import { MODULE_NAMES } from "@/db/schema/_shared"
import { temuStores, temuSalesOverviews, temuProducts, temuSkuMaps } from "@/db/schema/temu"
import {
  getTemuProductSalesInfoAction,
  getTemuProductsAction,
  getTemuProductsPageAction,
} from "@/server/actions/temu"
import { getShipInventoryRefAction } from "@/server/actions/temu-ship"
import { getInventoryOverviewAction } from "@/server/actions/inventory"
import { temuDayStr } from "@/server/services/temu-time"
import { normalizeSn } from "@/server/services/inventory-core"

/**
 * 商品信息页数据链路回归：getTemuProductsPageAction / getTemuProductSalesInfoAction
 * （覆盖 salesInfo 子查询 raw SQL 别名坑——hotFlag 未 .as() 曾在页面渲染时抛
 * "raw SQL field doesn't have an alias"；本测试走真实 DB 查询路径防回归）。
 */

// action 走 requireEnterpriseContext → auth()；vitest 无法加载 next-auth，mock 成可控 session
const mockSession = vi.hoisted(() => ({ userId: null as string | null }))
vi.mock("@/lib/auth/config", () => ({
  auth: async () =>
    mockSession.userId ? { user: { id: mockSession.userId } } : null,
}))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))
// 缓存透传：绕过 TTL 直接执行 loader，测的就是真实查询
vi.mock("@/server/services/temu-cache", () => ({
  temuCached: (_key: string, load: () => Promise<unknown>) => load(),
  invalidateTemuCache: () => {},
}))

let entId: string
let entBId: string
let storeId: string
const SKC_A = "990001"
const SKC_B = "990002"

beforeAll(async () => {
  const [ent] = await db
    .insert(enterprises)
    .values({
      name: "temu 商品页测试企业",
      slug: `pg-${randomUUID().slice(0, 8)}`,
      creditsBalance: 0,
      enabledModules: [...MODULE_NAMES],
    })
    .returning()
  entId = ent!.id

  // 隔离对照企业：其库存档案款名不应被 A 企业款名搜索命中
  const [entB] = await db
    .insert(enterprises)
    .values({
      name: "temu 商品页隔离企业",
      slug: `pgb-${randomUUID().slice(0, 8)}`,
      creditsBalance: 0,
    })
    .returning()
  entBId = entB!.id

  const [user] = await db
    .insert((await import("@/db/schema")).users)
    .values({
      enterpriseId: entId,
      username: `pg-${randomUUID().slice(0, 8)}`,
      email: `pg-${randomUUID().slice(0, 8)}@test.local`,
      name: "pg 测试用户",
      passwordHash: "x",
    })
    .returning()
  mockSession.userId = user!.id

  const [store] = await db
    .insert(temuStores)
    .values({
      enterpriseId: entId,
      name: "pg 测试店铺",
      accessTokenEncrypted: null,
      tokenState: "none",
    })
    .returning()
  storeId = store!.id

  const capturedAt = new Date()
  const capturedDay = temuDayStr(capturedAt)
  const hash = (s: string) => s.padEnd(40, "0")
  await db.insert(temuSalesOverviews).values([
    {
      storeId,
      skcId: SKC_A,
      capturedAt,
      capturedDay,
      productName: "热销测试商品",
      category: "算命玩具",
      todaySalesVolume: 5,
      last7DaysSalesVolume: 35,
      last30DaysSalesVolume: 120,
      warehouseAvailableStock: 42,
      availableSaleDays: 8.5,
      overview: {
        hotTag: true,
        isFirst: true,
        onSalesDurationOffline: 45,
        pictureAuditStatus: 2,
      },
      priceDetail: [
        {
          productSkuId: 80001,
          skuExtCode: "SKU-80001",
          className: "M",
          todaySaleVolume: 5,
          lastSevenDaysSaleVolume: 35,
          lastThirtyDaysSaleVolume: 120,
          totalSaleVolume: 900,
          supplierPrice: 1990,
          warehouseGroupName: "广东仓组1",
          purchaseConfig: "4 + 3",
          lackQuantity: 0,
          inCartNumber7d: 12,
          inCardNumber: 5,
          safeInventoryDays: 7,
          canPurchase: true,
          priceReviewStatus: 2,
          isVerifyPrice: false,
          // 细分库存实测随 SKU 行返回（SKC 级 overview 不带）
          inventoryNumInfo: {
            waitOnShelfNum: 3,
            warehouseInventoryNum: 46,
            expectedOccupiedInventoryNum: 5,
            waitApproveInventoryNum: 0,
            waitInStock: 10,
            waitReceiveNum: 2,
            waitDeliveryInventoryNum: 7,
            waitQcNum: 1,
            unavailableWarehouseInventoryNum: 0,
          },
        },
        {
          // salesv2 不再返回 SKU 价格（supplierPrice null）→ 由 sku_map 合并
          productSkuId: 80002,
          skuExtCode: "SKU-80002",
          className: "L",
          todaySaleVolume: 0,
          supplierPrice: null,
        },
      ],
      contentHash: hash("a"),
    },
    {
      storeId,
      skcId: SKC_B,
      capturedAt,
      capturedDay,
      productName: "非热销测试商品",
      todaySalesVolume: 0,
      warehouseAvailableStock: 3,
      overview: { hotTag: false },
      priceDetail: [],
      contentHash: hash("b"),
    },
  ])

  // SKU 级价格（price.list.get 回填 sku_map）
  await db.insert(temuSkuMaps).values([
    { storeId, skuId: "80001", skcId: SKC_A, supplierPrice: 1990 },
    { storeId, skuId: "80002", skcId: SKC_A, supplierPrice: 2590 },
  ])

  // 排序用商品行：货号 B2/B10/空 + 上架时间错开；销售行给 today 排序口径；
  // 款名搜索用：B49（档案 B049 归一化变体）/ B77（原串相等）/ B55（他企业档案款名）
  await db.insert(temuProducts).values([
    { storeId, productSkcId: "990101", productId: "7101", productSn: "B10", skcCreatedAt: 1000 },
    { storeId, productSkcId: "990102", productId: "7102", productSn: "B2", skcCreatedAt: 3000 },
    { storeId, productSkcId: "990103", productId: "7103", productSn: null, skcCreatedAt: 2000 },
    { storeId, productSkcId: "990201", productId: "7201", productSn: "B49", skcCreatedAt: 4000 },
    { storeId, productSkcId: "990202", productId: "7202", productSn: "B77", skcCreatedAt: 5000 },
    { storeId, productSkcId: "990203", productId: "7203", productSn: "B55", skcCreatedAt: 6000 },
  ])
  await db.insert(temuSalesOverviews).values([
    { storeId, skcId: "990101", capturedAt, capturedDay, todaySalesVolume: 5, priceDetail: [], contentHash: hash("s1") },
    { storeId, skcId: "990102", capturedAt, capturedDay, todaySalesVolume: 9, priceDetail: [], contentHash: hash("s2") },
  ])

  // 库存档案（款名搜索/货号悬停联动数据源）：B049 ↔ TEMU B49 为归一化变体
  await db.insert(inventoryProducts).values([
    { enterpriseId: entId, productCode: "B049", name: "星河连帽卫衣" },
    { enterpriseId: entId, productCode: "B77", name: "基础款圆领T恤" },
    { enterpriseId: entBId, productCode: "B55", name: "别家独占款名" },
  ])
})

afterAll(async () => {
  // users.enterpriseId 为 set null 不级联，先清成员再删企业（库存档案随企业级联）
  await db.delete(users).where(eq(users.enterpriseId, entId))
  await db.delete(enterprises).where(eq(enterprises.id, entId))
  await db.delete(enterprises).where(eq(enterprises.id, entBId))
})

describe("商品信息页 salesInfo 链路", () => {
  it("getTemuProductSalesInfoAction：hotTag、SKU 明细与展开面板字段提取正确", async () => {
    const info = await getTemuProductSalesInfoAction(storeId, [SKC_A, SKC_B])
    expect(info.latest[SKC_A]?.hotTag).toBe(true)
    expect(info.latest[SKC_A]?.skus.length).toBe(2)
    expect(info.latest[SKC_A]?.skus[0]?.className).toBe("M")
    expect(info.latest[SKC_A]?.skus[0]?.supplierPrice).toBe(1990)
    // 叶子类目透传（salesv2 category 口径，goods-list leafCat 不返回）
    expect(info.latest[SKC_A]?.leafCategory).toBe("算命玩具")
    expect(info.latest[SKC_B]?.hotTag).toBe(false)
    expect(info.latest[SKC_B]?.skus.length).toBe(0)

    const a = info.latest[SKC_A]?.extra
    expect(a?.isFirst).toBe(true)
    expect(a?.last7DaysSalesVolume).toBe(35)
    expect(a?.last30DaysSalesVolume).toBe(120)
    expect(a?.onSalesDurationDays).toBe(45)
    expect(a?.inCartNumber7d).toBe(12)
    expect(a?.inCardNumber).toBe(5)
    expect(a?.stockDays).toBe(7) // stockDays 缺失时回退 safeInventoryDays
    expect(a?.canPurchase).toBe(true)
    expect(a?.pictureAuditStatus).toBe(2)
    expect(a?.illegalReason).toBeNull()
    expect(a?.inventoryInfo?.waitQcNum).toBe(1)
    expect(a?.inventoryInfo?.waitInStock).toBe(10)
    // 九项恒定齐全（官方 inventoryNumInfo 全量口径）：主值仓内库存 + 预计占用也聚合
    expect(a?.inventoryInfo).toMatchObject({
      waitOnShelfNum: 3,
      warehouseInventoryNum: 46,
      expectedOccupiedInventoryNum: 5,
      waitApproveInventoryNum: 0,
      waitInStock: 10,
      waitReceiveNum: 2,
      waitDeliveryInventoryNum: 7,
      waitQcNum: 1,
      unavailableWarehouseInventoryNum: 0,
    })
    expect(a?.priceReview).toEqual({ verified: false, reviewStatus: 2 })

    // SKU 级价格合并：salesv2 行内 null 的价格由 sku_map（price.list.get）补齐
    const sku2 = info.latest[SKC_A]?.skus.find((s) => String(s.productSkuId) === "80002")
    expect(sku2?.supplierPrice).toBe(2590)
    const sku1 = info.latest[SKC_A]?.skus.find((s) => String(s.productSkuId) === "80001")
    expect(sku1?.supplierPrice).toBe(1990)
    // 仓组/备货配置透传（其他信息组聚合源）
    expect(sku1?.warehouseGroupName).toBe("广东仓组1")
    expect(sku1?.purchaseConfig).toBe("4 + 3")

    // 无 SKU 明细的商品：extra 走默认值（0/false/null），不抛错
    const b = info.latest[SKC_B]?.extra
    expect(b?.isFirst).toBe(false)
    expect(b?.last7DaysSalesVolume).toBe(0)
    expect(b?.canPurchase).toBe(false)
    expect(b?.inventoryInfo).toBeNull()
  })

  it("getTemuProductsPageAction：整链路（行 + salesInfo 子查询）不抛别名错误", async () => {
    const r = await getTemuProductsPageAction(storeId, undefined, "on", 1)
    // fixture 未写 temu_product 行（sale=on 空集），但不抛错即验证了子查询链路；
    // salesInfo 独立于 sale 过滤按 skcIds 查询——这里直接补验（空 ids 走短路）
    expect(Array.isArray(r.rows)).toBe(true)
    const info2 = await getTemuProductsPageAction(storeId, undefined, undefined, 1)
    expect(Array.isArray(info2.rows)).toBe(true)
    void temuDayStr
  })

  it("商品排序：货号空值最上 + B 后数字自然序", async () => {
    const r = await getTemuProductsAction(storeId, undefined, 1, undefined, "sn")
    // 空货号最上，B2 在 B10 前（数字自然序，非字典序）；款名搜索夹具行一并覆盖
    expect(r.rows.map((x) => x.productSn)).toEqual([null, "B2", "B10", "B49", "B55", "B77"])
  })

  it("商品排序：今日销量高→低（无销售数据沉底）", async () => {
    const r = await getTemuProductsAction(storeId, undefined, 1, undefined, "today")
    expect(r.rows).toHaveLength(6)
    expect(r.rows.slice(0, 2).map((x) => x.productSkcId)).toEqual(["990102", "990101"])
    // 无销售数据行沉底（稳定序不作内部排序断言）
    expect(new Set(r.rows.slice(2).map((x) => x.productSkcId))).toEqual(
      new Set(["990103", "990201", "990202", "990203"]),
    )
  })

  it("商品排序：默认创建时间新→旧", async () => {
    const r = await getTemuProductsAction(storeId, undefined, 1, undefined)
    expect(r.rows.map((x) => x.productSkcId)).toEqual([
      "990203", "990202", "990201", "990102", "990103", "990101",
    ])
  })
})

describe("款名搜索（qf=style，库存档案归一化关联）", () => {
  it("命中归一化变体：款名「星河」→ TEMU 货号 B49（档案 B049）", async () => {
    const r = await getTemuProductsAction(storeId, "星河", 1, undefined, undefined, "style")
    expect(r.rows.map((x) => x.productSn)).toEqual(["B49"])
  })

  it("原串相等命中；无命中返回空", async () => {
    const r = await getTemuProductsAction(storeId, "基础款", 1, undefined, undefined, "style")
    expect(r.rows.map((x) => x.productSn)).toEqual(["B77"])
    const none = await getTemuProductsAction(
      storeId,
      "不存在的款名",
      1,
      undefined,
      undefined,
      "style",
    )
    expect(none.rows).toHaveLength(0)
  })

  it("企业隔离：他企业档案款名不命中本企业商品", async () => {
    const r = await getTemuProductsAction(storeId, "别家独占", 1, undefined, undefined, "style")
    expect(r.rows).toHaveLength(0)
  })

  it("货号悬停联动：getShipInventoryRefAction 透出档案款名（B49 ↔ B049 归一化）", async () => {
    const res = await getShipInventoryRefAction({ codes: ["B49", "B77", "B10"] })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.rows["B49"]?.name).toBe("星河连帽卫衣")
    expect(res.rows["B77"]?.name).toBe("基础款圆领T恤")
    expect(res.rows["B10"]?.name).toBeNull()
  })

  it("SQL 归一化 regexp 与 normalizeSn 逐样本一致（款名搜索双侧匹配的口径基础）", async () => {
    const samples = [
      "B049", "B49", "B007", "B0", "B9001",
      "0123x45", "B123045", "A0B123", "100", "B000",
    ]
    // 样本为固定字母数字串，内联数组字面量（drizzle 会把 JS 数组展开成多参数）
    const arrLiteral = `ARRAY[${samples.map((s) => `'${s}'`).join(",")}]::text[]`
    const rows = await db.execute<{ input: string; norm: string }>(sql`
      select unnest(${sql.raw(arrLiteral)}) as input,
             regexp_replace(unnest(${sql.raw(arrLiteral)}), '^([^0-9]*)0+([0-9])', '\\1\\2') as norm
    `)
    expect(rows).toHaveLength(samples.length)
    for (const r of rows) {
      expect(r.norm).toBe(normalizeSn(r.input))
    }
  })
})


describe("商品信息页仓库库存", () => {
  it("按页显示企业库存总量，优先精确货号，并隔离演示店和库存权限", async () => {
    const [shop, demo] = await db.insert(temuStores).values([
      { enterpriseId: entId, name: "库存测试第二店", tokenState: "none" },
      { enterpriseId: entId, name: "库存测试演示店", tokenState: "none", isDemo: true },
    ]).returning()
    const [main, historical] = await db.insert(inventoryWarehouses).values([
      { enterpriseId: entId, code: "main", name: "主仓" },
      { enterpriseId: entId, code: "history", name: "历史仓" },
    ]).returning()
    const [exact, padded] = await db.insert(inventoryProducts).values([
      { enterpriseId: entId, productCode: "Z43", name: "精确货号" },
      { enterpriseId: entId, productCode: "Z043", name: "补零货号" },
    ]).returning()
    await db.insert(inventoryStocks).values([
      { enterpriseId: entId, productId: exact!.id, warehouseId: main!.id, qty: 8 },
      { enterpriseId: entId, productId: padded!.id, warehouseId: main!.id, qty: 30 },
      { enterpriseId: entId, productId: padded!.id, warehouseId: historical!.id, qty: 43 },
    ])
    await db.insert(temuProducts).values([
      { storeId, productSkcId: "999901", productSn: "Z43", productName: "warehouse-fixture", skcCreatedAt: 9000 },
      { storeId: shop!.id, productSkcId: "999902", productSn: "Z00043", productName: "warehouse-fixture", skcCreatedAt: 8999 },
      { storeId: shop!.id, productSkcId: "999903", productSn: "Z43", productName: "warehouse-fixture", skcCreatedAt: 8998 },
      { storeId, productSkcId: "999904", productSn: "B77", productName: "warehouse-fixture", skcCreatedAt: 8997 },
      { storeId, productSkcId: "999905", productSn: "B55", productName: "warehouse-fixture", skcCreatedAt: 8996 },
      { storeId, productSkcId: "999906", productSn: null, productName: "warehouse-fixture", skcCreatedAt: 8995 },
      { storeId: demo!.id, productSkcId: "999907", productSn: "Z43", productName: "warehouse-fixture", skcCreatedAt: 8994 },
      ...Array.from({ length: 15 }, (_, i) => ({
        storeId,
        productSkcId: String(999920 + i),
        productSn: "Z43",
        productName: "warehouse-fixture",
        skcCreatedAt: 8900 - i,
      })),
    ])
    const load = (page: number) => getTemuProductsPageAction(undefined, "warehouse-fixture", undefined, page, undefined, "name")
    const overview = await getInventoryOverviewAction({})
    if (!overview.ok) throw new Error(overview.error)
    const totalByCode = new Map(overview.rows.map((row) => [row.productCode, row.totalQty]))
    expect(totalByCode.get("Z043")).toBe(73)

    const [first, next] = await Promise.all([load(1), load(2)])
    expect(first.rows).toHaveLength(20)
    expect(next.rows).toHaveLength(2)
    const qty = Object.fromEntries(first.rows.map((row) => [row.productSkcId, row.warehouseStockQty]))
    expect(qty).toMatchObject({
      "999901": totalByCode.get("Z43"),
      "999902": totalByCode.get("Z043"),
      "999903": totalByCode.get("Z43"),
      "999904": 0,
      "999905": null,
      "999906": null,
      "999907": null,
    })
    expect(next.rows.every((row) => row.warehouseStockQty === 8)).toBe(true)

    await db.update(inventoryStocks).set({ qty: 11 }).where(eq(inventoryStocks.productId, exact!.id))
    expect((await load(1)).rows.find((row) => row.productSkcId === "999901")?.warehouseStockQty).toBe(11)

    const original = mockSession.userId
    try {
      for (const allowedPages of [["temu", "temu_products"], ["temu"], ["temu_products"], ["inventory"]] as const) {
        const [group] = await db.insert(permissionGroups).values({
          enterpriseId: entId, name: randomUUID(), allowedPages: [...allowedPages],
        }).returning()
        const [user] = await db.insert(users).values({
          enterpriseId: entId, groupId: group!.id, username: "stock-" + randomUUID().slice(0, 12), passwordHash: "fixture",
        }).returning()
        mockSession.userId = user!.id
        if (allowedPages[1] !== "temu_products") {
          await expect(load(1)).rejects.toThrow("页面权限")
          continue
        }
        const page = await load(1)
        expect(page.rows).toHaveLength(20)
        expect(page.rows.every((row) => !Object.hasOwn(row, "warehouseStockQty"))).toBe(true)
      }
    } finally {
      mockSession.userId = original
    }
  })
})
