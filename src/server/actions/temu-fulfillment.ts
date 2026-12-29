"use server"

import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { temuProducts, temuSalesOverviews, temuSkuMaps, temuStores } from "@/db/schema"
import { getCurrentEnterpriseScope } from "@/lib/auth/session"
import { requireTemuContext, requireTemuStore, requireTemuWriteStore } from "@/server/services/temu-access"
import { bjDayRangeToInclusiveMs, toBjDay } from "@/lib/temu-bj-day"
import {
  callTemuApi,
  fulfillmentErrorHint,
  isDefiniteTemuRejection,
  isTemuRateLimited,
  type TemuCallContext,
  isTemuPermissionError,
  isTemuTokenExpired,
  TemuApiError,
} from "@/lib/temu-api/client"
import { getTemuCallContext } from "@/server/services/temu-sync"
import { temuCached, invalidateTemuCache } from "@/server/services/temu-cache"
import { PURCHASE_ORDER_STATUS } from "@/lib/temu-api/workbench-labels"
import { STOCK_COOLDOWN_MS, TemuQueueTimeoutError, TemuStockCooldownError } from "@/lib/temu-api/rate-limit"
import { StockPendingError, withStockAttempt } from "@/server/services/temu-stock-guard"
import { parseStockLimits, type StockStatus } from "@/lib/temu/stocking"
import {
  mergePurchaseOrders, PURCHASE_PAGE_BUDGET_MS, PURCHASE_PAGE_SIZE, PURCHASE_PAGES_PER_BATCH, type StockingType,
} from "@/lib/temu/purchase-orders"
import {
  temuPurchaseQuerySchema,
  temuPurchaseCancelSchema,
  temuStockableQuerySchema,
  temuStockApplyBatchSchema,
  temuAutoStockSchema,
  temuBjDaySchema,
  checkTemuDayRange,
  checkTemuDayRangePair,
} from "@/server/schemas/temu"

/**
 * Temu 备货工作台 Server Actions（M5-A 履约：采购单查询/取消 + VMI 批量申报/自动备货）
 *
 * 与核价调价工作台同模式：实时拉取不落库（备货单时效强、状态随发货推进，
 * 落库反而陈旧），读走 temu-cache 30s 短缓存；写操作校验备货页 tab 模块
 * 权限（页面可见即可用按钮，2026-10-22 口径）。
 * 接口口径 docs §8.13：glo.purchaseorder.get 分页 + statusList 过滤、
 * cancel 结构来自 temu-go SDK 并经实测推进验证（单条 apply/edit 与条码
 * labelv2 入口 2026-10-22 随备货单 UI 收敛移除，批量申报仍走 apply）。
 */

/* ─── 状态预设（statusList 组合；状态字典 PURCHASE_ORDER_STATUS 在 workbench-labels） ─── */

/** 状态预设 → statusList（官方口径只有 statusList 有效，purchaseOrderStatus/status 被忽略）。
 *  closed 不含 10：官方入参枚举止于 9-已超时，
 *  10-已取消为 temu-go 口径、未经官方文档确认，混入或致整组校验失败 */
const STATUS_PRESET: Record<string, number[] | undefined> = {
  todo: [0, 1],
  shipped: [2, 3],
  closed: [4, 5, 6, 7, 8, 9],
  all: undefined,
}

/* ─── 公共 ─── */

type StoreRow = typeof temuStores.$inferSelect

async function toWorkbenchError(storeId: string, err: unknown): Promise<string> {
  const message = err instanceof Error ? err.message : String(err)
  const ref = err instanceof TemuApiError && typeof err.requestId === "string" && err.requestId
    ? `（请求号 ${err.requestId.slice(0, 80)}）` : ""
  if (isTemuTokenExpired(err)) {
    await db
      .update(temuStores)
      .set({ tokenState: "invalid", updatedAt: new Date() })
      .where(eq(temuStores.id, storeId))
      .catch(() => console.warn("[temu] 记录令牌过期状态失败", { storeId }))
    return `店铺 access_token 已过期（${err.errorCode}），请在 TEMU 卖家中心重新授权，并在本站店铺管理更新令牌。${err.apiType}${ref}`
  }
  if (isTemuPermissionError(err)) {
    if (err.apiType.startsWith("bg.glo.purchaseorder.")) {
      const reason = typeof err.errorMsg === "string" ? err.errorMsg.trim().slice(0, 200) : ""
      return `店铺未授权 PA 备货接口 ${err.apiType}（${err.errorCode}）。请先核对自研应用权限，再在 TEMU 卖家中心重新授权并更新本站店铺令牌。${reason}${ref}`
    }
    return "店铺 token 未授权该接口组（卖家中心授权勾选或自研专属接口未开通）"
  }
  return fulfillmentErrorHint(err) ?? (message.slice(0, 300) || "官方接口调用失败")
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v)
  return null
}

function idStr(v: unknown, max: number): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return String(Math.trunc(v)).slice(0, max)
  if (typeof v === "string" && v.trim() !== "") return v.trim().slice(0, max)
  return null
}

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null
  const s = v.trim()
  return s ? s.slice(0, max) : null
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function asList(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v as Record<string, unknown>[]).filter(isRecord) : []
}

/* ─── 备货单查询 ─── */

export interface TemuPurchaseSkuRow {
  productSkuId: string
  /** 规格（颜色/尺码） */
  className: string | null
  /** 平台建议备货量 */
  adviceQuantity: number | null
  /** 已申报下单量 */
  purchaseQuantity: number | null
  /** 已发货量 */
  deliverQuantity: number | null
  /** 单 SKU 申报上限 */
  purchaseUpLimit: number | null
  thumbUrl: string | null
}

export interface TemuPurchaseOrderRow {
  /** 行级店铺归属（全部店铺视图按此分组/展示；写操作也按行级店铺发起） */
  storeId: string
  storeName: string
  /** 官方供应商名与令牌对应店名匹配，仅作全店去重的优先依据，不限制单店可见性。 */
  isSupplierStore: boolean
  subPurchaseOrderSn: string
  originalPurchaseOrderSn: string | null
  productSkcId: string | null
  /** 商品货号（官方顶层 productSn，2026-10-22 真实店探针实证） */
  productSn: string | null
  productName: string | null
  productPicture: string | null
  category: string | null
  status: number
  statusLabel: string
  /** 备货类型（2026-11-04 官方公告新增出参）：0=常规备货 1=海外备货；旧响应无此字段按常规 */
  stockingType: number
  /** 老数据在开放查询中保留原值。按类型查询的工作台仅接受明确匹配的记录。 */
  stockingTypeRaw: number | null
  /** 定制品不可申报（官方 3002） */
  isCustomProduct: boolean
  /** 1=紧急单 */
  urgencyType: number | null
  todayCanDeliver: boolean | null
  /** 可加量（edit 的业务门槛） */
  supportIncreaseNum: boolean
  /** 官方标记：可加入发货台（发货链路入口门槛） */
  isCanJoinDeliverPlatform: boolean
  /** 缺货标记 */
  lackTag: boolean
  purchaseTime: number | null
  expectLatestDeliverTime: number | null
  expectLatestArrivalTime: number | null
  receiveWarehouseName: string | null
  skuRows: TemuPurchaseSkuRow[]
  adviceTotal: number
  purchaseTotal: number
  deliverTotal: number
}

type PurchasePage = { stockingType: StockingType; pageNo: number }

/** 备货单列表（bg.glo.purchaseorder.get，实时 + 30s 缓存；默认待办=待接单+已接单待发货） */
export async function getTemuPurchaseOrdersAction(input: {
  store?: string
  status?: string
  batchPage?: number
  stockingType?: StockingType
  pageNo?: number
  /** 应用（主体）过滤：全部店铺视图按应用切分（单店时 store 已收敛） */
  app?: string
}): Promise<
  | {
      ok: true
      rows: TemuPurchaseOrderRow[]
      total: number
      sourceTotal?: number | null
      hasMore?: boolean
      observedAt?: string
      /** 全部店铺视图：个别店铺失败不阻断（未录 token/过期等），收集供 UI 提示 */
      errors?: Array<{ store: string; error: string }>
    }
  | { ok: false; error: string; pageTimeout?: boolean }
> {
  const parsed = temuPurchaseQuerySchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: "备货查询条件无效，请重新选择主体、店铺和备货状态" }
  const q = parsed.data
  const businessDay = toBjDay(new Date())
  if (q.store) {
    const guard = await requireTemuStore(q.store, "temu_purchase")
    if (!guard.ok) return guard
    const { store } = guard
    if (q.app && store.appId !== q.app) return { ok: false, error: "店铺不属于当前主体，请刷新后重新选择" }
    const page = q.stockingType !== undefined && q.pageNo !== undefined
      ? { stockingType: q.stockingType, pageNo: q.pageNo } : undefined
    return cachedPurchaseOrders(store, q.status, q.batchPage, businessDay, page)
  }
  // 全部店铺：企业鉴权 → 启用店铺逐店读取（共用应用和店铺额度），
  // 个别店铺失败不阻断整体（收集 errors），合并后按 purchaseTime 重排
  let ctx
  try {
    ctx = await requireTemuContext("temu_purchase")
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message.replace(/^FORBIDDEN: /, "") : String(err),
    }
  }
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const storeConds = [eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.enabled, true)]
  if (q.app) storeConds.push(eq(temuStores.appId, q.app))
  const storeRows = await db
    .select()
    .from(temuStores)
    .where(and(...storeConds))
    .orderBy(asc(temuStores.sortOrder), asc(temuStores.createdAt))
  const rows: TemuPurchaseOrderRow[] = []
  const errors: Array<{ store: string; error: string }> = []
  let total = 0
  for (const store of storeRows) {
    const r = await cachedPurchaseOrders(store, q.status, q.batchPage, businessDay)
    if (r.ok) {
      rows.push(...r.rows)
      total += r.total
    } else {
      errors.push({ store: store.name, error: r.error })
    }
  }
  return { ok: true as const, ...mergePurchaseOrders(rows, total), ...(errors.length ? { errors } : {}) }
}

// 单店、全店、按主体和开放查询共用单店读取。只缓存完整成功的结果，允许局部失败后单独重试。
function cachedPurchaseOrders(store: StoreRow, status: string, batchPage: number, day: string, page?: PurchasePage) {
  const range = page ? `type:${page.stockingType}:page:${page.pageNo}` : `batch:${batchPage}`
  return temuCached(
    `${store.enterpriseId}:purchase:${store.id}:${status}:${day}:${range}`,
    () => loadPurchaseOrders(store, status, batchPage, page),
  )
}

async function loadPurchaseOrders(
  store: StoreRow,
  status: string,
  batchPage: number,
  page?: PurchasePage,
): Promise<{ ok: true; rows: TemuPurchaseOrderRow[]; total: number; sourceTotal: number | null; hasMore: boolean; observedAt: string } | { ok: false; error: string; pageTimeout?: boolean }> {
  const built = await getTemuCallContext(store)
  if ("error" in built) return { ok: false, error: built.error }
  const statusList = STATUS_PRESET[status]
  const mallName = store.mallName?.trim().toLowerCase()
  // 工作台一次只拉一页，整个等待和重试共用页面预算。同页请求可共享此任务。
  const deadline = page ? AbortSignal.timeout(PURCHASE_PAGE_BUDGET_MS) : undefined
  const pageSize = PURCHASE_PAGE_SIZE
  const params: Record<string, unknown> = { pageSize }
  if (statusList) params.statusList = statusList
  if (page) params.stockingType = page.stockingType
  const rows: TemuPurchaseOrderRow[] = []
  let sourceTotal: number | null = null
  const firstPage = page?.pageNo ?? (batchPage - 1) * PURCHASE_PAGES_PER_BATCH + 1
  const lastPage = page?.pageNo ?? batchPage * PURCHASE_PAGES_PER_BATCH
  let hasMore = false
  const observedAt = new Date().toISOString()
  try {
    for (let pageNo = firstPage; pageNo <= lastPage; pageNo += 1) {
      const envelope = await callTemuApi<{
        total?: number
        subOrderForSupplierList?: unknown
      }>("bg.glo.purchaseorder.get", { ...params, pageNo }, deadline ? { ...built, signal: deadline } : built)
      const reportedTotal = envelope.result?.total
      const parsedTotal = num(reportedTotal)
      if (reportedTotal != null && (parsedTotal === null || !Number.isSafeInteger(parsedTotal) || parsedTotal < 0)) {
        return { ok: false, error: `TEMU 备货单第 ${pageNo} 页返回的总数无效，请重新查询` }
      }
      sourceTotal = parsedTotal ?? sourceTotal
      const raw = envelope.result?.subOrderForSupplierList ?? (sourceTotal === 0 ? [] : null)
      const pageRows = asList(raw)
      if (!Array.isArray(raw) || pageRows.length !== raw.length || pageRows.length > pageSize ||
        (sourceTotal === 0 && pageRows.length > 0)) {
        return { ok: false, error: `TEMU 备货单第 ${pageNo} 页未返回有效列表，请重新查询` }
      }
      hasMore = sourceTotal === null ? pageRows.length === pageSize : pageNo * pageSize < sourceTotal
      for (const it of pageRows) {
        // 子单号还用于去重和提交，不能截断后把两个不同的订单合成一单。
        const sn = typeof it.subPurchaseOrderSn === "string" ? it.subPurchaseOrderSn.trim() : ""
        if (!sn || sn.length > 64) return { ok: false, error: `TEMU 备货单第 ${pageNo} 页子单号无效，请重新查询` }
        const stockingTypeRaw = num(it.stockingType)
        if (page && stockingTypeRaw !== page.stockingType) {
          return { ok: false, error: `TEMU 备货单第 ${pageNo} 页返回的备货类型与筛选条件不符，请重新查询` }
        }
        const skuRows: TemuPurchaseSkuRow[] = asList(it.skuQuantityDetailList)
          .map((s) => ({
            productSkuId: idStr(s.productSkuId, 32) ?? "",
            className: str(s.className, 120),
            adviceQuantity: num(s.adviceQuantity),
            purchaseQuantity: num(s.purchaseQuantity),
            deliverQuantity: num(s.deliverQuantity),
            purchaseUpLimit: num(s.purchaseUpLimit),
            thumbUrl: Array.isArray(s.thumbUrlList) ? str(s.thumbUrlList[0], 1000) : null,
          }))
          .filter((s) => !!s.productSkuId)
        const statusNum = num(it.status) ?? -1
        const deliverInfo = isRecord(it.deliverInfo) ? it.deliverInfo : {}
        const receiveWarehouseName = str(deliverInfo.receiveWarehouseName, 120)
        rows.push({
          storeId: store.id,
          storeName: store.name,
          isSupplierStore: !!mallName && str(it.supplierName, 100)?.toLowerCase() === mallName,
          subPurchaseOrderSn: sn,
          originalPurchaseOrderSn: str(it.originalPurchaseOrderSn, 64),
          productSkcId: idStr(it.productSkcId, 32),
          productSn: str(it.productSn, 64),
          productName: str(it.productName, 500),
          productPicture: str(it.productSkcPicture, 1000),
          category: str(it.category, 120),
          status: statusNum,
          statusLabel: PURCHASE_ORDER_STATUS[statusNum] ?? `未知(${it.status})`,
          stockingType: stockingTypeRaw === 1 ? 1 : 0,
          stockingTypeRaw,
          isCustomProduct: it.isCustomProduct === true,
          urgencyType: num(it.urgencyType),
          todayCanDeliver: typeof it.todayCanDeliver === "boolean" ? it.todayCanDeliver : null,
          supportIncreaseNum: it.supportIncreaseNum === true,
          isCanJoinDeliverPlatform: it.isCanJoinDeliverPlatform === true,
          lackTag: asList(it.lackOrSoldOutTagList ?? it.lackOrSoldoutTagList).some((t) => t.isLack === true),
          purchaseTime: num(it.purchaseTime),
          expectLatestDeliverTime: num(
            deliverInfo.expectLatestDeliverTimeOrDefault ?? it.expectLatestDeliverTimeOrDefault,
          ),
          expectLatestArrivalTime: num(
            deliverInfo.expectLatestArrivalTimeOrDefault ?? it.expectLatestArrivalTimeOrDefault,
          ),
          receiveWarehouseName,
          skuRows,
          adviceTotal: skuRows.reduce((s, r) => s + (r.adviceQuantity ?? 0), 0),
          purchaseTotal: skuRows.reduce((s, r) => s + (r.purchaseQuantity ?? 0), 0),
          deliverTotal: skuRows.reduce((s, r) => s + (r.deliverQuantity ?? 0), 0),
        })
      }
      if (!hasMore) break
    }
  } catch (err) {
    if (page && err instanceof TemuQueueTimeoutError) {
      return { ok: false, error: err.message, pageTimeout: true }
    }
    if (deadline?.aborted && !(err instanceof TemuApiError && err.errorCode)) {
      return { ok: false, error: "本页备货查询超时，请稍后重试", pageTimeout: true }
    }
    return { ok: false, error: await toWorkbenchError(store.id, err) }
  }
  rows.sort((a, b) => (b.purchaseTime ?? 0) - (a.purchaseTime ?? 0))
  return { ok: true, rows, total: sourceTotal ?? rows.length, sourceTotal, hasMore, observedAt }
}

/* ─── 写操作（需备货页 tab 权限） ─── */

type CancellationReceipt = { successInfoList?: unknown; errorInfoList?: unknown; isSuccess?: boolean }

/** 整批成功可只给 isSuccess。返回逐单明细时，不能把未提及的单当成取消成功。 */
function cancellationFailures(result: CancellationReceipt | null | undefined, sns: string[]) {
  if (!result) return null
  const errors = asList(result.errorInfoList)
  if (result.errorInfoList != null && (!Array.isArray(result.errorInfoList) || errors.length !== result.errorInfoList.length)) return null
  const failed = errors.map(e => ({
    sn: idStr(e.id ?? e.subPurchaseOrderSn, 64) ?? "",
    reason: str(e.errorMsg ?? e.reason ?? e.failReason, 200) ?? "官方未返回原因",
  }))
  const failedIds = new Set(failed.map(f => f.sn))
  if (failedIds.size !== failed.length || failed.some(f => !sns.includes(f.sn))) return null
  if (result.isSuccess === false && !failed.length) return null
  if (result.successInfoList != null) {
    if (!Array.isArray(result.successInfoList)) return null
    const succeeded = new Set(result.successInfoList.map(item =>
      idStr(isRecord(item) ? item.id ?? item.subPurchaseOrderSn : item, 64)))
    for (const sn of sns) {
      if (failedIds.has(sn) === succeeded.has(sn)) return null
    }
  } else if (result.isSuccess !== true && sns.some(sn => !failedIds.has(sn))) return null
  return failed
}

/** 批量取消备货单（bg.glo.purchaseorder.cancel；仅待接单等早期状态，官方按单返回成败） */
export async function cancelTemuPurchaseOrdersAction(
  input: unknown,
): Promise<{ ok: true; failed: Array<{ sn: string; reason: string }> } | { ok: false; error: string }> {
  const q = temuPurchaseCancelSchema.parse(input)
  const guard = await requireTemuStore(q.store, "temu_purchase")
  if (!guard.ok) return { ok: false, error: guard.error }
  const built = await getTemuCallContext(guard.store)
  if ("error" in built) return { ok: false, error: built.error }
  let envelope: { result?: CancellationReceipt }
  try {
    envelope = await callTemuApi("bg.glo.purchaseorder.cancel", { subPurchaseOrderSnList: q.subPurchaseOrderSns }, built)
  } catch (err) {
    return { ok: false, error: await toWorkbenchError(guard.store.id, err) }
  }
  // 可能只取消了部分单据。回执不完整时也应让面板重新读取。
  invalidateTemuCache(guard.store.enterpriseId)
  const failed = cancellationFailures(envelope.result, q.subPurchaseOrderSns)
  if (!failed) return { ok: false, error: "取消回执不完整，请刷新备货单并核对平台状态，避免重复取消" }
  return { ok: true, failed }
}

/* ─── 可申报备货商品（本地商品池 + salesv2 canPurchase） ─── */

export interface TemuStockableSku {
  skuId: string
  className: string | null
  canPurchase: boolean
}

export interface TemuStockableRow {
  productSkcId: string
  productName: string | null
  mainImageUrl: string | null
  /** 主图转存 URL（COS/本地；展示优先于 kwcdn 外链） */
  mainImageCosUrl: string | null
  productSn: string | null
  /** 最近一次同步见到该行的时间（全部店铺视图跨店去重依据） */
  lastSeenAt: Date
  last7DaysSalesVolume: number | null
  warehouseAvailableStock: number | null
  availableSaleDays: number | null
  /** salesv2 任一 SKU canPurchase=true（官方无「可申报商品」查询接口，以此为准） */
  canPurchase: boolean
  skus: TemuStockableSku[]
}

/**
 * 可申报备货商品（本地 temu_product 在售池 join 最新销售行——库存/可售天数/
 * canPurchase/SKU 明细；官方无专门查询接口，VMI 申报按 SKC 直调 apply）。
 * 无搜索时按近 7 日销量降序取前 200（申报候选通常是动销品）。
 */
export async function getStockableProductsAction(input: {
  store: string
  q?: string
  onlyCanPurchase?: boolean
}): Promise<{ ok: true; rows: TemuStockableRow[] } | { ok: false; error: string }> {
  const q = temuStockableQuerySchema.parse(input)
  const guard = await requireTemuStore(q.store, "temu_purchase")
  if (!guard.ok) return guard
  const { store } = guard

  // 缓存键带 enterpriseId 前缀：申报/取消等写路径按企业前缀整体失效
  // （temu-cache invalidateTemuCache），单店裸键不会被覆盖到
  return temuCached(`${store.enterpriseId}:stockable:${store.id}:${q.q ?? ""}:${q.onlyCanPurchase}`, async () => {
    const conds = [
      eq(temuProducts.storeId, store.id),
      // 在售口径与商品页一致：官方 skcSiteStatus 1/11
      sql`${temuProducts.skcStatus} in (1, 11)`,
    ]
    if (q.q) {
      const like = `%${q.q}%`
      conds.push(
        or(
          ilike(temuProducts.productName, like),
          ilike(temuProducts.productSn, like),
          ilike(temuProducts.productSkcId, like),
        )!,
      )
    }
    const products = await db
      .select({
        productSkcId: temuProducts.productSkcId,
        productName: temuProducts.productName,
        mainImageUrl: temuProducts.mainImageUrl,
        mainImageCosUrl: temuProducts.mainImageCosUrl,
        productSn: temuProducts.productSn,
        lastSeenAt: temuProducts.lastSeenAt,
      })
      .from(temuProducts)
      .where(and(...conds))
      .orderBy(desc(temuProducts.productSkcId))
      .limit(200)
    if (products.length === 0) return { ok: true as const, rows: [] as TemuStockableRow[] }

    // 最新销售行（库存/可售天数/近7日销量/SKU 明细含 canPurchase）。
    // 注意 temu_product.last7_days_sales_volume 是插件时代死列（同步链路不写），
    // 近7日销量取最新销售行；可用库存列 warehouse_available_stock 官方已不在
    // SKC 顶层返回（恒空），改按 priceDetail 各 SKU inventoryNumInfo 求和（同商品页）
    const skcIds = products.map((p) => p.productSkcId)
    const salesRows = await db
      .select({
        skcId: temuSalesOverviews.skcId,
        last7DaysSalesVolume: temuSalesOverviews.last7DaysSalesVolume,
        availableSaleDays: temuSalesOverviews.availableSaleDays,
        priceDetail: temuSalesOverviews.priceDetail,
      })
      .from(temuSalesOverviews)
      .where(and(eq(temuSalesOverviews.storeId, store.id), inArray(temuSalesOverviews.skcId, skcIds)))
      .orderBy(desc(temuSalesOverviews.capturedAt))
    const latestBySkc = new Map<string, (typeof salesRows)[number]>()
    for (const row of salesRows) {
      if (!latestBySkc.has(row.skcId)) latestBySkc.set(row.skcId, row)
    }

    /** priceDetail 各 SKU 的仓库可用库存求和（官方仅 SKU 级返回，任一 SKU 有值即计） */
    const sumSkuWarehouseStock = (rows: unknown[]): number | null => {
      let sum = 0
      let any = false
      for (const item of rows) {
        const s = isRecord(item) ? item : null
        const inv = s && isRecord(s.inventoryNumInfo) ? s.inventoryNumInfo : null
        const v = inv ? num(inv.warehouseInventoryNum) : null
        if (v != null) {
          sum += v
          any = true
        }
      }
      return any ? sum : null
    }

    const rows: TemuStockableRow[] = []
    for (const p of products) {
      const latest = latestBySkc.get(p.productSkcId)
      const skuRows = asList(latest?.priceDetail)
      const skus: TemuStockableSku[] = skuRows
        .map((s) => ({
          skuId: idStr(s.productSkuId, 32) ?? "",
          className: str(s.className, 120),
          canPurchase: s.canPurchase === true,
        }))
        .filter((s) => !!s.skuId)
      const canPurchase = skus.some((s) => s.canPurchase)
      if (q.onlyCanPurchase && !canPurchase) continue
      rows.push({
        productSkcId: p.productSkcId,
        productName: p.productName,
        mainImageUrl: p.mainImageUrl,
        mainImageCosUrl: p.mainImageCosUrl,
        productSn: p.productSn,
        lastSeenAt: p.lastSeenAt,
        last7DaysSalesVolume: latest?.last7DaysSalesVolume ?? null,
        warehouseAvailableStock: sumSkuWarehouseStock(skuRows),
        availableSaleDays: latest?.availableSaleDays ?? null,
        canPurchase,
        skus,
      })
    }
    // 默认排序按真实近7日销量（商品表死列排序会退化为 skcId 倒序）
    rows.sort((a, b) => (b.last7DaysSalesVolume ?? 0) - (a.last7DaysSalesVolume ?? 0))
    return { ok: true as const, rows }
  })
}

export interface TemuStockApplyBatchResult extends StockStatus {
  productSkcId: number
  productName: string
}

async function stockFailure(storeId: string, err: unknown) {
  const error = await toWorkbenchError(storeId, err)
  if (err instanceof TemuStockCooldownError) {
    return { ok: false, error, issue: "limited", retryAfterMs: err.retryAfterMs } as const
  }
  const limited = isTemuRateLimited(err)
  const uncertain = err instanceof StockPendingError || (err instanceof TemuApiError && !isDefiniteTemuRejection(err))
  return {
    ok: false, error,
    issue: uncertain ? "uncertain" : limited ? "limited" :
      err instanceof TemuQueueTimeoutError || !(err instanceof TemuApiError) ? "paused" : undefined,
    retryAfterMs: limited ? STOCK_COOLDOWN_MS : undefined,
  } as const
}

/**
 * 批量申报备货（逐项串行调 bg.glo.purchaseorder.apply，共用客户端限流）。
 * 数量/商品限制以官方错误原样透传（apply 上限官方未文档化——定制品 3002、
 * 非本店商品 2000000 已实测；量上限首次真实申报确认）。
 */
export async function batchApplyTemuStockingAction(
  input: unknown,
): Promise<{ ok: true; results: TemuStockApplyBatchResult[] } | { ok: false; error: string }> {
  const q = temuStockApplyBatchSchema.parse(input)
  const guard = await requireTemuWriteStore(q.store, "temu_purchase", "temu_apply_stocking")
  if (!guard.ok) return guard
  const built = await getTemuCallContext(guard.store)
  if ("error" in built) return { ok: false, error: built.error }

  const results: TemuStockApplyBatchResult[] = []
  for (const item of q.items) {
    try {
      await withStockAttempt(built, guard.store.id, item.productSkcId, ctx => callTemuApi(
        "bg.glo.purchaseorder.apply",
        {
          productSkcId: item.productSkcId,
          purchaseDetailList: item.skuIds.map((id) => ({
            productSkuId: Number(id),
            productSkuPurchaseQuantity: item.quantity,
          })),
        },
        ctx,
      ))
      results.push({ productSkcId: item.productSkcId, productName: item.productName ?? "", ok: true })
    } catch (err) {
      const failure = await stockFailure(guard.store.id, err)
      results.push({
        productSkcId: item.productSkcId,
        productName: item.productName ?? "",
        ...failure,
      })
      if (failure.issue) break
    }
  }
  // 任一项申报成功都会改变备货单/可申报池，失效面板缓存（与工作台写路径对齐）
  invalidateTemuCache(guard.store.enterpriseId)
  return { ok: true, results }
}

/* ─── 质检（bg.goods.qualityinspection.get/detail；参数表 docs §8.17 官方文档站实证，
     业务级未实测——必填分页是 pageInfo{pageNo,pageSize} 包装结构） ─── */

export interface TemuQcInspectionRow {
  /** 质检子单 id（详情入参） */
  qcBillId: number | null
  productSkuId: string | null
  productSkcId: string | null
  spuId: string | null
  skuName: string | null
  spec: string | null
  catName: string | null
  purchaseNo: string | null
  qcResultUpdateTime: string | null
  thumbUrl: string | null
  /** 文档口径列表行不带质检结果值；官方若返回则透传（1-合格 2-不合格） */
  skuQcResult: number | null
  /** 货号（本地反查 temu_products.product_sn；质检接口只回 ID 族，未命中 null） */
  productSn: string | null
}

/** 质检列表货号本地反查（按行序号）：优先 SKC 直查 temu_products（口径同
 *  temu-return loadSkcMeta），skc 缺失/未命中的行退 sku_map（skuId→skcId）
 *  两跳再查；页大小 20，批查开销可忽略。 */
async function loadQcProductSnByRow(
  storeId: string,
  rows: Array<{ productSkcId: string | null; productSkuId: string | null }>,
): Promise<Map<number, string>> {
  const byRow = new Map<number, string>()
  const querySnBySkc = async (skcIds: string[]): Promise<Map<string, string>> => {
    const map = new Map<string, string>()
    if (skcIds.length === 0) return map
    const found = await db
      .select({ productSkcId: temuProducts.productSkcId, productSn: temuProducts.productSn })
      .from(temuProducts)
      .where(and(eq(temuProducts.storeId, storeId), inArray(temuProducts.productSkcId, skcIds)))
    for (const r of found) if (r.productSn) map.set(r.productSkcId, r.productSn)
    return map
  }
  // 第一跳：有 skcId 的行直查
  const skcIds = [...new Set(rows.map((r) => r.productSkcId).filter((v): v is string => !!v))]
  const snBySkc = await querySnBySkc(skcIds)
  const unresolved: number[] = []
  rows.forEach((r, i) => {
    const sn = r.productSkcId ? snBySkc.get(r.productSkcId) : undefined
    if (sn) byRow.set(i, sn)
    else if (r.productSkuId) unresolved.push(i)
  })
  // 第二跳：skc 缺失/未命中 → sku_map（skuId→skcId）→ temu_products
  if (unresolved.length > 0) {
    const skuIds = [...new Set(unresolved.map((i) => rows[i]!.productSkuId!))]
    const mapRows = await db
      .select({ skuId: temuSkuMaps.skuId, skcId: temuSkuMaps.skcId })
      .from(temuSkuMaps)
      .where(and(eq(temuSkuMaps.storeId, storeId), inArray(temuSkuMaps.skuId, skuIds)))
    const skcBySku = new Map(mapRows.map((m) => [m.skuId, m.skcId]))
    const secondSkcIds = [
      ...new Set(mapRows.map((m) => m.skcId).filter((id) => !snBySkc.has(id))),
    ]
    const snBySkc2 = await querySnBySkc(secondSkcIds)
    for (const i of unresolved) {
      const skc = skcBySku.get(rows[i]!.productSkuId!)
      const sn = skc ? snBySkc2.get(skc) ?? snBySkc.get(skc) : undefined
      if (sn) byRow.set(i, sn)
    }
  }
  return byRow
}

/** 逗号/空白分隔多值 → 去空去重数组（数量与格式合法性由 schema 收口报错，绝不静默截断/丢弃） */
const splitSearchList = (v?: string): string[] =>
  [...new Set((v ?? "").split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean))]

/** 质检列表入参（skuQcResult/pageNo/搜索串畸形值在进官方接口前先收口为友好错误） */
const temuQcListQuerySchema = z.object({
  store: z.string().uuid(),
  asOfNow: z.boolean().optional(),
  /** 1-合格 2-不合格；缺省=全部 */
  skuQcResult: z.union([z.literal(1), z.literal(2)]).optional(),
  pageNo: z.coerce.number().int().min(1).max(500).default(1),
  /** 结果更新时间范围（两端含，北京日界 YYYY-MM-DD）；缺省=全部时间 */
  dateFrom: temuBjDaySchema.optional(),
  dateTo: temuBjDaySchema.optional(),
  /** 搜索：采购单号（官方 purchaseNo[]，逗号分隔多值） */
  purchaseNo: z.string().max(200).optional(),
  /** 搜索：SKU ID（官方 skuIdList[]，逗号分隔多值） */
  skuId: z.string().max(200).optional(),
  /** 搜索：SKC ID（官方 skcIdList[]，逗号分隔多值） */
  skcId: z.string().max(200).optional(),
}).superRefine((val, ctx) => {
  if (!checkTemuDayRangePair(val, ctx)) return
  checkTemuDayRange(val, ctx)
  // 搜索串口径：token >50 或 ID 族含非纯数字时直接报错——静默丢弃过滤条件会让列表退化成未过滤全量
  for (const [key, label, idOnly] of [
    ["purchaseNo", "采购单号", false],
    ["skuId", "SKU ID", true],
    ["skcId", "SKC ID", true],
  ] as const) {
    const tokens = splitSearchList(val[key])
    if (tokens.length > 50) {
      ctx.addIssue({ code: "custom", path: [key], message: `${label}一次最多 50 个（当前 ${tokens.length} 个）` })
      continue
    }
    if (!idOnly) continue
    const bad = tokens.find((t) => !/^\d+$/.test(t) || !Number.isSafeInteger(Number(t)))
    if (bad) {
      ctx.addIssue({ code: "custom", path: [key], message: `${label}仅支持数字 ID（如 123），无法识别「${bad}」` })
    }
  }
})

/** 质检列表（30s 缓存；默认筛选不合格由 UI 传 skuQcResult=2） */
export async function getTemuQualityInspectionsAction(input: {
  store: string
  asOfNow?: boolean
  /** 1-合格 2-不合格；缺省=全部 */
  skuQcResult?: 1 | 2
  pageNo?: number
  /** 搜索：采购单号/SKU ID/SKC ID（逗号分隔多值，官方数组入参） */
  purchaseNo?: string
  skuId?: string
  skcId?: string
  /** 结果更新时间范围（两端含，北京日界 YYYY-MM-DD）；缺省=全部时间 */
  dateFrom?: string
  dateTo?: string
}): Promise<{ ok: true; rows: TemuQcInspectionRow[]; total: number; sourceTotal: number | null; windowMs: { start: number; end: number } | null } | { ok: false; error: string }> {
  const parsed = temuQcListQuerySchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "参数错误" }
  }
  const guard = await requireTemuStore(parsed.data.store, "temu_qc")
  if (!guard.ok) return guard
  const { store } = guard
  const { skuQcResult, pageNo, purchaseNo, skuId, skcId } = parsed.data
  const asOf = parsed.data.asOfNow ? new Date() : undefined
  // 生效时间范围进缓存键：同一页换日期不得命中旧范围缓存
  const dateRange =
    parsed.data.dateFrom && parsed.data.dateTo
      ? bjDayRangeToInclusiveMs(parsed.data.dateFrom, parsed.data.dateTo, asOf)
      : null
  const purchaseNos = splitSearchList(purchaseNo)
  // schema 已保证 ID token 全为纯数字（安全整数），此处无需再过滤
  const skuIds = splitSearchList(skuId).map(Number)
  const skcIds = splitSearchList(skcId).map(Number)
  // 缓存键带 enterpriseId 前缀：写路径按企业前缀整体失效（同 stockable 键）
  const cacheFilters = [skuQcResult, pageNo, parsed.data.dateFrom, parsed.data.dateTo, purchaseNos, skuIds, skcIds,
    asOf !== undefined && dateRange?.end === asOf.getTime()]
  return temuCached(
    `${store.enterpriseId}:qc-list:${store.id}:${JSON.stringify(cacheFilters)}`,
    async () => {
    const built = await getTemuCallContext(store)
    if ("error" in built) return { ok: false as const, error: built.error }
    try {
      const envelope = await callTemuApi<{ total?: unknown; skuList?: unknown }>(
        "bg.goods.qualityinspection.get",
        {
          pageInfo: { pageNo, pageSize: 20 },
          ...(skuQcResult ? { skuQcResult } : {}),
          ...(dateRange
            ? { qcResultUpdateTimeBegin: dateRange.start, qcResultUpdateTimeEnd: dateRange.end }
            : {}),
          ...(purchaseNos.length ? { purchaseNo: purchaseNos } : {}),
          ...(skuIds.length ? { skuIdList: skuIds } : {}),
          ...(skcIds.length ? { skcIdList: skcIds } : {}),
        },
        built,
      )
      const rows: Omit<TemuQcInspectionRow, "productSn">[] = asList(envelope.result?.skuList).map((it) => ({
        qcBillId: num(it.qcBillId),
        productSkuId: idStr(it.productSkuId, 32),
        productSkcId: idStr(it.productSkcId, 32),
        spuId: idStr(it.spuId, 32),
        skuName: str(it.skuName, 300),
        spec: str(it.spec, 120),
        catName: str(it.catName, 120),
        purchaseNo: str(it.purchaseNo, 64),
        qcResultUpdateTime: str(it.qcResultUpdateTime, 40),
        thumbUrl: str(it.thumbUrl, 500),
        skuQcResult: num(it.skuQcResult) ?? num(it.qcResult),
      }))
      // 货号本地反查（质检接口只回 ID 族；随 30s 缓存一并缓存，页 20 行开销可忽略）
      const snByRow = await loadQcProductSnByRow(store.id, rows)
      const withSn: TemuQcInspectionRow[] = rows.map((r, i) => ({
        ...r,
        productSn: snByRow.get(i) ?? null,
      }))
      const sourceTotal = num(envelope.result?.total)
      return { ok: true as const, rows: withSn, total: sourceTotal ?? rows.length, sourceTotal, windowMs: dateRange }
    } catch (err) {
      return { ok: false as const, error: await toWorkbenchError(store.id, err) }
    }
  })
}

export interface TemuQcFlaw {
  name: string | null
  desc: string | null
  /** 严重程度码 */
  degree: number | null
  /** 严重程度文案（实测返回如「中等」） */
  degreeDesc: string | null
  images: string[]
  remark: string | null
  productSkuIds: string[]
}

export interface TemuQcSize {
  location: string | null
  sizeName: string | null
  minQcSize: string | null
  maxQcSize: string | null
  expectMinSize: string | null
  expectMaxSize: string | null
}

export interface TemuQcSkuRow {
  productSkuId: string | null
  sizeName: string | null
  expectQcQuantity: number | null
  defectiveQcQuantity: number | null
  totalQuantity: number | null
}

/** 质检历史条目：真实报文（2026-10-22 探针实证）为 historyVOS[]{...单据头, qcDetail{全部明细}}——
 *  qcDetail 仅随不合格/更正类历史项返回（疵点/尺码/SKU 行随单据走）；合格单
 *  历史项只有单据头、无 qcDetail（官方文档画在顶层，实际也不是） */
export interface TemuQcHistoryEntry {
  /** 1-质检单 2-稽查单 3-更正单（历史项层） */
  qcType: number | null
  qcBillNo: string | null
  startTime: string | null
  finishTime: string | null
  // 以下来自内嵌 qcDetail（缺失时为 null）
  detailQcType: number | null
  qcResult: number | null
  expectQcQuantity: number | null
  defectiveQcQuantity: number | null
  totalQuantity: number | null
  qcOperatorName: string | null
  qcStartTime: number | null
  qcEndTime: number | null
  auditName: string | null
  auditTime: number | null
  receiptNo: string | null
  qcGroupName: string | null
  deliveryQcTime: number | null
  skus: TemuQcSkuRow[]
  flaws: TemuQcFlaw[]
  sizes: TemuQcSize[]
}

export interface TemuQcDetail {
  histories: TemuQcHistoryEntry[]
}

/** 质检详情入参（qcBillId 畸形值在进官方接口前先收口为友好错误） */
const temuQcDetailQuerySchema = z.object({
  store: z.string().uuid(),
  qcBillId: z.coerce.number().int().positive(),
})

/** 质检结果详情（qcBillId 来自列表行；真实结构=historyVOS 每条可内嵌 qcDetail） */
export async function getTemuQualityInspectionDetailAction(input: {
  store: string
  qcBillId: number
}): Promise<{ ok: true; detail: TemuQcDetail } | { ok: false; error: string }> {
  const parsed = temuQcDetailQuerySchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "参数错误" }
  }
  const guard = await requireTemuStore(parsed.data.store, "temu_qc")
  if (!guard.ok) return guard
  const built = await getTemuCallContext(guard.store)
  if ("error" in built) return { ok: false, error: built.error }
  try {
    const envelope = await callTemuApi<Record<string, unknown>>(
      "bg.goods.qualityinspectiondetail.get",
      { qcBillId: parsed.data.qcBillId },
      built,
    )
    const r = envelope.result ?? {}
    const mapFlaws = (d: Record<string, unknown>): TemuQcFlaw[] =>
      asList(d.flawDTOList).map((f) => ({
        name: str(f.flawNameDesc ?? f.flawName, 200),
        desc: str(f.flawDesc, 200),
        degree: num(f.flawDegree),
        degreeDesc: str(f.flawDegreeDesc, 60),
        images: (Array.isArray(f.attachments) ? f.attachments : [])
          .map((x) =>
            typeof x === "string" ? str(x, 1000) : isRecord(x) ? str(x.url, 1000) : null,
          )
          .filter((x): x is string => !!x),
        remark: str(f.remark, 300),
        productSkuIds: (Array.isArray(f.productSkuId) ? f.productSkuId : [])
          .map((x) => idStr(x, 32))
          .filter((x): x is string => !!x),
      }))
    const mapSizes = (d: Record<string, unknown>): TemuQcSize[] =>
      asList(d.sizeDTOList).map((s) => ({
        location: str(s.locationTypeName, 60),
        sizeName: str(s.sizeName, 60),
        minQcSize: str(s.minQcSize, 32),
        maxQcSize: str(s.maxQcSize, 32),
        expectMinSize: str(s.expectMinSize, 32),
        expectMaxSize: str(s.expectMaxSize, 32),
      }))
    const mapSkus = (d: Record<string, unknown>): TemuQcSkuRow[] =>
      asList(d.skuDTOList).map((s) => ({
        productSkuId: idStr(s.productSkuId, 32),
        sizeName: str(s.sizeName, 60),
        expectQcQuantity: num(s.expectQcQuantity),
        defectiveQcQuantity: num(s.defectiveQcQuantity),
        totalQuantity: num(s.totalQuantity),
      }))
    // 实测口径：qcDetail 仅随不合格/更正历史项内嵌，合格单历史项无此键（d 为空对象兜底）
    const histories: TemuQcHistoryEntry[] = asList(r.historyVOS).map((h) => {
      const d = isRecord(h.qcDetail) ? h.qcDetail : {}
      return {
        qcType: num(h.qcType),
        qcBillNo: str(h.qcBillNo, 64) ?? str(d.qcBillNo, 64),
        startTime: str(h.startTime, 40),
        finishTime: str(h.finishTime, 40),
        detailQcType: num(d.qcType),
        qcResult: num(d.qcResult) ?? num(h.qcResult),
        expectQcQuantity: num(d.expectQcQuantity),
        defectiveQcQuantity: num(d.defectiveQcQuantity),
        totalQuantity: num(d.totalQuantity),
        qcOperatorName: str(d.qcOperatorName, 120),
        qcStartTime: num(d.qcStartTime),
        qcEndTime: num(d.qcEndTime),
        auditName: str(d.auditName, 120),
        auditTime: num(d.auditTime),
        receiptNo: str(d.receiptNo, 64),
        qcGroupName: str(d.qcGroupName, 120),
        deliveryQcTime: num(d.deliveryQcTime),
        skus: mapSkus(d),
        flaws: mapFlaws(d),
        sizes: mapSizes(d),
      }
    })
    // 防御：若官方某天把 qcDetail 放回顶层（文档口径），无历史时兜底一条
    if (histories.length === 0 && isRecord(r.qcDetail)) {
      const d = r.qcDetail
      histories.push({
        qcType: num(d.qcType),
        qcBillNo: str(d.qcBillNo, 64),
        startTime: null,
        finishTime: null,
        detailQcType: num(d.qcType),
        qcResult: num(d.qcResult),
        expectQcQuantity: num(d.expectQcQuantity),
        defectiveQcQuantity: num(d.defectiveQcQuantity),
        totalQuantity: num(d.totalQuantity),
        qcOperatorName: str(d.qcOperatorName, 120),
        qcStartTime: num(d.qcStartTime),
        qcEndTime: num(d.qcEndTime),
        auditName: str(d.auditName, 120),
        auditTime: num(d.auditTime),
        receiptNo: str(d.receiptNo, 64),
        qcGroupName: str(d.qcGroupName, 120),
        deliveryQcTime: num(d.deliveryQcTime),
        skus: mapSkus(d),
        flaws: mapFlaws(d),
        sizes: mapSizes(d),
      })
    }
    const detail: TemuQcDetail = { histories }
    return { ok: true, detail }
  } catch (err) {
    return { ok: false, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/* ─── 自动备货（apply 大数值钓官方上限 → SKU 级判断按最大量备满；
     上限查询无专用接口，官方错误文案返回上限——错误格式未实测，UI 先试跑确认） ─── */

const AUTO_STOCK_SLEEP_MS = 350
const autoSleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export interface TemuAutoStockSkuLimit {
  skuId: string
  /** 解析出的最大可申请量；null=未能解析 */
  maxQuantity: number | null
}

export interface TemuAutoStockResult {
  dryRun: boolean
  /** 探测的官方原始错误（试跑展示/排障） */
  rawError: string | null
  skuLimits: TemuAutoStockSkuLimit[]
  /** 达标并已按最大量申报的 SKU */
  applied: Array<{ skuId: string; quantity: number }>
  /** 全部低于最低量时的回填建议（各 SKU 最大量的最小值，统一量安全值） */
  backfillQuantity?: number
  /** 探测被官方意外接受后已按单回滚 */
  rolledBack?: boolean
  rollbackNote?: string
}

type StockProbeResponse = { ok: true; result: TemuAutoStockResult } | Awaited<ReturnType<typeof stockFailure>> |
  { ok: false; error: string; issue?: undefined; retryAfterMs?: undefined }

/** 保留大数值探测。dryRun 只跳过按上限正式申报，探测本身仍是真实写操作。 */
export async function autoStockingLinkAction(input: unknown): Promise<StockProbeResponse> {
  const parsed = temuAutoStockSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: "请核对备货商品及 SKU 参数" }
  const q = parsed.data
  const guard = await requireTemuWriteStore(q.store, "temu_purchase", "temu_apply_stocking")
  if (!guard.ok) return guard
  const built = await getTemuCallContext(guard.store)
  if ("error" in built) return { ok: false, error: built.error }
  try {
    return await withStockAttempt(built, guard.store.id, q.productSkcId, (ctx, recordRollback) =>
      probeStock(q, guard.store, ctx, recordRollback))
  } catch (err) {
    return stockFailure(guard.store.id, err)
  }
}

async function probeStock(
  q: z.infer<typeof temuAutoStockSchema>, store: StoreRow, built: TemuCallContext,
  recordRollback: (confirmed: boolean) => void,
): Promise<StockProbeResponse> {
  // 1) 探测：全 SKU 报大数值，期望官方以错误文案返回各自上限
  let rawError: string | null = null
  let officialMsg: string | null = null
  let probeAccepted = false
  let probeRaw = ""
  try {
    const env = await callTemuApi<Record<string, unknown>>(
      "bg.glo.purchaseorder.apply",
      {
        productSkcId: q.productSkcId,
        purchaseDetailList: q.skuIds.map((id) => ({
          productSkuId: Number(id),
          productSkuPurchaseQuantity: q.probeQuantity,
        })),
      },
      built,
    )
    probeAccepted = true
    recordRollback(false)
    probeRaw = JSON.stringify(env.result ?? env)
  } catch (err) {
    const failure = await stockFailure(store.id, err)
    rawError = failure.error
    if (failure.issue || isTemuPermissionError(err) || isTemuTokenExpired(err)) return failure
    // 系统异常、限频或权限错误中的等待秒数、请求号等数字均不能作为申报上限。
    if (!(err instanceof TemuApiError) || !isDefiniteTemuRejection(err) || err.errorCode === 4000004 ||
      !err.errorMsg || !/(?:申请|申报|备货|下单|采购|数量|件数)/.test(err.errorMsg) ||
      !/最多|最大|上限|不得超过|不能超过|不可超过|可(?:申请|申报|备货)(?:数量|量)/.test(err.errorMsg)) {
      return { ok: false, error: rawError }
    }
    officialMsg = err.errorMsg
  }
  if (probeAccepted) {
    // 探测被官方接受（无上限拦截）：尽力回滚，绝不停留在大数值申报
    const raw = probeRaw
    const sns = [
      ...new Set(
        [...raw.matchAll(/"(?:subPurchaseOrderSn|purchaseOrderSn)"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!),
      ),
    ]
    let rolledBack = false
    let rollbackNote: string
    if (sns.length > 0) {
      await autoSleep(AUTO_STOCK_SLEEP_MS)
      try {
        const cancelled = await callTemuApi<CancellationReceipt>(
          "bg.glo.purchaseorder.cancel", { subPurchaseOrderSnList: sns }, built,
        )
        if (cancellationFailures(cancelled.result, sns)?.length !== 0) {
          throw new Error("未收到全部取消回执")
        }
        rolledBack = true
        rollbackNote = `探测申报意外被官方接受，已自动取消回滚（${sns.length} 单）——该链接上限未知，建议人工处理`
      } catch {
        rollbackNote = `探测申报意外被官方接受且自动取消失败（${sns.join("、")}）——请立即到「备货单」页手动取消！`
      }
    } else {
      rollbackNote = "探测申报被官方接受且响应未含单号——请立即到「备货单」页核查并手动取消！"
    }
    // 探测已真实产生/取消过备货单，失效面板缓存让备货单列表立即反映回滚结果
    recordRollback(rolledBack)
    invalidateTemuCache(store.enterpriseId)
    return {
      ok: true,
      result: {
        dryRun: q.dryRun,
        rawError: null,
        skuLimits: q.skuIds.map((id) => ({ skuId: id, maxQuantity: null })),
        applied: [],
        rolledBack,
        rollbackNote,
      },
    }
  }

  // 2) 解析上限（数量对齐 skuIds；单数字=各 SKU 同值；对不齐=解析失败交试跑人工确认）
  const limits = parseStockLimits(officialMsg ?? "", q.skuIds)
  const skuLimits: TemuAutoStockSkuLimit[] = q.skuIds.map((id, i) => ({
    skuId: id,
    maxQuantity: limits[i] ?? null,
  }))
  // UI（auto-stock-dialogs 探测）只走 dryRun 分支；下方非 dryRun 申报分支仅集成测试可达（见函数头注释）
  if (q.dryRun) {
    return { ok: true, result: { dryRun: true, rawError, skuLimits, applied: [] } }
  }

  // 3) SKU 级判断：达标按最大量备满申报；全部低于→不申报，返回回填建议
  const qualified = skuLimits.filter((x) => x.maxQuantity != null && x.maxQuantity >= q.minQuantity)
  if (qualified.length === 0) {
    const valid = skuLimits.map((x) => x.maxQuantity).filter((x): x is number => x != null)
    const backfill = valid.length > 0 ? Math.min(...valid) : null
    return {
      ok: true,
      result: {
        dryRun: false,
        rawError,
        skuLimits,
        applied: [],
        // 上限 0=当前不可申报，回填无意义；仅正数上限回填
        ...(backfill != null && backfill > 0 ? { backfillQuantity: backfill } : {}),
      },
    }
  }
  await autoSleep(AUTO_STOCK_SLEEP_MS)
  try {
    await callTemuApi(
      "bg.glo.purchaseorder.apply",
      {
        productSkcId: q.productSkcId,
        purchaseDetailList: qualified.map((x) => ({
          productSkuId: Number(x.skuId),
          productSkuPurchaseQuantity: x.maxQuantity,
        })),
      },
      built,
    )
  } catch (err) {
    return stockFailure(store.id, err)
  }
  // 申报成功后失效面板缓存：备货单待办/可申报池立即刷新
  invalidateTemuCache(store.enterpriseId)
  return { ok: true, result: { dryRun: false, rawError, skuLimits, applied: qualified.map((x) => ({ skuId: x.skuId, quantity: x.maxQuantity! })) } }
}
