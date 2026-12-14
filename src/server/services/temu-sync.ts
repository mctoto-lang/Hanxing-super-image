import { createHash, randomUUID } from "node:crypto"
import { and, eq, inArray, isNull, isNotNull, lt, or, sql } from "drizzle-orm"
import { db } from "@/db/client"
import {
  temuAdsDailies,
  temuAdsProductDailies,
  temuIngestLogs,
  temuMetricSnapshots,
  temuProducts,
  temuSalesOverviews,
  temuShipOrders,
  temuShipPackages,
  temuSkuMaps,
  temuStores,
  temuSyncReceipts,
  temuSyncSourceStates,
  temuApps,
  type TemuSyncStatus,
} from "@/db/schema"
import { decrypt } from "@/lib/crypto"
import {
  callTemuApi,
  forEachTemuPage,
  isTemuTokenExpired,
  TemuApiError,
  type TemuCallContext,
} from "@/lib/temu-api/client"
import { getDemoCredential, getTemuAppCredential } from "@/lib/temu-api/app-config"
import { adsRateCtx, toAdProductIdList } from "@/lib/temu-api/ad-params"
import { DEMO_APP_KEY } from "@/lib/temu-api/demo-api"
import { getStorage } from "@/lib/storage"
import { invalidateTemuCache } from "@/server/services/temu-cache"
import { temuMutationMonitor } from "@/server/services/temu-mutation-scope"
import { temuDayOfTs, temuDayStr } from "@/server/services/temu-time"
import { recordSyncResult, syncErrorText } from "./temu-sync-issues"

/**
 * TEMU 官方 API 数据同步
 *
 * 每店铺串行拉六源（3 qps 限速在 client 内）：
 * - api-goods-list      bg.glo.goods.list.get（PA）→ temu_product 基础信息
 * - product-image-mirror 主图转存（kwcdn → 自有存储 temu/ 前缀，本地源后增量）
 * - api-lifecycle       bg.glo.product.search（PA）→ temu_product 选中状态 + SKU 映射
 * - api-sales-overview  bg.goods.salesv2.get（CN）→ temu_sales_overview 快照 + 标识/申报价回填
 * - api-soldout         bg.glo.goods.topselling.soldout.get（PA）→ temu_metric_snapshot
 * - api-price-list      bg.glo.goods.price.list.get（PA）→ SKC 级申报价全量回填
 * - api-ads-reports     bg.glo.searchrec.ad.reports.mall/goods.query（PA，全托）→ 广告日报两表
 * - api-ship-orders     bg.shiporderv2.get（CN，全托）→ temu_ship_order/package 发货单落库
 *
 * 核价/调价/活动工作台为实时拉取（bg.price.review.* / bg.glo.full.adjust.price.* /
 * bg.marketing.activity.*），不经本同步落库。
 *
 * 每源独立 try/catch 记 temu_ingest_log 与 lastSyncStatus；token 过期（7000007）
 * 直接中止并把店铺标记 invalid，等重新录入。
 */

/* ─── 小工具 ─── */

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null
  const s = v.trim()
  return s ? s.slice(0, max) : null
}

/** 标识提取：官方 API 的 id 是 INTEGER（也容忍字符串形态） */
function idStr(v: unknown, max: number): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(Math.trunc(v)).slice(0, max)
  return str(v, max)
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
    return Number(v)
  }
  return null
}

/** 可售天数字符串（"3.5"）→ 数值 */
function ratio(v: unknown): number | null {
  const n = num(v)
  return n === null ? null : n
}

function contentHashOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 40)
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/* ─── 各数据源 ─── */

/** bg.glo.goods.list.get（PA，page/pageSize≤100）→ temu_product 基础信息 */
async function syncGoodsList(storeId: string, ctx: TemuCallContext): Promise<number> {
  let accepted = 0
  await forEachTemuPage<{ data?: unknown[]; totalCount?: number }>(
    "bg.glo.goods.list.get",
    {},
    ctx,
    async (result, pageNo) => {
      const data = Array.isArray(result?.data) ? (result.data as Record<string, unknown>[]) : []
      accepted += await upsertGoodsBatch(storeId, data)
      return data.length >= 100 && pageNo < 500
    },
    { pageSize: 100, pageField: "page" },
  )
  return accepted
}

async function upsertGoodsBatch(storeId: string, items: Record<string, unknown>[]): Promise<number> {
  const bySkc = new Map<string, typeof temuProducts.$inferInsert>()
  const skuMapValues: { storeId: string; skuId: string; skcId: string }[] = []
  const seenSku = new Set<string>()

  for (const it of items) {
    const skcId = idStr(it.productSkcId, 32)
    if (!skcId) continue
    const cats = isRecord(it.categories) ? it.categories : {}
    const leaf = isRecord(cats.leafCat) ? str(cats.leafCat.catName, 120) : null
    const cat1 = isRecord(cats.cat1) ? str(cats.cat1.catName, 120) : null
    // goods.list.get 已不返回 bindSites（实测 100 行 0 命中）——site_names 不再
    // 由本源写入（存量列保留，替代源待官方确认）
    bySkc.set(skcId, {
      storeId,
      productSkcId: skcId,
      productId: idStr(it.productId, 32),
      productName: str(it.productName, 500),
      productSn: str(it.extCode, 64),
      mainImageUrl: str(it.mainImageUrl, 1000),
      category: leaf,
      leafCategoryName: leaf,
      cat1Name: cat1,
      // 站点状态（响应 skcSiteStatus；查询侧入参叫 skcTopStatus）
      skcStatus: num(it.skcSiteStatus),
      goodsDataAt: new Date(),
      // 官方字段 createdAt（毫秒；2026-11-16 起商品页展示口径为「创建时间」，
      // 接入时曾对照后台标为上架时间，原样存档不做换算）
      skcCreatedAt: num(it.createdAt),
      // SKU 概要（含虚拟库存）→ SKU↔SKC 映射
    })
    const skus = Array.isArray(it.productSkuSummaries)
      ? (it.productSkuSummaries as Record<string, unknown>[])
      : []
    for (const sku of skus) {
      const skuId = idStr(sku.productSkuId, 32)
      if (!skuId || seenSku.has(skuId)) continue
      seenSku.add(skuId)
      skuMapValues.push({ storeId, skuId, skcId })
    }
  }

  if (bySkc.size > 0) {
    // 只写本源字段（两源保护模式：不抹 sales/lifecycle 源先落的列）
    await db
      .insert(temuProducts)
      .values([...bySkc.values()])
      .onConflictDoUpdate({
        target: [temuProducts.storeId, temuProducts.productSkcId],
        set: {
          productId: sql`excluded.product_id`,
          productName: sql`excluded.product_name`,
          productSn: sql`excluded.product_sn`,
          mainImageUrl: sql`excluded.main_image_url`,
          category: sql`excluded.category`,
          leafCategoryName: sql`excluded.leaf_category_name`,
          cat1Name: sql`excluded.cat1_name`,
          skcStatus: sql`excluded.skc_status`,
          goodsDataAt: sql`now()`,
          skcCreatedAt: sql`coalesce(excluded.skc_created_at, ${temuProducts.skcCreatedAt})`,
          lastSeenAt: sql`now()`,
        },
      })
  }
  if (skuMapValues.length > 0) {
    await db.insert(temuSkuMaps).values(skuMapValues).onConflictDoNothing()
  }
  return bySkc.size
}

/* ─── 商品主图转存（kwcdn 外链 → 自有存储） ─── */

/** 每店每轮转存上限：大店首轮几千张分多轮消化，避免单轮同步被图片下载拖爆 */
const IMAGE_MIRROR_BATCH = 50

/** TEMU 主图外链域（trustedHostHints 同站放行：kwcdn.com 全系子域） */
const TEMU_IMAGE_HOST_HINTS = ["img.kwcdn.com"]

/**
 * 商品主图增量转存（temu/ 前缀，不过期）：新图（cos_url 为空）或换图
 * （cos_source 与当前 main_image_url 不一致）才转，成功回写两列；缩略图由
 * 前端用同一对象 + 数据万象 imageMogr2 缩放参数。随机取批防烂图队头阻塞
 * （单张失败下轮重试，不炸源）；与手动同步并发时最多重复转存一次（UUID
 * key 各自独立，无害）。batch 参数供回填脚本调大批量，同步链路用默认值。
 */
export async function mirrorProductImages(
  storeId: string,
  batch: number = IMAGE_MIRROR_BATCH,
): Promise<number> {
  const [store] = await db
    .select({ enterpriseId: temuStores.enterpriseId })
    .from(temuStores)
    .where(eq(temuStores.id, storeId))
    .limit(1)
  if (!store) return 0
  const pending = await db
    .select({ id: temuProducts.id, skc: temuProducts.productSkcId, mainImageUrl: temuProducts.mainImageUrl })
    .from(temuProducts)
    .where(
      and(
        eq(temuProducts.storeId, storeId),
        isNotNull(temuProducts.mainImageUrl),
        sql`${temuProducts.mainImageUrl} <> ''`,
        sql`(${temuProducts.mainImageCosUrl} is null or ${temuProducts.mainImageCosSource} is null or ${temuProducts.mainImageCosSource} is distinct from ${temuProducts.mainImageUrl})`,
      ),
    )
    .orderBy(sql`random()`)
    .limit(batch)
  if (pending.length === 0) return 0

  const storage = await getStorage()
  let done = 0
  const failures: string[] = []
  for (const row of pending) {
    const source = row.mainImageUrl!
    const observedAt = new Date()
    const subjects = ["skc:" + row.skc]
    try {
      const saved = await storage.saveFromUrl(
        source,
        store.enterpriseId,
        "temu",
        TEMU_IMAGE_HOST_HINTS,
      )
      const updated = await db
        .update(temuProducts)
        .set({ mainImageCosUrl: saved.url, mainImageCosSource: source, imageDataAt: new Date() })
        .where(and(eq(temuProducts.id, row.id), eq(temuProducts.mainImageUrl, source)))
        .returning({ id: temuProducts.id })
      if (!updated.length) continue
      await recordSyncResult(storeId, "product-image-mirror", subjects, observedAt, null)
      done++
    } catch (err) {
      const reason = syncErrorText(err)
      await recordSyncResult(storeId, "product-image-mirror", subjects, observedAt, reason)
      failures.push(`SKC ${row.skc}: ${reason}`)
    }
  }
  if (failures.length > 0) {
    console.warn(
      `[temu-sync] 商品主图转存 ${done} 成功 / ${failures.length} 失败（下轮重试）：\n  ${failures.join("\n  ")}`,
    )
  }
  return done
}

/** bg.glo.product.search（PA，pageNum/pageSize≤100）→ 选中状态 + SKU 映射 */
async function syncLifecycle(storeId: string, ctx: TemuCallContext): Promise<number> {
  let touched = 0
  await forEachTemuPage<{ dataList?: unknown[]; total?: number }>(
    "bg.glo.product.search",
    {},
    ctx,
    async (result, pageNo) => {
      const list = Array.isArray(result?.dataList)
        ? (result.dataList as Record<string, unknown>[])
        : []
      touched += await upsertLifecycleBatch(storeId, list)
      return list.length >= 100 && pageNo < 500
    },
    { pageSize: 100, pageField: "pageNum" },
  )
  return touched
}

async function upsertLifecycleBatch(storeId: string, items: Record<string, unknown>[]): Promise<number> {
  const rows: (typeof temuProducts.$inferInsert)[] = []
  const skuMapValues: { storeId: string; skuId: string; skcId: string }[] = []
  const seenSku = new Set<string>()

  for (const it of items) {
    const productId = idStr(it.productId, 32)
    const skcList = Array.isArray(it.skcList) ? (it.skcList as Record<string, unknown>[]) : []
    for (const skc of skcList) {
      const skcId = idStr(skc.skcId, 32)
      if (!skcId) continue
      const selectStatus = num(skc.selectStatus)
      rows.push({
        storeId,
        productSkcId: skcId,
        productId,
        // selectStatus：平台「选中」语义（核价通过被选中上架）；原值留档
        hasSkcSelected: selectStatus === 1,
        lifecycleDataAt: new Date(),
      })
      // SKU 映射：bg.glo.product.search 行顶层无 skuList（实测 20/20 行键仅
      // skcList/productId），真身嵌在 skcList[].skuList——skcId 即所在 skc 项
      const skuList = Array.isArray(skc.skuList) ? (skc.skuList as Record<string, unknown>[]) : []
      for (const sku of skuList) {
        const skuId = idStr(sku.skuId, 32)
        if (!skuId || seenSku.has(skuId)) continue
        seenSku.add(skuId)
        skuMapValues.push({ storeId, skuId, skcId })
      }
    }
  }

  if (rows.length > 0) {
    await db
      .insert(temuProducts)
      .values(rows)
      .onConflictDoUpdate({
        target: [temuProducts.storeId, temuProducts.productSkcId],
        set: {
          productId: sql`coalesce(excluded.product_id, ${temuProducts.productId})`,
          hasSkcSelected: sql`excluded.has_skc_selected`,
          lifecycleDataAt: sql`now()`,
          lastSeenAt: sql`now()`,
        },
      })
  }
  if (skuMapValues.length > 0) {
    await db.insert(temuSkuMaps).values(skuMapValues).onConflictDoNothing()
  }
  return rows.length
}

/** bg.goods.salesv2.get（CN，pageNo/pageSize≤500 名义上限）
 *  实测（2026-10-19，RoseBlanche 608 SKC）：pageSize≥100 稳定触发官方侧
 *  100000000 query warehouse sales info error（文档宣称 [1,500] 与实现不符），
 *  50 稳定成功——保守取 50。 */
async function syncSalesOverview(storeId: string, ctx: TemuCallContext): Promise<number> {
  const capturedAt = new Date()
  let inserted = 0
  await forEachTemuPage<{ subOrderList?: unknown[]; total?: number }>(
    "bg.goods.salesv2.get",
    {},
    ctx,
    async (result, pageNo) => {
      const list = Array.isArray(result?.subOrderList)
        ? (result.subOrderList as Record<string, unknown>[])
        : []
      if (list.length > 0) {
        inserted += await upsertSalesBatch(storeId, capturedAt, list)
      }
      return list.length >= 50 && pageNo < 500
    },
    { pageSize: 50, pageField: "pageNo" },
  )
  return inserted
}

async function upsertSalesBatch(
  storeId: string,
  capturedAt: Date,
  items: Record<string, unknown>[],
): Promise<number> {
  const capturedDay = temuDayStr(capturedAt)
  const values = items.slice(0, 500).map((it) => {
    const skus = Array.isArray(it.skuQuantityDetailList)
      ? (it.skuQuantityDetailList as Record<string, unknown>[])
      : []
    const sum = (pick: (s: Record<string, unknown>) => unknown) =>
      skus.reduce((acc, s) => acc + (num(pick(s)) ?? 0), 0)
    // 仓库可用库存：salesv2 SKC 行已不返回顶层 inventoryNumInfo（实测 0/10 行），
    // 按各 SKU 的 inventoryNumInfo.warehouseInventoryNum 求和（口径同
    // temu-fulfillment sumSkuWarehouseStock：任一 SKU 有值即计，全无则 null）
    let whSum = 0
    let whAny = false
    // 待发货库存（0089）：同口径求和，可售天数净库存 = 仓内 − 待发货
    // （TEMU 自动创建备货单会推高待发货，本身无参考价值）
    let wdSum = 0
    let wdAny = false
    for (const s of skus) {
      const inv = isRecord(s.inventoryNumInfo) ? s.inventoryNumInfo : {}
      const v = num(inv.warehouseInventoryNum)
      if (v != null) {
        whSum += v
        whAny = true
      }
      const w = num(inv.waitDeliveryInventoryNum)
      if (w != null) {
        wdSum += w
        wdAny = true
      }
    }
    return {
      storeId,
      skcId: idStr(it.productSkcId, 32) ?? "",
      capturedAt,
      capturedDay,
      productName: str(it.productName, 500),
      category: str(it.category, 120),
      supplierId: null,
      productSn: str(it.skcExtCode, 64),
      // SKC 级销量：官方只给 SKU 行与仓组行，按 SKU 求和
      todaySalesVolume: sum((s) => s.todaySaleVolume),
      last7DaysSalesVolume: sum((s) => s.lastSevenDaysSaleVolume),
      last30DaysSalesVolume: sum((s) => s.lastThirtyDaysSaleVolume),
      warehouseAvailableStock: whAny ? whSum : null,
      waitDeliveryStock: wdAny ? wdSum : null,
      shippedStock: null,
      availableSaleDays:
        ratio(skus[0]?.availableSaleDays) ??
        ratio(skus[0]?.availableSaleDaysFromInventory) ??
        ratio(skus[0]?.warehouseAvailableSaleDays),
      priceDetail: skus,
      overview: it,
      mallMeta: null,
      contentHash: contentHashOf(it),
    } satisfies typeof temuSalesOverviews.$inferInsert
  }).filter((v) => !!v.skcId)

  // 每 (店, SKC, 日) 一行、每轮覆盖更新：内容未变化的商品也续期到本批次，
  // 概览「当日最新批次求和」才恒为全量（contentHash 去重曾致批次只剩变化
  // 子集、今日销量大幅低估）
  const rows = await db
    .insert(temuSalesOverviews)
    .values(values)
    .onConflictDoUpdate({
      target: [
        temuSalesOverviews.storeId,
        temuSalesOverviews.skcId,
        temuSalesOverviews.capturedDay,
      ],
      set: {
        capturedAt: sql`excluded.captured_at`,
        receivedAt: sql`now()`,
        productName: sql`excluded.product_name`,
        category: sql`excluded.category`,
        productSn: sql`excluded.product_sn`,
        todaySalesVolume: sql`excluded.today_sales_volume`,
        last7DaysSalesVolume: sql`excluded.last7_days_sales_volume`,
        last30DaysSalesVolume: sql`excluded.last30_days_sales_volume`,
        warehouseAvailableStock: sql`excluded.warehouse_available_stock`,
        waitDeliveryStock: sql`excluded.wait_delivery_stock`,
        availableSaleDays: sql`excluded.available_sale_days`,
        priceDetail: sql`excluded.price_detail`,
        overview: sql`excluded.overview`,
        contentHash: sql`excluded.content_hash`,
      },
    })
    .returning({ id: temuSalesOverviews.id })

  // 标识回填：只补空不覆盖（商品详情源的名称/货号优先），SKU 行内映射同步落 sku_map；
  // SKU 申报价仅以 price.list.get 为源（salesv2 已不返回 supplierPrice，实测 0/10）
  const backfill = new Map<string, { productId: string | null; productName: string | null; productSn: string | null; skuIds: string[] }>()
  const mapValues: { storeId: string; skuId: string; skcId: string }[] = []
  const seenSku = new Set<string>()
  for (const it of items.slice(0, 500)) {
    const skcId = idStr(it.productSkcId, 32)
    if (!skcId) continue
    const productId = idStr(it.productId, 32)
    const productSn = str(it.skcExtCode, 64)
    const productName = str(it.productName, 500)
    if (!productId && !productSn && !productName) continue
    const skus = Array.isArray(it.skuQuantityDetailList)
      ? (it.skuQuantityDetailList as Record<string, unknown>[])
      : []
    for (const s of skus) {
      const skuId = idStr(s.productSkuId, 32)
      if (!skuId || seenSku.has(skuId)) continue
      seenSku.add(skuId)
      mapValues.push({ storeId, skuId, skcId })
    }
    backfill.set(skcId, { productId, productName, productSn, skuIds: [] })
  }
  if (backfill.size > 0) {
    await db
      .insert(temuProducts)
      .values(
        [...backfill.entries()].map(([skcId, v]) => ({
          storeId,
          productSkcId: skcId,
          productId: v.productId,
          productName: v.productName,
          productSn: v.productSn,
        })),
      )
      .onConflictDoUpdate({
        target: [temuProducts.storeId, temuProducts.productSkcId],
        set: {
          productId: sql`coalesce(${temuProducts.productId}, excluded.product_id)`,
          productName: sql`coalesce(${temuProducts.productName}, excluded.product_name)`,
          productSn: sql`coalesce(${temuProducts.productSn}, excluded.product_sn)`,
          lastSeenAt: sql`now()`,
        },
      })
  }
  if (mapValues.length > 0) {
    await db.insert(temuSkuMaps).values(mapValues).onConflictDoNothing()
  }
  return rows.length
}

/** bg.glo.goods.topselling.soldout.get（PA，无翻页）→ 售罄快照 */
async function syncSoldout(storeId: string, ctx: TemuCallContext): Promise<number> {
  const envelope = await callTemuApi<{ sellOutProducts?: unknown }>(
    "bg.glo.goods.topselling.soldout.get",
    {},
    ctx,
  )
  const products = Array.isArray(envelope.result?.sellOutProducts)
    ? (envelope.result.sellOutProducts as Record<string, unknown>[])
    : []
  if (products.length === 0) return 0
  const normalized = products.map((p) => ({
    id: idStr(p.sellOutProductId, 64),
    name: str(p.productName, 500),
    image: str(p.productPicture, 1000),
    leafCategory: isRecord(p.categories) && isRecord(p.categories.leafCat)
      ? str((p.categories.leafCat as Record<string, unknown>).catName, 120)
      : null,
    sites: Array.isArray(p.bindSites)
      ? (p.bindSites as Record<string, unknown>[]).map((s) => str(s.siteName, 64)).filter((v): v is string => !!v)
      : [],
  }))
  const inserted = await db
    .insert(temuMetricSnapshots)
    .values({
      storeId,
      source: "api-soldout",
      capturedAt: new Date(),
      alreadySoldOutNumber: normalized.length,
      metrics: { count: normalized.length, products: normalized },
      mallMeta: null,
      contentHash: contentHashOf(normalized.map((p) => p.id).sort()),
    })
    .onConflictDoNothing()
    .returning({ id: temuMetricSnapshots.id })
  return inserted.length
}

/** bg.glo.goods.price.list.get（PA，productSkuIds 批查）→ SKC 级申报价回填。
 *  goods-list 响应无价格字段、salesv2 只覆盖销售管理内商品；本源按 sku_map
 *  全量 SKU 批查（每批 50，接口无翻页、批量上限未文档化），按 SKC 取最小
 *  SKU 供货价写入 temu_product.supplierPrice。 */
async function syncPriceList(storeId: string, ctx: TemuCallContext): Promise<number> {
  const skuRows = await db
    .select({ skuId: temuSkuMaps.skuId, skcId: temuSkuMaps.skcId })
    .from(temuSkuMaps)
    .where(eq(temuSkuMaps.storeId, storeId))
  const skuIds = skuRows.map((r) => Number(r.skuId)).filter((v) => Number.isFinite(v))
  if (skuIds.length === 0) return 0

  let updated = 0
  const observedAt = new Date()
  const skcs = new Map(skuRows.map(r => [Number(r.skuId), r.skcId]))
  const covered = new Set<string>()
  const failed = new Set<string>()
  const pages: Record<string, unknown>[][] = []
  const BATCH = 50
  for (let i = 0; i < skuIds.length; i += BATCH) {
    const batch = skuIds.slice(i, i + BATCH)
    const batchSkcs = batch.map(id => skcs.get(id)).filter((s): s is string => !!s)
    for (const skc of batchSkcs) covered.add(skc)
    let envelope
    try {
      envelope = await callTemuApi<{ productSkuSupplierPriceList?: unknown }>(
        "bg.glo.goods.price.list.get", { productSkuIds: batch }, ctx,
      )
    } catch (err) {
      for (const skc of batchSkcs) failed.add(skc)
      await recordSyncResult(storeId, "api-price-list", batchSkcs.map(skc => "skc:" + skc), observedAt, syncErrorText(err))
      if (isTemuTokenExpired(err)) throw err
      continue
    }
    if (Array.isArray(envelope.result?.productSkuSupplierPriceList)) {
      pages.push(envelope.result.productSkuSupplierPriceList as Record<string, unknown>[])
    }
  }
  // 同一 SKC 的 SKU 可能分散在多个批次。任一批失败时保留该链接原有价格及写入时间。
  for (const page of pages) {
    const list = page.filter(it => !failed.has(String(it.productSkcId)))
    // SKU 级价格落 sku_map（salesv2 SKU 明细的 supplierPrice 实测已不返回，
    // 展开 SKU 子表的价格源）；官方价格变动即时覆盖
    const skuPrices = list
      .map((it) => ({
        skuId: idStr(it.productSkuId, 32),
        skcId: idStr(it.productSkcId, 32),
        supplierPrice: num(it.supplierPrice),
      }))
      .filter((p): p is { skuId: string; skcId: string; supplierPrice: number } =>
        !!p.skuId && !!p.skcId && p.supplierPrice != null)
    if (skuPrices.length > 0) {
      await db
        .insert(temuSkuMaps)
        .values(skuPrices.map((p) => ({ storeId, ...p })))
        .onConflictDoUpdate({
          target: [temuSkuMaps.storeId, temuSkuMaps.skuId],
          set: { supplierPrice: sql`excluded.supplier_price` },
        })
    }
    // 批内最小价仅用于新建行的初值；已存在行的 SKC 级申报价改为按 sku_map 全量
    // 重算（min of 该 SKC 全部 SKU 最新价）——官方分批返回缺某 SKU 时不再用批内
    // min 抬高主表价，与商品页 SKU 子表展示恒一致
    const bySkc = new Map<string, number>()
    for (const it of list) {
      const skcId = idStr(it.productSkcId, 32)
      const price = num(it.supplierPrice)
      if (!skcId || price == null) continue
      const prev = bySkc.get(skcId)
      if (prev == null || price < prev) bySkc.set(skcId, price)
    }
    if (bySkc.size === 0) continue
    const rows = await db
      .insert(temuProducts)
      .values(
        [...bySkc.entries()].map(([skcId, supplierPrice]) => ({
          storeId,
          productSkcId: skcId,
          supplierPrice,
          priceDataAt: new Date(),
        })),
      )
      .onConflictDoUpdate({
        target: [temuProducts.storeId, temuProducts.productSkcId],
        set: {
          supplierPrice: sql`coalesce((select min(m.supplier_price) from ${temuSkuMaps} m where m.store_id = ${storeId} and m.skc_id = ${temuProducts.productSkcId}), ${temuProducts.supplierPrice})`,
          priceDataAt: sql`now()`,
          lastSeenAt: sql`now()`,
        },
      })
      .returning({ id: temuProducts.id })
    updated += rows.length
  }
  await recordSyncResult(storeId, "api-price-list", [...covered].filter(skc => !failed.has(skc)).map(skc => "skc:" + skc), observedAt, null)
  return updated
}

/* ─── 广告报表（全托广告API组，PA） ─── */

/** 报表指标四维口径之一（total 全域 / ad 推广 / netTotal 净全域 / netAd 净推广） */
type AdMetricDim = "total" | "ad" | "netTotal" | "netAd"

/** 报表指标取值：item[name][dim].val（文档每指标为 {total/ad/netTotal/netAd:{val}}）；
 *  字段名按候选数组依次取（adSpend/spend 两口径都认，口径同工作台 adDetailMetric） */
function adMetric(
  item: Record<string, unknown>,
  names: string[],
  dim: AdMetricDim,
): number | null {
  // 【2026-11-18 实测四种行形态】① summary 四维嵌套 {adSpend:{ad:{val}}} ② goods
  // 天级行单层 {adSpend:{val:0}} ③ 平铺数字 adSpend:1234 ④【2026-11-18 二轮实锤，
  // metrics jsonb 铁证】真实店铺天级行的推广维（无前缀）指标官方恒 null，值落在
  // 前缀字段：净推广维 netOrderPayAmt/netGoodsNum/netTransactionCost/netAdSpend…
  // 与全域维 totalImprCnt/totalClkCnt/totalOrderPayAmt…（均为单层 {val}；曝光/点击
  // 无 net* 只有 total*；roas 前缀字段为 ×1000 口径仅作存档不作展示源）——按
  // 指定维→total 维→单层→平铺→net* 前缀→total* 前缀依次回退（0 是有效值须返回）
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
  const pickPrefixed = (key: string): number | null => {
    const p = item[key]
    if (isRecord(p)) return num((p as Record<string, unknown>).val)
    return num(p)
  }
  for (const name of names) {
    const m = isRecord(item[name]) ? (item[name] as Record<string, unknown>) : {}
    const d = isRecord(m[dim]) ? (m[dim] as Record<string, unknown>) : {}
    const v = num(d.val)
    if (v != null) return v
    const t = isRecord(m.total) ? (m.total as Record<string, unknown>) : {}
    const tv = num(t.val)
    if (tv != null) return tv
    const single = num(m.val)
    if (single != null) return single
    const flat = num(item[name])
    if (flat != null) return flat
    // 净推广维前缀（语义最贴近推广报表）优先于全域前缀
    const net = pickPrefixed(`net${cap(name)}`)
    if (net != null) return net
    const total = pickPrefixed(`total${cap(name)}`)
    if (total != null) return total
  }
  return null
}

interface AdsReportResult {
  reportInfo?: {
    reportsItemList?: unknown
    summary?: unknown
    reportsSummary?: unknown
  }
}

/** 广告报表窗口（天）：跨度 >1 天官方才按天级行返回；官方数据滞后修正，
 *  滚动窗口幂等覆盖（昨日/今日行随每轮同步刷新）。31 天兜住页面近 30 日
 *  视图——【2026-11-18 矩阵实测】mall.query 窗口 >31 天（92 天实测）报
 *  230012000，31 天内 success；旧值 35 落在未验证区间，保守取 31 */
const ADS_REPORT_WINDOW_DAYS = 31

/** 北京时间 [startDay 0点, 今日 23:59:59.999] 的毫秒时间戳对 */
function adsReportWindow(days: number): { startTs: number; endTs: number } {
  const todayStr = temuDayStr()
  const startStr = temuDayStr(new Date(Date.now() - (days - 1) * 86400_000))
  return {
    startTs: new Date(`${startStr}T00:00:00+08:00`).getTime(),
    endTs: new Date(`${todayStr}T23:59:59.999+08:00`).getTime(),
  }
}

/**
 * bg.glo.searchrec.ad.reports.mall.query + goods.query（PA，全托广告API组）
 * → temu_ads_daily（店铺级日行，元口径）+ temu_ads_product_daily（商品级日行，分口径）。
 * 主指标取 ad 推广维度，全量四维存 metrics；单品推广口径（不传 selectedAdManagedType）。
 */
async function syncAdsReports(storeId: string, ctx: TemuCallContext): Promise<number> {
  // 【2026-11-18 实测】全源序列（价格/销售等 20+ 次调用）会耗尽广告组共享
  // 配额，紧随其后的 ads 首调可能「success 但静默空」——段前冷却 + 在投
  // 名单为空时整体重试一轮（单独时段调用全部正常：58 在投/每商品 31 天行）
  await new Promise((r) => setTimeout(r, 8000))
  const { startTs, endTs } = adsReportWindow(ADS_REPORT_WINDOW_DAYS)
  const observedAt = new Date()
  let mallCount: number
  try {
    mallCount = await syncMallAdsReport(storeId, ctx, startTs, endTs)
  } catch (err) {
    await recordSyncResult(storeId, "api-ads-reports", [""], observedAt, syncErrorText(err))
    throw err
  }
  await recordSyncResult(storeId, "api-ads-reports", [""], observedAt, null)
  try {
    const count = await syncProductAdsReports(storeId, ctx, startTs, endTs)
    await recordSyncResult(storeId, "ads-products", [""], observedAt, null)
    return mallCount + count
  } catch (err) {
    await recordSyncResult(storeId, "ads-products", [""], observedAt, syncErrorText(err))
    throw err
  }
}

async function syncMallAdsReport(storeId: string, ctx: TemuCallContext, startTs: number, endTs: number) {
  // —— 店铺级：mall.query 天级行 → temu_ads_daily ——
  // 广告组频控比常规组紧（实测背靠背两次调用即 4000004 限频），
  // mall 与 goods 之间停顿削峰
  const mall = await callTemuApi<AdsReportResult>(
    "bg.glo.searchrec.ad.reports.mall.query",
    { startTs, endTs },
    adsRateCtx(ctx),
  )
  const mallItems = (Array.isArray(mall.result?.reportInfo?.reportsItemList)
    ? (mall.result.reportInfo.reportsItemList as Record<string, unknown>[])
    : []
  ).filter((it) => num(it.ts) != null)
  for (const it of mallItems) {
    const date = temuDayOfTs(num(it.ts) as number)
    // temu_ads_daily 金额列为元口径（插件历史约定），官方分 → ÷100
    // 花费字段名 adSpend/spend 两口径都认（指南 §8.10 写 spend，与工作台同款兼容）
    const spendFen = adMetric(it, ["adSpend", "spend"], "ad")
    const gmvFen = adMetric(it, ["orderPayAmt"], "ad")
    await db
      .insert(temuAdsDailies)
      .values({
        storeId,
        date,
        adSpend: spendFen != null ? spendFen / 100 : 0,
        impressions: adMetric(it, ["imprCnt"], "ad"),
        clicks: adMetric(it, ["clkCnt"], "ad"),
        orders: adMetric(it, ["orderPayCnt"], "ad"),
        gmv: gmvFen != null ? gmvFen / 100 : null,
        metrics: it,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [temuAdsDailies.storeId, temuAdsDailies.date],
        set: {
          adSpend: sql`excluded.ad_spend`,
          impressions: sql`excluded.impressions`,
          clicks: sql`excluded.clicks`,
          orders: sql`excluded.orders`,
          gmv: sql`excluded.gmv`,
          metrics: sql`excluded.metrics`,
          updatedAt: sql`now()`,
        },
      })
  }

  return mallItems.length
}

async function syncProductAdsReports(storeId: string, ctx: TemuCallContext, startTs: number, endTs: number) {
  // 广告组限频削峰（见上），两接口间隔 1.5s 再发
  await new Promise((r) => setTimeout(r, 1500))

  // —— 商品级：goods.query【2026-11-18 矩阵实测 productId 实际必传】（官方表
  //    标可选，不传恒 230012000；带 productId 返回天级行）——先 detail.query
  //    拿「在投商品清单」（在售商品分批查，同工作台 loadAdPlans 口径），再逐
  //    商品拉报表（广告组频控紧，1.5s 停顿；单商品失败不阻断整源）
  const onSaleIds = (
    await db
      .select({ productId: temuProducts.productId })
      .from(temuProducts)
      .where(
        and(
          eq(temuProducts.storeId, storeId),
          isNotNull(temuProducts.productId),
          sql`${temuProducts.skcStatus} in (1, 11)`,
        ),
      )
      .orderBy(sql`${temuProducts.lastSeenAt} desc`)
      .limit(500)
  )
    .map((r) => r.productId as string)
    .filter((v, i, a) => v && a.indexOf(v) === i)
  const AD_DETAIL_BATCH = 20
  // 广告族接口（detail/goods.query）走 ads:${appKey} 聚合限速桶（同工作台
  // adsRateCtx 口径）：官方频控按应用计，默认 store 桶 qps=3 拦不住同应用
  // 多店全店扇出同步的跨店叠加
  const adsCtx = adsRateCtx(ctx)
  const collectActive = async (): Promise<Array<string | number>> => {
    const active: Array<string | number> = []
    // 官方 LIST<INTEGER>：非数字/形变 ID 整批报 230012000，先净化再分批
    // （演示 DPID 原样透传走 demo 拦截；本就单批容错跳过，净化减少在投名单缺口）
    const adIds = toAdProductIdList(onSaleIds, ctx.appKey === DEMO_APP_KEY)
    for (let i = 0; i < adIds.length; i += AD_DETAIL_BATCH) {
      if (i > 0) await new Promise((r) => setTimeout(r, 2000))
      const batch = adIds.slice(i, i + AD_DETAIL_BATCH)
      const subjects = batch.map(id => "product:" + id)
      const observedAt = new Date()
      try {
        const detail = await callTemuApi<{ adsDetail?: unknown[] }>(
          "bg.glo.searchrec.ad.detail.query",
          { productIdList: batch },
          adsCtx,
        )
        for (const d of Array.isArray(detail.result?.adsDetail) ? detail.result.adsDetail : []) {
          const pid = idStr((d as Record<string, unknown>).productId ?? (d as Record<string, unknown>).goodsId, 32)
          if (pid) active.push(pid)
        }
        await recordSyncResult(storeId, "ads-detail", subjects, observedAt, null)
      } catch (err) {
        await recordSyncResult(storeId, "ads-detail", subjects, observedAt, syncErrorText(err))
        if (isTemuTokenExpired(err)) throw err
        console.warn(`[temu-sync] ads detail 批次失败（跳过该批）: ${err instanceof Error ? err.message.slice(0, 120) : err}`)
      }
    }
    return active
  }
  let activeIds = await collectActive()
  if (activeIds.length === 0 && onSaleIds.length > 0) {
    console.warn("[temu-sync] ads 在投名单为空（疑广告组限频静默降级），8s 后重试一轮")
    await new Promise((r) => setTimeout(r, 8000))
    activeIds = await collectActive()
  }
  // 【2026-11-18 实测】广告组频控比常规组更严：逐商品连发 1.5s 间隔即 4000004
  // （requests too frequently）——停顿放大到 2.5s，且 4000004 单次退避 6s 重试；
  // 重试仍失败则跳过该商品（滚动窗口 + upsert 幂等，下轮同步自动回填）
  const isRateLimited = (err: unknown) =>
    err instanceof Error && err.message.includes("4000004")
  const pullGoodsReport = async (pid: string | number): Promise<Record<string, unknown>[]> => {
    // 【实测】逐商品查询时官方天级行的 productId 为 null（查询已指定不回填），
    // 本地注入查询 pid 保证落库 productId 列非空
    const withPid = (rows: Record<string, unknown>[]) =>
      rows.map((it) => (idStr(it.productId, 32) == null ? { ...it, productId: pid } : it))
    try {
      const goods = await callTemuApi<AdsReportResult>(
        "bg.glo.searchrec.ad.reports.goods.query",
        { startTs, endTs, productId: Number.isFinite(Number(pid)) ? Number(pid) : pid },
        adsCtx,
      )
      return Array.isArray(goods.result?.reportInfo?.reportsItemList)
        ? withPid(goods.result.reportInfo.reportsItemList as Record<string, unknown>[])
        : []
    } catch (err) {
      if (!isRateLimited(err)) throw err
      await new Promise((r) => setTimeout(r, 6000))
      const retry = await callTemuApi<AdsReportResult>(
        "bg.glo.searchrec.ad.reports.goods.query",
        { startTs, endTs, productId: Number.isFinite(Number(pid)) ? Number(pid) : pid },
        adsCtx,
      )
      return Array.isArray(retry.result.reportInfo?.reportsItemList)
        ? withPid(retry.result.reportInfo.reportsItemList as Record<string, unknown>[])
        : []
    }
  }
  let goodsRows = 0
  for (const pid of new Set(activeIds)) {
    await new Promise((r) => setTimeout(r, 2500))
    const observedAt = new Date()
    const subjects = ["product:" + pid]
    try {
      const items = await pullGoodsReport(pid)
      goodsRows += await writeGoodsAdsReport(storeId, items)
      await recordSyncResult(storeId, "ads-goods", subjects, observedAt, null)
    } catch (err) {
      await recordSyncResult(storeId, "ads-goods", subjects, observedAt, syncErrorText(err))
      if (isTemuTokenExpired(err)) throw err
      console.warn(
        `[temu-sync] ads goods.report 商品 ${pid} 失败（跳过，下轮回填）: ${err instanceof Error ? err.message.slice(0, 120) : err}`,
      )
    }
  }
  return goodsRows
}

async function writeGoodsAdsReport(storeId: string, goodsItems: Record<string, unknown>[]) {
  let goodsRows = 0
  const goodsReportItems = goodsItems.filter((it) => num(it.ts) != null && idStr(it.productId, 32))
  const BATCH = 100
  for (let i = 0; i < goodsReportItems.length; i += BATCH) {
    const batch = goodsReportItems.slice(i, i + BATCH)
    const values = batch.map((it) => ({
      storeId,
      date: temuDayOfTs(num(it.ts) as number),
      productId: idStr(it.productId, 32) as string,
      adSpend: adMetric(it, ["adSpend", "spend"], "ad"),
      imprCnt: adMetric(it, ["imprCnt"], "ad"),
      clkCnt: adMetric(it, ["clkCnt"], "ad"),
      cartCnt: adMetric(it, ["cartCnt"], "ad"),
      orderPayCnt: adMetric(it, ["orderPayCnt"], "ad"),
      orderPayAmt: adMetric(it, ["orderPayAmt"], "ad"),
      goodsNum: adMetric(it, ["goodsNum"], "ad"),
      // roas 前缀字段 ×1000 口径且花费 0 时官方返回 5e15 除零哨兵——
      // 超 1e6 视为哨兵不落库（真实值实测 14955 量级）
      roas: (() => {
        const v = adMetric(it, ["roas"], "ad")
        return v != null && v > 1e6 ? null : v
      })(),
      acos: adMetric(it, ["acos"], "ad"),
      transactionCost: adMetric(it, ["transactionCost"], "ad"),
      metrics: it,
      updatedAt: new Date(),
    }))
    await db
      .insert(temuAdsProductDailies)
      .values(values)
      .onConflictDoUpdate({
        target: [
          temuAdsProductDailies.storeId,
          temuAdsProductDailies.date,
          temuAdsProductDailies.productId,
        ],
        set: {
          adSpend: sql`excluded.ad_spend`,
          imprCnt: sql`excluded.impr_cnt`,
          clkCnt: sql`excluded.clk_cnt`,
          cartCnt: sql`excluded.cart_cnt`,
          orderPayCnt: sql`excluded.order_pay_cnt`,
          orderPayAmt: sql`excluded.order_pay_amt`,
          goodsNum: sql`excluded.goods_num`,
          roas: sql`excluded.roas`,
          acos: sql`excluded.acos`,
          transactionCost: sql`excluded.transaction_cost`,
          metrics: sql`excluded.metrics`,
          updatedAt: sql`now()`,
        },
      })
    goodsRows += values.length
  }
  return goodsRows
}

/* ─── 调度入口 ─── */

export interface StoreSyncOutcome {
  storeId: string
  skipped?: string
  status?: TemuSyncStatus
}

/**
 * 店铺级调用上下文（企业级凭证 + 店铺 token 解密 + 每店限速桶）。
 * sync 循环与工作台实时 action（核价/调价/备货等）共用同一构造，
 * 限速按 rateKey=storeId 合并计数：进程内令牌桶（Web 进程内 sync 与
 * 工作台 action 共桶）+ client 的 Redis 跨进程闸门（同店相邻调用跨进程
 * ≥334ms，worker 与 Web 叠加不再超官方 3qps/店；Redis 不可用降级为
 * 进程内桶，瞬时突发由 client 对 4000000 的延迟重试兜底，见 docs §5.1）。
 */
/**
 * 店铺 → 应用凭证解析（demo 之外共用）：
 * - 店铺挂了应用 → 按应用取；应用未配置/停用 → error
 * - 店铺未挂应用（0097 前历史店铺）：企业恰有一个应用时宽容回落该应用
 *   （单主体企业无需纠结归属）；多应用企业必须先明确归属
 */
async function resolveStoreAppCredential(
  store: Pick<typeof temuStores.$inferSelect, "appId" | "enterpriseId">,
): Promise<{ appKey: string; appSecret: string } | { error: string }> {
  let appId = store.appId
  if (!appId) {
    // 直查 temu_app（不走 app-config.listTemuApps：多数调用方测试整模块 mock
    // 了 app-config，fallback 查库保持本函数自包含）
    const apps = await db
      .select({ id: temuApps.id })
      .from(temuApps)
      .where(eq(temuApps.enterpriseId, store.enterpriseId))
    if (apps.length === 1) appId = apps[0]!.id
    else {
      return {
        error: "该店铺未关联 TEMU 应用（应用可能已被删除），请在店铺管理重新归属",
      }
    }
  }
  const app = await getTemuAppCredential(appId)
  if (!app) {
    return { error: "所属 TEMU 应用未配置凭证或已停用（超管 → 企业管理 → TEMU应用）" }
  }
  return { appKey: app.appKey, appSecret: app.appSecret }
}

export async function getTemuCallContext(
  store: Pick<
    typeof temuStores.$inferSelect,
    "id" | "enterpriseId" | "appId" | "isDemo" | "accessTokenEncrypted"
  >,
): Promise<TemuCallContext | { error: string }> {
  const mutation = temuMutationMonitor(store.id)
  // 演示店铺：直接用官方沙箱账号（app+token 配套同区），不读店铺密文与应用表
  if (store.isDemo) {
    const demo = getDemoCredential()
    return {
      appKey: demo.appKey,
      appSecret: demo.appSecret,
      accessToken: demo.accessToken,
      rateKey: store.id,
      qps: 3,
      mutation,
    }
  }
  if (!store.accessTokenEncrypted) return { error: "未录入 access_token" }
  const app = await resolveStoreAppCredential(store)
  if ("error" in app) return { error: app.error }
  let accessToken: string
  try {
    accessToken = decrypt(store.accessTokenEncrypted)
  } catch (err) {
    // 解密失败（ENCRYPTION_KEY 轮换后未重加密/密文损坏）兜底为 error 返回，
    // 走 syncStore 既有 skipped 路径，不外抛中断整轮（口径同 app-config 解密兜底）
    console.error(
      "[temu-sync] access_token 解密失败（ENCRYPTION_KEY 轮换后未重加密？）：",
      err instanceof Error ? err.message : err,
    )
    return { error: "access_token 解密失败（ENCRYPTION_KEY 轮换后未重加密？）" }
  }
  return {
    appKey: app.appKey,
    appSecret: app.appSecret,
    accessToken,
    rateKey: store.id,
    qps: 3,
    mutation,
  }
}

/* ─── 发货单（shiporderv2，2026-10-23 发货 tab 底座） ─── */

/** 毫秒时间戳 → Date（非数值/0 返回 null） */
function msToDate(v: unknown): Date | null {
  const n = num(v)
  return n && n > 0 ? new Date(n) : null
}

/** bg.shiporderv2.get（CN，pageNo/pageSize）→ temu_ship_order + temu_ship_package。
 *  ⚠️ 官方窗口上限 60 天（真实店实测 2000000「最大允许查询60天的数据」）→ 取 59 天。
 *  ⚠️ 真实店实测连续翻页数页后官方持续返回 4000000（网关级节流，单页/间隔探测
 *  正常，client 短重试吸不住）→ 翻页间 1s 间隔 + 节流按「部分成功」收尾。
 *  断点续拉（幂等 upsert，每轮 worker 咬一口）：
 *  - 无数据 → 整窗 [59天前, now]；
 *  - min(deliverTime) 晚于窗口下界 1 天以上 = 初次回填有老缺口 → 只拉缺口段
 *    [59天前, min-1ms]（sortType 0 页序从缺口上端向下推进，不重走已同步段）；
 *    缺口段 0 行 = 缺口确认为空（新店首单晚于窗口下界属常态，min 永不下降）
 *    → 本轮直接接增量段，否则增量段永不执行、状态推进只剩裸查兜底；
 *  - 缺口补完（或缺口为空）→ 增量 [max-3天, now]（3 天重叠刷状态推进）。
 *  未装箱（status=0，deliverTime 为空）的单不进任何窗口——由发货工作台写操作
 *  成功后按单号回查落库（temu-ship.ts），卖家中心手工创建的同状态单不覆盖。 */
async function syncShipOrders(storeId: string, ctx: TemuCallContext): Promise<number> {
  const [bounds] = await db
    .select({
      maxDeliverTime: sql<string | null>`max(${temuShipOrders.deliverTime})`,
      minDeliverTime: sql<string | null>`min(${temuShipOrders.deliverTime})`,
    })
    .from(temuShipOrders)
    .where(eq(temuShipOrders.storeId, storeId))
  const now = Date.now()
  const floor = now - 59 * 86400_000

  const capturedAt = new Date()
  let accepted = 0

  /** 单窗口断点续拉：返回窗口内官方返回行数与是否被网关节流（4000000 按部分成功收尾） */
  const pullWindow = async (from: number, to: number) => {
    let rowsSeen = 0
    try {
      await forEachTemuPage<{ list?: unknown[]; total?: number }>(
        "bg.shiporderv2.get",
        { deliverTimeFrom: from, deliverTimeTo: to, sortType: 0 },
        ctx,
        async (result, pageNo) => {
          const rows = Array.isArray(result?.list) ? (result.list as Record<string, unknown>[]) : []
          if (rows.length > 0) {
            rowsSeen += rows.length
            accepted += await upsertShipOrderRows(storeId, capturedAt, rows)
          }
          // 真实店实测：qps3 连续翻页数页后官方持续返回 4000000（网关级节流，
          // 单页/间隔探测正常，client 短重试吸不住）——翻页间加 1s 间隔缓解；
          // 仍节流时按部分成功收尾（见下方 catch），后续轮次继续回填
          if (rows.length >= 50) await new Promise((r) => setTimeout(r, 1000))
          return rows.length >= 50 && pageNo < 200
        },
        { pageSize: 50, pageField: "pageNo" },
      )
      return { rowsSeen, throttled: false }
    } catch (err) {
      if (err instanceof TemuApiError && err.errorCode === 4000000) {
        return { rowsSeen, throttled: true }
      }
      throw err
    }
  }

  let throttled = false
  const incremental = async (maxMs: number) => {
    const r = await pullWindow(Math.max(floor, maxMs - 3 * 86400_000), now)
    throttled = throttled || r.throttled
  }
  if (!bounds?.maxDeliverTime) {
    const r = await pullWindow(floor, now)
    throttled = r.throttled
  } else {
    const maxMs = new Date(bounds.maxDeliverTime).getTime()
    const minMs = bounds.minDeliverTime ? new Date(bounds.minDeliverTime).getTime() : maxMs
    if (minMs > floor + 86400_000) {
      const gap = await pullWindow(floor, minMs - 1)
      throttled = gap.throttled
      // 缺口段 0 行（未节流）= 更老发货单不存在（新店常态）→ 本轮直接接增量段，
      // 否则 min 永不下降、增量分支永不进入，状态推进只剩裸查最新一页兜底
      if (!gap.throttled && gap.rowsSeen === 0) await incremental(maxMs)
    } else {
      await incremental(maxMs)
    }
  }
  // 补捞：无窗口裸查最新一页（按创建时间倒序，含全部状态）。deliverTime 窗口
  // 结构性漏掉待装箱等新单（2026-10-27 探针实证：今日窗口 0 行 status=0、裸查 p1 有），
  // create 回查也可能因官方索引延迟落空——裸查是这些单进入本地库的兜底通道。
  if (!throttled) {
    try {
      await new Promise((r) => setTimeout(r, 1200))
      const r = await callTemuApi<{ list?: unknown[] }>(
        "bg.shiporderv2.get",
        { pageNo: 1, pageSize: 50, sortType: 0 },
        ctx,
      )
      const rows = Array.isArray(r.result?.list) ? (r.result.list as Record<string, unknown>[]) : []
      if (rows.length > 0) accepted += await upsertShipOrderRows(storeId, capturedAt, rows)
    } catch (err) {
      if (!(err instanceof TemuApiError && err.errorCode === 4000000)) throw err
      // 补捞被节流：放弃本轮，下一轮 15 分钟再接
    }
  }
  if (throttled) {
    console.warn(
      `[temu-sync] shiporderv2 网关节流（4000000），本轮部分落库 ${accepted} 行，后续轮次继续回填`,
    )
  }
  return accepted
}

/** shiporderv2 行 → temu_ship_order/package upsert（幂等全列覆盖）。
 *  导出供发货写操作回查复用（temu-ship.ts：创建/装箱/取消/改物流成功后按单号刷新本地库）。 */
export async function upsertShipOrderRows(
  storeId: string,
  capturedAt: Date,
  items: Record<string, unknown>[],
): Promise<number> {
  let accepted = 0
  for (const row of items) {
    const deliveryOrderSn = str(row.deliveryOrderSn, 64)
    if (!deliveryOrderSn) continue
    const addr = isRecord(row.receiveAddressInfo) ? row.receiveAddressInfo : {}
    const basic = isRecord(row.subPurchaseOrderBasicVO) ? row.subPurchaseOrderBasicVO : {}
    const pkgReceive = new Map<string, Date | null>()
    for (const p of Array.isArray(row.packageReceiveInfoVOList) ? row.packageReceiveInfoVOList : []) {
      if (isRecord(p)) {
        const sn = str(p.packageSn, 64)
        if (sn) pkgReceive.set(sn, msToDate(p.receiveTime))
      }
    }
    const values = {
      storeId,
      deliveryOrderSn,
      subPurchaseOrderSn: str(row.subPurchaseOrderSn, 64),
      productSkcId: num(row.productSkcId),
      skcExtCode: str(row.skcExtCode, 64),
      subWarehouseId: num(row.subWarehouseId),
      subWarehouseName: str(row.subWarehouseName, 120),
      status: num(row.status) ?? -1,
      urgencyType: num(row.urgencyType),
      isCustomProduct: typeof row.isCustomProduct === "boolean" ? row.isCustomProduct : null,
      inventoryRegion: num(row.inventoryRegion),
      purchaseStockType: num(row.purchaseStockType),
      deliveryMethod: num(row.deliveryMethod),
      expressBatchSn: str(row.expressBatchSn, 64),
      expressCompanyId: num(row.expressCompanyId),
      expressCompany: str(row.expressCompany, 120),
      expressDeliverySn: str(row.expressDeliverySn, 64),
      deliveryAddressId: num(row.deliveryAddressId),
      receiveAddressInfo: {
        receiverName: str(addr.receiverName, 120),
        phone: str(addr.phone, 32),
        provinceName: str(addr.provinceName, 60),
        provinceCode: num(addr.provinceCode),
        cityName: str(addr.cityName, 60),
        cityCode: num(addr.cityCode),
        districtName: str(addr.districtName, 60),
        districtCode: num(addr.districtCode),
        detailAddress: str(addr.detailAddress, 300),
      },
      deliverPackageNum: num(row.deliverPackageNum),
      otherDeliveryPackageNum: num(row.otherDeliveryPackageNum),
      predictTotalPackageWeight: num(row.predictTotalPackageWeight),
      deliveryOrderCreateTime: msToDate(row.deliveryOrderCreateTime),
      deliverTime: msToDate(row.deliverTime),
      receiveTime: msToDate(row.receiveTime),
      inboundTime: msToDate(row.inboundTime),
      purchaseTime: msToDate(row.purchaseTime),
      expectPickUpGoodsTime: msToDate(row.expectPickUpGoodsTime),
      expectLatestPickTime: msToDate(row.expectLatestPickTime),
      latestFeedbackStatus: num(row.latestFeedbackStatus),
      expressWeightFeedbackStatus: num(row.expressWeightFeedbackStatus),
      expressRejectStatus: num(row.expressRejectStatus),
      exceptionFeedBackTotalCount: num(row.exceptionFeedBackTotalCount),
      receiveSkcNum: num(row.receiveSkcNum),
      defectiveSkcNum: num(row.defectiveSkcNum),
      receivePackageNum: num(row.receivePackageNum),
      skcPurchaseNum: num(row.skcPurchaseNum),
      deliverSkcNum: num(row.deliverSkcNum),
      isPrintBoxMark: typeof row.isPrintBoxMark === "boolean" ? row.isPrintBoxMark : null,
      supplierId: num(row.supplierId),
      isClothCategory: typeof row.isClothCategory === "boolean" ? row.isClothCategory : null,
      ifCanOperateDeliver: typeof row.ifCanOperateDeliver === "boolean" ? row.ifCanOperateDeliver : null,
      driverName: str(row.driverName, 120),
      plateNumber: str(row.plateNumber, 32),
      productSkcPicture: str(basic.productSkcPicture, 300),
      fragileTag: typeof basic.fragileTag === "boolean" ? basic.fragileTag : null,
      cancelDeadline:
        typeof row.deliveryOrderCancelLeftTime === "number" && row.deliveryOrderCancelLeftTime > 0
          ? new Date(capturedAt.getTime() + row.deliveryOrderCancelLeftTime)
          : null,
      raw: row,
      contentHash: contentHashOf(row),
      syncedAt: new Date(),
      capturedAt,
    }
    await db
      .insert(temuShipOrders)
      .values(values)
      .onConflictDoUpdate({
        target: [temuShipOrders.storeId, temuShipOrders.deliveryOrderSn],
        set: {
          subPurchaseOrderSn: values.subPurchaseOrderSn,
          syncedAt: sql`now()`,
          productSkcId: values.productSkcId,
          skcExtCode: values.skcExtCode,
          subWarehouseId: values.subWarehouseId,
          subWarehouseName: values.subWarehouseName,
          status: values.status,
          urgencyType: values.urgencyType,
          isCustomProduct: values.isCustomProduct,
          inventoryRegion: values.inventoryRegion,
          purchaseStockType: values.purchaseStockType,
          deliveryMethod: values.deliveryMethod,
          expressBatchSn: values.expressBatchSn,
          expressCompanyId: values.expressCompanyId,
          expressCompany: values.expressCompany,
          expressDeliverySn: values.expressDeliverySn,
          deliveryAddressId: values.deliveryAddressId,
          receiveAddressInfo: values.receiveAddressInfo,
          deliverPackageNum: values.deliverPackageNum,
          otherDeliveryPackageNum: values.otherDeliveryPackageNum,
          predictTotalPackageWeight: values.predictTotalPackageWeight,
          deliveryOrderCreateTime: values.deliveryOrderCreateTime,
          deliverTime: values.deliverTime,
          receiveTime: values.receiveTime,
          inboundTime: values.inboundTime,
          purchaseTime: values.purchaseTime,
          expectPickUpGoodsTime: values.expectPickUpGoodsTime,
          expectLatestPickTime: values.expectLatestPickTime,
          latestFeedbackStatus: values.latestFeedbackStatus,
          expressWeightFeedbackStatus: values.expressWeightFeedbackStatus,
          expressRejectStatus: values.expressRejectStatus,
          exceptionFeedBackTotalCount: values.exceptionFeedBackTotalCount,
          receiveSkcNum: values.receiveSkcNum,
          defectiveSkcNum: values.defectiveSkcNum,
          receivePackageNum: values.receivePackageNum,
          skcPurchaseNum: values.skcPurchaseNum,
          deliverSkcNum: values.deliverSkcNum,
          isPrintBoxMark: values.isPrintBoxMark,
          supplierId: values.supplierId,
          isClothCategory: values.isClothCategory,
          ifCanOperateDeliver: values.ifCanOperateDeliver,
          driverName: values.driverName,
          plateNumber: values.plateNumber,
          productSkcPicture: values.productSkcPicture,
          fragileTag: values.fragileTag,
          cancelDeadline: values.cancelDeadline,
          raw: values.raw,
          contentHash: values.contentHash,
          capturedAt: values.capturedAt,
        },
      })
    for (const p of Array.isArray(row.packageList) ? row.packageList : []) {
      if (!isRecord(p)) continue
      const packageSn = str(p.packageSn, 64)
      if (!packageSn) continue
      await db
        .insert(temuShipPackages)
        .values({
          storeId,
          deliveryOrderSn,
          packageSn,
          skcNum: num(p.skcNum),
          receiveTime: pkgReceive.get(packageSn) ?? null,
          capturedAt,
        })
        .onConflictDoUpdate({
          target: [temuShipPackages.storeId, temuShipPackages.deliveryOrderSn, temuShipPackages.packageSn],
          set: { skcNum: num(p.skcNum), receiveTime: pkgReceive.get(packageSn) ?? null, capturedAt },
        })
    }
    accepted++
  }
  return accepted
}

const SOURCES: Array<{ source: string; run: (storeId: string, ctx: TemuCallContext) => Promise<number> }> = [
  { source: "api-goods-list", run: syncGoodsList },
  { source: "product-image-mirror", run: (storeId) => mirrorProductImages(storeId) },
  { source: "api-lifecycle", run: syncLifecycle },
  { source: "api-sales-overview", run: syncSalesOverview },
  { source: "api-soldout", run: syncSoldout },
  { source: "api-price-list", run: syncPriceList },
  { source: "api-ads-reports", run: syncAdsReports },
  { source: "api-ship-orders", run: syncShipOrders },
]

/** 同步单个店铺（手动按钮与 worker 循环共用）。token 失效会标记店铺并中止。 */
/** 店铺级同步前置校验（不含应用凭证/token 解密）；手动排队入口与 syncStore 共用 */
export function syncStorePreflight(
  store:
    | Pick<typeof temuStores.$inferSelect, "enabled" | "isDemo" | "accessTokenEncrypted">
    | undefined,
): { ok: true } | { ok: false; reason: string } {
  if (!store) return { ok: false, reason: "店铺不存在" }
  if (!store.enabled) return { ok: false, reason: "店铺已停用" }
  if (store.isDemo) return { ok: false, reason: "演示店铺为内置虚拟数据，不参与同步" }
  if (!store.accessTokenEncrypted) return { ok: false, reason: "未录入 access_token" }
  return { ok: true }
}

async function runSources(store: typeof temuStores.$inferSelect, token: string): Promise<StoreSyncOutcome & { tokenExpired?: boolean }> {
  const storeId = store.id
  const pre = syncStorePreflight(store)
  const startedAt = new Date()
  if (!pre.ok) {
    if (store?.enabled && !store.isDemo) {
      await recordSyncResult(storeId, "credentials", [""], startedAt, pre.reason)
    }
    return { storeId, skipped: pre.reason }
  }

  const built = await getTemuCallContext(store)
  if ("error" in built) {
    await recordSyncResult(storeId, "credentials", [""], startedAt, built.error)
    return { storeId, skipped: built.error }
  }
  await recordSyncResult(storeId, "credentials", [""], startedAt, null)
  const ctx = built

  const status: TemuSyncStatus = {
    ok: true,
    startedAt: startedAt.toISOString(),
    finishedAt: "",
    sources: {},
  }

  let tokenExpired = false
  for (const { source, run } of SOURCES) {
    const [owned] = await db.select({ id: temuStores.id }).from(temuStores)
      .where(and(eq(temuStores.id, storeId), eq(temuStores.syncToken, token)))
    if (!owned) return { storeId, skipped: "同步执行权已变更" }
    // salesv2（全托管销售管理）与全托广告API组是全托专属，半托店铺无此数据，
    // 跳过不算失败
    if (
      store.mallType === "semi" &&
      (source === "api-sales-overview" ||
        source === "api-ads-reports" ||
        source === "api-ship-orders")
    ) {
      status.sources[source] = { ok: true, count: 0, skipped: true }
      await db.insert(temuIngestLogs).values({
        storeId,
        source,
        itemCount: 0,
        acceptedCount: 0,
        detail: { via: "official-api", skipped: "semi-managed store（无全托销售管理/广告数据）" },
      })
      continue
    }
    try {
      const count = await run(storeId, ctx)
      if (source === "api-goods-list") await recordSyncResult(storeId, "authorization", [""], startedAt, null)
      if (source !== "api-ads-reports") await recordSyncResult(storeId, source, [""], startedAt, null)
      const linkSources = source === "api-ads-reports" ? ["ads-detail", "ads-goods"]
        : source === "product-image-mirror" || source === "api-price-list" ? [source] : []
      const [partial] = linkSources.length ? await db.select({ error: temuSyncSourceStates.error })
        .from(temuSyncSourceStates).where(and(eq(temuSyncSourceStates.storeId, storeId),
          inArray(temuSyncSourceStates.source, linkSources), sql`${temuSyncSourceStates.subject} <> ''`,
          isNotNull(temuSyncSourceStates.error))).limit(1) : []
      status.sources[source] = partial?.error ? { ok: false, count, error: "部分链接：" + partial.error } : { ok: true, count }
      if (partial?.error) status.ok = false
      await db.insert(temuIngestLogs).values({
        storeId,
        source,
        itemCount: count,
        acceptedCount: count,
        detail: { via: "official-api", ...(partial?.error ? { scope: "links", error: partial.error } : {}) },
      })
    } catch (err) {
      const message = syncErrorText(err)
      if (source !== "api-ads-reports") await recordSyncResult(storeId, source, [""], startedAt, message)
      status.ok = false
      status.sources[source] = { ok: false, error: message.slice(0, 500) }
      await db.insert(temuIngestLogs).values({
        storeId,
        source,
        itemCount: 0,
        acceptedCount: 0,
        detail: { via: "official-api", error: message.slice(0, 500) },
      })
      if (isTemuTokenExpired(err)) {
        await recordSyncResult(storeId, "authorization", [""], new Date(), message)
        // 收尾时与回执一同核对凭证，避免把执行期间新录入的 token 标为失效。
        tokenExpired = true
        break
      }
    }
  }

  status.finishedAt = new Date().toISOString()
  await recordSyncResult(storeId, "fatal", [""], startedAt, null)
  return { storeId, status, tokenExpired }
}

/**
 * 验证店铺 token 并回写类型/编号（录入后调用）：
 * bg.mall.info.get（CN）判全托/半托；bg.open.accesstoken.info.get.global（PA）
 * 尽力取 uniqueId 存 mallId。任一成功即视为 token 有效。
 */
/** token 身份探测结果（只调官方接口，不落库）：录入前比对店铺身份防错绑 */
export interface TemuTokenIdentity {
  mallType: "full" | "semi"
  mallId?: string
  mallName?: string
}

/**
 * 探测 access_token 的真实归属（全托/半托 + mallId/mallName）。
 * 不写库：setTemuStoreTokenAction 先用它比对身份，确认无误后才保存 token，
 * 避免「店铺 A 录入店铺 B 的 token」错绑事故（历史上零拦截）。
 */
export async function probeStoreTokenIdentity(
  store: typeof temuStores.$inferSelect,
  accessToken: string,
): Promise<{ ok: true; identity: TemuTokenIdentity } | { ok: false; error: string }> {
  const app = await resolveStoreAppCredential(store)
  if ("error" in app) return { ok: false, error: app.error }

  const ctx: TemuCallContext = {
    appKey: app.appKey,
    appSecret: app.appSecret,
    accessToken,
    rateKey: `verify-${store.id}`,
    qps: 3,
  }

  let mallType: "full" | "semi"
  try {
    const mall = await callTemuApi<{ semiManagedMall?: boolean }>("bg.mall.info.get", {}, ctx)
    mallType = mall.result?.semiManagedMall === true ? "semi" : "full"
  } catch (err) {
    if (isTemuTokenExpired(err)) {
      return { ok: false, error: "access_token 无效或已过期，请重新授权复制" }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  // uniqueId/mallName 尽力而为（实测 result 形如 { mallName, uniqueId, expiredTime, apiScopeList }），
  // 失败不影响验证结论
  let mallId: string | undefined
  let mallName: string | undefined
  try {
    const info = await callTemuApi<Record<string, unknown>>(
      "bg.open.accesstoken.info.get.global",
      {},
      ctx,
    )
    const r = isRecord(info.result) ? info.result : {}
    const candidate = str(r.uniqueId, 64)
    if (candidate) mallId = candidate
    mallName = str(r.mallName, 100) ?? undefined
  } catch (err) {
    // 尽力而为：主验证已通过，仅告警留痕（防错绑比对无痕降级时无日志可查）
    console.warn(
      `[temu-sync] accesstoken.info 查询失败（uniqueId/mallName 缺失，不影响验证结论）: ${
        err instanceof Error ? err.message.slice(0, 120) : err
      }`,
    )
  }

  return { ok: true, identity: { mallType, mallId, mallName } }
}

export async function verifyStoreToken(
  storeId: string,
): Promise<{ ok: boolean; error?: string; mallType?: "full" | "semi"; mallId?: string }> {
  const [store] = await db.select().from(temuStores).where(eq(temuStores.id, storeId)).limit(1)
  if (!store) return { ok: false, error: "店铺不存在" }
  if (store.isDemo) return { ok: false, error: "演示店铺不支持录入 token（配置 TEMU 应用后创建真实店铺）" }
  if (!store.accessTokenEncrypted) return { ok: false, error: "未录入 access_token" }

  let accessToken: string
  try {
    accessToken = decrypt(store.accessTokenEncrypted)
  } catch (err) {
    console.error(
      "[temu-sync] access_token 解密失败（ENCRYPTION_KEY 轮换后未重加密？）：",
      err instanceof Error ? err.message : err,
    )
    return { ok: false, error: "access_token 解密失败（ENCRYPTION_KEY 轮换后未重加密？）" }
  }

  const probed = await probeStoreTokenIdentity(store, accessToken)
  if (!probed.ok) return probed
  const { mallType, mallId, mallName } = probed.identity

  await db
    .update(temuStores)
    .set({
      tokenState: "active",
      ...(mallType ? { mallType } : {}),
      ...(mallId ? { mallId } : {}),
      ...(mallName ? { mallName } : {}),
      updatedAt: new Date(),
    })
    .where(eq(temuStores.id, storeId))
  invalidateTemuCache(store.enterpriseId)
  return { ok: true, mallType, mallId }
}

function dueFilter(maxAgeMs: number) {
  return and(eq(temuStores.enabled, true), eq(temuStores.isDemo, false),
    isNotNull(temuStores.accessTokenEncrypted), sql`${temuStores.tokenState} <> 'invalid'`,
    or(isNotNull(temuStores.syncRequestedAt), isNotNull(temuStores.syncRunningId),
      and(eq(temuStores.syncEnabled, true), or(isNull(temuStores.lastSyncAt),
        lt(temuStores.lastSyncAt, new Date(Date.now() - maxAgeMs))))))
}

function availableStore() {
  return or(isNull(temuStores.syncStartedAt), lt(temuStores.syncStartedAt, sql`now() - interval '30 minutes'`))
}

/** 认领时只消耗本轮请求。恢复过期的手动轮次时，排在其后的请求继续保留。 */
async function runStoreRound(storeId: string, maxAgeMs?: number, enterpriseId?: string): Promise<StoreSyncOutcome | undefined> {
  const token = randomUUID()
  const startedAt = new Date()
  const [store] = await db.update(temuStores).set({
    syncToken: token, syncStartedAt: startedAt,
    syncRunningId: sql`coalesce(${temuStores.syncRunningId}, ${temuStores.syncPendingId})`,
    syncPendingId: sql`case when ${temuStores.syncRunningId} is not null then ${temuStores.syncPendingId} end`,
    syncRequestedAt: sql`case when ${temuStores.syncRunningId} is not null then ${temuStores.syncRequestedAt} end`,
  }).where(and(eq(temuStores.id, storeId), availableStore(),
    enterpriseId ? eq(temuStores.enterpriseId, enterpriseId) : undefined,
    maxAgeMs === undefined ? undefined : dueFilter(maxAgeMs)))
    .returning()
  if (!store) return
  const owned = and(eq(temuStores.id, storeId), eq(temuStores.syncToken, token))
  const beat = setInterval(() => {
    void db.update(temuStores).set({ syncStartedAt: new Date() }).where(owned)
      .catch(() => console.warn("[temu-sync] 续期失败", storeId))
  }, 60_000)
  const failure = (error: string): TemuSyncStatus => ({
    ok: false, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
    sources: { fatal: { ok: false, error: error.slice(0, 500) } },
  })
  try {
    let outcome: Awaited<ReturnType<typeof runSources>>
    try {
      outcome = await runSources(store, token)
    } catch (err) {
      const message = syncErrorText(err)
      outcome = { storeId, status: failure(message) }
      await recordSyncResult(storeId, "fatal", [""], startedAt, message).catch(() => {})
    }
    const status = outcome.status ?? failure(outcome.skipped ?? "无法同步")
    const finished = await db.transaction(async tx => {
      const [updated] = await tx.update(temuStores).set({
        syncToken: null, syncStartedAt: null, syncRunningId: null, updatedAt: new Date(),
        ...(outcome.status || store.syncRunningId ? { lastSyncAt: new Date(), lastSyncStatus: status } : {}),
      }).where(owned).returning({ pending: temuStores.syncPendingId, credential: temuStores.accessTokenEncrypted })
      if (!updated) return
      if (store.syncRunningId) await tx.insert(temuSyncReceipts).values({ id: store.syncRunningId, storeId, status })
      if (outcome.tokenExpired && updated.credential === store.accessTokenEncrypted) {
        // 失效店铺不会再次被认领。给排在本轮之后的手动申请单独回执，避免永久待处理。
        await tx.update(temuStores).set({ tokenState: "invalid", syncPendingId: null, syncRequestedAt: null })
          .where(eq(temuStores.id, storeId))
        if (updated.pending) await tx.insert(temuSyncReceipts).values({
          id: updated.pending, storeId, status: failure("店铺 token 已失效，本轮未执行，请重新录入后再同步"),
        })
      }
      return updated
    })
    if (!finished) return
    invalidateTemuCache(store.enterpriseId)
    return outcome.status ? { storeId, status: outcome.status } : { storeId, skipped: outcome.skipped }
  } finally { clearInterval(beat) }
}

export async function syncStore(storeId: string): Promise<StoreSyncOutcome> {
  return await runStoreRound(storeId) ?? { storeId, skipped: "店铺不存在或正在同步" }
}

export async function syncDueStores(
  maxAgeMs: number,
  opts: { enterpriseId?: string; running?: () => boolean; wait?: (ms: number) => Promise<void> } = {},
): Promise<StoreSyncOutcome[]> {
  const due = await db.select({ id: temuStores.id }).from(temuStores).where(and(
    opts.enterpriseId ? eq(temuStores.enterpriseId, opts.enterpriseId) : undefined, availableStore(), dueFilter(maxAgeMs)))
    .orderBy(temuStores.syncRequestedAt, temuStores.id)
  const outcomes: StoreSyncOutcome[] = []
  for (const store of due) {
    if (opts.running && !opts.running()) break
    try {
      const outcome = await runStoreRound(store.id, maxAgeMs, opts.enterpriseId)
      if (!outcome) continue
      outcomes.push(outcome)
    } catch (err) {
      console.error("[temu-sync] 同步轮次未完成", store.id, syncErrorText(err))
      continue
    }
    if (store.id !== due.at(-1)?.id) await (opts.wait?.(2000) ?? new Promise(r => setTimeout(r, 2000)))
  }
  return outcomes
}
