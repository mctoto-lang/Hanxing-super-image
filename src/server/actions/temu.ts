"use server"

import { and, asc, count, desc, eq, gte, inArray, or, sql, type SQL } from "drizzle-orm"
import type { PgColumn } from "drizzle-orm/pg-core"
import { z } from "zod"
import { revalidatePath } from "next/cache"
import { db } from "@/db/client"
import {
  temuApps,
  temuStores,
  temuSyncReceipts,
  temuMetricSnapshots,
  temuSalesOverviews,
  temuProducts,
  temuProductFlows,
  temuProductAds,
  temuAdsDailies,
  temuAdsProductDailies,
  temuSkuSalesDailies,
  temuSkuMaps,
  temuActivities,
  temuIngestLogs,
  temuSyncSourceStates,
  temuShipOrders,
  temuShipPackages,
  temuPriorityLinks,
  temuStopReplenishLinks,
  temuSettings,
  inventoryProducts,
  inventoryStocks,
  type TemuSyncStatus,
} from "@/db/schema"
import {
  requireEnterpriseContext,
  requireEnterpriseAdmin,
  getCurrentEnterpriseScope,
} from "@/lib/auth/session"
import { encrypt } from "@/lib/crypto"
import { MAX_STORES_PER_APP } from "@/lib/temu-api/app-config"
import {
  createTemuStoreSchema,
  updateTemuStoreSchema,
  toggleTemuStoreSchema,
  toggleTemuStoreSyncSchema,
  deleteTemuStoreSchema,
  temuProductFiltersSchema,
  type TemuListQuery,
} from "@/server/schemas/temu"
import { temuCached, invalidateTemuCache } from "@/server/services/temu-cache"
import { ensureDemoStores } from "@/server/services/temu-demo"
import { normalizeSn } from "@/server/services/inventory-core"
import {
  getTemuCallContext,
  probeStoreTokenIdentity,
  syncStorePreflight,
} from "@/server/services/temu-sync"
import { temuReportScope, requireTemuContext, temuAccessError } from "@/server/services/temu-access"
import { authorizedOverviewScope } from "@/server/services/temu-query-scope"
import { productSyncIssues, type ProductSyncIssue } from "@/server/services/temu-sync-issues"
import { TEMU_TZ, previousPeriodRanges, temuDayStr, temuStartOfToday, temuYesterdayStr } from "@/server/services/temu-time"

/**
 * TEMU 页查询和业务操作使用对应标签权限，店铺管理另需企业管理员角色。
 */

async function requireStoreAdmin() {
  const ctx = await requireEnterpriseAdmin()
  const denied = temuAccessError(ctx)
  if (denied) throw new Error(denied)
  return ctx
}

// ---------- 查询 ----------

export interface TemuStoreBrief {
  id: string
  isShippingMain: boolean
  name: string
  mallId: string | null
  mallName: string | null
  enabled: boolean
  /** none=未录入 active=有效 invalid=已失效待重录 */
  tokenState: string
  /** full=全托 semi=半托（token 验证回写） */
  mallType: string | null
  tokenExpiresAt: Date | null
  syncEnabled: boolean
  lastSyncAt: Date | null
  lastSyncStatus: TemuSyncStatus | null
  /** 所属应用（多主体模型；null=演示店铺或未归属） */
  appId: string | null
  appName: string | null
  /** 演示店铺（系统创建走官方沙箱，页面显示「演示」徽章） */
  isDemo: boolean
}

const storeOptionFields = {
  id: temuStores.id,
  isShippingMain: temuStores.isShippingMain,
  name: temuStores.name,
  mallName: temuStores.mallName,
  enabled: temuStores.enabled,
  tokenState: temuStores.tokenState,
  mallType: temuStores.mallType,
  appId: temuStores.appId,
  isDemo: temuStores.isDemo,
}

const overviewStoreFields = {
  ...storeOptionFields,
  lastSyncAt: temuStores.lastSyncAt,
  lastSyncStatus: temuStores.lastSyncStatus,
}

/** 店铺管理还需应用归属、令牌到期时间与同步设置。 */
function listStores(enterpriseId: string): Promise<TemuStoreBrief[]> {
  return db
    .select({
      ...overviewStoreFields,
      mallId: temuStores.mallId,
      tokenExpiresAt: temuStores.tokenExpiresAt,
      syncEnabled: temuStores.syncEnabled,
      appName: temuApps.name,
    })
    .from(temuStores)
    .leftJoin(temuApps, eq(temuApps.id, temuStores.appId))
    .where(eq(temuStores.enterpriseId, enterpriseId))
    .orderBy(asc(temuStores.sortOrder), asc(temuStores.createdAt))
}

/** 店铺管理明细。 */
export async function getTemuStoresAction(): Promise<TemuStoreBrief[]> {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  return listStores(enterpriseId)
}

/** 普通标签共用店铺筛选字段，管理页还需各店的同步配置。 */
export async function getTemuWorkspaceStoresAction(manageStores = false) {
  const ctx = manageStores ? await requireStoreAdmin() : await requireTemuContext()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const demoMode = await ensureDemoStores(enterpriseId)
  const managementStores = manageStores ? await listStores(enterpriseId) : null
  const stores = managementStores ?? await db.select(storeOptionFields).from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.enabled, true)))
    .orderBy(asc(temuStores.sortOrder), asc(temuStores.createdAt))
  return { stores, managementStores, demoMode }
}

/** 店铺拖拽排序入参：ids 全量 uuid 校验（非 uuid 值拼进 VALUES 会打爆
 *  Postgres 22P02，先收口为友好错误） */
const reorderTemuStoresSchema = z.object({
  ids: z.array(z.string().uuid()).max(100),
})

/** 店铺拖拽排序（管理页行拖动，ids 为新顺序；企业隔离逐店校验） */
export async function reorderTemuStoresAction(input: { ids: string[] }) {
  const parsed = reorderTemuStoresSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "参数错误" }
  }
  const ids = parsed.data.ids
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  if (ids.length > 0) {
    // 单条 UPDATE ... FROM (VALUES) 批量写入全部新序（替代逐店 N 次往返）；
    // WHERE enterprise_id 保持企业隔离——他店 id 不命中即静默跳过（与原逐条行为一致）
    const values = sql.join(
      ids.map((id, i) => sql`(${id}::uuid, ${i}::int)`),
      sql`, `,
    )
    await db.execute(sql`
      UPDATE ${temuStores}
      SET sort_order = data.seq, updated_at = now()
      FROM (VALUES ${values}) AS data(id, seq)
      WHERE ${temuStores}.id = data.id AND ${temuStores}.enterprise_id = ${enterpriseId}
    `)
  }
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true }
}

export interface TemuOverview {
  /** 最新销售汇总（今日/7日/30日销量，销售管理口径 SKC 求和） */
  latest: Record<string, number | null>
  /** 近 N 天每日销售汇总（趋势图，本地日；saleVolume=今日销量，sevenDays=七日滚动销量） */
  trend: { date: string; saleVolume: number | null; sevenDays: number | null }[]
  /** 商品总数（temu_product 当前态） */
  productCount: number
  /** 售罄预警（最新售罄快照：插件 soldout-overview / 官方 api-soldout） */
  soldout: Record<string, number | null>
  /** 各店铺（含 token 状态与最近同步时间） */
  stores: Pick<TemuStoreBrief, keyof typeof overviewStoreFields>[]
  /** 顶部四卡片（value 当前值；delta 环比基线百分比，null = 无数据）：
   *  今日销量（基线=昨日）/ 七日销量（基线=上个自然周末日快照）/ 30日销量（基线=上个自然月末快照）
   *  / 今日预估销售额（Σ 今日销量×申报价，基线=昨日）。七日/30日取上周期最后一天的
   *  最后一次同步快照（官方滚动窗口字段），末日缺数据回退周期内最近有数据的一天 */
  cards: {
    todaySales: { value: number | null; delta: number | null }
    sevenDaySales: { value: number | null; delta: number | null }
    thirtyDaySales: { value: number | null; delta: number | null }
    estSalesAmount: { value: number | null; delta: number | null }
  }
  /** 演示模式（企业未配置 TEMU 应用：数据为内置虚拟数据，页面显示提示条） */
  demoMode: boolean
}

/** 环比百分比（昨日缺失/为 0 时返回 null，前端显示"—"） */
function deltaPct(today: number | null, yesterday: number | null): number | null {
  if (today == null || yesterday == null || yesterday === 0) return null
  return Math.round(((today - yesterday) / yesterday) * 1000) / 10
}

export async function getTemuOverviewAction(
  storeId?: string,
  appId?: string,
): Promise<TemuOverview> {
  const multiple = authorizedOverviewScope()
  const { enterpriseId, demo } = multiple ? { enterpriseId: multiple.enterpriseId, demo: false } : await temuReportScope(storeId, "temu_overview")
  // 在读取或缓存概览之前，让店铺列表与当前演示模式一致。
  const demoMode = demo ?? await ensureDemoStores(enterpriseId)
  const overview = await temuCached(
    `${enterpriseId}:${multiple ? "grants/" + multiple.storeIds.join(",") : storeId ?? "all"}:${appId ?? "all"}:overview`,
    () => loadTemuOverview(enterpriseId, storeId, appId, multiple?.storeIds),
  )
  return { ...overview, demoMode }
}

async function loadTemuOverview(
  enterpriseId: string,
  storeId?: string,
  appId?: string,
  grantedStoreIds?: string[],
): Promise<TemuOverview> {
  const storeIds = grantedStoreIds ?? await resolveStoreIds(enterpriseId, storeId, appId)
  const stores = await db.select(overviewStoreFields).from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), grantedStoreIds ? inArray(temuStores.id, grantedStoreIds) : undefined))
    .orderBy(asc(temuStores.sortOrder), asc(temuStores.createdAt))
  const empty: TemuOverview = {
    latest: {}, trend: [], productCount: 0, soldout: {}, stores,
    cards: {
      todaySales: { value: null, delta: null },
      sevenDaySales: { value: null, delta: null },
      thirtyDaySales: { value: null, delta: null },
      estSalesAmount: { value: null, delta: null },
    },
    // 占位（getTemuOverviewAction 外层按演示模式判定覆盖）
    demoMode: false,
  }
  if (storeIds.length === 0) return empty

  // 趋势窗口 90 天：卡片只用今昨两日，图表支持 7/30/90 天切换
  const since = new Date(Date.now() - 90 * 86400 * 1000)
  // 日界取北京时间（Temu 卖家中心口径；服务器容器时区不参与分日）
  const tz = TEMU_TZ
  const todayStr = temuDayStr()
  const yesterdayStr = temuYesterdayStr()
  const yesterdayStart = new Date(temuStartOfToday().getTime() - 86400_000)

  const [trendAgg, productCountRows, soldoutRows, estSalesRows] = await Promise.all([
    // 销售管理口径按日聚合：每 (店, 日, 批次 capturedAt) 先对 SKC 求和，再每
    // (店, 日) 取最新批次（官方 API 每轮同步一个 capturedAt；插件历史行按
    // 上报时间），最后跨店求和成当日合计。sum 忽略 null、全 null 得 null。
    db.execute<{
      day: string
      saleVolume: number | null
      sevenDays: number | null
      thirtyDays: number | null
    }>(sql`
      WITH batch AS (
        SELECT store_id, (captured_at AT TIME ZONE ${tz})::date AS day, captured_at,
               sum(today_sales_volume)::int AS today_sum,
               sum(last7_days_sales_volume)::int AS seven_sum,
               sum(last30_days_sales_volume)::int AS thirty_sum
        FROM ${temuSalesOverviews}
        WHERE store_id IN (${sql.join(storeIds.map((id) => sql`${id}::uuid`), sql`, `)})
          AND captured_at >= ${since.toISOString()}::timestamptz
        GROUP BY store_id, day, captured_at
      ),
      latest AS (
        SELECT DISTINCT ON (store_id, day) store_id, day, today_sum, seven_sum, thirty_sum
        FROM batch
        ORDER BY store_id, day, captured_at DESC
      )
      SELECT day::text AS day,
             sum(today_sum)::int AS "saleVolume",
             sum(seven_sum)::int AS "sevenDays",
             sum(thirty_sum)::int AS "thirtyDays"
      FROM latest
      GROUP BY day
      ORDER BY day
    `),
    db.select({ c: count() }).from(temuProducts).where(inArray(temuProducts.storeId, storeIds)),
    db
      .select()
      .from(temuMetricSnapshots)
      .where(
        and(
          inArray(temuMetricSnapshots.storeId, storeIds),
          inArray(temuMetricSnapshots.source, ["soldout-overview", "api-soldout"]),
        ),
      )
      .orderBy(desc(temuMetricSnapshots.capturedAt))
      .limit(1),
    // 今日预估销售额（Σ 今日销量×申报价，分）：每 SKC 每日最新批次左联商品表
    // 取申报价，今日/昨日两列求和（环比用昨日同口径；无价商品按 0 计入）。
    // DISTINCT ON 必须引用内层别名列——表达式里带参数占位符时 PG 判定与
    // ORDER BY 不匹配（即使同一参数）；且按日取最新批次，全局最新行会把
    // 昨日行顶掉、环比恒空（与 trendAgg 同款两层写法）
    db.execute<{ todayFen: string | null; yesterdayFen: string | null }>(sql`
      WITH per_day AS (
        SELECT s.store_id, s.skc_id,
               (s.captured_at AT TIME ZONE ${tz})::date AS day,
               s.captured_at, s.id, s.today_sales_volume
        FROM ${temuSalesOverviews} s
        WHERE s.store_id IN (${sql.join(storeIds.map((id) => sql`${id}::uuid`), sql`, `)})
          AND s.captured_at >= ${yesterdayStart.toISOString()}::timestamptz
      ),
      latest AS (
        SELECT DISTINCT ON (store_id, skc_id, day) store_id, skc_id, day, today_sales_volume
        FROM per_day
        ORDER BY store_id, skc_id, day, captured_at DESC, id DESC
      )
      SELECT
        coalesce(sum(CASE WHEN l.day = ${todayStr}::date
                          THEN coalesce(l.today_sales_volume, 0) * coalesce(p.supplier_price, 0)
                          ELSE 0 END), 0)::bigint AS "todayFen",
        coalesce(sum(CASE WHEN l.day = ${yesterdayStr}::date
                          THEN coalesce(l.today_sales_volume, 0) * coalesce(p.supplier_price, 0)
                          ELSE 0 END), 0)::bigint AS "yesterdayFen"
      FROM latest l
      LEFT JOIN ${temuProducts} p
        ON p.store_id = l.store_id AND p.product_skc_id = l.skc_id
    `),
  ])

  const byDay = new Map<
    string,
    { saleVolume: number | null; sevenDays: number | null; thirtyDays: number | null }
  >()
  for (const r of trendAgg) {
    byDay.set(r.day, {
      saleVolume: r.saleVolume,
      sevenDays: r.sevenDays,
      thirtyDays: r.thirtyDays,
    })
  }

  const todaySnap = byDay.get(todayStr)
  const yesterdaySnap = byDay.get(yesterdayStr)
  const estTodayFen = Number(estSalesRows[0]?.todayFen ?? 0)
  const estYesterdayFen = Number(estSalesRows[0]?.yesterdayFen ?? 0)

  // 趋势双线：今日销量 + 七日滚动销量（口径互相独立，不堆叠）
  const days = [...byDay.keys()].sort()
  const trend = days.map((date) => ({
    date,
    saleVolume: byDay.get(date)?.saleVolume ?? null,
    sevenDays: byDay.get(date)?.sevenDays ?? null,
  }))

  // 七日/30日卡环比基线：上周期最后一天的最后一次同步快照（末日缺数据回退
  // 周期内最近有数据的一天；days 升序，最后一个非空即所求）
  const prevRanges = previousPeriodRanges()
  const pickBaseline = (
    range: { start: string; end: string },
    field: "sevenDays" | "thirtyDays",
  ): number | null => {
    let best: number | null = null
    for (const day of days) {
      if (day > range.end) break
      if (day < range.start) continue
      const v = byDay.get(day)?.[field] ?? null
      if (v != null) best = v
    }
    return best
  }

  const soldout = soldoutRows[0]
  return {
    latest: {
      saleVolume: todaySnap?.saleVolume ?? null,
      sevenDaysSaleVolume: todaySnap?.sevenDays ?? null,
      thirtyDaysSaleVolume: todaySnap?.thirtyDays ?? null,
    },
    trend,
    productCount: productCountRows[0]?.c ?? 0,
    soldout: soldout
      ? {
          todaySellOutNum: soldout.todaySellOutNum,
          todaySoonSellOutNum: soldout.todaySoonSellOutNum,
          increaseSellOutNum: soldout.increaseSellOutNum,
          alreadySoldOutNumber: soldout.alreadySoldOutNumber,
        }
      : {},
    stores,
    cards: {
      // 日期严格隔离：四卡只认今日快照，今日未采集一律归 0，不回落到旧数据
      todaySales: {
        value: todaySnap?.saleVolume ?? 0,
        delta: deltaPct(todaySnap?.saleVolume ?? null, yesterdaySnap?.saleVolume ?? null),
      },
      sevenDaySales: {
        value: todaySnap?.sevenDays ?? 0,
        delta: deltaPct(
          todaySnap?.sevenDays ?? null,
          pickBaseline(prevRanges.week, "sevenDays"),
        ),
      },
      thirtyDaySales: {
        value: todaySnap?.thirtyDays ?? 0,
        delta: deltaPct(
          todaySnap?.thirtyDays ?? null,
          pickBaseline(prevRanges.month, "thirtyDays"),
        ),
      },
      estSalesAmount: {
        value: Math.round(estTodayFen) / 100,
        delta: estYesterdayFen > 0 ? deltaPct(estTodayFen, estYesterdayFen) : null,
      },
    },
    // 占位（getTemuOverviewAction 外层按演示模式判定覆盖）
    demoMode: false,
  }
}

export interface TemuProductRow {
  id: string
  productSkcId: string
  goodsId: string | null
  saleStatus: "on" | "off" | "unknown"
  replenishmentStopped: boolean
  /** 归属店铺 id（优先发货标记等链接级写操作的定位键） */
  storeId: string
  productId: string | null
  productName: string | null
  category: string | null
  leafCategoryName: string | null
  cat1Name: string | null
  supplierPrice: number | null
  flowGrowStatus: number | null
  hasSkcSelected: boolean | null
  removeStatus: number | null
  skcStatus: number | null
  productSn: string | null
  totalSalesVolume: number | null
  last7DaysSalesVolume: number | null
  mainImageUrl: string | null
  /** 主图转存 URL（COS/本地，同步链路增量转存；展示优先于 kwcdn 外链） */
  mainImageCosUrl: string | null
  mainImageMirrorMatchesSource: boolean
  buyerName: string | null
  /** 上新生命周期状态文案（价格申报中等） */
  lifecycleStatus: string | null
  siteName: string | null
  /** 在售站点列表（goods-list 源 bindSites 拼接，如「US、EU」） */
  siteNames: string | null
  skcCreatedAt: number | null
  addedSiteAt: number | null
  mallName: string | null
  /** 归属店铺名（展开面板「其他信息」展示） */
  storeName: string | null
  lastSeenAt: Date
}

export interface TemuProductPageRow extends TemuProductRow {
  syncIssues?: ProductSyncIssue[]
  warehouseStockQty?: number | null
}

export type TemuSaleFilter = NonNullable<TemuListQuery["sale"]>

type ProductQueryFilters = z.infer<typeof temuProductFiltersSchema>

/** 滞销筛选兜底配置（temu_settings 无行时；与迁移 0094 列默认一致）。
 *  "use server" 文件禁导出常量，默认值内联于此与 loadTemuProducts 分支注释处 */
const DEFAULT_STAGNANT_WINDOW_DAYS = 30
const DEFAULT_STAGNANT_THRESHOLD_QTY = 0

/** 滞销筛选配置（企业级；无行回落默认值） */
async function getTemuStagnantConfig(
  enterpriseId: string,
): Promise<{ windowDays: number; thresholdQty: number }> {
  const [row] = await db
    .select({
      windowDays: temuSettings.stagnantWindowDays,
      thresholdQty: temuSettings.stagnantThresholdQty,
    })
    .from(temuSettings)
    .where(eq(temuSettings.enterpriseId, enterpriseId))
    .limit(1)
  return {
    windowDays: row?.windowDays ?? DEFAULT_STAGNANT_WINDOW_DAYS,
    thresholdQty: row?.thresholdQty ?? DEFAULT_STAGNANT_THRESHOLD_QTY,
  }
}

/** 商品列表（分页 + SKC/SPU(goodsId/productId)/货号/商品名 模糊搜索 + 在售筛选 + 排序） */
export async function getTemuProductsAction(
  storeId: string | undefined,
  q: string | undefined,
  page: number,
  sale?: TemuSaleFilter,
  sort?: string,
  /** 搜索字段：缺省/all=五字段混合；sn=货号、name=商品名、skc=SKC 单列 ilike */
  qf?: string,
  /** 应用（主体）过滤：与 storeId 取交集，全部店铺视图按应用切分 */
  appId?: string,
  identifiers?: ProductQueryFilters,
): Promise<{ rows: TemuProductRow[]; total: number }> {
  const { enterpriseId } = await temuReportScope(storeId, "temu_products")
  // page/q 就地收口（对齐 temuListQuerySchema 口径 page 1~500、q≤100）：
  // page<1 会使 OFFSET 为负直接打爆 Postgres，超长 q 也不该全量进 ilike
  const safePage = Math.min(Math.max(1, Math.trunc(Number(page)) || 1), 500)
  const safeQ = q?.slice(0, 100)
  const safeQf = qf === "sn" || qf === "name" || qf === "skc" || qf === "style" ? qf : "all"
  const filters = identifiers === undefined ? undefined : temuProductFiltersSchema.parse(identifiers)
  return temuCached(
    `${enterpriseId}:products:${storeId ?? "all"}:${JSON.stringify([appId, safeQ, safeQf, sale, sort, safePage, filters])}`,
    () => loadTemuProducts(enterpriseId, storeId, safeQ, safePage, sale, sort, safeQf, appId, filters),
  )
}

async function loadTemuProducts(
  enterpriseId: string,
  storeId: string | undefined,
  q: string | undefined,
  page: number,
  sale?: TemuSaleFilter,
  sort?: string,
  qf: string = "all",
  appId?: string,
  identifiers?: ProductQueryFilters,
): Promise<{ rows: TemuProductRow[]; total: number }> {
  const storeIds = await resolveStoreIds(enterpriseId, storeId, appId)
  if (storeIds.length === 0) return { rows: [], total: 0 }

  const PAGE_SIZE = 20
  const conds = [inArray(temuProducts.storeId, storeIds)]
  // 展示和筛选共用同一条链接的标记，同 SKC 的其他店铺不能代替当前店。
  const replenishmentStopped = sql<boolean>`exists (
    select 1 from ${temuStopReplenishLinks}
    where ${temuStopReplenishLinks.enterpriseId} = ${enterpriseId}
      and ${temuStopReplenishLinks.storeId} = ${temuProducts.storeId}
      and ${temuStopReplenishLinks.productSkcId} = ${temuProducts.productSkcId}
  )`
  const saleStatus = sql<TemuProductRow["saleStatus"]>`case
    when ${temuProducts.skcStatus} in (1, 11) then
      case when ${temuProducts.removeStatus} = 1 then 'unknown' else 'on' end
    when ${temuProducts.skcStatus} = 0 or ${temuProducts.removeStatus} = 1 then 'off'
    else 'unknown' end`
  if (identifiers?.saleStatus) conds.push(eq(saleStatus, identifiers.saleStatus))
  if (identifiers?.skcId) conds.push(eq(temuProducts.productSkcId, identifiers.skcId))
  if (identifiers?.spuId) conds.push(eq(temuProducts.productId, identifiers.spuId))
  if (identifiers?.productCode) conds.push(eq(temuProducts.productSn, identifiers.productCode))
  if (identifiers?.skuId) {
    const skuId = identifiers.skuId
    const mappings = await db.select({ storeId: temuSkuMaps.storeId, skcId: temuSkuMaps.skcId }).from(temuSkuMaps)
      .where(and(inArray(temuSkuMaps.storeId, storeIds), eq(temuSkuMaps.skuId, skuId)))
    const matches = mappings.map(m => and(eq(temuProducts.storeId, m.storeId), eq(temuProducts.productSkcId, m.skcId))!)
    const unmappedStores = storeIds.filter(id => !mappings.some(m => m.storeId === id))
    if (unmappedStores.length) {
      // Older sales snapshots can contain the SKU before a SKU-to-SKC mapping was recorded.
      matches.push(and(inArray(temuProducts.storeId, unmappedStores), sql`exists (
        select 1 from (select s.price_detail from ${temuSalesOverviews} s
          where s.store_id = ${temuProducts.storeId} and s.skc_id = ${temuProducts.productSkcId}
          order by s.captured_at desc, s.id desc limit 1) snapshot
        cross join lateral jsonb_array_elements(case when jsonb_typeof(snapshot.price_detail) = 'array'
          then snapshot.price_detail else '[]'::jsonb end) sku
        where sku ->> 'productSkuId' = ${skuId}
      )`)!)
    }
    conds.push(or(...matches)!)
  }
  // 跨店去重（同发货单列表口径）：同 skcId 双落（历史 token 错绑残留——本地唯一键
  // 是店+SKC，同一物理 SKC 在两店各一行）只保留 last_seen_at 最新行（同刻平手取
  // store_id 小）；单店唯一键天然无重复，不加
  if (storeIds.length > 1) {
    conds.push(
      sql`not exists (
        select 1 from temu_product x
        where x.product_skc_id = ${temuProducts.productSkcId}
          and ${inArray(sql`x.store_id`, storeIds)}
          and (
            x.last_seen_at > ${temuProducts.lastSeenAt}
            or (x.last_seen_at = ${temuProducts.lastSeenAt} and x.store_id < ${temuProducts.storeId})
          )
      )`,
    )
  }
  if (q) {
    const like = `%${q}%`
    if (qf === "sn") {
      conds.push(sql`${temuProducts.productSn} ilike ${like}`)
    } else if (qf === "name") {
      conds.push(sql`${temuProducts.productName} ilike ${like}`)
    } else if (qf === "skc") {
      conds.push(sql`${temuProducts.productSkcId} ilike ${like}`)
    } else if (qf === "style") {
      // 款名搜索：库存档案 inventory_product.name ilike；货号关联 = 原串相等 OR
      // 双侧归一化相等（regexp 镜像 normalizeSn：trim 前置 + 首个数字串去前导零，
      // B049≡B49 变体互查；btrim 对齐 normalizeSn 的 trim 语义，两侧均前置）。
      // EXISTS 半连接 + 企业内档案小表，无索引也够用。
      // 注意：模板里反向引用须写 \\1\\2——cooked 串里单个 \1 会是 undefined（ES 转义规则）
      conds.push(sql`exists (
        select 1 from ${inventoryProducts} ip
        where ip.enterprise_id = ${enterpriseId}::uuid
          and ip.name ilike ${like}
          and (
            btrim(ip.product_code) = btrim(${temuProducts.productSn})
            or regexp_replace(btrim(ip.product_code), '^([^0-9]*)0+([0-9])', '\\1\\2')
                 = regexp_replace(btrim(${temuProducts.productSn}), '^([^0-9]*)0+([0-9])', '\\1\\2')
          )
      )`)
    } else {
      // 全部：SKC/SKU（productSkcId 前缀/子串命中 SKU 编号）、SPU（productId/goodsId）、货号、商品名
      conds.push(
        sql`(
          ${temuProducts.productSkcId} ilike ${like}
          or ${temuProducts.productId} ilike ${like}
          or ${temuProducts.goodsId} ilike ${like}
          or ${temuProducts.productSn} ilike ${like}
          or ${temuProducts.productName} ilike ${like}
        )`,
      )
    }
  }
  if (sale === "on") {
    // 在售：官方 API skcSiteStatus=1（实测 1=在售且 100% 落在销售管理数据内）；
    // 11 为插件历史口径，一并兼容
    conds.push(sql`${temuProducts.skcStatus} in (1, 11)`)
  } else if (sale === "off") {
    // 未上架 = 非在售（0 未发布到站点 / null 未知 / 其他码）
    conds.push(
      sql`(${temuProducts.skcStatus} is null or ${temuProducts.skcStatus} not in (1, 11))`,
    )
  } else if (sale === "stopped") {
    conds.push(replenishmentStopped)
  } else if (sale === "hot") {
    // 热销：各店每 SKC 最新销售批次 overview.hotTag='true'（口径同展开面板 🔥 标记）
    const hotSq = db
      .selectDistinctOn([temuSalesOverviews.storeId, temuSalesOverviews.skcId], {
        storeId: temuSalesOverviews.storeId,
        skcId: temuSalesOverviews.skcId,
        overview: temuSalesOverviews.overview,
      })
      .from(temuSalesOverviews)
      .where(inArray(temuSalesOverviews.storeId, storeIds))
      .orderBy(
        temuSalesOverviews.storeId,
        temuSalesOverviews.skcId,
        desc(temuSalesOverviews.capturedAt),
        desc(temuSalesOverviews.id),
      )
      .as("hot_sq")
    conds.push(
      inArray(
        temuProducts.productSkcId,
        db
          .select({ skcId: hotSq.skcId })
          .from(hotSq)
          .where(and(eq(hotSq.storeId, temuProducts.storeId), sql`(${hotSq.overview} ->> 'hotTag') = 'true'`)),
      ),
    )
  } else if (sale === "stagnant") {
    // 滞销：窗口天数内（北京日界）日销量合计 ≤ 阈值件数（≤ 与库存域滞销口径
    // 一致：默认阈值 0 = 零销量判滞销）；窗口内完全无销售行的 SKC 不参与判定
    // （可能是新上架/未同步，不误标）；阈值企业级可配（temu_settings）。
    // 叠加在售基线（与「在售」选项同口径）：已下架商品对滞销处理是噪音
    conds.push(sql`${temuProducts.skcStatus} in (1, 11)`)
    const cfg = await getTemuStagnantConfig(enterpriseId)
    const windowStartDay = temuDayStr(new Date(Date.now() - (cfg.windowDays - 1) * 86400_000))
    const stagnantSq = db
      .select({ skcId: temuSalesOverviews.skcId, storeId: temuSalesOverviews.storeId })
      .from(temuSalesOverviews)
      .where(
        and(
          inArray(temuSalesOverviews.storeId, storeIds),
          gte(temuSalesOverviews.capturedDay, windowStartDay),
        ),
      )
      .groupBy(temuSalesOverviews.storeId, temuSalesOverviews.skcId)
      .having(sql`sum(coalesce(${temuSalesOverviews.todaySalesVolume}, 0)) <= ${cfg.thresholdQty}`)
      .as("stagnant_sq")
    conds.push(inArray(temuProducts.productSkcId, db.select({ skcId: stagnantSq.skcId }).from(stagnantSq)
      .where(eq(stagnantSq.storeId, temuProducts.storeId))))
  }

  // 排序口径归一（未知值回落默认）
  const sortKey =
    sort === "today" || sort === "last7" || sort === "sn" ? sort : "listed"
  // 销量排序取商品所属店铺、同一 SKC 的最新销售记录。
  const salesSortSq =
    sortKey === "today" || sortKey === "last7"
      ? db
          .selectDistinctOn([temuSalesOverviews.storeId, temuSalesOverviews.skcId], {
            storeId: temuSalesOverviews.storeId,
            skcId: temuSalesOverviews.skcId,
            todaySalesVolume: temuSalesOverviews.todaySalesVolume,
            last7DaysSalesVolume: temuSalesOverviews.last7DaysSalesVolume,
          })
          .from(temuSalesOverviews)
          .where(inArray(temuSalesOverviews.storeId, storeIds))
          .orderBy(temuSalesOverviews.storeId, temuSalesOverviews.skcId, desc(temuSalesOverviews.capturedDay))
          .as("sales_sort")
      : undefined

  // 排序口径（用户选定）：创建时间默认新→旧；销量高→低；货号 B 后数字
  // 自然序小→大且空值最上；末级统一 lastSeenAt 保持翻页稳定
  const orderBy =
    sortKey === "today"
      ? [
          desc(sql`coalesce(${salesSortSq!.todaySalesVolume}, 0)`),
          desc(temuProducts.lastSeenAt),
        ]
      : sortKey === "last7"
        ? [
            desc(sql`coalesce(${salesSortSq!.last7DaysSalesVolume}, 0)`),
            desc(temuProducts.lastSeenAt),
          ]
        : sortKey === "sn"
          ? [
              // 空值（null/''）最上：空为 true，desc 让 true 组在前
              sql`(${temuProducts.productSn} is null or ${temuProducts.productSn} = '') desc`,
              // B 后数字自然序（提取首段数字）；无数字与空值同组靠前
              sql`nullif(substring(${temuProducts.productSn} from '[0-9]+'), '')::numeric asc nulls first`,
              asc(temuProducts.productSn),
              desc(temuProducts.lastSeenAt),
            ]
          : [
              // 默认：创建时间新→旧（skcCreatedAt 为毫秒时间戳）
              desc(sql`coalesce(${temuProducts.skcCreatedAt}, 0)`),
              desc(temuProducts.lastSeenAt),
            ]

  const productCols = {
    id: temuProducts.id,
    goodsId: temuProducts.goodsId,
    saleStatus,
    replenishmentStopped,
    productSkcId: temuProducts.productSkcId,
    storeId: temuProducts.storeId,
    productId: temuProducts.productId,
    productName: temuProducts.productName,
    category: temuProducts.category,
    leafCategoryName: temuProducts.leafCategoryName,
    cat1Name: temuProducts.cat1Name,
    supplierPrice: temuProducts.supplierPrice,
    flowGrowStatus: temuProducts.flowGrowStatus,
    hasSkcSelected: temuProducts.hasSkcSelected,
    removeStatus: temuProducts.removeStatus,
    skcStatus: temuProducts.skcStatus,
    productSn: temuProducts.productSn,
    totalSalesVolume: temuProducts.totalSalesVolume,
    last7DaysSalesVolume: temuProducts.last7DaysSalesVolume,
    mainImageUrl: temuProducts.mainImageUrl,
    mainImageCosUrl: temuProducts.mainImageCosUrl,
    mainImageMirrorMatchesSource: sql<boolean>`${temuProducts.mainImageCosSource} is not distinct from ${temuProducts.mainImageUrl}`,
    buyerName: temuProducts.buyerName,
    lifecycleStatus: temuProducts.lifecycleStatus,
    siteName: temuProducts.siteName,
    siteNames: temuProducts.siteNames,
    skcCreatedAt: temuProducts.skcCreatedAt,
    addedSiteAt: temuProducts.addedSiteAt,
    mallName: sql<string | null>`${temuProducts.mallMeta}->'mallNames'->>0`,
    storeName: temuStores.name,
    lastSeenAt: temuProducts.lastSeenAt,
  }

  // 归属店铺名恒关联；销量排序才额外关联销售行（$dynamic 按需挂 join）
  let rowsQuery = db
    .select(productCols)
    .from(temuProducts)
    .leftJoin(temuStores, eq(temuStores.id, temuProducts.storeId))
    .$dynamic()
  if (salesSortSq) {
    rowsQuery = rowsQuery.leftJoin(salesSortSq, and(eq(salesSortSq.storeId, temuProducts.storeId),
      eq(salesSortSq.skcId, temuProducts.productSkcId)))
  }

  const [rows, totalRows] = await Promise.all([
    rowsQuery
      .where(and(...conds))
      .orderBy(...orderBy, temuProducts.id)
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE),
    db.select({ c: count() }).from(temuProducts).where(and(...conds)),
  ])
  return { rows, total: totalRows[0]?.c ?? 0 }
}

/** 商品信息页组合查询（首屏及下滑翻页）。仓库库存单独读取，跟随库存数据页的实时数量。 */
export async function getTemuProductsPageAction(
  storeId: string | undefined,
  q: string | undefined,
  sale: TemuSaleFilter | undefined,
  page: number,
  sort?: string,
  qf?: string,
  appId?: string,
  identifiers?: ProductQueryFilters,
): Promise<{ rows: TemuProductPageRow[]; salesInfo: TemuProductSalesInfo; total: number }> {
  const { enterpriseId, warehouseRead } = await temuReportScope(storeId, "temu_products")
  const { rows, total } = await getTemuProductsAction(storeId, q, page, sale, sort, qf, appId, identifiers)
  const canViewWarehouseStock = warehouseRead
  const storeSkcs = new Map<string, string[]>()
  for (const row of rows) {
    const ids = storeSkcs.get(row.storeId) ?? []
    ids.push(row.productSkcId)
    storeSkcs.set(row.storeId, ids)
  }
  const [storeSales, warehouseStock, issues] = await Promise.all([
    Promise.all([...storeSkcs].map(async ([id, skcs]) => [id, await getTemuProductSalesInfoAction(id, skcs)] as const)),
    canViewWarehouseStock ? loadProductPageWarehouseStock(enterpriseId, rows) : null,
    productSyncIssues(enterpriseId, rows.map(row => row.id)),
  ])
  const salesByStore = new Map(storeSales)
  const salesInfo: TemuProductSalesInfo = { latest: {}, series: {} }
  // The visible row ID stays unique across stores and subsequent pages, even when they share an SKC.
  for (const row of rows) {
    const data = salesByStore.get(row.storeId)
    const latest = data?.latest[row.productSkcId]
    const series = data?.series[row.productSkcId]
    if (latest) salesInfo.latest[row.id] = latest
    if (series) salesInfo.series[row.id] = series
  }
  return {
    rows: rows.map(row => ({ ...row, syncIssues: issues.get(row.id) ?? [],
      ...(warehouseStock ? { warehouseStockQty: warehouseStock.get(row.id) ?? null } : {}) })),
    salesInfo,
    total,
  }
}

async function loadProductPageWarehouseStock(enterpriseId: string, rows: TemuProductRow[]) {
  const stockByRow = new Map<string, number>()
  const storeIds = [...new Set(rows.filter((row) => row.productSn?.trim()).map((row) => row.storeId))]
  if (storeIds.length === 0) return stockByRow

  const realStores = await db.select({ id: temuStores.id }).from(temuStores).where(and(
    eq(temuStores.enterpriseId, enterpriseId),
    eq(temuStores.isDemo, false),
    inArray(temuStores.id, storeIds),
  ))
  if (realStores.length === 0) return stockByRow
  const realStoreIds = new Set(realStores.map(({ id }) => id))

  const pageCodes = [...new Set(rows.flatMap((row) =>
    realStoreIds.has(row.storeId) && row.productSn?.trim() ? [normalizeSn(row.productSn)] : [],
  ))]
  if (pageCodes.length === 0) return stockByRow
  // Mirror normalizeSn, including the JavaScript trim characters in imported product codes.
  const trimChars = " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
  const normalizedCode = sql<string>`regexp_replace(btrim(${inventoryProducts.productCode}, ${trimChars}), '^([^0-9]*)0+([0-9])', '\\1\\2')`
  const products = await db
    .select({ id: inventoryProducts.id, code: inventoryProducts.productCode })
    .from(inventoryProducts)
    .where(and(eq(inventoryProducts.enterpriseId, enterpriseId), inArray(normalizedCode, pageCodes)))
    .orderBy(asc(inventoryProducts.productCode))
  const exactIds = new Map(products.map(({ id, code }) => [code, id]))
  const normalizedIds = new Map<string, string>()
  for (const { id, code } of products) {
    const key = normalizeSn(code)
    if (!normalizedIds.has(key)) normalizedIds.set(key, id)
  }

  const productIdsByRow = new Map<string, string>()
  for (const row of rows) {
    const code = row.productSn
    if (!code?.trim() || !realStoreIds.has(row.storeId)) continue
    const id = exactIds.get(code) ?? exactIds.get(code.trim()) ?? normalizedIds.get(normalizeSn(code))
    if (id) productIdsByRow.set(row.id, id)
  }
  if (productIdsByRow.size === 0) return stockByRow

  const totals = await db
    .select({ id: inventoryStocks.productId, qty: sql`sum(${inventoryStocks.qty})`.mapWith(Number) })
    .from(inventoryStocks)
    .where(and(
      eq(inventoryStocks.enterpriseId, enterpriseId),
      inArray(inventoryStocks.productId, [...new Set(productIdsByRow.values())]),
    ))
    .groupBy(inventoryStocks.productId)
  const quantityByProduct = new Map(totals.map(({ id, qty }) => [id, qty]))
  for (const [rowId, productId] of productIdsByRow) {
    stockByRow.set(rowId, quantityByProduct.get(productId) ?? 0)
  }
  return stockByRow
}

// ---------- 销售概览统计（类目占比 / TOP 榜 / 广告效果 / 转化漏斗） ----------

/** 当日零点（北京时间）：日口径指标只认当日捕获的行——Temu 日界是 CST，
 *  服务器容器多为 UTC，用本地零点会把 CST 00-08 点的采集排除在"今日"外 */
function startOfToday(): Date {
  return temuStartOfToday()
}

// 插件按"页"上报销售总览（每页一个 capturedAt），且插件与库侧对未变化的页做
// 内容哈希去重（旧行保留旧时间戳）。因此不能按"某个 capturedAt 批次"圈定
// 整批数据——那只会选中最后上报的一页。这里统一改为：每个 SKC（或 goods）
// 各取最新一行再汇总，未变化页的旧行同样参与，口径才完整。

export interface TemuCategoryShare {
  category: string
  todaySalesVolume: number
  last7DaysSalesVolume: number
  last30DaysSalesVolume: number
}

/** 售出类目占比：每 SKC 最新行按类目汇总销量（今日/7日/30日三口径，空类目归"未分类"） */
export async function getTemuCategoryShareAction(storeId?: string, appId?: string): Promise<TemuCategoryShare[]> {
  const ctx = await requireTemuContext("temu_overview")
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  return temuCached(`${enterpriseId}:${storeId ?? "all"}:${appId ?? "all"}:cat-share`, () =>
    loadTemuCategoryShare(enterpriseId, storeId, appId),
  )
}

async function loadTemuCategoryShare(
  enterpriseId: string,
  storeId?: string,
  appId?: string,
): Promise<TemuCategoryShare[]> {
  const storeIds = await resolveStoreIds(enterpriseId, storeId, appId)
  if (storeIds.length === 0) return []
  const latestSq = db
    .selectDistinctOn([temuSalesOverviews.storeId, temuSalesOverviews.skcId], {
      category: temuSalesOverviews.category,
      capturedAt: temuSalesOverviews.capturedAt,
      todaySalesVolume: temuSalesOverviews.todaySalesVolume,
      last7DaysSalesVolume: temuSalesOverviews.last7DaysSalesVolume,
      last30DaysSalesVolume: temuSalesOverviews.last30DaysSalesVolume,
    })
    .from(temuSalesOverviews)
    .where(inArray(temuSalesOverviews.storeId, storeIds))
    .orderBy(
      temuSalesOverviews.storeId,
      temuSalesOverviews.skcId,
      desc(temuSalesOverviews.capturedAt),
      desc(temuSalesOverviews.id),
    )
    .as("latest_skc")
  const todayStart = startOfToday()
  const rows = await db
    .select({
      category: latestSq.category,
      // 今日口径只累计当日捕获的行：旧行的 today 值是捕获当时的"今日"，
      // 混入会把昨日销量重复计入
      today: sql<string>`coalesce(sum(case when ${gte(latestSq.capturedAt, todayStart)} then coalesce(${latestSq.todaySalesVolume}, 0) else 0 end), 0)`,
      last7: sql<string>`coalesce(sum(${latestSq.last7DaysSalesVolume}), 0)`,
      last30: sql<string>`coalesce(sum(${latestSq.last30DaysSalesVolume}), 0)`,
    })
    .from(latestSq)
    .groupBy(latestSq.category)
  return rows.map((r) => ({
    category: r.category?.trim() || "未分类",
    todaySalesVolume: Number(r.today ?? 0),
    last7DaysSalesVolume: Number(r.last7 ?? 0),
    last30DaysSalesVolume: Number(r.last30 ?? 0),
  }))
}

export interface TemuStoreShare {
  storeName: string
  todaySalesVolume: number
  last7DaysSalesVolume: number
  last30DaysSalesVolume: number
}

/** 售出店铺占比：每 SKC 最新行按店铺汇总销量（今日/7日/30日三口径，空名归
 *  「未命名店铺」；选中单店时为 100% 单切片属预期） */
export async function getTemuStoreShareAction(storeId?: string, appId?: string): Promise<TemuStoreShare[]> {
  const ctx = await requireTemuContext("temu_overview")
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  return temuCached(`${enterpriseId}:${storeId ?? "all"}:${appId ?? "all"}:store-share`, () =>
    loadTemuStoreShare(enterpriseId, storeId, appId),
  )
}

async function loadTemuStoreShare(
  enterpriseId: string,
  storeId?: string,
  appId?: string,
): Promise<TemuStoreShare[]> {
  const storeIds = await resolveStoreIds(enterpriseId, storeId, appId)
  if (storeIds.length === 0) return []
  const latestSq = db
    .selectDistinctOn([temuSalesOverviews.storeId, temuSalesOverviews.skcId], {
      storeId: temuSalesOverviews.storeId,
      capturedAt: temuSalesOverviews.capturedAt,
      todaySalesVolume: temuSalesOverviews.todaySalesVolume,
      last7DaysSalesVolume: temuSalesOverviews.last7DaysSalesVolume,
      last30DaysSalesVolume: temuSalesOverviews.last30DaysSalesVolume,
    })
    .from(temuSalesOverviews)
    .where(inArray(temuSalesOverviews.storeId, storeIds))
    .orderBy(
      temuSalesOverviews.storeId,
      temuSalesOverviews.skcId,
      desc(temuSalesOverviews.capturedAt),
      desc(temuSalesOverviews.id),
    )
    .as("latest_skc")
  const todayStart = startOfToday()
  // 按本站店铺名归组（name 非空；同名店自然合并），trim 兜底避免图表空标签
  const nameExpr = sql<string>`coalesce(nullif(trim(${temuStores.name}), ''), '未命名店铺')`
  const rows = await db
    .select({
      storeName: nameExpr,
      // 今日口径只累计当日捕获的行（同类目占比）
      today: sql<string>`coalesce(sum(case when ${gte(latestSq.capturedAt, todayStart)} then coalesce(${latestSq.todaySalesVolume}, 0) else 0 end), 0)`,
      last7: sql<string>`coalesce(sum(${latestSq.last7DaysSalesVolume}), 0)`,
      last30: sql<string>`coalesce(sum(${latestSq.last30DaysSalesVolume}), 0)`,
    })
    .from(latestSq)
    .innerJoin(temuStores, eq(temuStores.id, latestSq.storeId))
    .groupBy(nameExpr)
  return rows.map((r) => ({
    storeName: r.storeName,
    todaySalesVolume: Number(r.today ?? 0),
    last7DaysSalesVolume: Number(r.last7 ?? 0),
    last30DaysSalesVolume: Number(r.last30 ?? 0),
  }))
}

export interface TemuSalesTopBySnRow {
  /** 分组键：货号（销售总览优先，回落商品表；两者皆空以 "SKC {id}" 兜底成组） */
  sn: string
  productName: string | null
  /** 各口径主图：取「该口径销量最高的有图 SKC」（TOP20 三卡各用各的，kwcdn 外链） */
  todayMainImageUrl: string | null
  last7MainImageUrl: string | null
  last30MainImageUrl: string | null
  /** 主图转存 URL（COS/本地；展示优先于 kwcdn 外链），口径同上 */
  todayMainImageCosUrl: string | null
  last7MainImageCosUrl: string | null
  last30MainImageCosUrl: string | null
  todaySalesVolume: number
  last7DaysSalesVolume: number
  last30DaysSalesVolume: number
}

/** 售出 TOP 榜（按货号）：概览页底部 TOP50 卡片用。同货号多 SKC 合并为一个货号 */
export async function getTemuSalesTopBySnAction(storeId?: string, appId?: string): Promise<TemuSalesTopBySnRow[]> {
  const ctx = await requireTemuContext("temu_overview")
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  return temuCached(`${enterpriseId}:${storeId ?? "all"}:${appId ?? "all"}:sales-top-sn`, () =>
    loadTemuSalesTopBySn(enterpriseId, storeId, appId),
  )
}

async function loadTemuSalesTopBySn(
  enterpriseId: string,
  storeId?: string,
  appId?: string,
): Promise<TemuSalesTopBySnRow[]> {
  const storeIds = await resolveStoreIds(enterpriseId, storeId, appId)
  if (storeIds.length === 0) return []
  const latestSq = db
    .selectDistinctOn([temuSalesOverviews.storeId, temuSalesOverviews.skcId], {
      storeId: temuSalesOverviews.storeId,
      skcId: temuSalesOverviews.skcId,
      productName: temuSalesOverviews.productName,
      productSn: temuSalesOverviews.productSn,
      capturedAt: temuSalesOverviews.capturedAt,
      todaySalesVolume: temuSalesOverviews.todaySalesVolume,
      last7DaysSalesVolume: temuSalesOverviews.last7DaysSalesVolume,
      last30DaysSalesVolume: temuSalesOverviews.last30DaysSalesVolume,
    })
    .from(temuSalesOverviews)
    .where(inArray(temuSalesOverviews.storeId, storeIds))
    .orderBy(
      temuSalesOverviews.storeId,
      temuSalesOverviews.skcId,
      desc(temuSalesOverviews.capturedAt),
      desc(temuSalesOverviews.id),
    )
    .as("latest_skc")
  const todayStart = startOfToday()
  // 行级三口径销量（今日口径只计当日捕获行，同下方 today 合计），供主图按口径选「销量最高 SKC」
  const todayVal = sql<number>`case when ${gte(latestSq.capturedAt, todayStart)} then coalesce(${latestSq.todaySalesVolume}, 0) else 0 end`
  const last7Val = sql<number>`coalesce(${latestSq.last7DaysSalesVolume}, 0)`
  const last30Val = sql<number>`coalesce(${latestSq.last30DaysSalesVolume}, 0)`
  // 货号组主图 = 该口径销量最高的「有图」SKC 的图（榜首无图顺延次位；组内全无图返回 null）
  const topImg = (val: SQL, col: PgColumn) =>
    sql<string | null>`(array_agg(${col} order by ${val} desc) filter (where ${col} is not null))[1]`
  // 货号优先取销售总览自带值，缺失回落商品表，两者皆空以 SKC 兜底（展示名与
  // TOP10 图一致）；三口径销量跨店求和
  const snExpr = sql<string>`coalesce(nullif(trim(${latestSq.productSn}), ''), nullif(trim(${temuProducts.productSn}), ''), 'SKC ' || ${latestSq.skcId})`
  const rows = await db
    .select({
      sn: snExpr,
      productName: sql<string | null>`max(${latestSq.productName})`,
      todayMainImageUrl: topImg(todayVal, temuProducts.mainImageUrl),
      todayMainImageCosUrl: topImg(todayVal, temuProducts.mainImageCosUrl),
      last7MainImageUrl: topImg(last7Val, temuProducts.mainImageUrl),
      last7MainImageCosUrl: topImg(last7Val, temuProducts.mainImageCosUrl),
      last30MainImageUrl: topImg(last30Val, temuProducts.mainImageUrl),
      last30MainImageCosUrl: topImg(last30Val, temuProducts.mainImageCosUrl),
      // 今日口径只累计当日捕获的行（同 SKC 口径 TOP 榜，防跨日重复计入）
      today: sql<string>`coalesce(sum(case when ${gte(latestSq.capturedAt, todayStart)} then coalesce(${latestSq.todaySalesVolume}, 0) else 0 end), 0)`,
      last7: sql<string>`coalesce(sum(${latestSq.last7DaysSalesVolume}), 0)`,
      last30: sql<string>`coalesce(sum(${latestSq.last30DaysSalesVolume}), 0)`,
    })
    .from(latestSq)
    .leftJoin(
      temuProducts,
      and(
        eq(temuProducts.storeId, latestSq.storeId),
        eq(temuProducts.productSkcId, latestSq.skcId),
      ),
    )
    .groupBy(snExpr)
  const mapped: TemuSalesTopBySnRow[] = rows.map((r) => ({
    sn: r.sn,
    productName: r.productName,
    todayMainImageUrl: r.todayMainImageUrl,
    todayMainImageCosUrl: r.todayMainImageCosUrl,
    last7MainImageUrl: r.last7MainImageUrl,
    last7MainImageCosUrl: r.last7MainImageCosUrl,
    last30MainImageUrl: r.last30MainImageUrl,
    last30MainImageCosUrl: r.last30MainImageCosUrl,
    todaySalesVolume: Number(r.today),
    last7DaysSalesVolume: Number(r.last7),
    last30DaysSalesVolume: Number(r.last30),
  }))
  // 三口径各自 top50 并集（与 SKC 口径同因：只按单一口径预筛会漏其他口径的真实前五十）
  const bySnMetric = (key: "todaySalesVolume" | "last7DaysSalesVolume" | "last30DaysSalesVolume") =>
    [...mapped].sort((a, b) => b[key] - a[key]).slice(0, 50)
  const union = new Map<string, TemuSalesTopBySnRow>()
  for (const r of [...bySnMetric("todaySalesVolume"), ...bySnMetric("last7DaysSalesVolume"), ...bySnMetric("last30DaysSalesVolume")]) {
    union.set(r.sn, r)
  }
  return [...union.values()].sort((a, b) => b.last7DaysSalesVolume - a.last7DaysSalesVolume)
}

/** SKU 明细行（salesv2 skuQuantityDetailList 原样字段，前端防御性取值） */
export interface TemuSkuDetailRow {
  productSkuId?: number | string | null
  skuExtCode?: string | null
  className?: string | null
  todaySaleVolume?: number | null
  lastSevenDaysSaleVolume?: number | null
  lastThirtyDaysSaleVolume?: number | null
  totalSaleVolume?: number | null
  supplierPrice?: number | null
  availableSaleDays?: number | string | null
  lackQuantity?: number | null
  inCartNumber7d?: number | null
  inCardNumber?: number | null
  stockDays?: number | null
  safeInventoryDays?: number | null
  canPurchase?: boolean | null
  priceReviewStatus?: number | null
  isVerifyPrice?: boolean | null
  /** 仓组名 / 备货配置（salesv2 SKU 行内，实测 100% 返回；展开面板其他信息组） */
  warehouseGroupName?: string | null
  purchaseConfig?: string | null
  /** 细分库存（文档标 SKC 级，实测返回在 SKU 级行内） */
  inventoryNumInfo?: TemuInventoryInfo | null
}

/** 细分库存（salesv2 inventoryNumInfo，官方 9 项口径；文案/顺序见官方参数表 desc） */
export interface TemuInventoryInfo {
  waitOnShelfNum?: number | null
  /** 仓内库存（卖家口径「可用库存」，商品页主值） */
  warehouseInventoryNum?: number | null
  expectedOccupiedInventoryNum?: number | null
  waitApproveInventoryNum?: number | null
  waitInStock?: number | null
  waitReceiveNum?: number | null
  waitDeliveryInventoryNum?: number | null
  waitQcNum?: number | null
  unavailableWarehouseInventoryNum?: number | null
}

/** SKC 级核价聚合（真实数据中两字段暂无区分度，仅透传待校准） */
export interface TemuPriceReview {
  /** 任一 SKU isVerifyPrice=true */
  verified: boolean
  /** 首个非空 priceReviewStatus 原始码 */
  reviewStatus: number | null
}

/** 商品信息展开面板字段（来自最新销售批次 overview + SKU 明细聚合） */
export interface TemuProductDetailExtra {
  last7DaysSalesVolume: number | null
  last30DaysSalesVolume: number | null
  isFirst: boolean
  /** 加入站点时长（天） */
  onSalesDurationDays: number | null
  inCartNumber7d: number | null
  inCardNumber: number | null
  inventoryInfo: TemuInventoryInfo | null
  stockDays: number | null
  canPurchase: boolean
  illegalReason: string | null
  /** 1 未完成 / 2 已完成 */
  pictureAuditStatus: number | null
  priceReview: TemuPriceReview
}

export interface TemuProductSalesInfo {
  /** 销售管理最新批次：skcId → 今日销量/仓内可用/已发货/可售天数/热销标记/SKU 明细/展开面板字段（跨店求和，天数取最大） */
  latest: Record<
    string,
    {
      capturedAt?: string
      todaySalesVolume: number | null
      last7DaysSalesVolume: number | null
      last30DaysSalesVolume: number | null
      warehouseAvailableStock: number | null
      shippedStock: number | null
      availableSaleDays: number | null
      /** 热销款（salesv2 hotTag，任一店为热销即标记） */
      hotTag: boolean
      /** SKU 级明细（最新批次 priceDetail，跨店时取最新店的整份） */
      skus: TemuSkuDetailRow[]
      /** 展开面板字段（overview + SKU 明细聚合） */
      extra: TemuProductDetailExtra
      /** 叶子类目（salesv2 category；goods-list 的 leafCat 实测官方不返回，
       *  展开面板类目路径的叶子来源） */
      leafCategory: string | null
    }
  >
  /** 近 30 天日序列（分日分店取最后批次再跨店求和）：skcId → [{day, value}] */
  series: Record<string, { day: string; value: number }[]>
}

/** 商品信息页的销量/库存补充：商品列表接口本身无今日销量与库存，从销售管理最新批次取 */
export async function getTemuProductSalesInfoAction(
  storeId: string | undefined,
  skcIds: string[],
): Promise<TemuProductSalesInfo> {
  const { enterpriseId } = await temuReportScope(storeId, "temu_products")
  // 键含 SKC 清单（排序后拼接）：同页刷新命中，翻页换清单不串
  const ids = (skcIds || []).map(String).filter(Boolean).slice(0, 50).sort()
  return temuCached(`${enterpriseId}:sales-info:${storeId ?? "all"}:${ids.join(",")}`, () =>
    loadTemuProductSalesInfo(enterpriseId, storeId, ids),
  )
}

async function loadTemuProductSalesInfo(
  enterpriseId: string,
  storeId: string | undefined,
  ids: string[],
): Promise<TemuProductSalesInfo> {
  const storeIds = await resolveStoreIds(enterpriseId, storeId)
  if (storeIds.length === 0 || ids.length === 0) return { latest: {}, series: {} }

  const since = new Date(Date.now() - 31 * 86400 * 1000)
  // 每 SKC 取最新一行（跨店去重：同一物理 SKC 只算一次——错绑残留行的销量
  // 不再双计；单店视图与原口径等价）；今日口径只认当日捕获的行（同上）
  const latestSq = db
    .selectDistinctOn([temuSalesOverviews.skcId], {
      skcId: temuSalesOverviews.skcId,
      capturedAt: temuSalesOverviews.capturedAt,
      todaySalesVolume: temuSalesOverviews.todaySalesVolume,
      last7DaysSalesVolume: temuSalesOverviews.last7DaysSalesVolume,
      last30DaysSalesVolume: temuSalesOverviews.last30DaysSalesVolume,
      warehouseAvailableStock: temuSalesOverviews.warehouseAvailableStock,
      shippedStock: temuSalesOverviews.shippedStock,
      availableSaleDays: temuSalesOverviews.availableSaleDays,
      priceDetail: temuSalesOverviews.priceDetail,
      overview: temuSalesOverviews.overview,
      category: temuSalesOverviews.category,
      hotFlag: sql<boolean>`(${temuSalesOverviews.overview} ->> 'hotTag') = 'true'`.as("hotFlag"),
    })
    .from(temuSalesOverviews)
    .where(
      and(inArray(temuSalesOverviews.storeId, storeIds), inArray(temuSalesOverviews.skcId, ids)),
    )
    .orderBy(
      temuSalesOverviews.skcId,
      desc(temuSalesOverviews.capturedAt),
      desc(temuSalesOverviews.id),
    )
    .as("latest_skc")
  const todayStart = startOfToday()
  const [latestRows, historyRows] = await Promise.all([
    db
      .select({
        skcId: latestSq.skcId,
        capturedAt: sql<string>`max(${latestSq.capturedAt})`,
        last7DaysSalesVolume: sql<number | null>`max(${latestSq.last7DaysSalesVolume})`,
        last30DaysSalesVolume: sql<number | null>`max(${latestSq.last30DaysSalesVolume})`,
        todaySalesVolume: sql<string>`coalesce(sum(case when ${gte(latestSq.capturedAt, todayStart)} then coalesce(${latestSq.todaySalesVolume}, 0) else 0 end), 0)`,
        warehouseAvailableStock: sql<string>`coalesce(sum(${latestSq.warehouseAvailableStock}), 0)`,
        shippedStock: sql<string>`coalesce(sum(${latestSq.shippedStock}), 0)`,
        availableSaleDays: sql<string | null>`max(${latestSq.availableSaleDays})`,
        hotTag: sql<boolean>`bool_or(${latestSq.hotFlag})`,
        // 跨店同 SKC 时取最新批次所在店的整份 SKU 明细与 overview
        priceDetail: sql<TemuSkuDetailRow[] | null>`(array_agg(${latestSq.priceDetail} order by ${latestSq.capturedAt} desc))[1]`,
        overview: sql<Record<string, unknown> | null>`(array_agg(${latestSq.overview} order by ${latestSq.capturedAt} desc))[1]`,
        category: sql<string | null>`(array_agg(${latestSq.category} order by ${latestSq.capturedAt} desc) filter (where ${latestSq.category} is not null))[1]`,
      })
      .from(latestSq)
      .groupBy(latestSq.skcId),
    db
      .select({
        skcId: temuSalesOverviews.skcId,
        storeId: temuSalesOverviews.storeId,
        todaySalesVolume: temuSalesOverviews.todaySalesVolume,
        capturedAt: temuSalesOverviews.capturedAt,
      })
      .from(temuSalesOverviews)
      .where(
        and(
          inArray(temuSalesOverviews.storeId, storeIds),
          inArray(temuSalesOverviews.skcId, ids),
          gte(temuSalesOverviews.capturedAt, since),
        ),
      ),
  ])

  const latest: TemuProductSalesInfo["latest"] = {}
  // SKU 级申报价（price.list.get 回填的 sku_map 列）：salesv2 SKU 明细的
  // supplierPrice 实测已不返回，展开子表价格由此合并
  const priceSkuIds = [
    ...new Set(
      latestRows.flatMap((r) =>
        (Array.isArray(r.priceDetail) ? r.priceDetail : [])
          .map((s) => (s.productSkuId != null ? String(s.productSkuId) : null))
          .filter((v): v is string => !!v),
      ),
    ),
  ]
  const skuPriceMap = new Map<string, number>()
  if (priceSkuIds.length > 0) {
    const priceRows = await db
      .select({ skuId: temuSkuMaps.skuId, supplierPrice: temuSkuMaps.supplierPrice })
      .from(temuSkuMaps)
      .where(
        and(inArray(temuSkuMaps.storeId, storeIds), inArray(temuSkuMaps.skuId, priceSkuIds)),
      )
    for (const p of priceRows) {
      if (p.supplierPrice != null) skuPriceMap.set(p.skuId, p.supplierPrice)
    }
  }
  for (const r of latestRows) {
    const skus = (Array.isArray(r.priceDetail) ? r.priceDetail : []).map((s) => ({
      ...s,
      supplierPrice: s.supplierPrice ?? (s.productSkuId != null ? skuPriceMap.get(String(s.productSkuId)) ?? null : null),
    }))
    const ov = r.overview ?? {}
    const numOv = (k: string): number | null => {
      const v = ov[k]
      return typeof v === "number" && Number.isFinite(v) ? v : null
    }
    const sumSku = (pick: (s: TemuSkuDetailRow) => number | null | undefined) =>
      skus.reduce((acc, s) => acc + (pick(s) ?? 0), 0)
    const inv = (ov.inventoryNumInfo ?? null) as TemuInventoryInfo | null
    // 细分库存实测随 SKU 行返回（SKC 级 overview 不带）：跨 SKU 求和为 SKC 口径；
    // 官方 9 项恒定齐全（无值补 0），供库存数据主值（仓内库存）与悬停逐类展示
    const invKeys: Array<keyof TemuInventoryInfo> = [
      "waitOnShelfNum",
      "warehouseInventoryNum",
      "expectedOccupiedInventoryNum",
      "waitApproveInventoryNum",
      "waitInStock",
      "waitReceiveNum",
      "waitDeliveryInventoryNum",
      "waitQcNum",
      "unavailableWarehouseInventoryNum",
    ]
    const invAgg: TemuInventoryInfo = {}
    let hasInv = false
    for (const k of invKeys) {
      const total = skus.reduce((acc, s) => acc + (s.inventoryNumInfo?.[k] ?? 0), 0)
      invAgg[k] = total
      if (total > 0) hasInv = true
    }
    const stockDays =
      skus.find((s) => s.stockDays != null)?.stockDays ??
      skus.find((s) => s.safeInventoryDays != null)?.safeInventoryDays ??
      null
    latest[r.skcId] = {
      capturedAt: new Date(r.capturedAt).toISOString(),
      todaySalesVolume: Number(r.todaySalesVolume),
      last7DaysSalesVolume: r.last7DaysSalesVolume,
      last30DaysSalesVolume: r.last30DaysSalesVolume,
      warehouseAvailableStock: Number(r.warehouseAvailableStock),
      shippedStock: Number(r.shippedStock),
      availableSaleDays: r.availableSaleDays != null ? Number(r.availableSaleDays) : null,
      hotTag: r.hotTag === true,
      skus,
      leafCategory: r.category?.trim() || null,
      extra: {
        last7DaysSalesVolume: sumSku((s) => s.lastSevenDaysSaleVolume),
        last30DaysSalesVolume: sumSku((s) => s.lastThirtyDaysSaleVolume),
        isFirst: ov.isFirst === true,
        onSalesDurationDays: numOv("onSalesDurationOffline"),
        inCartNumber7d: sumSku((s) => s.inCartNumber7d),
        inCardNumber: sumSku((s) => s.inCardNumber),
        inventoryInfo: hasInv ? invAgg : (inv && typeof inv === "object" ? inv : null),
        stockDays,
        canPurchase: skus.some((s) => s.canPurchase === true),
        illegalReason:
          typeof ov.illegalReason === "string" && ov.illegalReason.trim() !== ""
            ? ov.illegalReason.slice(0, 200)
            : null,
        pictureAuditStatus: numOv("pictureAuditStatus"),
        priceReview: {
          verified: skus.some((s) => s.isVerifyPrice === true),
          reviewStatus: skus.find((s) => s.priceReviewStatus != null)?.priceReviewStatus ?? null,
        },
      },
    }
  }

  // 快照推算序列：分日取最后批次（同 skcId 跨店双落只取最新一侧——错绑残留
  // 不双计；单店视图与原口径一致）。
  // （曾有 temu_sku_sales_daily「直采」表优先分支——该表自插件下线后无任何写入方、
  //  存量止于 2026-09-16，直采优先会让在售 SKC 拿到陈旧/空序列，2026-10-22 移除）
  const dayStoreLatest = new Map<string, { ts: number; vol: number }>()
  for (const r of historyRows) {
    const day = new Date(r.capturedAt).toLocaleDateString("sv-SE", { timeZone: TEMU_TZ })
    const key = `${r.skcId}|${day}`
    const prev = dayStoreLatest.get(key)
    const ts = r.capturedAt.getTime()
    if (prev && prev.ts >= ts) continue
    dayStoreLatest.set(key, { ts, vol: r.todaySalesVolume ?? 0 })
  }
  const series: TemuProductSalesInfo["series"] = {}
  for (const [key, v] of dayStoreLatest) {
    const [skcId, day] = key.split("|")
    const list = series[skcId] || (series[skcId] = [])
    const existing = list.find((p) => p.day === day)
    if (existing) existing.value += v.vol
    else list.push({ day, value: v.vol })
  }
  for (const list of Object.values(series)) {
    list.sort((a, b) => (a.day < b.day ? -1 : 1))
  }
  return { latest, series }
}

export interface TemuAdsRow {
  /** 货品 id（官方报表商品维度） */
  productId: string
  productSkcId: string | null
  productSn: string | null
  productName: string | null
  mainImageUrl: string | null
  /** 主图转存 URL（COS/本地；展示优先于 kwcdn 外链） */
  mainImageCosUrl: string | null
  /** 归属店铺（temu_product 反查；报表列「店铺」展示用） */
  storeId: string | null
  storeName: string | null
  /** 花费（分，ad 推广维度，窗口内求和） */
  adSpend: number | null
  /** 申报价销售额（分，ad 推广维度） */
  orderPayAmt: number | null
  /** ROAS（窗口聚合：销售额÷花费；单行 roas 加总无意义） */
  roas: number | null
  /** 每笔成交花费（分，窗口聚合） */
  transactionCost: number | null
  goodsNum: number | null
  imprCnt: number | null
  clkCnt: number | null
  orderPayCnt: number | null
}

/** 广告商品日报（官方 goods.query 聚合：各商品窗口内求和） */
export interface TemuAdsCards {
  /** 总花费（元） */
  totalSpend: number | null
  /** 申报价销售额（推广维度，元） */
  salesAmount: number | null
  /** 投资回报率 ROAS */
  roas: number | null
  /** 每笔订单成交花费（元） */
  costPerOrder: number | null
}

/** 广告推广 tab（官方 bg.glo.searchrec.ad.reports.* 同步的日报数据） */
export async function getTemuAdsAction(
  storeId?: string,
  range?: number,
  appId?: string,
): Promise<{
  rows: TemuAdsRow[]
  cards: TemuAdsCards
  range: number
  /** 数据截至日（日报最新日期；null = 窗口内无数据） */
  dataThrough: string | null
}> {
  const { enterpriseId } = await temuReportScope(storeId, "temu_ads")
  // 窗口：1=今日（数据截至最近一次同步，worker 15 分钟一轮）/ 7（默认）/ 30
  const days = range === 30 ? 30 : range === 1 ? 1 : 7
  return temuCached(`${enterpriseId}:${storeId ?? "all"}:${appId ?? "all"}:ads:v2:${days}`, () =>
    loadTemuAds(enterpriseId, storeId, days, appId),
  )
}

async function loadTemuAds(
  enterpriseId: string,
  storeId?: string,
  range = 7,
  appId?: string,
) {
  const emptyCards: TemuAdsCards = { totalSpend: null, salesAmount: null, roas: null, costPerOrder: null }
  const storeIds = await resolveStoreIds(enterpriseId, storeId, appId)
  if (storeIds.length === 0) {
    return { rows: [] as TemuAdsRow[], cards: emptyCards, range, dataThrough: null }
  }
  // 窗口按北京时间日界（与同步入库同口径），列出精确日期 inArray 匹配
  const dayStr = (d: Date) => d.toLocaleDateString("sv-SE", { timeZone: TEMU_TZ })
  const window = Array.from({ length: range }, (_, i) => {
    const d = new Date()
    d.setDate(d.getDate() - (range - 1 - i))
    return dayStr(d)
  })

  // —— 商品级：窗口内按商品求和（分口径），花费降序取前 100 ——
  const aggRows = await db
    .select({
      productId: temuAdsProductDailies.productId,
      adSpend: sql<string | null>`sum(${temuAdsProductDailies.adSpend})`,
      orderPayAmt: sql<string | null>`sum(${temuAdsProductDailies.orderPayAmt})`,
      goodsNum: sql<string | null>`sum(${temuAdsProductDailies.goodsNum})`,
      imprCnt: sql<string | null>`sum(${temuAdsProductDailies.imprCnt})`,
      clkCnt: sql<string | null>`sum(${temuAdsProductDailies.clkCnt})`,
      orderPayCnt: sql<string | null>`sum(${temuAdsProductDailies.orderPayCnt})`,
    })
    .from(temuAdsProductDailies)
    .where(
      and(
        inArray(temuAdsProductDailies.storeId, storeIds),
        inArray(temuAdsProductDailies.date, window),
      ),
    )
    .groupBy(temuAdsProductDailies.productId)
    .orderBy(desc(sql`sum(${temuAdsProductDailies.adSpend})`))
    .limit(100)

  // 商品信息（名称/主图/货号/SKC）应用层合并：productId → temu_product 反查
  const productIds = aggRows.map((r) => r.productId)
  const productRows = productIds.length
    ? await db
        .select({
          storeId: temuProducts.storeId,
          productId: temuProducts.productId,
          productSkcId: temuProducts.productSkcId,
          productSn: temuProducts.productSn,
          productName: temuProducts.productName,
          mainImageUrl: temuProducts.mainImageUrl,
          mainImageCosUrl: temuProducts.mainImageCosUrl,
        })
        .from(temuProducts)
        .where(
          and(
            inArray(temuProducts.storeId, storeIds),
            inArray(temuProducts.productId, productIds),
          ),
        )
    : []
  const productBy = new Map<string, (typeof productRows)[number]>()
  for (const p of productRows) {
    if (!p.productId) continue
    const cur = productBy.get(p.productId)
    // 同 productId 多 SKC：优先保留带主图/货号的行
    if (!cur || ((!cur.mainImageUrl || !cur.productSn) && p.mainImageUrl && p.productSn)) {
      productBy.set(p.productId, p)
    }
  }

  // 店铺名映射（报表行「店铺」列）
  const storeNameRows = await db
    .select({ id: temuStores.id, name: temuStores.name })
    .from(temuStores)
    .where(inArray(temuStores.id, storeIds))
  const storeNameBy = new Map(storeNameRows.map((s) => [s.id, s.name]))

  const rows: TemuAdsRow[] = aggRows.map((r) => {
    const p = productBy.get(r.productId)
    const adSpend = r.adSpend != null ? Number(r.adSpend) : null
    const orderPayAmt = r.orderPayAmt != null ? Number(r.orderPayAmt) : null
    const orders = r.orderPayCnt != null ? Number(r.orderPayCnt) : null
    return {
      productId: r.productId,
      productSkcId: p?.productSkcId ?? null,
      productSn: p?.productSn ?? null,
      productName: p?.productName ?? null,
      mainImageUrl: p?.mainImageUrl ?? null,
      mainImageCosUrl: p?.mainImageCosUrl ?? null,
      storeId: p?.storeId ?? null,
      storeName: p?.storeId ? (storeNameBy.get(p.storeId) ?? null) : null,
      adSpend,
      orderPayAmt,
      roas: adSpend != null && adSpend > 0 && orderPayAmt != null
        ? Math.round((orderPayAmt / adSpend) * 100) / 100
        : null,
      transactionCost: adSpend != null && orders != null && orders > 0 ? adSpend / orders : null,
      goodsNum: r.goodsNum != null ? Number(r.goodsNum) : null,
      imprCnt: r.imprCnt != null ? Number(r.imprCnt) : null,
      clkCnt: r.clkCnt != null ? Number(r.clkCnt) : null,
      orderPayCnt: orders,
    }
  })

  // —— 大盘卡：店铺级日报（temu_ads_daily，元口径）优先，无行时商品级全量聚合兜底 ——
  // 【2026-11-18 审计修正】兜底不再复用被 limit(100) 截断的 rows（mall 日行缺失是
  // 真实店常态，卡片曾只含花费 Top-100）；改独立窗口全量聚合（无 groupBy/limit）
  const [mallRows, productTotals] = await Promise.all([
    db
      .select({
        date: temuAdsDailies.date,
        adSpend: sql<string | null>`sum(${temuAdsDailies.adSpend})`,
        gmv: sql<string | null>`sum(${temuAdsDailies.gmv})`,
        orders: sql<string | null>`sum(${temuAdsDailies.orders})`,
      })
      .from(temuAdsDailies)
      .where(and(inArray(temuAdsDailies.storeId, storeIds), inArray(temuAdsDailies.date, window)))
      .groupBy(temuAdsDailies.date),
    db
      .select({
        adSpend: sql<string | null>`sum(${temuAdsProductDailies.adSpend})`,
        orderPayAmt: sql<string | null>`sum(${temuAdsProductDailies.orderPayAmt})`,
        orderPayCnt: sql<string | null>`sum(${temuAdsProductDailies.orderPayCnt})`,
        maxDate: sql<string | null>`max(${temuAdsProductDailies.date})`,
      })
      .from(temuAdsProductDailies)
      .where(
        and(inArray(temuAdsProductDailies.storeId, storeIds), inArray(temuAdsProductDailies.date, window)),
      ),
  ])

  let cards: TemuAdsCards = emptyCards
  if (mallRows.length > 0) {
    const spend = mallRows.reduce((s, r) => s + Number(r.adSpend ?? 0), 0)
    const gmv = mallRows.reduce((s, r) => s + Number(r.gmv ?? 0), 0)
    const orders = mallRows.reduce((s, r) => s + Number(r.orders ?? 0), 0)
    cards = {
      totalSpend: Math.round(spend * 100) / 100,
      salesAmount: Math.round(gmv * 100) / 100,
      roas: spend > 0 ? Math.round((gmv / spend) * 100) / 100 : null,
      costPerOrder: orders > 0 ? Math.round((spend / orders) * 100) / 100 : null,
    }
  } else {
    const t = productTotals[0]
    const spendFen = t?.adSpend != null ? Number(t.adSpend) : null
    const gmvFen = t?.orderPayAmt != null ? Number(t.orderPayAmt) : null
    const orders = t?.orderPayCnt != null ? Number(t.orderPayCnt) : null
    if (spendFen != null || gmvFen != null || orders != null) {
      cards = {
        totalSpend: spendFen != null ? Math.round(spendFen) / 100 : null,
        salesAmount: gmvFen != null ? Math.round(gmvFen) / 100 : null,
        roas: spendFen != null && spendFen > 0 && gmvFen != null ? Math.round((gmvFen / spendFen) * 100) / 100 : null,
        costPerOrder: orders != null && orders > 0 && spendFen != null ? Math.round(spendFen / orders) / 100 : null,
      }
    }
  }

  const dates = mallRows.map((r) => String(r.date)).sort()
  const dataThrough =
    dates.length > 0 ? dates[dates.length - 1]! : productTotals[0]?.maxDate != null
      ? String(productTotals[0]!.maxDate)
      : null
  return { rows, cards, range, dataThrough }
}

// ---------- 店铺管理（企业管理员） ----------

/** 企业侧应用简要列表（TEMU 页应用切换/店铺管理分组用；不含凭证） */
export interface TemuAppBrief {
  id: string
  name: string
  testMode: boolean
  /** 应用下真实店铺数（n/20 上限展示） */
  storeCount: number
}

/** 应用列表（企业隔离；TEMU 页全体可见者使用，仅 id/名称/店铺数） */
export async function listTemuAppsBriefAction(): Promise<TemuAppBrief[]> {
  const ctx = await requireTemuContext()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const apps = await db
    .select({
      id: temuApps.id,
      name: temuApps.name,
      testMode: temuApps.testMode,
    })
    .from(temuApps)
    .where(eq(temuApps.enterpriseId, enterpriseId))
    .orderBy(asc(temuApps.sortOrder), asc(temuApps.createdAt))
  const storeRows = await db
    .select({ appId: temuStores.appId, n: count() })
    .from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false)))
    .groupBy(temuStores.appId)
  const byApp = new Map(storeRows.map((r) => [r.appId, Number(r.n)]))
  return apps.map((a) => ({ ...a, storeCount: byApp.get(a.id) ?? 0 }))
}

/** 店铺写操作前置：校验归属并拒绝演示店铺（演示店铺由系统管理） */
async function requireRealStore(
  enterpriseId: string,
  id: string,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const [row] = await db
    .select({ id: temuStores.id, isDemo: temuStores.isDemo })
    .from(temuStores)
    .where(and(eq(temuStores.id, id), eq(temuStores.enterpriseId, enterpriseId)))
    .limit(1)
  if (!row) return { ok: false, error: "店铺不存在" }
  if (row.isDemo) {
    return { ok: false, error: "演示店铺由系统管理（配置 TEMU 应用后自动移除），无需手动维护" }
  }
  return { ok: true, id: row.id }
}

export async function setTemuShippingMainAction(input: { id: string; selected: boolean }) {
  const { enterpriseId } = getCurrentEnterpriseScope(await requireStoreAdmin())
  const { id, selected } = z.object({ id: z.string().uuid(), selected: z.boolean() }).parse(input)
  await db.transaction(async tx => {
    const [app] = await tx.select({ id: temuApps.id }).from(temuApps)
      .innerJoin(temuStores, eq(temuStores.appId, temuApps.id))
      .where(and(eq(temuStores.id, id), eq(temuStores.enterpriseId, enterpriseId),
        eq(temuApps.enterpriseId, enterpriseId), eq(temuStores.isDemo, false)))
      .for("update", { of: temuApps })
    if (!app) throw new Error("该店铺未归属本企业的 TEMU 主体")
    if (selected) await tx.update(temuStores).set({ isShippingMain: false })
      .where(and(eq(temuStores.appId, app.id), eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isShippingMain, true)))
    const updated = await tx.update(temuStores).set({ isShippingMain: selected })
      .where(and(eq(temuStores.id, id), eq(temuStores.appId, app.id), eq(temuStores.enterpriseId, enterpriseId)))
      .returning({ id: temuStores.id })
    if (!updated.length) throw new Error("店铺已变更，请刷新后重试")
  })
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true as const }
}

export async function createTemuStoreAction(input: {
  appId: string
  name: string
  mallId?: string
  mallName?: string
}): Promise<{ ok: boolean; error?: string; store?: { id: string; name: string } }> {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const data = createTemuStoreSchema.parse(input)
  // 应用归属校验
  const [app] = await db
    .select({ id: temuApps.id })
    .from(temuApps)
    .where(and(eq(temuApps.id, data.appId), eq(temuApps.enterpriseId, enterpriseId)))
    .limit(1)
  if (!app) return { ok: false, error: "所属应用不存在，请刷新后重试" }
  // 单应用 20 店铺上限
  const countRows = await db
    .select({ n: count() })
    .from(temuStores)
    .where(and(eq(temuStores.appId, data.appId), eq(temuStores.isDemo, false)))
  if (Number(countRows[0]?.n ?? 0) >= MAX_STORES_PER_APP) {
    return { ok: false, error: `该应用下店铺已达上限（${MAX_STORES_PER_APP} 家），请先删除部分店铺或选择其他应用` }
  }
  const [row] = await db
    .insert(temuStores)
    .values({
      enterpriseId,
      appId: data.appId,
      name: data.name,
      mallId: data.mallId || null,
      mallName: data.mallName || null,
    })
    .returning({ id: temuStores.id, name: temuStores.name })
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true, store: row }
}

/** setTemuStoreTokenAction 的身份比对结论（needConfirm 时随错误一并返回，前端弹确认） */
export interface TemuTokenIdentityMismatch {
  /** 当前店铺已绑定的 mall */
  currentMallId?: string
  currentMallName?: string
  /** 新 token 实际归属的 mall */
  newMallId?: string
  newMallName?: string
  /** 新 token 归属 mall 已被同企业其他店铺占用时的店铺名 */
  conflictStoreName?: string
  /** 面向用户的比对说明 */
  detail: string
}

/**
 * 录入/更新店铺 access_token（卖家中心授权页复制，自研应用 365 天有效）。
 * 【防错绑】保存前先探测 token 真实归属（全托/半托 + mallId/mallName）并与
 * 店铺当前身份比对：①店铺已绑定 mallId 且新 token 归属不同 mall；②新 mallId
 * 已被同企业其他店铺占用——两种情况都返回 needConfirm 由用户确认后才落库
 * （历史上店铺 A 错录店铺 B 的 token 零拦截，导致 B 的数据落进 A 名下）。
 * 探测失败直接报错，token 不落库。
 */
export async function setTemuStoreTokenAction(input: {
  id: string
  accessToken: string
  /** 身份比对不一致时用户已在确认弹窗点击「仍要绑定」 */
  confirmIdentityMismatch?: boolean
}): Promise<
  | { ok: true; mallType?: "full" | "semi"; mallId?: string }
  | { ok: false; error: string }
  | { ok: false; needConfirm: true; mismatch: TemuTokenIdentityMismatch; error: string }
> {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const id = String(input.id || "")
  const accessToken = String(input.accessToken || "").trim()
  if (!/^[0-9a-z]{32,128}$/i.test(accessToken)) {
    return { ok: false, error: "access_token 格式不正确（应为卖家中心复制的授权令牌）" }
  }
  const guard = await requireRealStore(enterpriseId, id)
  if (!guard.ok) return { ok: false, error: guard.error }
  const [store] = await db
    .select()
    .from(temuStores)
    .where(and(eq(temuStores.id, id), eq(temuStores.enterpriseId, enterpriseId)))
    .limit(1)
  if (!store) return { ok: false, error: "店铺不存在" }

  // 先探测后保存：验证不过/身份存疑都不动库
  const probed = await probeStoreTokenIdentity(store, accessToken)
  if (!probed.ok) return { ok: false, error: probed.error }
  const { mallType, mallId: newMallId, mallName: newMallName } = probed.identity

  let mismatch: TemuTokenIdentityMismatch | null = null
  if (newMallId) {
    // ② 新 token 归属 mall 已被同企业其他非演示店铺占用（错绑事故的直接形态）
    const conflicts = await db
      .select({ id: temuStores.id, name: temuStores.name })
      .from(temuStores)
      .where(
        and(
          eq(temuStores.enterpriseId, enterpriseId),
          eq(temuStores.mallId, newMallId),
          eq(temuStores.isDemo, false),
        ),
      )
    const conflict = conflicts.find((c) => c.id !== id)
    if (conflict) {
      mismatch = {
        newMallId,
        newMallName,
        conflictStoreName: conflict.name,
        detail: `该 token 属于 mall「${newMallName ?? newMallId}」，而此 mall 已绑定在店铺「${conflict.name}」名下`,
      }
    }
    // ① 店铺此前绑定的 mall 与新 token 归属不一致（换了店铺的 token）
    if (!mismatch && store.mallId && store.mallId !== newMallId) {
      mismatch = {
        currentMallId: store.mallId,
        currentMallName: store.mallName ?? undefined,
        newMallId,
        newMallName,
        detail: `该 token 属于 mall「${newMallName ?? newMallId}」，与店铺当前绑定的 mall「${store.mallName ?? store.mallId}」不一致`,
      }
    }
  }
  if (mismatch && !input.confirmIdentityMismatch) {
    return {
      ok: false,
      needConfirm: true,
      mismatch,
      error: `${mismatch.detail}，请确认是否仍要绑定到店铺「${store.name}」`,
    }
  }

  const rows = await db
    .update(temuStores)
    .set({
      accessTokenEncrypted: encrypt(accessToken),
      tokenState: "active",
      tokenExpiresAt: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      ...(mallType ? { mallType } : {}),
      ...(newMallId ? { mallId: newMallId } : {}),
      ...(newMallName ? { mallName: newMallName } : {}),
      updatedAt: sql`now()`,
    })
    .where(and(eq(temuStores.id, id), eq(temuStores.enterpriseId, enterpriseId)))
    .returning({ id: temuStores.id })
  if (rows.length === 0) throw new Error("店铺不存在")

  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true, mallType, mallId: newMallId }
}

/**
 * 手动触发单店同步：只做前置校验并置排队标记（sync_requested_at），
 * worker tick 认领后后台执行。单店全量同步含官方限速冷却实测要数分钟，
 * 在 HTTP 请求内同步等待会被前置反代超时掐断返回 HTML 504，
 * 前端即报 "An unexpected response was received from the server."
 */
export async function syncTemuStoreAction(
  input: { id: string },
): Promise<{ ok: boolean; skipped?: string; queued?: boolean; requestId?: string; appended?: boolean }> {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const id = String(input.id || "")
  const guard = await requireRealStore(enterpriseId, id)
  if (!guard.ok) return { ok: false, skipped: guard.error }
  const [store] = await db.select().from(temuStores).where(eq(temuStores.id, guard.id)).limit(1)
  const pre = syncStorePreflight(store)
  if (!pre.ok) return { ok: false, skipped: pre.reason }
  if (store.tokenState === "invalid") {
    return { ok: false, skipped: "token 已失效，请重新录入后再同步" }
  }
  // 应用关联/token 解密预检（纯 DB+解密无网络调用）：不可恢复的问题排队前立刻反馈
  const built = await getTemuCallContext(store)
  if ("error" in built) return { ok: false, skipped: built.error }
  const [pending] = await db.update(temuStores).set({
    syncRequestedAt: sql`coalesce(${temuStores.syncRequestedAt}, now())`,
    syncPendingId: sql`coalesce(${temuStores.syncPendingId}, gen_random_uuid())`,
    updatedAt: new Date(),
  }).where(and(eq(temuStores.id, guard.id), eq(temuStores.enterpriseId, enterpriseId),
    eq(temuStores.enabled, true), eq(temuStores.isDemo, false), sql`${temuStores.tokenState} <> 'invalid'`))
    .returning({ id: temuStores.syncPendingId, startedAt: temuStores.syncStartedAt })
  if (!pending?.id) return { ok: false, skipped: "店铺状态已变化，请刷新" }
  revalidatePath("/temu")
  return { ok: true, queued: true, requestId: pending.id, appended: !!pending.startedAt }
}

/** 拉取指定手动轮次的回执，常规轮次和后续轮次不能替代该结果。 */
export async function refreshTemuStoresAction(requestIds: string[] = []) {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const ids = z.array(z.string().uuid()).parse(requestIds)
  const receipts = ids.length ? await db.select({ id: temuSyncReceipts.id, storeId: temuSyncReceipts.storeId,
    status: temuSyncReceipts.status }).from(temuSyncReceipts)
    .innerJoin(temuStores, eq(temuSyncReceipts.storeId, temuStores.id))
    .where(and(eq(temuStores.enterpriseId, enterpriseId), inArray(temuSyncReceipts.id, ids))) : []
  revalidatePath("/temu")
  return { ok: true, receipts }
}

/** 同步开关（关掉后不参与定时轮询，手动同步不受影响） */
export async function toggleTemuStoreSyncAction(input: { id: string; syncEnabled: boolean }) {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const { id, syncEnabled } = toggleTemuStoreSyncSchema.parse(input)
  const guard = await requireRealStore(enterpriseId, id)
  if (!guard.ok) throw new Error(guard.error)
  const rows = await db
    .update(temuStores)
    .set({ syncEnabled, updatedAt: sql`now()` })
    .where(and(eq(temuStores.id, id), eq(temuStores.enterpriseId, enterpriseId)))
    .returning({ id: temuStores.id })
  if (rows.length === 0) throw new Error("店铺不存在")
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true }
}

/** 编辑店铺名称 / mallId 绑定（插件多店巡检按 mallId 归属，改完插件侧自动同步） */
export async function updateTemuStoreAction(input: {
  id: string
  name?: string
  mallId?: string | null
  mallName?: string | null
}) {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const data = updateTemuStoreSchema.parse(input)
  const { id, ...patch } = data
  const guard = await requireRealStore(enterpriseId, id)
  if (!guard.ok) throw new Error(guard.error)
  const set: Record<string, unknown> = { updatedAt: sql`now()` }
  if (patch.name !== undefined) set.name = patch.name
  if (patch.mallId !== undefined) set.mallId = patch.mallId || null
  if (patch.mallName !== undefined) set.mallName = patch.mallName || null
  const rows = await db
    .update(temuStores)
    .set(set)
    .where(and(eq(temuStores.id, id), eq(temuStores.enterpriseId, enterpriseId)))
    .returning({ id: temuStores.id })
  if (rows.length === 0) throw new Error("店铺不存在")
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true }
}

export async function toggleTemuStoreAction(input: { id: string; enabled: boolean }) {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const { id, enabled } = toggleTemuStoreSchema.parse(input)
  const guard = await requireRealStore(enterpriseId, id)
  if (!guard.ok) throw new Error(guard.error)
  const rows = await db
    .update(temuStores)
    .set({ enabled, updatedAt: sql`now()` })
    .where(and(eq(temuStores.id, id), eq(temuStores.enterpriseId, enterpriseId)))
    .returning({ id: temuStores.id })
  if (rows.length === 0) throw new Error("店铺不存在")
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true }
}

export async function deleteTemuStoreAction(input: { id: string }) {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const { id } = deleteTemuStoreSchema.parse(input)
  const guard = await requireRealStore(enterpriseId, id)
  if (!guard.ok) throw new Error(guard.error)
  const rows = await db
    .delete(temuStores)
    .where(and(eq(temuStores.id, id), eq(temuStores.enterpriseId, enterpriseId)))
    .returning({ id: temuStores.id })
  if (rows.length === 0) throw new Error("店铺不存在")
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true }
}

/**
 * 清空单店全部采集数据（保留店铺本身与 token）：用于重新同步验证。
 * 官方 API 定时同步会在下次轮询时全量重建数据。
 */
export async function clearTemuStoreDataAction(input: { id: string }) {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const { id } = deleteTemuStoreSchema.parse(input)
  const guard = await requireRealStore(enterpriseId, id)
  if (!guard.ok) throw new Error(guard.error)
  const counts: Record<string, number> = {}
  await db.transaction(async (tx) => {
    await tx.delete(temuSyncSourceStates).where(eq(temuSyncSourceStates.storeId, id))
    counts["temu_metric_snapshot"] = (
      await tx.delete(temuMetricSnapshots).where(eq(temuMetricSnapshots.storeId, id)).returning({ id: temuMetricSnapshots.id })
    ).length
    counts["temu_sales_overview"] = (
      await tx.delete(temuSalesOverviews).where(eq(temuSalesOverviews.storeId, id)).returning({ id: temuSalesOverviews.id })
    ).length
    counts["temu_product"] = (
      await tx.delete(temuProducts).where(eq(temuProducts.storeId, id)).returning({ id: temuProducts.id })
    ).length
    counts["temu_product_flow"] = (
      await tx.delete(temuProductFlows).where(eq(temuProductFlows.storeId, id)).returning({ id: temuProductFlows.id })
    ).length
    counts["temu_product_ads"] = (
      await tx.delete(temuProductAds).where(eq(temuProductAds.storeId, id)).returning({ id: temuProductAds.id })
    ).length
    counts["temu_ads_daily"] = (
      await tx.delete(temuAdsDailies).where(eq(temuAdsDailies.storeId, id)).returning({ id: temuAdsDailies.id })
    ).length
    counts["temu_ads_product_daily"] = (
      await tx.delete(temuAdsProductDailies).where(eq(temuAdsProductDailies.storeId, id)).returning({ id: temuAdsProductDailies.id })
    ).length
    counts["temu_sku_sales_daily"] = (
      await tx.delete(temuSkuSalesDailies).where(eq(temuSkuSalesDailies.storeId, id)).returning({ id: temuSkuSalesDailies.id })
    ).length
    counts["temu_sku_map"] = (
      await tx.delete(temuSkuMaps).where(eq(temuSkuMaps.storeId, id)).returning({ id: temuSkuMaps.id })
    ).length
    counts["temu_activity"] = (
      await tx.delete(temuActivities).where(eq(temuActivities.storeId, id)).returning({ id: temuActivities.id })
    ).length
    counts["temu_ingest_log"] = (
      await tx.delete(temuIngestLogs).where(eq(temuIngestLogs.storeId, id)).returning({ id: temuIngestLogs.id })
    ).length
    // 发货域（0079 批次起落库）：包裹先清再清发货单；清空后下轮同步因空表自动全窗重建
    counts["temu_ship_package"] = (
      await tx.delete(temuShipPackages).where(eq(temuShipPackages.storeId, id)).returning({ id: temuShipPackages.id })
    ).length
    counts["temu_ship_order"] = (
      await tx.delete(temuShipOrders).where(eq(temuShipOrders.storeId, id)).returning({ id: temuShipOrders.id })
    ).length
  })
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true, counts }
}

// ---------- 错绑残留数据体检（token 曾绑错 mall 的治理工具） ----------

/**
 * 残留判定阈值：跨店双落的同一键（skcId / 发货单号），行时间落后该键全店
 * 最新值超过 48h 视为「冻结残留」（正确归属店持续同步刷新，错绑店换 token
 * 后不再返回该数据 → lastSeenAt/capturedAt 冻结）。两侧时间接近时不判定
 * （可能均为正常历史冻结，宁漏勿删）。
 */
const RESIDUAL_STALE_MS = 48 * 3600 * 1000

/** 单店铺的残留键集合（清理按 (店铺, 键) 精确删除） */
interface ResidualStorePlan {
  storeId: string
  storeName: string
  skcIds: Set<string>
  productIds: Set<string>
  goodsIds: Set<string>
  skuIds: Set<string>
  /** 残留商品行样例货号（≤5，检测弹窗展示） */
  sampleSns: string[]
  /** 残留行最晚 lastSeenAt（冻结时刻） */
  staleSince: Date | null
}

/** 检测/清理共用：计算企业内错绑残留计划（跨店双落 + 冻结判定） */
async function collectTemuResidual(enterpriseId: string): Promise<{
  mallConflicts: { mallId: string; stores: string[] }[]
  plans: ResidualStorePlan[]
}> {
  // 同 mallId 多店绑定预警（错绑的根形态：两个店铺行指向同一 mall）
  const storeRows = await db
    .select({ id: temuStores.id, name: temuStores.name, mallId: temuStores.mallId })
    .from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false)))
  const byMall = new Map<string, string[]>()
  for (const s of storeRows) {
    if (!s.mallId) continue
    const list = byMall.get(s.mallId) ?? []
    list.push(s.name)
    byMall.set(s.mallId, list)
  }
  const mallConflicts = [...byMall.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([mallId, stores]) => ({ mallId, stores }))

  const storeIds = storeRows.map((s) => s.id)
  const nameOf = new Map(storeRows.map((s) => [s.id, s.name]))
  if (storeIds.length < 2) return { mallConflicts, plans: [] }

  // —— 商品：同 skcId 跨店双落 → 冻结侧为残留 ——
  const dupSkcs = await db
    .select({ skcId: temuProducts.productSkcId })
    .from(temuProducts)
    .where(inArray(temuProducts.storeId, storeIds))
    .groupBy(temuProducts.productSkcId)
    .having(sql`count(distinct ${temuProducts.storeId}) > 1`)
  const plansByStore = new Map<string, ResidualStorePlan>()
  const planOf = (storeId: string): ResidualStorePlan => {
    let p = plansByStore.get(storeId)
    if (!p) {
      p = {
        storeId,
        storeName: nameOf.get(storeId) ?? storeId,
        skcIds: new Set(),
        productIds: new Set(),
        goodsIds: new Set(),
        skuIds: new Set(),
        sampleSns: [],
        staleSince: null,
      }
      plansByStore.set(storeId, p)
    }
    return p
  }
  if (dupSkcs.length > 0) {
    const dupIds = dupSkcs.map((d) => d.skcId)
    const rows = await db
      .select({
        storeId: temuProducts.storeId,
        productSkcId: temuProducts.productSkcId,
        productId: temuProducts.productId,
        goodsId: temuProducts.goodsId,
        productSn: temuProducts.productSn,
        lastSeenAt: temuProducts.lastSeenAt,
      })
      .from(temuProducts)
      // skcId 是平台全局编号，须限定本企业店集，外店同 skcId 的更新鲜行
      // 会抬高 maxSeenOf，把本企业正常行误判成冻结残留
      .where(and(inArray(temuProducts.storeId, storeIds), inArray(temuProducts.productSkcId, dupIds)))
    const maxSeenOf = new Map<string, number>()
    for (const r of rows) {
      maxSeenOf.set(
        r.productSkcId,
        Math.max(maxSeenOf.get(r.productSkcId) ?? 0, r.lastSeenAt.getTime()),
      )
    }
    for (const r of rows) {
      const maxSeen = maxSeenOf.get(r.productSkcId) ?? 0
      if (r.lastSeenAt.getTime() >= maxSeen - RESIDUAL_STALE_MS) continue // 活跃行/双侧同冻结：不判定
      const plan = planOf(r.storeId)
      plan.skcIds.add(r.productSkcId)
      if (r.productId) plan.productIds.add(r.productId)
      if (r.goodsId) plan.goodsIds.add(r.goodsId)
      if (r.productSn && plan.sampleSns.length < 5 && !plan.sampleSns.includes(r.productSn)) {
        plan.sampleSns.push(r.productSn)
      }
      if (!plan.staleSince || r.lastSeenAt > plan.staleSince) plan.staleSince = r.lastSeenAt
    }
  }

  // 发货单不参与错绑残留判定：官方 shiporderv2 同主体跨店可见，同一物理发货单
  // 在主体内各店各落一行是设计使然（读侧已有跨店 NOT EXISTS 去重），与错绑无关；
  // 商品域（goods.list 按 mall 隔离）跨店双落才是错绑形态。

  // —— SKU 映射：残留 (店, skc) 命中的 skuId（连带 SKU 日序列） ——
  for (const plan of plansByStore.values()) {
    if (plan.skcIds.size === 0) continue
    const skuRows = await db
      .select({ skuId: temuSkuMaps.skuId })
      .from(temuSkuMaps)
      .where(
        and(eq(temuSkuMaps.storeId, plan.storeId), inArray(temuSkuMaps.skcId, [...plan.skcIds])),
      )
    for (const s of skuRows) plan.skuIds.add(s.skuId)
  }

  return { mallConflicts, plans: [...plansByStore.values()] }
}

/** 残留体检结果（检测弹窗展示；clean 按同口径重算后删除） */
export interface TemuResidualReport {
  /** 同 mallId 绑定在多个店铺（配置错误预警，需人工处理，不在自动清理范围） */
  mallConflicts: { mallId: string; stores: string[] }[]
  /** 各店铺残留汇总 */
  stores: {
    storeId: string
    storeName: string
    productCount: number
    skuCount: number
    sampleSns: string[]
    staleSince: string | null
  }[]
  /** 各表待清理行数 */
  tableCounts: Record<string, number>
  hasResidual: boolean
}

/** 检测企业内错绑残留数据（店铺管理「数据体检」；admin） */
export async function detectTemuResidualDataAction(): Promise<TemuResidualReport> {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const { mallConflicts, plans } = await collectTemuResidual(enterpriseId)

  const tableCounts: Record<string, number> = {}
  // 多店循环会对同名表多次计数，累加（与 clean 侧 bump 同口径），勿覆盖
  const addCount = async (table: string, q: Promise<{ n: number }[]>) => {
    tableCounts[table] = (tableCounts[table] ?? 0) + Number((await q)[0]?.n ?? 0)
  }
  const storeSummary: TemuResidualReport["stores"] = []
  for (const p of plans) {
    storeSummary.push({
      storeId: p.storeId,
      storeName: p.storeName,
      productCount: p.skcIds.size,
      skuCount: p.skuIds.size,
      sampleSns: p.sampleSns,
      staleSince: p.staleSince ? p.staleSince.toISOString() : null,
    })
    if (p.skcIds.size > 0) {
      const skcs = [...p.skcIds]
      await addCount(
        "temu_product",
        db
          .select({ n: count() })
          .from(temuProducts)
          .where(and(eq(temuProducts.storeId, p.storeId), inArray(temuProducts.productSkcId, skcs))),
      )
      await addCount(
        "temu_sales_overview",
        db
          .select({ n: count() })
          .from(temuSalesOverviews)
          .where(and(eq(temuSalesOverviews.storeId, p.storeId), inArray(temuSalesOverviews.skcId, skcs))),
      )
      await addCount(
        "temu_product_ads",
        db
          .select({ n: count() })
          .from(temuProductAds)
          .where(
            and(
              eq(temuProductAds.storeId, p.storeId),
              or(
                inArray(temuProductAds.skcId, skcs),
                p.goodsIds.size > 0 ? inArray(temuProductAds.goodsId, [...p.goodsIds]) : sql`false`,
              ),
            ),
          ),
      )
      await addCount(
        "temu_sku_map",
        db
          .select({ n: count() })
          .from(temuSkuMaps)
          .where(and(eq(temuSkuMaps.storeId, p.storeId), inArray(temuSkuMaps.skcId, skcs))),
      )
      await addCount(
        "temu_priority_link",
        db
          .select({ n: count() })
          .from(temuPriorityLinks)
          .where(
            and(
              eq(temuPriorityLinks.enterpriseId, enterpriseId),
              eq(temuPriorityLinks.storeId, p.storeId),
              inArray(temuPriorityLinks.productSkcId, skcs),
            ),
          ),
      )
      await addCount(
        "temu_stop_replenish_link",
        db
          .select({ n: count() })
          .from(temuStopReplenishLinks)
          .where(
            and(
              eq(temuStopReplenishLinks.enterpriseId, enterpriseId),
              eq(temuStopReplenishLinks.storeId, p.storeId),
              inArray(temuStopReplenishLinks.productSkcId, skcs),
            ),
          ),
      )
    }
    if (p.goodsIds.size > 0) {
      await addCount(
        "temu_product_flow",
        db
          .select({ n: count() })
          .from(temuProductFlows)
          .where(
            and(eq(temuProductFlows.storeId, p.storeId), inArray(temuProductFlows.goodsId, [...p.goodsIds])),
          ),
      )
    }
    if (p.skuIds.size > 0) {
      await addCount(
        "temu_sku_sales_daily",
        db
          .select({ n: count() })
          .from(temuSkuSalesDailies)
          .where(
            and(eq(temuSkuSalesDailies.storeId, p.storeId), inArray(temuSkuSalesDailies.skuId, [...p.skuIds])),
          ),
      )
    }
    if (p.productIds.size > 0) {
      await addCount(
        "temu_ads_product_daily",
        db
          .select({ n: count() })
          .from(temuAdsProductDailies)
          .where(
            and(
              eq(temuAdsProductDailies.storeId, p.storeId),
              inArray(temuAdsProductDailies.productId, [...p.productIds]),
            ),
          ),
      )
    }
  }

  const hasResidual =
    plans.length > 0 && plans.some((p) => p.skcIds.size > 0 || p.skuIds.size > 0)
  return { mallConflicts, stores: storeSummary, tableCounts, hasResidual }
}

/**
 * 清理错绑残留数据（检测口径重算后按 (店铺, 键) 精确删除；admin）。
 * 只删商品域「跨店双落且时间冻结」的行——正确归属店的行不动；发货单跨店
 * 双落是官方同主体跨店可见的设计（读侧已去重）不在清理范围；店铺级日报
 * （temu_ads_daily/metric_snapshot 等聚合表）无法归因不自动清理。
 */
export async function cleanTemuResidualDataAction(): Promise<{
  ok: boolean
  error?: string
  counts?: Record<string, number>
}> {
  const ctx = await requireStoreAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const { plans } = await collectTemuResidual(enterpriseId)
  const counts: Record<string, number> = {}
  await db.transaction(async (tx) => {
    for (const p of plans) {
      const bump = (table: string, n: number) => {
        counts[table] = (counts[table] ?? 0) + n
      }
      if (p.skcIds.size > 0) {
        const skcs = [...p.skcIds]
        bump(
          "temu_product",
          (
            await tx
              .delete(temuProducts)
              .where(and(eq(temuProducts.storeId, p.storeId), inArray(temuProducts.productSkcId, skcs)))
              .returning({ id: temuProducts.id })
          ).length,
        )
        bump(
          "temu_sales_overview",
          (
            await tx
              .delete(temuSalesOverviews)
              .where(and(eq(temuSalesOverviews.storeId, p.storeId), inArray(temuSalesOverviews.skcId, skcs)))
              .returning({ id: temuSalesOverviews.id })
          ).length,
        )
        if (p.goodsIds.size > 0) {
          bump(
            "temu_product_flow",
            (
              await tx
                .delete(temuProductFlows)
                .where(
                  and(
                    eq(temuProductFlows.storeId, p.storeId),
                    inArray(temuProductFlows.goodsId, [...p.goodsIds]),
                  ),
                )
                .returning({ id: temuProductFlows.id })
            ).length,
          )
        }
        bump(
          "temu_product_ads",
          (
            await tx
              .delete(temuProductAds)
              .where(
                and(
                  eq(temuProductAds.storeId, p.storeId),
                  or(
                    inArray(temuProductAds.skcId, skcs),
                    p.goodsIds.size > 0
                      ? inArray(temuProductAds.goodsId, [...p.goodsIds])
                      : sql`false`,
                  ),
                ),
              )
              .returning({ id: temuProductAds.id })
          ).length,
        )
        bump(
          "temu_sku_map",
          (
            await tx
              .delete(temuSkuMaps)
              .where(and(eq(temuSkuMaps.storeId, p.storeId), inArray(temuSkuMaps.skcId, skcs)))
              .returning({ id: temuSkuMaps.id })
          ).length,
        )
        if (p.skuIds.size > 0) {
          bump(
            "temu_sku_sales_daily",
            (
              await tx
                .delete(temuSkuSalesDailies)
                .where(
                  and(
                    eq(temuSkuSalesDailies.storeId, p.storeId),
                    inArray(temuSkuSalesDailies.skuId, [...p.skuIds]),
                  ),
                )
                .returning({ id: temuSkuSalesDailies.id })
            ).length,
          )
        }
        if (p.productIds.size > 0) {
          bump(
            "temu_ads_product_daily",
            (
              await tx
                .delete(temuAdsProductDailies)
                .where(
                  and(
                    eq(temuAdsProductDailies.storeId, p.storeId),
                    inArray(temuAdsProductDailies.productId, [...p.productIds]),
                  ),
                )
                .returning({ id: temuAdsProductDailies.id })
            ).length,
          )
        }
        bump(
          "temu_priority_link",
          (
            await tx
              .delete(temuPriorityLinks)
              .where(
                and(
                  eq(temuPriorityLinks.enterpriseId, enterpriseId),
                  eq(temuPriorityLinks.storeId, p.storeId),
                  inArray(temuPriorityLinks.productSkcId, skcs),
                ),
              )
              .returning({ id: temuPriorityLinks.id })
          ).length,
        )
        bump(
          "temu_stop_replenish_link",
          (
            await tx
              .delete(temuStopReplenishLinks)
              .where(
                and(
                  eq(temuStopReplenishLinks.enterpriseId, enterpriseId),
                  eq(temuStopReplenishLinks.storeId, p.storeId),
                  inArray(temuStopReplenishLinks.productSkcId, skcs),
                ),
              )
              .returning({ id: temuStopReplenishLinks.id })
          ).length,
        )
      }
    }
  })
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true, counts }
}

/** 企业 → 店铺 id 列表（store/app 过滤可选；店铺管理双层隔离的锚点。
 *  appId 与 enterpriseId 双条件取交集，跨企业 app id 交集为空不泄数据） */
async function resolveStoreIds(
  enterpriseId: string,
  storeId?: string,
  appId?: string,
): Promise<string[]> {
  const conds = [eq(temuStores.enterpriseId, enterpriseId)]
  if (storeId) conds.push(eq(temuStores.id, storeId))
  if (appId) conds.push(eq(temuStores.appId, appId))
  const rows = await db.select({ id: temuStores.id }).from(temuStores).where(and(...conds))
  return rows.map((r) => r.id)
}

// ---------- 优先发货链接标记（本地自建，迁移 0094；官方无对应接口） ----------

/** 优先发货链接集合（商品信息页设置菜单/备货页标记列/发货台库存参考列共用） */
export async function getPriorityShipLinksAction(
  storeId?: string,
): Promise<{ skcIds: string[] }> {
  const ctx = await requireTemuContext("temu_products", "temu_purchase", "temu_ship")
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const conds = [eq(temuPriorityLinks.enterpriseId, enterpriseId)]
  if (storeId) conds.push(eq(temuPriorityLinks.storeId, storeId))
  const rows = await db
    .select({ skcId: temuPriorityLinks.productSkcId })
    .from(temuPriorityLinks)
    .where(and(...conds))
  return { skcIds: rows.map((r) => r.skcId) }
}

/** 设为优先发货（幂等：唯一约束 (企业,店,SKC)，重复设置只更新快照字段） */
export async function setPriorityShipAction(input: {
  storeId: string
  productSkcId: string
  productSn?: string | null
  productName?: string | null
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const ctx = await requireEnterpriseContext()
  const denied = temuAccessError(ctx, "temu_products")
  if (denied) return { ok: false, error: denied }
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const skcId = String(input.productSkcId || "").trim().slice(0, 32)
  if (!skcId) return { ok: false, error: "缺少 SKC 编号" }
  // 店铺归属校验（防跨企业越权写标记）
  const [store] = await db
    .select({ id: temuStores.id })
    .from(temuStores)
    .where(and(eq(temuStores.id, input.storeId), eq(temuStores.enterpriseId, enterpriseId)))
    .limit(1)
  if (!store) return { ok: false, error: "店铺不存在或无权访问" }
  await db
    .insert(temuPriorityLinks)
    .values({
      enterpriseId,
      storeId: input.storeId,
      productSkcId: skcId,
      productSn: input.productSn?.slice(0, 64) || null,
      productName: input.productName || null,
      createdBy: ctx.user.id,
    })
    .onConflictDoUpdate({
      target: [temuPriorityLinks.enterpriseId, temuPriorityLinks.storeId, temuPriorityLinks.productSkcId],
      set: {
        productSn: input.productSn?.slice(0, 64) || null,
        productName: input.productName || null,
        createdBy: ctx.user.id,
      },
    })
  revalidatePath("/temu")
  return { ok: true }
}

/** 取消优先发货 */
export async function unsetPriorityShipAction(input: {
  storeId: string
  productSkcId: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const ctx = await requireEnterpriseContext()
  const denied = temuAccessError(ctx, "temu_products")
  if (denied) return { ok: false, error: denied }
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const skcId = String(input.productSkcId || "").trim().slice(0, 32)
  if (!skcId) return { ok: false, error: "缺少 SKC 编号" }
  await db
    .delete(temuPriorityLinks)
    .where(
      and(
        eq(temuPriorityLinks.enterpriseId, enterpriseId),
        eq(temuPriorityLinks.storeId, input.storeId),
        eq(temuPriorityLinks.productSkcId, skcId),
      ),
    )
  revalidatePath("/temu")
  return { ok: true }
}

// ---------- 停止补货链接标记（本地自建，迁移 0098；官方无对应接口） ----------

/** 停止补货链接集合（备货页标记列/自动操作双弹窗共用） */
export async function getStopReplenishLinksAction(
  storeId?: string,
): Promise<{ skcIds: string[] }> {
  const ctx = await requireTemuContext("temu_products", "temu_purchase")
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const conds = [eq(temuStopReplenishLinks.enterpriseId, enterpriseId)]
  if (storeId) conds.push(eq(temuStopReplenishLinks.storeId, storeId))
  const rows = await db
    .select({ skcId: temuStopReplenishLinks.productSkcId })
    .from(temuStopReplenishLinks)
    .where(and(...conds))
  return { skcIds: rows.map((r) => r.skcId) }
}

/** 设为停止补货（幂等：唯一约束 (企业,店,SKC)，重复设置只更新快照字段）。
 *  效果：备货页标记列红徽章；自动申报备货/批量加入发货弹窗内该链接行置顶禁选 */
export async function setStopReplenishAction(input: {
  storeId: string
  productSkcId: string
  productSn?: string | null
  productName?: string | null
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const ctx = await requireEnterpriseContext()
  const denied = temuAccessError(ctx, "temu_products")
  if (denied) return { ok: false, error: denied }
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const skcId = String(input.productSkcId || "").trim().slice(0, 32)
  if (!skcId) return { ok: false, error: "缺少 SKC 编号" }
  // 店铺归属校验（防跨企业越权写标记）
  const [store] = await db
    .select({ id: temuStores.id })
    .from(temuStores)
    .where(and(eq(temuStores.id, input.storeId), eq(temuStores.enterpriseId, enterpriseId)))
    .limit(1)
  if (!store) return { ok: false, error: "店铺不存在或无权访问" }
  await db
    .insert(temuStopReplenishLinks)
    .values({
      enterpriseId,
      storeId: input.storeId,
      productSkcId: skcId,
      productSn: input.productSn?.slice(0, 64) || null,
      productName: input.productName || null,
      createdBy: ctx.user.id,
    })
    .onConflictDoUpdate({
      target: [
        temuStopReplenishLinks.enterpriseId,
        temuStopReplenishLinks.storeId,
        temuStopReplenishLinks.productSkcId,
      ],
      set: {
        productSn: input.productSn?.slice(0, 64) || null,
        productName: input.productName || null,
        createdBy: ctx.user.id,
      },
    })
  invalidateTemuCache(enterpriseId, undefined, "products")
  revalidatePath("/temu")
  return { ok: true }
}

/** 取消停止补货 */
export async function unsetStopReplenishAction(input: {
  storeId: string
  productSkcId: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const ctx = await requireEnterpriseContext()
  const denied = temuAccessError(ctx, "temu_products")
  if (denied) return { ok: false, error: denied }
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const skcId = String(input.productSkcId || "").trim().slice(0, 32)
  if (!skcId) return { ok: false, error: "缺少 SKC 编号" }
  await db
    .delete(temuStopReplenishLinks)
    .where(
      and(
        eq(temuStopReplenishLinks.enterpriseId, enterpriseId),
        eq(temuStopReplenishLinks.storeId, input.storeId),
        eq(temuStopReplenishLinks.productSkcId, skcId),
      ),
    )
  invalidateTemuCache(enterpriseId, undefined, "products")
  revalidatePath("/temu")
  return { ok: true }
}

// ---------- TEMU 域企业级设置（temu_settings，迁移 0094） ----------

/** 读滞销筛选阈值（无行回落默认值；商品信息页阈值弹窗回显用） */
export async function getTemuSettingsAction(): Promise<{
  stagnantWindowDays: number
  stagnantThresholdQty: number
}> {
  const ctx = await requireTemuContext("temu_products")
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const cfg = await getTemuStagnantConfig(enterpriseId)
  return {
    stagnantWindowDays: cfg.windowDays,
    stagnantThresholdQty: cfg.thresholdQty,
  }
}

/** 更新滞销筛选阈值（两项可缺省=保持现值；变更后失效商品列表缓存） */
export async function updateTemuStagnantSettingsAction(input: {
  stagnantWindowDays?: number
  stagnantThresholdQty?: number
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const ctx = await requireEnterpriseContext()
  const denied = temuAccessError(ctx, "temu_products")
  if (denied) return { ok: false, error: denied }
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const days = input.stagnantWindowDays
  const qty = input.stagnantThresholdQty
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365)) {
    return { ok: false, error: "滞销窗口天数须为 1-365 的整数" }
  }
  if (qty !== undefined && (!Number.isInteger(qty) || qty < 0 || qty > 100000)) {
    return { ok: false, error: "滞销销量上限须为 0-100000 的整数" }
  }
  const cur = await getTemuStagnantConfig(enterpriseId)
  const nextDays = days ?? cur.windowDays
  const nextQty = qty ?? cur.thresholdQty
  await db
    .insert(temuSettings)
    .values({
      enterpriseId,
      stagnantWindowDays: nextDays,
      stagnantThresholdQty: nextQty,
      updatedBy: ctx.user.id,
    })
    .onConflictDoUpdate({
      target: temuSettings.enterpriseId,
      set: {
        stagnantWindowDays: nextDays,
        stagnantThresholdQty: nextQty,
        updatedBy: ctx.user.id,
        updatedAt: new Date(),
      },
    })
  // 阈值变了，滞销筛选的缓存结果全部失效
  invalidateTemuCache(enterpriseId)
  revalidatePath("/temu")
  return { ok: true }
}
