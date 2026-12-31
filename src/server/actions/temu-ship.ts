"use server"

import { createHash, randomUUID } from "node:crypto"
import { and, asc, desc, eq, getTableColumns, gte, inArray, isNotNull, isNull, lt, ne, not, or, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import { db } from "@/db/client"
import { activeShipWrites, guardedShipWrite } from "@/server/services/temu-shipping-guard"
import type { ReservationRow, ShipOutcome } from "@/lib/temu/auto-shipment"
import { redis } from "@/lib/redis"
import {
  temuStores,
  temuShipOrders,
  temuShipPackages,
  temuProducts,
  temuPriorityLinks,
  temuPackingSubmissions,
  temuSalesOverviews,
  temuLogisticsConfig,
  inventoryProducts,
  inventoryStocks,
  type TemuShipReceiveAddress,
} from "@/db/schema"
import { getCurrentEnterpriseScope, requireUserContext } from "@/lib/auth/session"
import { requireTemuContext, requireTemuStore, requireTemuWriteStore, temuAccessError } from "@/server/services/temu-access"
import { authorizedTemuMutation } from "@/server/services/temu-mutation-scope"
import {
  callTemuApi,
  fulfillmentErrorHint,
  isBoxMarkPending,
  isTemuPermissionError,
  isTemuTokenExpired,
  TEMU_CN_GATEWAY,
  TEMU_PA_GATEWAY,
  TemuApiError,
  type TemuCallContext,
  type TemuMutationEvent,
} from "@/lib/temu-api/client"
import { hasTemuLimitCode, withTemuTraffic } from "@/lib/temu-api/rate-limit"
import { readBodyBounded } from "@/lib/net/read-body-bounded"
import { getTemuCallContext, upsertShipOrderRows } from "@/server/services/temu-sync"
import { claimPackingSubmission, finishPackingSubmission } from "@/server/services/temu-packing-submissions"
import { SHIP_ORDER_STATUS } from "@/lib/temu-api/workbench-labels"
import { OVERSEAS_MIN_SKU_PER_PACKAGE, smallPackageSku } from "@/lib/temu-api/ship-packages"
import { invalidateTemuCache, temuCached } from "@/server/services/temu-cache"
import {
  assertShipmentStock,
  assertShipmentStockAggregated,
  deductShipmentInventory,
  getDeductedShipmentSns,
  getMainWarehouseId,
  loadProductMapBySnKey,
  normalizeSn,
  normalizedProductSn,
  requireInventory,
  shipmentAllowsStockDeduction,
  shipmentConfirmed,
} from "@/server/services/inventory-core"
import { temuDayStr, temuStartOfToday, temuStartOfWeek } from "@/server/services/temu-time"
import {
  refineShipPackageSum,
  temuShipCancelSchema,
  temuShipCreateOrderSchema,
  type TemuShipCreateOrderInput,
  temuShipExpressNoValidateSchema,
  temuShipListQuerySchema,
  temuShipBatchRowsQuerySchema,
  temuShipExpressOptionsSchema,
  temuShipLogisticsChangeSchema,
  temuShipLogisticsMatchSchema,
  temuShipMallAddressCreateSchema,
  temuShipPackageEditSchema,
  type TemuShipPackageEditInput,
  temuShipPackingMatchSchema,
  temuShipPredictVolumeQuerySchema,
  temuShipReceiveAddressQuerySchema,
  temuShipSendActionSchema,
  temuShipWarehouseOptionsSchema,
  temuShipStagingAddSchema,
  temuShipStagingQuerySchema,
  temuShipBoxMarkPrintSchema,
  temuShipBarcodePrintSchema,
  temuShipExpressNoteQuerySchema,
} from "@/server/schemas/temu"

/**
 * Temu 发货工作台 Server Actions（M5-B/C/D 履约：发货台→收货地址→创建发货单→装箱发货→跟踪）
 *
 * 双模式：发货单列表读本地落库（temu_ship_order，同步源 api-ship-orders 15 分钟增量）；
 * 发货台/地址/物流推荐等时效强的读走官方实时（temuCached 30s）；写操作成功后按单号
 * 回查 shiporderv2 刷新本地库。写操作校验发货 tab 模块权限（temu_ship，页面可见即可用）。
 * 接口口径 docs §8.16：staging.add deliveryAddressType=4（1-内地已废弃）、
 * logisticsmatch 六必填、packing.send 三方式（官方枚举 1 自送/2 平台推荐/3 三方）。
 */

type StoreRow = typeof temuStores.$inferSelect

/** 官方刚创建的单可能还未进入本地。已知只在别店返回的单，不能混入本店打印或发货。 */
async function checkOrderStore(store: StoreRow, sns: string[]) {
  const other = await db.select({ sn: temuShipOrders.deliveryOrderSn }).from(temuShipOrders)
    .innerJoin(temuStores, eq(temuStores.id, temuShipOrders.storeId))
    .where(and(eq(temuStores.enterpriseId, store.enterpriseId), inArray(temuShipOrders.deliveryOrderSn, sns),
      ne(temuShipOrders.storeId, store.id),
      sql`not exists (select 1 from temu_ship_order own where own.store_id=${store.id}
        and own.delivery_order_sn=${temuShipOrders.deliveryOrderSn})`)).limit(1)
  if (other.length) return { ok: false as const, error: "单据 " + other[0].sn + " 不属于当前操作店铺，请按店处理" }
}

async function toWorkbenchError(storeId: string, err: unknown): Promise<string> {
  const message = err instanceof Error ? err.message : String(err)
  if (isTemuTokenExpired(err)) {
    await db
      .update(temuStores)
      .set({ tokenState: "invalid", updatedAt: new Date() })
      .where(eq(temuStores.id, storeId))
    return "access_token 已过期，请在店铺管理重新录入"
  }
  if (isTemuPermissionError(err)) {
    if (err.apiType === "bg.glo.shiporder.staging.add") {
      return `店铺未授权 PA 加入发货台接口（${err.errorCode}），请在 TEMU 卖家中心重新授权并更新本站店铺令牌`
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

/** 卖家发货地址 id → 标签映射（bg.mall.address.get，按店 30s 缓存；
 *  官方不可达/token 失效返回空表，调用方降级显示） */
async function loadMallAddressLabels(store: StoreRow): Promise<Map<number, string>> {
  try {
    const addrRows = await temuCached(
      `${store.enterpriseId}:mall-address:${store.id}`,
      async (): Promise<Array<{ id: number; label: string }>> => {
        const built = await getTemuCallContext(store)
        if ("error" in built) return []
        const r = await callTemuApi<unknown[]>("bg.mall.address.get", {}, built)
        return asList(r.result).flatMap((a) => {
          const id = num(a.id)
          return id != null ? [{ id, label: str(a.addressLabel, 60) ?? `地址 ${id}` }] : []
        })
      },
    )
    return new Map(addrRows.map((a) => [a.id, a.label]))
  } catch {
    return new Map()
  }
}

const SHIPMENT_LOOKUP_SIZE = 20

/** shiporderv2 按单号回查 → 本地落库（写操作成功后即时刷新 / 列表 fresh 实时核对）。
 *  官方单次名单上限 20——超出报 3000000「发货单号数量范围需要在1~20之间」，
 *  函数内按 20 分片循环合并结果（调用方无需分批，口径同 freshPullStore）。
 *  返回官方实际返回的单号集合——缺席的单=官方侧已移除/删除。 */
async function upsertFromOfficial(
  storeId: string,
  ctx: TemuCallContext,
  sns: string[],
): Promise<{ fetched: number; presentSns: string[] }> {
  if (sns.length === 0) return { fetched: 0, presentSns: [] }
  let fetched = 0
  const presentSns: string[] = []
  for (let i = 0; i < sns.length; i += SHIPMENT_LOOKUP_SIZE) {
    const part = sns.slice(i, i + SHIPMENT_LOOKUP_SIZE)
    const r = await callTemuApi<{ list?: unknown; total?: unknown }>("bg.shiporderv2.get", {
      pageNo: 1,
      pageSize: SHIPMENT_LOOKUP_SIZE,
      deliveryOrderSnList: part,
    }, ctx)
    const list = r.result?.list
    const rows = asList(list)
    const returned = rows.map(row => str(row.deliveryOrderSn, 64))
    // freshPullStore 会收敛缺席单的状态。截断、串单或缺少列表均不能作为单据消失的证据。
    if (!Array.isArray(list) || rows.length !== list.length || (num(r.result?.total) ?? rows.length) > rows.length ||
      new Set(returned).size !== rows.length || returned.some(sn => !sn || !part.includes(sn))) {
      throw new Error("TEMU 发货单查询回执不完整或单号不符，请稍后重新核对")
    }
    if (rows.length > 0) await upsertShipOrderRows(storeId, new Date(), rows)
    fetched += rows.length
    presentSns.push(...returned.filter((sn): sn is string => sn != null))
  }
  return { fetched, presentSns }
}

/** shiporderv2 裸查最新一页（sortType:0 按创建时间倒序）→ 落库。deliverTime 增量窗口
 *  结构性漏掉待装箱（status=0）等新单——裸查是它们进入本地库的兜底通道（口径同
 *  worker 补捞段，见 temu-sync.ts syncShipOrders）；fresh 进页即拉，新建单无须等
 *  15 分钟同步。节流（4000000）由调用方按「跳过」处理。 */
async function upsertLatestPage(
  storeId: string,
  ctx: TemuCallContext,
): Promise<{ fetched: number }> {
  const r = await callTemuApi<{ list?: unknown }>("bg.shiporderv2.get", {
    pageNo: 1,
    pageSize: 50,
    sortType: 0,
  }, ctx)
  const rows = asList((r.result as { list?: unknown } | null)?.list)
  if (rows.length > 0) await upsertShipOrderRows(storeId, new Date(), rows)
  return { fetched: rows.length }
}

/** fresh 实时拉取单店（发货页列表 / 库存「TEMU发货单同步」共用）：
 *  ① 裸查最新一页落库（新建单/待装箱单由此进入本地库；本地无行也执行，空表才拉得到新单）
 *  ② 按传入单号回查官方回写；官方已不存在的单（超时移除等）本地置为已取消，收敛「死单」。
 *  rowMetaBySn 供缺席收敛判定（官方索引延迟保护：创建未满 30 分钟不判死，下一轮同步/刷新
 *  收敛真状态；只有待装箱(0)/待收货(1)可能被官方超时移除，已收货(2)/已入库(3)等历史单
 *  缺席多因超出官方保留期，缺席≠已取消不得改写）。裸查被节流（4000000）时跳过不阻断
 *  核对；其余错误上抛由调用方降级为本地数据。 */
async function freshPullStore(
  storeId: string,
  ctx: TemuCallContext,
  sns: string[],
  rowMetaBySn: Map<string, { status: number; born: Date }>,
): Promise<{ fetched: number; missing: number }> {
  let fetched = 0
  // ① 最新一页（shiporderv2 翻页节流 4000000 实测多发）
  try {
    fetched += (await upsertLatestPage(storeId, ctx)).fetched
  } catch (err) {
    if (!(err instanceof TemuApiError && err.errorCode === 4000000)) throw err
  }
  // ② 单号核对（sns 为空=本地空表，只裸查不核对；官方单次名单上限 20——超出报
  // 3000000「发货单号数量范围需要在1~20之间」（2026-11-10 库存侧实测），分批回查）
  if (sns.length === 0) return { fetched, missing: 0 }
  const present = new Set<string>()
  for (let i = 0; i < sns.length; i += 20) {
    const verified = await upsertFromOfficial(storeId, ctx, sns.slice(i, i + 20))
    fetched += verified.fetched
    for (const sn of verified.presentSns) present.add(sn)
  }
  const missing = sns.filter((sn) => !present.has(sn))
  const nowMs = Date.now()
  const killable = missing.filter((sn) => {
    const meta = rowMetaBySn.get(sn)
    if (meta?.status !== 0 && meta?.status !== 1) return false
    return nowMs - meta.born.getTime() > 30 * 60_000
  })
  if (killable.length > 0) {
    await db
      .update(temuShipOrders)
      .set({ status: 5 })
      .where(
        and(
          eq(temuShipOrders.storeId, storeId),
          inArray(temuShipOrders.deliveryOrderSn, killable),
          inArray(temuShipOrders.status, [0, 1]),
        ),
      )
  }
  return { fetched, missing: killable.length }
}

/** 装箱发货成功后的库存扣减（批次4 实装）：
 *  工厂直发单跳过扣减（仅回写标记）；常规单按发货仓逐单扣减+「发货扣减」流水。
 *  skipInventory（自动预约发货「库存联动」开关关闭）：跳过校验与扣减但不标工厂直发
 *  （账实差异人工处理）。扣减失败降级 warning（官方已发货不可回滚，流水缺记人工冲正兜底）。 */
async function shipmentShippedHook(input: {
  storeId: string
  enterpriseId: string
  userId: string | null
  deliveryOrderSns: string[]
  warehouseId: string | null
  factoryDirect: boolean
  trackedSns: string[]
  skipInventory?: boolean
}): Promise<string | undefined> {
  const { storeId, enterpriseId, userId, deliveryOrderSns, warehouseId, factoryDirect } = input
  await db
    .update(temuShipOrders)
    .set({
      factoryDirect,
      inventoryReconcileState: input.trackedSns.length
        ? sql`case when ${inArray(temuShipOrders.deliveryOrderSn, input.trackedSns)} then 'pending' else null end`
        : null,
      inventoryReconcileError: null,
      inventoryReconcileAttempts: null,
      sourceWarehouseId: factoryDirect ? null : warehouseId,
    })
    .where(
      and(factoryDirect ? inArray(temuShipOrders.storeId, db.select({ id: temuStores.id }).from(temuStores)
        .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false)))) : eq(temuShipOrders.storeId, storeId),
        inArray(temuShipOrders.deliveryOrderSn, deliveryOrderSns)),
    )
  if (factoryDirect || input.skipInventory || !warehouseId || !input.trackedSns.length) return
  const r = await deductShipmentInventory(
    enterpriseId, storeId, input.trackedSns, warehouseId, userId, undefined, input.trackedSns,
  )
  return r.error
}

/** 状态预设 → statusList（shiporderv2 状态机 0-6；6 部分收货单列） */
const STATUS_PRESET: Record<string, number[] | undefined> = {
  pending: [0],
  shipping: [1],
  done: [2, 3],
  partial: [6],
  closed: [4, 5],
  all: undefined,
}

export interface TemuShipOrderRow {
  storeId: string
  sourceStoreIds: string[]
  /** 单店可见时用该店，多店可见时仅用同状态的当前操作店。 */
  reservationStoreId?: string | null
  /** 仓库筛选展示别店镜像时，装箱必须使用操作店自己的地址、标签和包裹。 */
  operatorRow?: TemuShipOrderRow
  deliveryOrderSn: string
  inventoryRegion: number | null
  subPurchaseOrderSn: string | null
  productSkcId: number | null
  skcExtCode: string | null
  /** 本单 SKU 明细 id（官方行 raw.packageDetailList；商品条码打印按 SKU 维度提交） */
  productSkuIds: number[]
  /** 本单每 SKU 件数（同源 packageDetailList：productSkuId → skuNum，同 SKU 多行相加）；
   *  自动发货预览按 SKU 推算未打印单的包裹拆分用 */
  skuQtys: Array<{ productSkuId: number; skuNum: number | null }>
  /** 商品名（left join temu_products） */
  productName: string | null
  /** 主图（商品表 COS 转存优先不过期，官方 BasicVO 临时外链兜底） */
  productImageUrl: string | null
  subWarehouseId: number | null
  subWarehouseName: string | null
  status: number
  urgencyType: number | null
  isCustomProduct: boolean | null
  purchaseStockType: number | null
  fragileTag: boolean | null
  deliveryMethod: number | null
  expressBatchSn: string | null
  expressCompany: string | null
  /** 快递公司 id（运单标签 express.note.get 入参；名称列之外的 id 列） */
  expressCompanyId: number | null
  expressDeliverySn: string | null
  deliveryAddressId: number | null
  /** 卖家发货地址标签（mall.address 映射；官方不可达时 null 降级） */
  deliveryAddressLabel: string | null
  deliverPackageNum: number | null
  /** 已装箱批次的预估总重（克），不能按单累加。 */
  predictTotalPackageWeight: number | null
  deliverSkcNum: number | null
  skcPurchaseNum: number | null
  isPrintBoxMark: boolean | null
  /** 本站记录：成功打开官方打包标签打印页的时间（null=未打印；与官方 isPrintBoxMark 语义不同） */
  boxMarkPrintedAt: string | null
  /** 本站记录：成功打开官方商品条码打印页的时间（null=未打印） */
  barcodePrintedAt: string | null
  driverName: string | null
  plateNumber: string | null
  /** 物流单拒收状态（0 无 / 1 待物流商处理 / 2 已处理；官方无轨迹状态，仅异常类） */
  expressRejectStatus: number | null
  /** 运单计费重量异常状态（1/2/4 为未决异常；文案 EXPRESS_WEIGHT_FEEDBACK_STATUS） */
  expressWeightFeedbackStatus: number | null
  /** 包裹号列表（本地包表按单号联查；打箱唛前可能为空） */
  packageSns: string[]
  deliveryOrderCreateTime: string | null
  deliverTime: string | null
  receiveTime: string | null
  purchaseTime: string | null
  expectPickUpGoodsTime: string | null
  expectLatestPickTime: string | null
  /** 自动取消截止（落库时官方剩余毫秒换算的绝对时间；仅官方返回时有值） */
  cancelDeadline: string | null
  /** 收货地址（装箱发货比价 logisticsmatch 入参用） */
  receiveAddress: TemuShipReceiveAddress | null
}

/** 发货单列表（本地库分页；企业隔离 = 店铺归属校验） */

/** 官方行 raw.packageDetailList → 本单 SKU id 去重列表（商品条码打印按 SKU 维度提交） */
function shipOrderSkuIds(raw: Record<string, unknown> | null): number[] {
  if (!raw || !Array.isArray(raw.packageDetailList)) return []
  return [
    ...new Set(
      raw.packageDetailList
        .map((d) => num(isRecord(d) ? d.productSkuId : null))
        .filter((v): v is number => v != null && v > 0),
    ),
  ]
}

/** 官方行 raw.packageDetailList → 每 SKU 件数（同 SKU 多行相加；任一行件数缺失则该 SKU 记 null） */
function shipOrderSkuQtys(
  raw: Record<string, unknown> | null,
): Array<{ productSkuId: number; skuNum: number | null }> {
  if (!raw || !Array.isArray(raw.packageDetailList)) return []
  const byId = new Map<number, number | null>()
  for (const d of raw.packageDetailList) {
    if (!isRecord(d)) continue
    const id = num(d.productSkuId)
    if (id == null || id <= 0) continue
    const qty = num(d.skuNum)
    const prev = byId.get(id)
    byId.set(id, prev === null || qty === null ? null : (prev ?? 0) + qty)
  }
  return [...byId].map(([productSkuId, skuNum]) => ({ productSkuId, skuNum }))
}

/** 本地发货单联查行（temu_ship_order + 商品名/主图 left join） */
type ShipOrderViewRow = {
  order: typeof temuShipOrders.$inferSelect
  productName: string | null
  mainImageCosUrl: string | null
  mainImageUrl: string | null
}

/** 本地行 → 前端 TemuShipOrderRow（列表分页与换物流批次全量共用，口径合一：
 *  包裹号按本地包表联查截断 10、地址标签缺失降级 null） */
function mapShipOrderRows(
  rows: ShipOrderViewRow[],
  pkgMap: Map<string, string[]>,
  addrLabels: Map<number, string>,
): TemuShipOrderRow[] {
  return rows.map<TemuShipOrderRow>(({ order: r, productName, mainImageCosUrl, mainImageUrl }) => ({
    storeId: r.storeId,
    sourceStoreIds: [r.storeId],
    deliveryOrderSn: r.deliveryOrderSn,
    inventoryRegion: r.inventoryRegion,
    subPurchaseOrderSn: r.subPurchaseOrderSn,
    productSkcId: r.productSkcId,
    skcExtCode: r.skcExtCode,
    /** 本单 SKU 明细（raw.packageDetailList 提取；商品条码按 SKU 维度打印，见 getShipBarcodePrintUrlAction） */
    productSkuIds: shipOrderSkuIds(r.raw),
    skuQtys: shipOrderSkuQtys(r.raw),
    productName,
    // COS 转存（temu/ 前缀不过期）优先，kwcdn 官方外链是临时 URL 会过期——
    // 放大查看走 /api/image/proxy 代理拉取，过期后报「图片已过期」（对齐商品页 temuImageSrc 口径）
    productImageUrl: mainImageCosUrl ?? r.productSkcPicture ?? mainImageUrl,
    subWarehouseId: r.subWarehouseId,
    subWarehouseName: r.subWarehouseName,
    status: r.status,
    urgencyType: r.urgencyType,
    isCustomProduct: r.isCustomProduct,
    purchaseStockType: r.purchaseStockType,
    fragileTag: r.fragileTag,
    deliveryMethod: r.deliveryMethod,
    expressBatchSn: r.expressBatchSn,
    expressCompany: r.expressCompany,
    expressCompanyId: r.expressCompanyId,
    expressDeliverySn: r.expressDeliverySn,
    deliveryAddressId: r.deliveryAddressId,
    deliveryAddressLabel: r.deliveryAddressId != null ? (addrLabels.get(r.deliveryAddressId) ?? null) : null,
    deliverPackageNum: r.deliverPackageNum,
    predictTotalPackageWeight: r.predictTotalPackageWeight,
    deliverSkcNum: r.deliverSkcNum,
    skcPurchaseNum: r.skcPurchaseNum,
    isPrintBoxMark: r.isPrintBoxMark,
    boxMarkPrintedAt: r.boxMarkPrintedAt?.toISOString() ?? null,
    barcodePrintedAt: r.barcodePrintedAt?.toISOString() ?? null,
    driverName: r.driverName,
    plateNumber: r.plateNumber,
    expressRejectStatus: r.expressRejectStatus,
    expressWeightFeedbackStatus: r.expressWeightFeedbackStatus,
    packageSns: (pkgMap.get(r.deliveryOrderSn) ?? []).slice(0, 10),
    deliveryOrderCreateTime: r.deliveryOrderCreateTime?.toISOString() ?? null,
    deliverTime: r.deliverTime?.toISOString() ?? null,
    receiveTime: r.receiveTime?.toISOString() ?? null,
    purchaseTime: r.purchaseTime?.toISOString() ?? null,
    expectPickUpGoodsTime: r.expectPickUpGoodsTime?.toISOString() ?? null,
    expectLatestPickTime: r.expectLatestPickTime?.toISOString() ?? null,
    cancelDeadline: r.cancelDeadline?.toISOString() ?? null,
    receiveAddress: r.receiveAddressInfo ?? null,
  }))
}

async function shipListStores(storeId: string, selected: string[] | undefined, preset?: string) {
  const ids = [...new Set(selected ?? [storeId])]
  if (ids.length && (!ids.includes(storeId) || (ids.length > 1 && preset !== "pending" && preset !== "shipping"))) {
    return { ok: false as const, error: "请在待装箱或待仓库收货视图选择操作店铺" }
  }
  const guards = await Promise.all(ids.map(id => requireTemuStore(id, "temu_ship")))
  const stores: StoreRow[] = []
  for (const guard of guards) {
    if (!guard.ok) return guard
    if (stores.length && stores[0].enterpriseId !== guard.store.enterpriseId) {
      return { ok: false as const, error: "店铺不属于同一企业" }
    }
    stores.push(guard.store)
  }
  return { ok: true as const, stores, ids }
}

function shipListScope(ids: string[], batch?: Map<string, string[]>) {
  return batch ? or(...[...batch].map(([id, sns]) =>
    and(eq(temuShipOrders.storeId, id), inArray(temuShipOrders.deliveryOrderSn, sns)))) :
    inArray(temuShipOrders.storeId, ids)
}

/** 先取同单最近核对的状态，再为该状态选出过滤、计数和展示共用的店铺快照。 */
function shipListOrders(ids: string[], preferredStore: string, batch?: Map<string, string[]>) {
  const where = shipListScope(ids, batch)
  if (ids.length === 1) return db.select().from(temuShipOrders).where(where).as("ship_list")
  const observedAt = sql`coalesce(${temuShipOrders.syncedAt}, ${temuShipOrders.capturedAt})`
  const latest = db.selectDistinctOn([temuShipOrders.deliveryOrderSn], {
    deliveryOrderSn: temuShipOrders.deliveryOrderSn, status: temuShipOrders.status,
  }).from(temuShipOrders).where(where)
    .orderBy(temuShipOrders.deliveryOrderSn, desc(observedAt), temuShipOrders.storeId).as("latest_ship_status")
  return db.selectDistinctOn([temuShipOrders.deliveryOrderSn], getTableColumns(temuShipOrders)).from(temuShipOrders)
    .innerJoin(latest, and(eq(latest.deliveryOrderSn, temuShipOrders.deliveryOrderSn), eq(latest.status, temuShipOrders.status)))
    .where(where).orderBy(temuShipOrders.deliveryOrderSn,
      desc(sql`${temuShipOrders.storeId} = ${preferredStore}`), desc(observedAt), temuShipOrders.storeId)
    .as("ship_list")
}

function shipListConditions(orders: ReturnType<typeof shipListOrders>, q: Partial<typeof temuShipListQuerySchema._output>, enterpriseId?: string) {
  const conditions = []
  const statusList = q.statusPreset && STATUS_PRESET[q.statusPreset]
  if (statusList) conditions.push(inArray(orders.status, statusList))
  // 在去重后、分页前按本站实际打开打印页的记录筛选。自动预约生成箱唛不代表仓库已打印。
  if (q.statusPreset === "shipping" && q.onlyUnprinted && enterpriseId) {
    const needBarcode = db.select({ code: normalizedProductSn(inventoryProducts.productCode) })
      .from(inventoryProducts).where(and(eq(inventoryProducts.enterpriseId, enterpriseId),
        sql`coalesce(${inventoryProducts.barcodePrePasted}, false) = false`))
    conditions.push(or(isNull(orders.boxMarkPrintedAt),
      and(isNull(orders.barcodePrintedAt), inArray(normalizedProductSn(orders.skcExtCode), needBarcode))))
  }
  if (q.skcExtCode) conditions.push(eq(orders.skcExtCode, q.skcExtCode.trim()))
  if (q.subPurchaseOrderSn) conditions.push(eq(orders.subPurchaseOrderSn, q.subPurchaseOrderSn.trim()))
  if (q.deliveryOrderSn) conditions.push(eq(orders.deliveryOrderSn, q.deliveryOrderSn.trim()))
  if (q.expressDeliverySn) conditions.push(eq(orders.expressDeliverySn, q.expressDeliverySn.trim()))
  if (q.warehouseId != null) {
    conditions.push(eq(orders.deliveryAddressId, q.warehouseId))
    if (q.warehouseStore) conditions.push(eq(orders.storeId, q.warehouseStore))
  }
  if (q.expressCompanyId != null) conditions.push(eq(orders.expressCompanyId, q.expressCompanyId))
  if (q.pickupFrom && q.pickupTo) {
    const start = new Date(q.pickupFrom + "T00:00:00+08:00")
    const end = new Date(q.pickupTo + "T00:00:00+08:00")
    end.setUTCDate(end.getUTCDate() + 1)
    conditions.push(gte(orders.expectPickUpGoodsTime, start), lt(orders.expectPickUpGoodsTime, end))
  }
  return conditions
}

/** 只对预约的只读核对做一次拆分。客户端已等过 1.5 秒，仍为系统异常时再等 3 秒，
 * 同店串行补查，单张最多 3 次，多张每 20 单最多 4 次。异常单不能当成官方已删除。 */
async function verifyReservationOrders(store: string, ctx: TemuCallContext, sns: string[]) {
  const present = new Set<string>()
  const failures = new Map<string, string>()
  async function query(part: string[], fallback: boolean): Promise<void> {
    try {
      const result = await upsertFromOfficial(store, fallback ? { ...ctx, disableRetries: true } : ctx, part)
      for (const sn of result.presentSns) if (part.includes(sn)) present.add(sn)
    } catch (err) {
      if (!(err instanceof TemuApiError && err.apiType === "bg.shiporderv2.get" && err.errorCode === 4000000)) throw err
      if (fallback) {
        const reason = await toWorkbenchError(store, err)
        for (const sn of part) failures.set(sn, reason)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 3000))
      const mid = Math.ceil(part.length / 2)
      await query(part.slice(0, mid), true)
      if (mid < part.length) await query(part.slice(mid), true)
    }
  }
  for (let i = 0; i < sns.length; i += SHIPMENT_LOOKUP_SIZE) {
    await query(sns.slice(i, i + SHIPMENT_LOOKUP_SIZE), false)
  }
  return { present, failures }
}

/** 批量预约按明确的操作店逐批核对。暂未回传的单据不得借用别店的镜像。 */
export async function getReservationRowsAction(input: unknown) {
  const parsed = temuShipPackingMatchSchema.safeParse(input)
  if (!parsed.success) return { ok: false as const, error: "请选择同一操作店内的发货单，每次最多 50 张" }
  const { store, deliveryOrderSns: sns } = parsed.data
  const guard = await requireTemuWriteStore(store, "temu_ship", "temu_confirm_shipment")
  if (!guard.ok) return guard
  const shop = guard.store
  const issues: ShipOutcome[] = []
  const rows: ReservationRow[] = []
  const confirmedShipments: ShipOutcome[] = []
  try {
    const ctx = await getTemuCallContext(shop)
    if ("error" in ctx) return { ok: false as const, error: ctx.error }
    const { present, failures } = shop.isDemo
      ? { present: new Set(sns), failures: new Map<string, string>() }
      : await verifyReservationOrders(store, ctx, [...new Set(sns)])
    const [orders, attempts, packages, labelRequests] = await Promise.all([
      db.select({ order: temuShipOrders, productName: temuProducts.productName,
        mainImageCosUrl: temuProducts.mainImageCosUrl, mainImageUrl: temuProducts.mainImageUrl,
        priority: temuPriorityLinks.id })
        .from(temuShipOrders)
        .leftJoin(temuProducts, and(eq(temuProducts.storeId, store),
          sql`${temuShipOrders.productSkcId}::text = ${temuProducts.productSkcId}`))
        .leftJoin(temuPriorityLinks, and(eq(temuPriorityLinks.storeId, store),
          eq(temuPriorityLinks.enterpriseId, shop.enterpriseId),
          sql`${temuShipOrders.productSkcId}::text = ${temuPriorityLinks.productSkcId}`))
        .where(and(eq(temuShipOrders.storeId, store), inArray(temuShipOrders.deliveryOrderSn, sns))),
      db.select({ sn: temuPackingSubmissions.deliveryOrderSn, store: temuPackingSubmissions.storeId,
        state: temuPackingSubmissions.state }).from(temuPackingSubmissions)
        .where(and(eq(temuPackingSubmissions.enterpriseId, shop.enterpriseId), inArray(temuPackingSubmissions.deliveryOrderSn, sns))),
      db.select({ sn: temuShipPackages.deliveryOrderSn, pkg: temuShipPackages.packageSn }).from(temuShipPackages)
        .where(and(eq(temuShipPackages.storeId, store), inArray(temuShipPackages.deliveryOrderSn, sns))),
      shop.isDemo ? new Set<string>() : activeShipWrites(shop.enterpriseId, "bg.logistics.boxmarkinfo.get", sns),
    ])
    for (const sn of new Set(sns)) {
      const found = orders.find(r => r.order.deliveryOrderSn === sn)
      const record = found?.order
      const attempt = attempts.find(a => a.sn === sn)
      const submitted = !!attempt || record?.inventoryReconcileState === "submitted"
      const failure = failures.get(sn)
      if (failure) {
        issues.push({ storeId: store, deliveryOrderSn: sn, state: submitted ? "uncertain" : "skipped", reason: failure })
        continue
      }
      const shipped = present.has(sn) && record && [1, 2, 3, 6].includes(record.status)
      if (attempt?.store === store && (attempt.state === "accepted" || shipped)) {
        const reason = !shipped ? "平台已受理，本地状态待同步" :
          record.inventoryReconcileState ? "平台已发货，请核对库存对账记录" : "已通过平台回查确认发货"
        confirmedShipments.push({ storeId: store, deliveryOrderSn: sn, confirmed: true, state: "accepted", reason })
      }
      const reason = submitted ? "已有发货提交记录，请核对平台状态" :
        !present.has(sn) || !record ? "发货单信息尚未同步" :
        record.status !== 0 ? "已不在待装箱状态" :
        !record.receiveAddressInfo?.detailAddress || !temuShipLogisticsMatchSchema.shape.receiveAddressInfo.safeParse(record.receiveAddressInfo).success ||
        record.subWarehouseId == null ? "缺少收货仓或收货地址" :
        !record.deliverSkcNum || record.deliverSkcNum < 0 ? "发货件数待核对" : ""
      if (reason || !found) {
        issues.push({ storeId: store, deliveryOrderSn: sn, state: submitted ? "uncertain" : "skipped", reason })
        continue
      }
      const nums = packages.filter(p => p.sn === sn).map(p => p.pkg)
      const [row] = mapShipOrderRows([found], new Map([[sn, nums]]), new Map())
      rows.push({ ...row!, priorityShip: !!found.priority, isDemo: shop.isDemo, labelRequested: labelRequests.has(sn) })
    }
    return { ok: true as const, rows, issues, confirmedShipments }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(store, err) }
  }
}

export async function getTemuShipOrdersAction(input: unknown) {
  const parsed = temuShipListQuerySchema.safeParse(input)
  if (!parsed.success) return { ok: false as const, error: "参数错误" }
  const q = parsed.data
  const scope = await shipListStores(q.store, q.stores, q.statusPreset)
  if (!scope.ok) return scope
  const { ids, stores } = scope
  if (q.warehouseStore && !ids.includes(q.warehouseStore)) return { ok: false as const, error: "发货仓库不在所选店铺内" }
  const batch = q.batch ? new Map<string, string[]>() : undefined
  const batchOwners = new Map<string, string>()
  for (const item of q.batch ?? []) {
    if (!ids.includes(item.storeId)) return { ok: false as const, error: "本批单据不在所选店铺内" }
    const owner = batchOwners.get(item.deliveryOrderSn)
    if (owner && owner !== item.storeId) return { ok: false as const, error: "同一发货单只能指定一家操作店" }
    if (owner) continue
    batchOwners.set(item.deliveryOrderSn, item.storeId)
    const list = batch!.get(item.storeId) ?? []
    list.push(item.deliveryOrderSn)
    batch!.set(item.storeId, list)
  }
  const orders = shipListOrders(ids, (q.warehouseId != null ? q.warehouseStore : undefined) ?? q.store, batch)
  const where = and(...shipListConditions(orders, q, stores[0]?.enterpriseId))
  const pageRows = () => db.select({ sn: orders.deliveryOrderSn, status: orders.status, storeId: orders.storeId })
    .from(orders).where(where)
    .orderBy(sql`coalesce(${orders.deliverTime}, ${orders.deliveryOrderCreateTime}) desc nulls last`, desc(orders.deliveryOrderSn))
    .limit(q.pageSize).offset((q.page - 1) * q.pageSize)

  let freshStats: { fetched: number; missing: number } | undefined
  const warnings: string[] = []
  // 本批回查只按回执上的操作店和完整单号查询。索引延迟时保留原快照，不置为已取消。
  const verified = new Set<string>()
  if (q.fresh && batch) {
    freshStats = { fetched: 0, missing: 0 }
    for (const shop of stores) {
      const sns = batch.get(shop.id)
      if (!sns) continue
      try {
        const ctx = await getTemuCallContext(shop)
        if ("error" in ctx) throw new Error(ctx.error)
        const response = await upsertFromOfficial(shop.id, ctx, sns)
        freshStats.fetched += response.fetched
        response.presentSns.forEach(sn => verified.add(sn))
      } catch (err) {
        warnings.push(shop.name + "：" + await toWorkbenchError(shop.id, err))
      }
    }
  } else if (q.fresh && ids.length) {
    const sns = (await pageRows()).map(row => row.sn)
    const local = sns.length ? await db.select({
      storeId: temuShipOrders.storeId, sn: temuShipOrders.deliveryOrderSn, status: temuShipOrders.status,
      born: temuShipOrders.deliveryOrderCreateTime, captured: temuShipOrders.capturedAt,
    }).from(temuShipOrders).where(and(inArray(temuShipOrders.storeId, ids), inArray(temuShipOrders.deliveryOrderSn, sns))) : []
    freshStats = { fetched: 0, missing: 0 }
    // 每个 token 只核对这家店曾返回的单号。限并发，部分店失败仍展示本地结果。
    for (let i = 0; i < stores.length; i += 3) {
      const results = await Promise.all(stores.slice(i, i + 3).map(async store => {
        try {
          const ctx = await getTemuCallContext(store)
          if ("error" in ctx) throw new Error(ctx.error)
          const own = local.filter(row => row.storeId === store.id)
          return await freshPullStore(store.id, ctx, own.map(row => row.sn),
            new Map(own.map(row => [row.sn, { status: row.status, born: row.born ?? row.captured }])))
        } catch (err) {
          warnings.push(store.name + "：" + await toWorkbenchError(store.id, err))
          return { fetched: 0, missing: 0 }
        }
      }))
      for (const result of results) {
        freshStats.fetched += result.fetched
        freshStats.missing += result.missing
      }
    }
  }
  const [counts, page] = ids.length ? await Promise.all([
    db.select({ total: sql<number>`count(*)::int` }).from(orders).where(where), pageRows(),
  ]) : [[{ total: 0 }], []] as const
  const sns = page.map(r => r.sn)
  const result: TemuShipOrderRow[] = []
  if (sns.length) {
    // 带建单回执的查询只展示相应操作店，补充商品、包裹和地址时也不能借用同号镜像。
    const pageStores = batch ? [...new Set(page.map(r => r.storeId))] : ids
    const pageScope = batch ? new Map(pageStores.map(id => [id, sns.filter(sn => batchOwners.get(sn) === id)])) : undefined
    const [copies, packages] = await Promise.all([
      db.select({ order: temuShipOrders, productName: temuProducts.productName,
        mainImageCosUrl: temuProducts.mainImageCosUrl, mainImageUrl: temuProducts.mainImageUrl })
        .from(temuShipOrders).leftJoin(temuProducts, and(eq(temuProducts.storeId, temuShipOrders.storeId),
          sql`${temuShipOrders.productSkcId}::text = ${temuProducts.productSkcId}`))
        .where(and(shipListScope(pageStores, pageScope), inArray(temuShipOrders.deliveryOrderSn, sns))),
      db.select({ store: temuShipPackages.storeId, sn: temuShipPackages.deliveryOrderSn, pkg: temuShipPackages.packageSn })
        .from(temuShipPackages).where(and(inArray(temuShipPackages.storeId, pageStores), inArray(temuShipPackages.deliveryOrderSn, sns))),
    ])
    const displayStores = new Set(page.map(row => row.storeId))
    if (q.statusPreset === "pending" && !batch) displayStores.add(q.store)
    const addresses = new Map(await Promise.all(stores.filter(s => displayStores.has(s.id) && copies.some(c =>
      c.order.storeId === s.id && c.order.deliveryAddressId != null)).map(async s =>
      [s.id, await loadMallAddressLabels(s)] as const)))
    function mapCopy(copy: ShipOrderViewRow) {
      const { storeId, deliveryOrderSn } = copy.order
      const pkgs = packages.filter(p => p.store === storeId && p.sn === deliveryOrderSn).map(p => p.pkg)
      return mapShipOrderRows([copy], new Map([[deliveryOrderSn, pkgs]]), addresses.get(storeId) ?? new Map())[0]!
    }
    for (const row of page) {
      const visible = copies.filter(c => c.order.deliveryOrderSn === row.sn)
      const copy = visible.find(c => c.order.storeId === row.storeId && c.order.status === row.status)
      if (!copy) continue
      // 同一物理单可在多个店铺查询。商品档案归属不能决定预约时用哪个店铺的凭证。
      // 回执批次已由 pageScope 限定为一店，普通独家订单也沿用其唯一来源。
      const operator = visible.find(c => c.order.storeId === q.store && c.order.status === row.status)
      const reservationStoreId = visible.length === 1 ? row.storeId : operator?.order.storeId ?? null
      result.push({
        ...mapCopy(copy),
        reservationStoreId,
        sourceStoreIds: visible.map(c => c.order.storeId).sort(),
        ...(row.status === 0 && operator && operator !== copy ? { operatorRow: mapCopy(operator) } : {}),
      })
    }
  }
  const matchingSns = batch && q.statusPreset === "pending"
    ? (await db.select({ sn: orders.deliveryOrderSn }).from(orders).where(where))
      .map(r => r.sn).filter(sn => !q.fresh || verified.has(sn))
    : undefined
  return { ok: true as const, total: counts[0].total, page: q.page, pageSize: q.pageSize, rows: result, freshStats, matchingSns,
    freshWarning: warnings.length ? "实时拉取失败，已返回本地数据。"+warnings.join("；") : undefined }
}

/**
 * 换物流弹窗批次全量行：按 expressBatchSn 拉本店该批次全部发货单（服务端全量，
 * 无分页——前端当前页命中行只覆盖页内，跨页批次的比价/重量/箱数会低估）。
 * 只读本地落库不打官方；企业隔离 = 店铺归属校验；行映射与列表共用 mapShipOrderRows。
 */
export async function getChangeLogisticsBatchAction(input: unknown) {
  let q: { store: string; expressBatchSn: string }
  try {
    q = temuShipBatchRowsQuerySchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }

  const rows = await db
    .select({
      order: temuShipOrders,
      productName: temuProducts.productName,
      mainImageCosUrl: temuProducts.mainImageCosUrl,
      mainImageUrl: temuProducts.mainImageUrl,
    })
    .from(temuShipOrders)
    .leftJoin(
      temuProducts,
      and(
        eq(temuProducts.storeId, temuShipOrders.storeId),
        sql`cast(${temuShipOrders.productSkcId} as varchar) = ${temuProducts.productSkcId}`,
      ),
    )
    .where(
      and(
        eq(temuShipOrders.storeId, guard.store.id),
        eq(temuShipOrders.expressBatchSn, q.expressBatchSn.trim()),
      ),
    )
    // 排序口径同列表：发货时间新→旧（批次行同批时间相近，仅保证展示稳定）
    .orderBy(
      sql`coalesce(${temuShipOrders.deliverTime}, ${temuShipOrders.deliveryOrderCreateTime}) desc nulls last`,
      desc(temuShipOrders.deliveryOrderSn),
    )
  if (rows.length === 0) {
    return { ok: false as const, error: "未找到该批次发货单（本地数据可能滞后，可稍后重试）" }
  }

  // 包裹号列表与地址标签口径同列表 fetchPage（本地包表联查 / mall.address 30s 缓存降级）
  const sns = rows.map((r) => r.order.deliveryOrderSn)
  const pkgMap = new Map<string, string[]>()
  const pkgs = await db
    .select({ sn: temuShipPackages.deliveryOrderSn, packageSn: temuShipPackages.packageSn })
    .from(temuShipPackages)
    .where(
      and(eq(temuShipPackages.storeId, guard.store.id), inArray(temuShipPackages.deliveryOrderSn, sns)),
    )
  for (const p of pkgs) {
    const list = pkgMap.get(p.sn) ?? []
    list.push(p.packageSn)
    pkgMap.set(p.sn, list)
  }
  const addrIds = [
    ...new Set(rows.map((r) => r.order.deliveryAddressId).filter((v): v is number => v != null)),
  ]
  const addrLabels =
    addrIds.length > 0 ? await loadMallAddressLabels(guard.store) : new Map<number, string>()
  return { ok: true as const, rows: mapShipOrderRows(rows, pkgMap, addrLabels) }
}

/** 发货单列表「发货仓库」筛选选项：本店全部状态发货单出现过的卖家发货地址（addrId 去重）。
 *  标签复用 mall.address 映射（loadMallAddressLabels 30s 缓存），查不到的降级「地址 {id}」；
 *  与概览统计的仓库选项不同：不限「近两周已发货」，待装箱/已取消单用过的地址也要可选。 */
export async function getShipWarehouseOptionsAction(input: unknown) {
  let q: { store: string }
  try {
    q = temuShipWarehouseOptionsSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }

  const addrRows = await db
    .selectDistinct({ addrId: temuShipOrders.deliveryAddressId })
    .from(temuShipOrders)
    .where(and(eq(temuShipOrders.storeId, guard.store.id), isNotNull(temuShipOrders.deliveryAddressId)))

  const labelMap = await loadMallAddressLabels(guard.store)
  const rows = addrRows
    .map((r) => r.addrId)
    .filter((v): v is number => v != null)
    .map((addrId) => ({ id: addrId, label: labelMap.get(addrId) ?? `地址 ${addrId}` }))
    .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"))
  return { ok: true as const, rows }
}

/** 发货单列表「物流商」筛选选项：计数按传入的当前筛选上下文（「按结果显示数量」——
 *  状态/预约取货日期/仓库与列表查询同款条件），GROUP BY 物流商聚合；name 缺失降级
 *  「物流商 {id}」。自送单（deliverMethod=1 发货后仍无物流商）被 isNotNull 天然排除。 */
export async function getShipExpressOptionsAction(input: unknown) {
  const parsed = temuShipExpressOptionsSchema.safeParse(input)
  if (!parsed.success) return { ok: false as const, error: "参数错误" }
  const q = parsed.data
  const scope = await shipListStores(q.store, q.stores, q.statusPreset)
  if (!scope.ok) return scope
  if (q.warehouseStore && !scope.ids.includes(q.warehouseStore)) return { ok: false as const, error: "发货仓库不在所选店铺内" }
  const orders = shipListOrders(scope.ids, (q.warehouseId != null ? q.warehouseStore : undefined) ?? q.store)
  const rows = scope.ids.length ? await db.select({ id: orders.expressCompanyId,
    name: sql<string | null>`max(${orders.expressCompany})`, count: sql<number>`count(*)::int` })
    .from(orders).where(and(...shipListConditions(orders, q, scope.stores[0]?.enterpriseId), isNotNull(orders.expressCompanyId)))
    .groupBy(orders.expressCompanyId).orderBy(desc(sql`count(*)`), orders.expressCompanyId) : []
  return { ok: true as const, rows: rows.map(r => ({ id: r.id!, name: r.name ?? "物流商 " + r.id, count: r.count })) }
}

/* ─── 发货统计（概览页底部三卡） ─── */


export interface TemuShipStatsProductRow {
  /** 货号（无货号的行聚合为「无货号」组） */
  name: string
  /** 今日发货件数 */
  num: number
  /** 同货号链接中今日销量最高商品的主图（COS 优先于原始 URL） */
  imageUrl: string | null
  imageCosUrl: string | null
}

export interface TemuShipStats {
  /** 今日按货号粒度发货件数，降序（饼图用，≥1% 合并「其他」由前端处理） */
  today: TemuShipStatsProductRow[]
  /** 本周（北京周一零点起，按发货时间统计） */
  week: { packageNum: number; skcNum: number }
  /** 上周（环比基数） */
  lastWeek: { packageNum: number; skcNum: number }
  /** 本周（北京周一~周日）逐日发货量，固定 7 项、无数据日补 0；未来天 future=true 且
   *  带出已预约量（今日装箱预约明日取货的单记取货日）（KPI 卡 7 节点趋势线；受仓库筛选影响） */
  weekDaily: Array<{ day: string; packageNum: number; skcNum: number; future: boolean }>
  /** 发货仓库（卖家发货地址）选项：key = 地址 id（同主体全局 id，跨店共享同一
   *  物理地址——委托发货/共用发货仓，按 addrId 去重） */
  warehouses: Array<{ key: string; label: string }>
}

/** 发货统计（概览页）：本地 temu_ship_order 归日/归周聚合。
 *  口径（2026-10-28 定，同日修订时间轴）：时间轴=预约取货时间优先、无预约（自送）
 *  回落装箱发货时间——今日装箱预约明日取货的单记取货日（实证 20% 单错位 +1 天）；
 *  status NOT IN (0,5)——待装箱未发货、已取消不计，已收货/已入库/部分收货照计，
 *  数字不随仓库收货衰减。数据随 api-ship-orders 15 分钟增量同步最多滞后一轮；
 *  半托店铺无发货单数据为 0。支持概览「全部店铺」跨店聚合。 */
export async function getTemuShipStatsAction(
  storeId?: string | null,
  warehouse?: string | null,
  appId?: string,
): Promise<TemuShipStats> {
  const ctx = await requireTemuContext("temu_overview")
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  return temuCached(
    `${enterpriseId}:${storeId ?? "all"}:${appId ?? "all"}:ship-stats:${warehouse ?? "all"}`,
    () => loadTemuShipStats(enterpriseId, storeId ?? undefined, warehouse ?? undefined, appId),
  )
}

async function loadTemuShipStats(
  enterpriseId: string,
  storeId?: string,
  warehouse?: string,
  appId?: string,
): Promise<TemuShipStats> {
  const storeConds = [eq(temuStores.enterpriseId, enterpriseId)]
  if (storeId) storeConds.push(eq(temuStores.id, storeId))
  if (appId) storeConds.push(eq(temuStores.appId, appId))
  const stores = await db.select().from(temuStores).where(and(...storeConds))
  const storeIds = stores.map((s) => s.id)
  const empty: TemuShipStats = {
    today: [],
    week: { packageNum: 0, skcNum: 0 },
    lastWeek: { packageNum: 0, skcNum: 0 },
    weekDaily: [],
    warehouses: [],
  }
  if (storeIds.length === 0) return empty

  // 发货仓库筛选：addrId 为同主体全局地址 id（跨店共享同一物理地址——委托发货/
  // 共用发货仓），直接按地址 id 在当前店铺范围内过滤；非法值静默忽略
  const baseConds = [
    inArray(temuShipOrders.storeId, storeIds),
    sql`${temuShipOrders.status} not in (0, 5)`,
  ]
  // 跨店去重（全部店铺模式）：官方 shiporderv2 同主体跨店可见，同一物理发货单会在
  // 多家店各落一行（本地唯一键=店+单号）——聚合只计一次，保留 captured_at 最新的一行
  // （最新鲜的同步快照：预约取货时间/状态最全，归日最准；同刻平手取 store_id 最小，
  // 限定本次店铺范围防跨企业单号碰撞）。单店模式不加：唯一键已保证无重复，
  // 且去重条件会把「单在别店也有」的行误删出本店视角
  if (storeIds.length > 1) {
    baseConds.push(sql`not exists (
      select 1 from temu_ship_order x
      where x.delivery_order_sn = ${temuShipOrders.deliveryOrderSn}
        and ${inArray(sql`x.store_id`, storeIds)}
        and (
          x.captured_at > ${temuShipOrders.capturedAt}
          or (x.captured_at = ${temuShipOrders.capturedAt} and x.store_id < ${temuShipOrders.storeId})
        )
    )`)
  }
  if (warehouse) {
    const addrId = num(warehouse)
    if (addrId != null) baseConds.push(eq(temuShipOrders.deliveryAddressId, addrId))
  }

  const weekStart = temuStartOfWeek()
  const lastWeekStart = new Date(weekStart.getTime() - 7 * 86_400_000)
  const todayStart = temuStartOfToday()
  // 今日窗口须带上界：预约取货轴下「明日已预约」是正常数据，仅按下界会把它们算进今日
  const tomorrowStart = new Date(todayStart.getTime() + 86_400_000)
  const sumCols = {
    pkg: sql<string>`coalesce(sum(${temuShipOrders.deliverPackageNum}), 0)`,
    skc: sql<string>`coalesce(sum(${temuShipOrders.deliverSkcNum}), 0)`,
  }
  // 统计时间轴：预约取货时间优先（今日装箱预约明日取货记取货日），无预约（自送）回落装箱时间
  const axisExpr = sql`coalesce(${temuShipOrders.expectPickUpGoodsTime}, ${temuShipOrders.deliverTime})`
  // 逐日分桶表达式（北京时区）：轴时间落库为 timestamptz，at time zone 转墙钟后取日期
  const dayExpr = sql`(${axisExpr} at time zone 'Asia/Shanghai')::date`
  // drizzle 对裸 SQL 左值不做 Date → 驱动参数映射，边界一律传 ISO 串（PG 按上下文解析为 timestamptz）
  const axisGte = (d: Date) => gte(axisExpr, d.toISOString())
  const axisLt = (d: Date) => lt(axisExpr, d.toISOString())

  const [weekRows, lastWeekRows, todayRows, weekDailyRows, whRows] = await Promise.all([
    db
      .select(sumCols)
      .from(temuShipOrders)
      .where(and(...baseConds, axisGte(weekStart))),
    db
      .select(sumCols)
      .from(temuShipOrders)
      .where(
        and(
          ...baseConds,
          axisGte(lastWeekStart),
          axisLt(weekStart),
        ),
      ),
    db
      .select({
        sn: temuShipOrders.skcExtCode,
        num: sql<string>`coalesce(sum(${temuShipOrders.deliverSkcNum}), 0)`,
      })
      .from(temuShipOrders)
      .where(and(...baseConds, axisGte(todayStart), axisLt(tomorrowStart)))
      .groupBy(temuShipOrders.skcExtCode)
      .orderBy(desc(sql`coalesce(sum(${temuShipOrders.deliverSkcNum}), 0)`)),
    // 本周逐日趋势（KPI 卡 7 节点 sparkline；无数据日自然缺行，返回前按周一~周日补 0 + future 标记）
    db
      .select({
        day: sql<string>`to_char(${dayExpr}, 'YYYY-MM-DD')`,
        pkg: sumCols.pkg,
        skc: sumCols.skc,
      })
      .from(temuShipOrders)
      .where(and(...baseConds, axisGte(weekStart)))
      .groupBy(dayExpr)
      .orderBy(dayExpr),
    // 仓库选项：近两周（环比窗口）有过发货记录的卖家发货地址（跨店同 id 去重——同一物理地址）
    db
      .selectDistinct({ addrId: temuShipOrders.deliveryAddressId })
      .from(temuShipOrders)
      .where(
        and(
          inArray(temuShipOrders.storeId, storeIds),
          sql`${temuShipOrders.status} not in (0, 5)`,
          sql`${temuShipOrders.deliveryAddressId} is not null`,
          axisGte(lastWeekStart),
        ),
      ),
  ])

  // 地址标签：逐店 mall.address 映射（30s 缓存，官方不可达降级「地址 ID」）；
  // 地址 id 同主体全局，任一店列表拿到标签即用（本店查不到的委托/历史地址常在他店列表）
  const latestSalesSq = db
    .selectDistinctOn([temuSalesOverviews.storeId, temuSalesOverviews.skcId], {
      storeId: temuSalesOverviews.storeId,
      skcId: temuSalesOverviews.skcId,
      productSn: temuSalesOverviews.productSn,
      capturedAt: temuSalesOverviews.capturedAt,
      todaySalesVolume: temuSalesOverviews.todaySalesVolume,
    })
    .from(temuSalesOverviews)
    .where(inArray(temuSalesOverviews.storeId, storeIds))
    .orderBy(
      temuSalesOverviews.storeId,
      temuSalesOverviews.skcId,
      desc(temuSalesOverviews.capturedAt),
      desc(temuSalesOverviews.id),
    )
    .as("latest_ship_stats_skc")
  const imageRows = await db
    .select({
      sn: sql<string>`coalesce(nullif(trim(${latestSalesSq.productSn}), ''), nullif(trim(${temuProducts.productSn}), ''))`,
      today: sql<number>`case when ${latestSalesSq.capturedAt} >= ${todayStart.toISOString()} then coalesce(${latestSalesSq.todaySalesVolume}, 0) else 0 end`,
      imageUrl: temuProducts.mainImageUrl,
      imageCosUrl: temuProducts.mainImageCosUrl,
    })
    .from(latestSalesSq)
    .leftJoin(
      temuProducts,
      and(
        eq(temuProducts.storeId, latestSalesSq.storeId),
        eq(temuProducts.productSkcId, latestSalesSq.skcId),
      ),
    )

  const bestImageBySn = new Map<string, { today: number; imageUrl: string | null; imageCosUrl: string | null }>()
  for (const row of imageRows) {
    const sn = row.sn?.trim()
    if (!sn || (!row.imageUrl && !row.imageCosUrl)) continue
    const today = Number(row.today ?? 0)
    if (today > (bestImageBySn.get(sn)?.today ?? -1)) {
      bestImageBySn.set(sn, { today, imageUrl: row.imageUrl, imageCosUrl: row.imageCosUrl })
    }
  }

  const addrIds = [
    ...new Set(whRows.map((w) => w.addrId).filter((v): v is number => v != null)),
  ]
  const labelMaps = new Map<string, Map<number, string>>()
  for (const s of stores) labelMaps.set(s.id, await loadMallAddressLabels(s))
  const warehouses = addrIds
    .map((addrId) => {
      let label: string | null = null
      for (const m of labelMaps.values()) {
        const hit = m.get(addrId)
        if (hit) {
          label = hit
          break
        }
      }
      return { key: String(addrId), label: label ?? `地址 ${addrId}` }
    })
    .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"))

  // 本周（周一~周日）固定 7 桶：查询缺行（无数据日）补 0；北京日 > 今日标 future=true
  // （未来天带出已预约量，前端折线止于今天、未来画空心点）；
  // weekStart 起逐日 +8h 整点步进，Asia/Shanghai 无夏令时，日串不会漂移
  const weekMap = new Map(weekDailyRows.map((r) => [r.day, r]))
  const todayStr = temuDayStr()
  const weekDaily = Array.from({ length: 7 }, (_, i) => {
    const day = temuDayStr(new Date(weekStart.getTime() + i * 86_400_000))
    return {
      day,
      packageNum: Number(weekMap.get(day)?.pkg ?? 0),
      skcNum: Number(weekMap.get(day)?.skc ?? 0),
      future: day > todayStr,
    }
  })

  return {
    today: todayRows.map((r) => {
      const name = r.sn?.trim() || "无货号"
      const image = bestImageBySn.get(name)
      return {
        name,
        num: Number(r.num ?? 0),
        imageUrl: image?.imageUrl ?? null,
        imageCosUrl: image?.imageCosUrl ?? null,
      }
    }),
    week: {
      packageNum: Number(weekRows[0]?.pkg ?? 0),
      skcNum: Number(weekRows[0]?.skc ?? 0),
    },
    lastWeek: {
      packageNum: Number(lastWeekRows[0]?.pkg ?? 0),
      skcNum: Number(lastWeekRows[0]?.skc ?? 0),
    },
    weekDaily,
    warehouses,
  }
}

/* ─── 步骤 1：发货台 ─── */

export interface TemuShipStagingSkuRow {
  productSkuId: number
  /** 单 SKU 可发上限 */
  skuDeliveryQuantityMaxLimit: number | null
  productSkuPurchaseQuantity: number | null
  imgUrl: string | null
}

export interface TemuShipStagingRow {
  subPurchaseOrderSn: string
  /** subPurchaseOrderBasicVO.productInventoryRegion，2 为海外备货。 */
  inventoryRegion: number | null
  /** 商品名 */
  productName: string | null
  /** 主图 */
  productSkcPicture: string | null
  productSkcId: number | null
  /** 货号 */
  skcExtCode: string | null
  /** 收货仓库（子仓名） */
  subWarehouseName: string | null
  /** 收货地址简要（省市区+详址，tooltip 用） */
  receiveAddressText: string | null
  /** 待发货数（basic.purchaseQuantity 下单数量） */
  purchaseQuantity: number | null
  /** 实际发货数（本地发货单按子单号汇总 deliverSkcNum，status≠5；无则 0） */
  actualDeliveredNum: number
  /** 创建时间（basic.purchaseTime 毫秒） */
  purchaseTime: number | null
  urgencyType: number | null
  purchaseStockType: number | null
  isCustomProduct: boolean
  expectLatestDeliverTime: number | null
  expectLatestArrivalTime: number | null
  /** 发货倒计时毫秒（官方 deliverDisplayCountdownMillis，加载时快照；到期≈将被自动移出发货台） */
  deliverDisplayCountdownMillis: number | null
  /** 自动移出发货台时间（官方 autoRemoveFromDeliveryPlatformTime） */
  autoRemoveFromDeliveryPlatformTime: number | null
  skus: TemuShipStagingSkuRow[]
}

/** 发货台列表（staging.get 实时 + 30s 缓存；实际发货数 = 本地发货单联查汇总） */
export async function getShipStagingAction(input: unknown) {
  let q: typeof temuShipStagingQuerySchema._output
  try {
    q = temuShipStagingQuerySchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  const store = guard.store

  try {
    // 缓存 key 带筛选条件（筛选视图与全量视图互不污染）；fresh 跳过缓存（创建前预检要实时）
    const snFilter = q.subPurchaseOrderSn?.trim() ?? ""
    const key = `${store.enterpriseId}:ship-staging:${store.id}:${snFilter}|${q.skcExtCode ?? ""}|${q.skcId ?? ""}`
    const snList = snFilter
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      // 与 schema 2048 配套（约容百单）：截断会让预检漏查的单被误判「已不在发货台」
      .slice(0, 100)
    const load = async () => {
      const built = await getTemuCallContext(store)
      if ("error" in built) return { error: built.error as string, rows: [] as TemuShipStagingRow[] }
      const rows: TemuShipStagingRow[] = []
      let complete = true
      for (let pageNo = 1; pageNo <= 4; pageNo++) {
        const params: Record<string, unknown> = { pageNo, pageSize: 50 }
        if (snList.length > 0) params.subPurchaseOrderSnList = snList
        if (q.skcExtCode) params.skcExtCode = [q.skcExtCode.trim()]
        if (q.skcId) {
          const skcId = Number(q.skcId.trim())
          if (Number.isInteger(skcId) && skcId > 0) params.productSkcIdList = [skcId]
        }
        const r = await callTemuApi<{ list?: unknown }>("bg.shiporder.staging.get", params, built)
        const raw = (r.result as { list?: unknown } | null)?.list
        const list = asList(raw)
        if (!Array.isArray(raw) || list.length !== raw.length || (pageNo === 4 && list.length >= 50)) complete = false
        for (const item of list) {
          const basic = isRecord(item.subPurchaseOrderBasicVO) ? item.subPurchaseOrderBasicVO : {}
          const skus = asList(item.orderDetailVOList).map((s) => ({
            productSkuId: num(s.productSkuId) ?? 0,
            skuDeliveryQuantityMaxLimit: num(s.skuDeliveryQuantityMaxLimit),
            productSkuPurchaseQuantity: num(s.productSkuPurchaseQuantity),
            imgUrl: str((asList(s.productSkuImgUrlList)[0] as unknown), 300),
          }))
          const sn = str(basic.subPurchaseOrderSn, 64)
          if (!sn) { complete = false; continue }
          const addr = isRecord(basic.receiveAddressInfo) ? basic.receiveAddressInfo : {}
          const addrText = [
            str(addr.provinceName, 30),
            str(addr.cityName, 30),
            str(addr.districtName, 30),
            str(addr.detailAddress, 120),
          ]
            .filter(Boolean)
            .join(" ")
          rows.push({
            subPurchaseOrderSn: sn,
            inventoryRegion: num(basic.productInventoryRegion),
            productName: str(basic.productName, 500),
            productSkcPicture: str(basic.productSkcPicture, 300),
            productSkcId: num(basic.productSkcId),
            skcExtCode: str(basic.skcExtCode, 64),
            subWarehouseName: str(basic.subWarehouseName, 120),
            receiveAddressText: addrText || null,
            purchaseQuantity: num(basic.purchaseQuantity),
            actualDeliveredNum: 0,
            purchaseTime: num(basic.purchaseTime),
            urgencyType: num(basic.urgencyType),
            purchaseStockType: num(basic.purchaseStockType),
            isCustomProduct: basic.isCustomProduct === true,
            deliverDisplayCountdownMillis: num(basic.deliverDisplayCountdownMillis),
            autoRemoveFromDeliveryPlatformTime: num(basic.autoRemoveFromDeliveryPlatformTime),
            expectLatestDeliverTime: num(
              basic.expectLatestDeliverTime ?? basic.expectLatestDeliverTimeOrDefault,
            ),
            expectLatestArrivalTime: num(
              basic.expectLatestArrivalTime ?? basic.expectLatestArrivalTimeOrDefault,
            ),
            skus,
          })
        }
        if (list.length < 50) break
      }
      // 实际发货数：本地发货单按子单号汇总（status≠5 已取消）
      if (rows.length > 0) {
        try {
          const shipRows = await db
            .select({
              subSn: temuShipOrders.subPurchaseOrderSn,
              deliverNum: temuShipOrders.deliverSkcNum,
            })
            .from(temuShipOrders)
            .where(
              and(
                eq(temuShipOrders.storeId, store.id),
                // 已取消（status=5，含 fresh 实时核对误杀置 5 的行）不计入实际发货数
                ne(temuShipOrders.status, 5),
                inArray(
                  temuShipOrders.subPurchaseOrderSn,
                  rows.map((r) => r.subPurchaseOrderSn),
                ),
              ),
            )
          const sumBySn = new Map<string, number>()
          for (const s of shipRows) {
            if (!s.subSn) continue
            sumBySn.set(s.subSn, (sumBySn.get(s.subSn) ?? 0) + (s.deliverNum ?? 0))
          }
          for (const r of rows) r.actualDeliveredNum = sumBySn.get(r.subPurchaseOrderSn) ?? 0
        } catch {
          // 联查失败保留 0，MCP 调用方需知道结果不完整。
          complete = false
        }
      }
      return { error: null as string | null, rows, complete }
    }
    const data = q.fresh ? await load() : await temuCached(key, load, { shouldCache: data => !data.error })
    if (data.error) return { ok: false as const, error: data.error }
    return { ok: true as const, rows: data.rows, complete: data.complete === true }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(store.id, err) }
  }
}

/** 加入发货台（staging.add；deliveryAddressType=4 内地非保税区，1-内地已废弃）。
 *  入口在备货 tab 备货单列表「创建」按钮，守卫挂 temu_purchase（可看备货页即可用）。 */
export async function addShipStagingAction(input: unknown) {
  let q: typeof temuShipStagingAddSchema._output
  try {
    q = temuShipStagingAddSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuWriteStore(q.store, "temu_purchase", "temu_stage_purchase_orders")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  const store = guard.store

  try {
    const built = await getTemuCallContext(store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<{ joinErrorList?: unknown; existJoinErrorSubPurchase?: boolean }>(
      "bg.glo.shiporder.staging.add",
      {
        joinInfoList: q.subPurchaseOrderSns.map((sn) => ({
          subPurchaseOrderSn: sn,
          deliveryAddressType: 4,
        })),
      },
      built,
    )
    const errorList = asList(r.result?.joinErrorList).map(
      (e) => ({
        sn: str(e.joinErrorSubPurchaseOrderSn, 64) ?? "未知单号",
        reason: str(e.errorMsg, 300) ?? `错误码 ${num(e.errorCode) ?? "?"}`,
      }),
    )
    invalidateTemuCache(store.enterpriseId)
    const failedSns = new Set(errorList.map((e) => e.sn))
    if ((r.result?.existJoinErrorSubPurchase && !errorList.length) ||
      errorList.some(e => !q.subPurchaseOrderSns.includes(e.sn))) {
      return { ok: false as const, error: "平台返回加入发货台失败，但无法确定全部失败单号，请先刷新发货台核对" }
    }
    return {
      ok: true as const,
      joined: q.subPurchaseOrderSns.filter((sn) => !failedSns.has(sn)),
      errors: errorList,
    }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(store.id, err) }
  }
}

/* ─── 步骤 2：大仓收货地址 ─── */

export interface TemuShipReceiveAddressGroup {
  subWarehouseName?: string | null
  subWarehouseId: number
  receiveAddress: TemuShipReceiveAddress
  subPurchaseOrderSns: string[]
}

/** 大仓收货地址分组（receiveaddressv2.get；须已加入发货台） */
export async function getReceiveAddressesAction(input: unknown) {
  let q: typeof temuShipReceiveAddressQuerySchema._output
  try {
    q = temuShipReceiveAddressQuerySchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  const store = guard.store

  try {
    const built = await getTemuCallContext(store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<{ subPurchaseReceiveAddressGroups?: unknown }>(
      "bg.shiporder.receiveaddressv2.get",
      { subPurchaseOrderSnList: q.subPurchaseOrderSns },
      built,
    )
    const groups = asList(
      (r.result as { subPurchaseReceiveAddressGroups?: unknown } | null)
        ?.subPurchaseReceiveAddressGroups,
    ).map<TemuShipReceiveAddressGroup | null>((g) => {
      const wid = num(g.subWarehouseId)
      if (wid == null) return null
      const a = isRecord(g.receiveAddressInfo) ? g.receiveAddressInfo : {}
      return {
        subWarehouseId: wid,
        subWarehouseName: str(g.subWarehouseName, 120),
        receiveAddress: {
          receiverName: str(a.receiverName, 120),
          phone: str(a.phone, 32),
          provinceName: str(a.provinceName, 60),
          provinceCode: num(a.provinceCode),
          cityName: str(a.cityName, 60),
          cityCode: num(a.cityCode),
          districtName: str(a.districtName, 60),
          districtCode: num(a.districtCode),
          detailAddress: str(a.detailAddress, 300),
        },
        subPurchaseOrderSns: Array.isArray(g.subPurchaseOrderSnList)
          ? g.subPurchaseOrderSnList.filter((s): s is string => typeof s === "string")
          : [],
      }
    })
    return { ok: true as const, groups: groups.filter((g): g is TemuShipReceiveAddressGroup => g !== null) }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(store.id, err) }
  }
}

/* ─── 卖家发货地址（mall.address） ─── */
export interface TemuShipMallAddress {
  id: number
  label: string
  isDefault: boolean
  fullText: string
}

export async function getMallAddressesAction(input: string) {
  const guard = await requireTemuStore(input, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<unknown[]>("bg.mall.address.get", {}, built)
    const list = asList(r.result)
    const rows: TemuShipMallAddress[] = []
    for (const a of list) {
      const id = num(a.id)
      if (id == null) continue
      rows.push({
        id,
        label: str(a.addressLabel, 60) ?? `地址 ${id}`,
        isDefault: a.isDefault === true,
        fullText: [
          str(a.provinceName, 30),
          str(a.cityName, 30),
          str(a.districtName, 30),
          str(a.addressDetail, 120),
        ]
          .filter(Boolean)
          .join(" "),
      })
    }
    return { ok: true as const, rows }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

export async function createMallAddressAction(input: unknown) {
  let q: typeof temuShipMallAddressCreateSchema._output
  try {
    q = temuShipMallAddressCreateSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const { store: _store, ...fields } = q
    void _store
    const r = await callTemuApi<{ addressId?: unknown }>("bg.mall.address.add", fields, built)
    invalidateTemuCache(guard.store.enterpriseId)
    const addressId = num((r.result as { addressId?: unknown } | null)?.addressId)
    return { ok: true as const, addressId: addressId ?? null }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/* ─── 步骤 3：创建发货单 ─── */

/** 防御式提取创建结果里的发货单号（字符串数组 / 对象数组两种形态都兼容，业务级未实证） */
function extractOrderSns(result: unknown): string[] {
  const out: string[] = []
  const push = (v: unknown) => {
    if (typeof v === "string" && v.trim() && v.trim().length <= 64) out.push(v.trim())
    else if (isRecord(v)) {
      const sn = str(v.deliveryOrderSn, 64) ?? str(v.orderSn, 64)
      if (sn) out.push(sn)
    }
  }
  if (Array.isArray(result)) result.forEach(push)
  else if (isRecord(result)) {
    const orders = result.deliveryOrders ?? result.deliveryOrderSnList
    if (Array.isArray(orders)) orders.forEach(push)
    else push(result)
  }
  return [...new Set(out)]
}

type PackageSubmission = Pick<TemuShipPackageEditInput, "deliverOrderDetailInfos" | "packageInfos"> & {
  sn: string
  route?: Pick<TemuShipCreateOrderInput["groups"][number], "subWarehouseId" | "deliveryAddressId" | "receiveAddressInfo">
}

function hasPackageMinimumError(err: unknown): boolean {
  return err instanceof TemuApiError && err.errorCode === 2000000 &&
    /最[小低]发货件数.{0,12}0\s*件.{0,8}5\s*件/.test(err.errorMsg ?? "")
}

function smallSubmittedPackage(order: PackageSubmission): string | null {
  const quantities = order.packageInfos.map(pkg => {
    const counts: Record<number, number> = {}
    for (const { productSkuId, skuNum } of pkg.packageDetailSaveInfos) {
      counts[productSkuId] = (counts[productSkuId] ?? 0) + skuNum
    }
    return counts
  })
  return smallPackageSku(quantities)
}

/** 只有单据与 SKU 均可唯一归因时才复用官方最低件数回执。换店、仓址、发货数或箱数需重新判定。 */
async function submitShipPackages(
  type: "bg.shiporderv3.create" | "bg.shiporder.package.edit",
  body: Record<string, unknown>,
  ctx: TemuCallContext,
  store: StoreRow,
  orders: PackageSubmission[],
) {
  const send = () => callTemuApi<Record<string, unknown>>(type, body, ctx)
  const order = orders.length === 1 ? orders[0] : undefined
  if (!order || order.deliverOrderDetailInfos.length !== 1) return send()
  const small = smallSubmittedPackage(order)
  if (!small) return send()

  const sku = order.deliverOrderDetailInfos[0]!
  const scope = [
    type, order.sn, order.route,
    sku.productSkuId, sku.deliverSkuNum, order.packageInfos.length,
  ]
  const digest = createHash("sha256").update(JSON.stringify(scope)).digest("hex")
  const key = `temu:package-minimum:${store.enterpriseId}:${store.id}:${digest}`
  if (redis.status === "ready" && await redis.exists(key).catch(() => 0)) {
    throw new Error(`TEMU 刚刚确认 ${order.sn} 适用最低件数。${small}，请调至 0 或至少 ${OVERSEAS_MIN_SKU_PER_PACKAGE} 件后提交。`)
  }
  try {
    return await send()
  } catch (err) {
    if (hasPackageMinimumError(err) && redis.status === "ready") {
      // 只保存短期校验结论，不保存业务报文。缓存不可用时仍由 TEMU 判定。
      await redis.set(key, "1", "EX", 120).catch(() => undefined)
    }
    throw err
  }
}

/** 2000000 也用于标签等其他业务错误，只按官方原始错误文案解释被拒的请求。 */
async function packageSubmissionError(
  storeId: string,
  err: unknown,
  orders: PackageSubmission[],
): Promise<string> {
  const message = await toWorkbenchError(storeId, err)
  if (!(err instanceof TemuApiError) || !err.errorMsg) return message
  const reason = err.errorMsg
  if (hasPackageMinimumError(err)) {
    const candidates: string[] = []
    for (const order of orders) {
      const small = smallSubmittedPackage(order)
      if (small) candidates.push(`${order.sn} 的${small}`)
      if (candidates.length === 3) break
    }
    const detail = candidates.length ? ` 请先核对 ${candidates.join("、")}。` : ""
    return `${message}。适用 SKU 每包可不装，装入时至少 ${OVERSEAS_MIN_SKU_PER_PACKAGE} 件。${detail}`
  }
  if (err.errorCode === 2000000 && reason.includes("包裹发货量不足")) {
    return `${message} 请核对备货单的应发数量与各包裹的实际件数。`
  }
  if (err.apiType === "bg.shiporderv3.create" && /备货.*(?:标签|超时|移除|不存在|已取消)|(?:超时|移[出除]).*发货台|发货台.*(?:超时|移[出除]|不存在)/.test(reason)) {
    return `${message}。常见原因是备货单已超时被自动移出发货台，请返回第 1 步刷新后重选。`
  }
  return message
}

/** 官方索引延迟（回查 0 行）时用 create 入参直接播种本地行：待装箱列表立即可见、
 *  发货台「实际发货数」立即正确；下一轮同步/回查 upsert 会用官方全量字段覆盖补全。
 *  单号数与订单数一致时按序对应，否则退化为仅单号的极简行（宁缺毋错）。 */
async function seedCreatedOrders(
  storeId: string,
  sns: string[],
  presentSns: string[],
  groups: Array<{
    subWarehouseId: number
    receiveAddressInfo: TemuShipReceiveAddress
    deliveryAddressId: number
    orders: Array<{
      subPurchaseOrderSn: string
      deliverOrderDetailInfos: Array<{ productSkuId: number; deliverSkuNum: number }>
      packageInfos: unknown[]
    }>
  }>,
  capturedAt: Date,
): Promise<void> {
  const present = new Set(presentSns)
  const missing = sns.filter((sn) => !present.has(sn))
  if (missing.length === 0) return
  const aligned = missing.length === groups.reduce((acc, g) => acc + g.orders.length, 0)
  const flat = aligned
    ? groups.flatMap((g) =>
        g.orders.map((o) => ({
          subWarehouseId: g.subWarehouseId,
          receiveAddressInfo: g.receiveAddressInfo,
          deliveryAddressId: g.deliveryAddressId,
          subPurchaseOrderSn: o.subPurchaseOrderSn,
          deliverSkcNum: o.deliverOrderDetailInfos.reduce((acc, d) => acc + d.deliverSkuNum, 0),
          deliverPackageNum: o.packageInfos.length,
        })),
      )
    : []
  for (const [i, sn] of missing.entries()) {
    const src = flat[i]
    await db
      .insert(temuShipOrders)
      .values({
        storeId,
        deliveryOrderSn: sn,
        status: 0,
        ...(src
          ? {
              subPurchaseOrderSn: src.subPurchaseOrderSn,
              subWarehouseId: src.subWarehouseId,
              receiveAddressInfo: src.receiveAddressInfo,
              deliveryAddressId: src.deliveryAddressId,
              deliverSkcNum: src.deliverSkcNum,
              deliverPackageNum: src.deliverPackageNum,
            }
          : {}),
        deliveryOrderCreateTime: capturedAt,
        contentHash: createHash("sha1").update(`${sn}:${capturedAt.getTime()}`).digest("hex").slice(0, 40),
        capturedAt,
      })
      .onConflictDoNothing()
  }
}

export async function autoCreateShipOrderAction(input: unknown) {
  return createShipOrderAction(input)
}

/** 自动、手动和 MCP 建单共用同一批认领，网络异常后不能换入口重发。 */
export async function createShipOrderAction(input: unknown) {
  let q: typeof temuShipCreateOrderSchema._output
  try {
    q = temuShipCreateOrderSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  // 每单每 SKU：分箱合计 = 发货数（未过校验不发请求）
  for (const g of q.groups) {
    for (const o of g.orders) {
      const err = refineShipPackageSum(o)
      if (err) {
        return { ok: false as const, error: `备货单 ${o.subPurchaseOrderSn}：${err}` }
      }
    }
  }
  const guard = await requireTemuWriteStore(q.store, "temu_ship", "temu_create_ship_order")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  const store = guard.store
  const orders = q.groups.flatMap(({ orders, ...route }) => orders.map(o => ({
    sn: o.subPurchaseOrderSn,
    route,
    deliverOrderDetailInfos: o.deliverOrderDetailInfos,
    packageInfos: o.packageInfos,
  })))

  try {
    const built = await getTemuCallContext(store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const create = (ctx: TemuCallContext) => submitShipPackages(
      "bg.shiporderv3.create",
      {
        deliveryOrderCreateGroupList: q.groups.map((g) => ({
          subWarehouseId: g.subWarehouseId,
          receiveAddressInfo: g.receiveAddressInfo,
          deliveryOrderCreateInfos: g.orders.map((o) => ({
            subPurchaseOrderSn: o.subPurchaseOrderSn,
            deliveryAddressId: g.deliveryAddressId,
            deliverOrderDetailInfos: o.deliverOrderDetailInfos,
            packageInfos: o.packageInfos,
          })),
        })),
      },
      ctx,
      store,
      orders,
    )
    const r = !store.isDemo
      ? await guardedShipWrite(built, store.enterpriseId, orders.map(o => o.sn), "bg.shiporderv3.create", create,
        result => extractOrderSns(result).length === orders.length)
      : await create(built)
    const sns = extractOrderSns(r.result)
    if (sns.length === 0) {
      invalidateTemuCache(store.enterpriseId)
      return {
        ok: false as const,
        error:
          "官方接口已受理但返回中未解析到发货单号；请到「发货单跟踪」确认是否已创建，确认前请勿重试以免重复创建",
      }
    }
    const incomplete = sns.length !== orders.length
    let followUpWarning = incomplete
      ? `提交 ${orders.length} 张备货单，平台返回 ${sns.length} 个发货单号，回执数量不符，请核对平台记录，勿重复创建`
      : undefined
    try {
      const { presentSns } = await upsertFromOfficial(store.id, built, sns)
      // 官方索引延迟导致回查落空的单：用入参播种本地行（幂等，冲突跳过）
      await seedCreatedOrders(store.id, sns, presentSns, q.groups, new Date())
      invalidateTemuCache(store.enterpriseId)
    } catch (err) {
      // 官方已建单，本地回查失败若报「创建失败」会诱导重试→重复创建，降级为 warning
      followUpWarning = (followUpWarning ? followUpWarning + "。" : "") +
        `官方已创建 ${sns.length} 张发货单；本地回查落库失败（${await toWorkbenchError(store.id, err)}），列表稍后自动同步，请勿重复创建`
    }
    return {
      ok: true as const,
      deliveryOrderSns: sns,
      incomplete,
      isUrgencyType: (r.result as { isUrgencyType?: unknown } | null)?.isUrgencyType === true,
      raw: r.result as Record<string, unknown>,
      warning: followUpWarning,
    }
  } catch (err) {
    return { ok: false as const, error: await packageSubmissionError(store.id, err, orders) }
  }
}

/* ─── 步骤 4：装箱发货 ─── */

export interface TemuShipPackingMatchResult {
  /** 官方建议勾选的同发货地址发货单（合并发货） */
  shouldAdd: Array<{ deliveryOrderSn: string; supplierId: number | null }>
  deliveryOrderSnNotPrintBox: string[]
  /** SKU 总重量（克，向上取整千克预填用） */
  skuSumWeight: number | null
  ableUsePlatformExpress: boolean | null
  targetReceiveAddress: Record<string, unknown> | null
  targetDeliveryAddress: Record<string, unknown> | null
}

/** 装箱发货前置校验（packing.match） */
export async function packingMatchAction(input: unknown) {
  let q: typeof temuShipPackingMatchSchema._output
  try {
    q = temuShipPackingMatchSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  const mismatch = await checkOrderStore(guard.store, q.deliveryOrderSns)
  if (mismatch) return mismatch
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<Record<string, unknown>>(
      "bg.shiporder.packing.match",
      { deliveryOrderSnList: q.deliveryOrderSns },
      built,
    )
    const res = (r.result ?? {}) as Record<string, unknown>
    const out: TemuShipPackingMatchResult = {
      shouldAdd: asList(res.shouldAddDeliveryOrderInfoList).map((s) => ({
        deliveryOrderSn: str(s.deliveryOrderSn, 64) ?? "",
        supplierId: num(s.supplierId),
      })).filter((s) => s.deliveryOrderSn),
      deliveryOrderSnNotPrintBox: (Array.isArray(res.deliveryOrderSnNotPrintBox)
        ? res.deliveryOrderSnNotPrintBox
        : []
      ).filter((s): s is string => typeof s === "string"),
      skuSumWeight: num(res.skuSumWeight),
      ableUsePlatformExpress:
        res.ableUsePlatformExpress == null ? null : res.ableUsePlatformExpress === true,
      targetReceiveAddress: isRecord(res.targetReceiveAddress) ? res.targetReceiveAddress : null,
      targetDeliveryAddress: isRecord(res.targetDeliveryAddress) ? res.targetDeliveryAddress : null,
    }
    return { ok: true as const, ...out }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err), boxMarkPending: isBoxMarkPending(err) }
  }
}

/** 打包标签（箱唛）打印直出：boxmarkinfo.get + return_data_key=true → result 即 dataKey
 *  → 拼 https://openapi.kuajingmaihuo.com/tool/print?dataKey= 浏览器直开官方渲染打印页。
 *  链接 10min 内单次有效、请求过立即失效——UI 须点击时现取现跳，禁止缓存/预生成。
 *  装箱发货（packing.match/packing.send）要求先打印打包标签；打印后包裹数与件数锁定——
 *  请求即有副作用，按写操作要求「TEMU-发货」模块权限。 */
export async function getShipBoxMarkPrintUrlAction(input: unknown) {
  let q: typeof temuShipBoxMarkPrintSchema._output
  try {
    q = temuShipBoxMarkPrintSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  const mismatch = await checkOrderStore(guard.store, q.deliveryOrderSns)
  if (mismatch) return mismatch
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const print = (ctx: TemuCallContext) => callTemuApi<unknown>(
      "bg.logistics.boxmarkinfo.get",
      { deliveryOrderSnList: q.deliveryOrderSns, return_data_key: "true" },
      ctx,
    )
    // 已发货的补打必须取得新的单次链接，只有待装箱的首打需要防重。
    const reprints = guard.store.isDemo ? [] : await db.select({ sn: temuShipOrders.deliveryOrderSn })
      .from(temuShipOrders).where(and(eq(temuShipOrders.storeId, q.store),
        inArray(temuShipOrders.deliveryOrderSn, q.deliveryOrderSns),
        or(ne(temuShipOrders.status, 0), eq(temuShipOrders.isPrintBoxMark, true))))
    // 刚建单还没有本地快照时，也要保护首打请求。
    const pending = guard.store.isDemo ? [] : q.deliveryOrderSns.filter(sn => !reprints.some(r => r.sn === sn))
    const r = pending.length
      ? await guardedShipWrite(built, guard.store.enterpriseId, pending, "bg.logistics.boxmarkinfo.get", print)
      : await print(built)
    // return_data_key 模式下 result 直接是 dataKey 字符串（非对象）
    const dataKey = typeof r.result === "string" ? r.result.trim() : ""
    if (!dataKey || dataKey.length > 1000) return { ok: false as const, error: "官方未返回打印 dataKey" }
    // 演示店：演示层返回的是假 dataKey，不得拼真实官方域名让浏览器打开；
    // 返回站外占位图（口径同 demo 层 boxMarkUrl），演示页内容非真实箱唛
    if (guard.store.isDemo) {
      return {
        ok: true as const,
        url: `https://placehold.co/400x300/eef2ff/475569?text=Demo+BoxMark`,
      }
    }
    return { ok: true as const, url: `https://openapi.kuajingmaihuo.com/tool/print?dataKey=${dataKey}` }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/* ─── 运单标签（express.note.get，无 dataKey：URL 须四请求头签名 GET，服务端代理回传内容） ─── */

export interface TemuExpressNoteItem {
  /** 物流子单号 */
  childWaybillSn: string
  contentType: string
  dataBase64: string
}

export interface TemuExpressNoteResult {
  expressDeliverySn: string
  ok: boolean
  /** 部分子单拉取失败时的提示（ok=true 时也可能带） */
  error?: string
  items: TemuExpressNoteItem[]
}

// 下载请求携带店铺明文令牌，只能发送至已登记的 TEMU 网关，不向重定向目标转发。
const EXPRESS_NOTE_ORIGINS = new Set([TEMU_CN_GATEWAY, TEMU_PA_GATEWAY].map(url => new URL(url).origin))

/** 运单标签内容拉取的签名四头（官方运单标签打印说明·三：app-key/access-token/timestamp
 *  三键按 ASCII 升序 key+value 依次拼接，前后拼 app_secret，MD5 32 位大写） */
function buildExpressNoteHeaders(ctx: TemuCallContext): Record<string, string> {
  const timestamp = String(Date.now())
  const pairs: Array<[string, string]> = [
    ["access-token", ctx.accessToken],
    ["app-key", ctx.appKey],
    ["timestamp", timestamp],
  ] satisfies Array<[string, string]>
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const joined = pairs.map(([k, v]) => `${k}${v}`).join("")
  const sign = createHash("md5")
    .update(`${ctx.appSecret}${joined}${ctx.appSecret}`)
    .digest("hex")
    .toUpperCase()
  return { "app-key": ctx.appKey, "access-token": ctx.accessToken, timestamp, sign }
}

/**
 * 运单标签获取（按快递单号查子单标签 URL → 服务端签名 GET 代理内容）。
 * 官方无批量接口、无 dataKey 机制：逐单号调 express.note.get，再对每个
 * childWaybillNote URL 带四头拉取内容回传（浏览器加不了头只能代理）。
 * 业务级未实证（参数表+打印指南取证），内容格式首跑验证。
 */
export async function getShipExpressNoteAction(
  input: unknown,
): Promise<{ ok: true; results: TemuExpressNoteResult[] } | { ok: false; error: string }> {
  let q: typeof temuShipExpressNoteQuerySchema._output
  try {
    q = temuShipExpressNoteQuerySchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const [mismatch] = await db.select({ sn: temuShipOrders.expressDeliverySn }).from(temuShipOrders)
      .innerJoin(temuStores, eq(temuStores.id, temuShipOrders.storeId))
      .where(and(eq(temuStores.enterpriseId, guard.store.enterpriseId),
        or(...q.notes.map(note => and(eq(temuShipOrders.expressCompanyId, note.expressCompanyId),
          eq(temuShipOrders.expressDeliverySn, note.expressDeliverySn))))))
      .groupBy(temuShipOrders.expressCompanyId, temuShipOrders.expressDeliverySn)
      .having(sql`not bool_or(${temuShipOrders.storeId} = ${guard.store.id})`).limit(1)
    if (mismatch) return { ok: false, error: `运单 ${mismatch.sn} 不属于当前操作店铺，请按店打印` }
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const results: TemuExpressNoteResult[] = []
    for (const note of q.notes) {
      try {
        const r = await callTemuApi<{ tmsChildWaybillSnNoteDetails?: unknown }>(
          "bg.shiporder.express.note.get",
          { expressCompanyId: note.expressCompanyId, expressDeliverySn: note.expressDeliverySn },
          built,
        )
        const details = asList(
          (r.result as { tmsChildWaybillSnNoteDetails?: unknown } | null)?.tmsChildWaybillSnNoteDetails,
        )
        const items: TemuExpressNoteItem[] = []
        let lastError: string | null = null
        for (const d of details) {
          const childSn = str(d.childWaybillSn, 64) ?? ""
          const url = str(d.childWaybillNote, 2048) ?? ""
          if (!url) continue
          try {
            const target = new URL(url)
            if (target.username || target.password || !EXPRESS_NOTE_ORIGINS.has(target.origin)) {
              throw new Error("运单标签地址不属于已登记的 TEMU 网关")
            }
            const { contentType, buf } = await withTemuTraffic(built, "express.note.download", async limited => {
              const resp = await fetch(target.href, {
                headers: buildExpressNoteHeaders(built), cache: "no-store", signal: AbortSignal.timeout(20_000),
                redirect: "error",
              })
              if (resp.status === 429) limited()
              const contentType = resp.headers.get("content-type") ?? "application/octet-stream"
              if (!resp.ok && !contentType.includes("json")) {
                await resp.body?.cancel().catch(() => undefined)
                throw new Error(`HTTP ${resp.status}`)
              }
              const buf = await readBodyBounded(resp, 15 * 1024 * 1024)
              if (contentType.includes("json") || buf[0] === 0x7b) {
                const reply = JSON.parse(buf.toString("utf8"))
                if (hasTemuLimitCode(reply)) {
                  limited(reply.requestId)
                  throw new Error("TEMU 请求过于频繁（4000004）")
                }
                throw new Error(`官方返回了 JSON，未取得标签（HTTP ${resp.status}）`)
              }
              return { contentType, buf }
            })
            if (buf.byteLength === 0) {
              lastError = `标签内容异常（${buf.byteLength} 字节）`
              continue
            }
            items.push({ childWaybillSn: childSn, contentType, dataBase64: buf.toString("base64") })
          } catch (err) {
            lastError = `标签内容拉取失败：${err instanceof Error ? err.message : String(err)}`
          }
        }
        results.push({
          expressDeliverySn: note.expressDeliverySn,
          ok: items.length > 0,
          ...(items.length === 0 || lastError ? { error: lastError ?? "官方未返回运单标签" } : {}),
          items,
        })
      } catch (err) {
        results.push({
          expressDeliverySn: note.expressDeliverySn,
          ok: false,
          error: await toWorkbenchError(guard.store.id, err),
          items: [],
        })
      }
    }
    return { ok: true as const, results }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/** 商品条码打印直出（labelv2.get，条码API组）→ dataKey → 官方打印页
 *  （同 boxmark 的 10min 单次有效口径，点击时现取现开）。
 *  以发货单 SKU 维度提交（productSkuIdList）：labelv2 按 access_token 的供应商主体隔离，
 *  货号跨主体同名会打出别家条码（2026-11-04 真实店实证），SKU id 是主体内精确键。
 *  同一店铺的发货单常跨多个主体（shiporderv2 跨主体可见）——**自动路由同企业已授权
 *  店铺的 token**：逐 token 裸查认领 SKU，各 token 各取一页 dataKey（跨主体批量会开
 *  多个打印页）；全部 token 都查无的 SKU → 整批失败透出（防漏贴码不打半套）。
 *  旧载荷 productSkcIds → SKC 直查旧路径（兼容旧前端包，行为同历史版本）。 */
export async function getShipBarcodePrintUrlAction(input: unknown) {
  let q: typeof temuShipBarcodePrintSchema._output
  try {
    q = temuShipBarcodePrintSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }

    const extractDataKey = (result: unknown) => {
      const dataKey = typeof result === "string" ? result.trim() : ""
      return dataKey && dataKey.length <= 1000 ? dataKey : ""
    }
    // 条码打印页是 PA 域名（官方《条码打印说明》实证；CN 域名会报「异常访问」）；箱唛才是 CN 域名
    const printUrl = (dataKey: string) =>
      `https://openapi-b-partner.temu.com/tool/print?dataKey=${dataKey}`

    // 旧载荷：SKC id 直查（历史路径）
    if ("productSkcIds" in q) {
      const r = await callTemuApi<unknown>(
        "bg.glo.goods.labelv2.get",
        { productSkcIdList: [...new Set(q.productSkcIds)], return_data_key: "true" },
        built,
      )
      const dataKey = extractDataKey(r.result)
      if (!dataKey) return { ok: false as const, error: "官方未返回打印 dataKey" }
      return { ok: true as const, urls: [printUrl(dataKey)] }
    }

    // 同企业已启用且已授权店铺（当前店优先）：跨主体发货单路由到对应主体 token
    // （enabled 过滤与 requireTemuStore 的「店铺已停用」拒绝口径一致）
    const siblings = q.onlyThisStore ? [] : await db
      .select({
        id: temuStores.id,
        name: temuStores.name,
        enterpriseId: temuStores.enterpriseId,
        appId: temuStores.appId,
        isDemo: temuStores.isDemo,
        accessTokenEncrypted: temuStores.accessTokenEncrypted,
      })
      .from(temuStores)
      .where(
        and(
          eq(temuStores.enterpriseId, guard.store.enterpriseId),
          eq(temuStores.enabled, true),
          isNotNull(temuStores.accessTokenEncrypted),
        ),
      )
    const tokenStores = [guard.store, ...siblings.filter((s) => s.id !== guard.store.id)]

    const remaining = new Set(q.productSkuIds)
    const urls: string[] = []
    for (const st of tokenStores) {
      if (remaining.size === 0) break
      const ctx = st.id === guard.store.id ? built : await getTemuCallContext(st)
      if ("error" in ctx) continue
      try {
        // 裸查：该 token 能认领哪些 SKU（主体隔离，SKU 只会出现在属主 token 的结果里）
        const check = await callTemuApi<{ labelCodePageResult?: { data?: unknown[] } }>(
          "bg.glo.goods.labelv2.get",
          { productSkuIdList: [...remaining], page: 1, pageSize: 200 },
          ctx,
        )
        const page = isRecord(check.result) && isRecord(check.result.labelCodePageResult)
          ? check.result.labelCodePageResult
          : null
        const found = [
          ...new Set(
            (page && Array.isArray(page.data) ? page.data : [])
              .map((d) => num(isRecord(d) && isRecord(d.productSkuDTO) ? d.productSkuDTO.productSkuId : null))
              .filter((v): v is number => v != null && v > 0),
          ),
        ]
        if (found.length === 0) continue
        for (const id of found) remaining.delete(id)
        const r = await callTemuApi<unknown>(
          "bg.glo.goods.labelv2.get",
          { productSkuIdList: found, return_data_key: "true" },
          ctx,
        )
        const dataKey = extractDataKey(r.result)
        if (!dataKey) return { ok: false as const, error: "官方未返回打印 dataKey" }
        urls.push(printUrl(dataKey))
      } catch (err) {
        // 兄弟店铺 token 探测/取码失败（token 过期、未授权接口组等）仅跳过该店，不炸整批；
        // 当前店铺失败保持向外层 catch 透出（toWorkbenchError 逻辑不变）
        if (st.id === guard.store.id) throw err
        continue
      }
    }
    if (remaining.size > 0) {
      if (q.onlyThisStore) return { ok: false as const, error: `当前操作店铺未查到 SKU ${[...remaining].join("、")} 的条码，本批未打印` }
      return {
        ok: false as const,
        error: `SKU ${[...remaining].join("、")} 在企业全部已授权店铺的条码系统均查无数据（对应供应商主体未授权，或该代条码已下架）；本批未打印，请到官方卖家后台打印`,
      }
    }
    if (urls.length === 0) return { ok: false as const, error: "官方未返回打印 dataKey" }
    return { ok: true as const, urls }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/** 发货总体积官方预估（predict.volume.get）：出参 predictVolume 字符串（立方米），
 *  供比价（logisticsmatch.predictVolume，缺省会报 2000000 请填写发货总体积）与
 *  packing.send 的 predictPackageVolume 自动回填；官方未返回时 predictVolume 为 null。 */
export async function getShipPredictVolumeAction(input: unknown) {
  let q: typeof temuShipPredictVolumeQuerySchema._output
  try {
    q = temuShipPredictVolumeQuerySchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<{ predictVolume?: unknown }>(
      "bg.predict.volume.get",
      { deliveryOrderSnList: q.deliveryOrderSns },
      built,
    )
    // 真实店实证（2026-10-27 探针）：predictVolume 回参是数字（如 0.1407），兼容字符串
    const raw = (r.result as { predictVolume?: unknown } | null)?.predictVolume
    const v =
      typeof raw === "number" && Number.isFinite(raw)
        ? String(raw)
        : str(raw, 32)
    return { ok: true as const, predictVolume: v }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

export interface TemuShipLogisticsOption {
  expressCompanyId: number | null
  expressCompanyName: string | null
  /** 预估商家承担运费区间（元） */
  minSupplierChargeAmount: string | null
  maxSupplierChargeAmount: string | null
  /** 1 次日达 / 2 隔日达 / 99 其它 */
  courierTimeType: number | null
  promisedDeliveryHourTime: string | null
  /** 可预约揽收时段（原值透传给 packing.send 的 expectPickUpGoodsTime） */
  channelScheduleTimeList: unknown[]
  pickupMethod: number | null
  predictId: number | null
  advantageDescList: string[]
  carrierAttention: string | null
  hasUsedThisLogistics: boolean
  raw: Record<string, unknown>
}

export interface TemuShipLogisticsMatchResult {
  list: TemuShipLogisticsOption[]
  mostUsed: {
    expressCompanyId: number | null
    expressCompanyName: string | null
    canSaveChargeAmount: string | null
  } | null
  usePricePrivileges: boolean
}

/** 平台推荐物流比价（logisticsmatch 官方六必填） */
export async function getLogisticsMatchAction(input: unknown) {
  let q: typeof temuShipLogisticsMatchSchema._output
  try {
    q = temuShipLogisticsMatchSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<Record<string, unknown>>(
      "bg.shiporderv3.logisticsmatch.get",
      {
        deliveryOrderSns: q.deliveryOrderSns,
        receiveAddressInfo: q.receiveAddressInfo,
        deliveryAddressId: q.deliveryAddressId,
        predictTotalPackageWeight: q.predictTotalPackageWeight,
        subWarehouseId: q.subWarehouseId,
        totalPackageNum: q.totalPackageNum,
        ...(q.predictVolume ? { predictVolume: q.predictVolume } : {}),
      },
      built,
    )
    const res = (r.result ?? {}) as Record<string, unknown>
    // 金额官方实测返回数字（2026-10-27 探针：4.55/4.78），也兼容字符串
    const amount = (v: unknown): string | null => {
      if (typeof v === "number" && Number.isFinite(v)) return String(v)
      return str(v, 32)
    }
    const list: TemuShipLogisticsOption[] = asList(res.list)
      .map((it) => ({
        expressCompanyId: num(it.expressCompanyId),
        expressCompanyName: str(it.expressCompanyName, 120),
        minSupplierChargeAmount: amount(it.minSupplierChargeAmount),
        maxSupplierChargeAmount: amount(it.maxSupplierChargeAmount),
        courierTimeType: num(it.courierTimeType),
        promisedDeliveryHourTime: str(it.promisedDeliveryHourTime, 60),
        channelScheduleTimeList: Array.isArray(it.channelScheduleTimeList)
          ? it.channelScheduleTimeList
          : [],
        pickupMethod: num(it.pickupMethod),
        predictId: num(it.predictId),
        advantageDescList: Array.isArray(it.advantageDescList)
          ? it.advantageDescList.filter((s): s is string => typeof s === "string")
          : [],
        carrierAttention: str(it.carrierAttention, 200),
        hasUsedThisLogistics: it.hasUsedThisLogistics === true,
        raw: it,
      }))
      .filter((it) => it.expressCompanyId != null)
    const most = isRecord(res.mostUsedExpressCompany) ? res.mostUsedExpressCompany : null
    const out: TemuShipLogisticsMatchResult = {
      list,
      mostUsed: most
        ? {
            expressCompanyId: num(most.expressCompanyId),
            expressCompanyName: str(most.expressCompanyName, 120),
            canSaveChargeAmount: amount(most.canSaveChargeAmount),
          }
        : null,
      usePricePrivileges: res.usePricePrivileges === true,
    }
    return { ok: true as const, ...out }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/** 自行委托第三方时的可用物流名单（logistics.get，≠ logistics.company.get 字典） */
export async function getThirdPartyLogisticsAction(input: string) {
  const guard = await requireTemuStore(input, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<unknown[]>("bg.shiporder.logistics.get", {}, built)
    const rows = asList(r.result)
      .map((it) => ({
        expressCompanyId: num(it.expressCompanyId),
        expressCompanyName: str(it.expressCompanyName, 120) ?? "未知物流",
      }))
      .filter((it): it is { expressCompanyId: number; expressCompanyName: string } =>
        it.expressCompanyId != null,
      )
    return { ok: true as const, rows }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/** 三方物流单号校验（logisticsorder.match；checkResultMsg 空 = 通过） */
export async function validateShipExpressNoAction(input: unknown) {
  let q: typeof temuShipExpressNoValidateSchema._output
  try {
    q = temuShipExpressNoValidateSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<{ checkResultMsg?: unknown }>(
      "bg.shiporder.logisticsorder.match",
      { shippingId: q.shippingId, expressNo: q.expressNo },
      built,
    )
    const msg = str((r.result as { checkResultMsg?: unknown } | null)?.checkResultMsg, 300)
    return { ok: true as const, valid: !msg, message: msg }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/** 装箱发货（packing.send 三方式）；发货前库存硬阻断（批次4），成功后扣库存+回查落库 */
export async function sendPackingAction(input: unknown) {
  const parsed = temuShipSendActionSchema.safeParse(input)
  if (!parsed.success)
    return { ok: false as const, error: `参数错误：${parsed.error.issues[0]?.message ?? "入参不合法"}` }
  const q = parsed.data
  const guard = await requireTemuWriteStore(q.store, "temu_ship", "temu_confirm_shipment")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  const store = guard.store
  const mismatch = await checkOrderStore(store, q.deliveryOrderSns)
  if (mismatch) return mismatch
  const factoryDirect = q.factoryDirect === true
  const skipInventory = q.skipInventory === true
  const userCtxId = authorizedTemuMutation("temu_confirm_shipment", q.store) ? null : (await requireUserContext()).user.id

  // 库存硬阻断（工厂直发/关闭库存联动时跳过）：单仓制固定主仓；未初始化库存的企业不联动；
  //  演示店铺沙箱虚拟单不参与库存联动（校验/扣减均跳过，口径同发货单同步页排除演示店）
  const warehouseId: string | null = await getMainWarehouseId(store.enterpriseId)
  let trackedSns: string[] = []
  let packingResultUnknown = false
  if (!factoryDirect && !skipInventory && !store.isDemo && warehouseId) {
    const check = await db.transaction((tx) =>
      assertShipmentStock(tx, store.enterpriseId, store.id, q.deliveryOrderSns, warehouseId!),
    )
    if (!check.ok) {
      const detail = check.shortages
        .map((s) => `${s.productCode}（需 ${s.needed}，库存仅 ${s.available}，缺 ${s.needed - s.available}）`)
        .join("；")
      return {
        ok: false as const,
        error: `库存不足，已阻断发货：${detail}。请先入库/盘点修正，或确认本单为工厂直发时勾选「工厂直发」`,
      }
    }
    trackedSns = check.trackedSns
  }

  try {
    const built = await getTemuCallContext(store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const p = q.payload
    const body: Record<string, unknown> = {
      deliveryOrderSnList: q.deliveryOrderSns,
      deliveryAddressId: q.deliveryAddressId,
      deliverMethod: p.deliverMethod,
    }
    if (q.predictPackageVolume) body.predictPackageVolume = q.predictPackageVolume
    if (p.deliverMethod === 1) {
      body.selfDeliveryInfo = {
        driverName: p.driverName,
        plateNumber: p.plateNumber,
        expressPackageNum: p.expressPackageNum,
      }
    } else if (p.deliverMethod === 2) {
      const info: Record<string, unknown> = {
        expressCompanyId: p.expressCompanyId,
        expressCompanyName: p.expressCompanyName,
        predictTotalPackageWeight: p.predictTotalPackageWeight,
        expressPackageNum: p.expressPackageNum,
      }
      if (p.expectPickUpGoodsTime != null) info.expectPickUpGoodsTime = p.expectPickUpGoodsTime
      if (p.pickupMethod != null) info.pickupMethod = p.pickupMethod
      if (p.predictId != null) info.predictId = p.predictId
      if (p.selfDeliverSitePhone) info.selfDeliverSitePhone = p.selfDeliverSitePhone
      if (p.selfDeliverSiteAddress) info.selfDeliverSiteAddress = p.selfDeliverSiteAddress
      if (p.selfDeliverSiteUserCode) info.selfDeliverSiteUserCode = p.selfDeliverSiteUserCode
      if (p.selfDeliverSiteCompanyCode)
        info.selfDeliverSiteCompanyCode = p.selfDeliverSiteCompanyCode
      body.thirdPartyDeliveryInfo = info
    } else {
      body.thirdPartyExpressDeliveryInfoVO = {
        expressCompanyId: p.expressCompanyId,
        expressCompanyName: p.expressCompanyName,
        expressDeliverySn: p.expressDeliverySn,
        expressPackageNum: p.expressPackageNum,
      }
    }
    // 在站内和开放平台共用的出口认领物理单号。工厂直发和关闭库存联动仍需要防重。
    const attempt = randomUUID()
    if (!store.isDemo && !await claimPackingSubmission(store, q.deliveryOrderSns, attempt)) {
      return { ok: false as const, code: "shipment_already_submitted" as const,
        error: "所选发货单已有提交记录，请先刷新并核对 TEMU 官方状态" }
    }
    const type = "bg.shiporder.packing.send"
    const observed: { state?: TemuMutationEvent["state"] } = {}
    const currentMonitor = built.mutation
    const monitored: TemuCallContext = { ...built, mutation: {
      apiType: type,
      async onEvent(event) {
        // 先保留真实回执，即使队列回执的数据库写入随后失败。
        if (event.state !== "sending") observed.state = event.state
        await currentMonitor?.onEvent(event)
        observed.state = event.state
      },
    } }
    const attempts = temuShipOrders.inventoryReconcileAttempts
    const state = temuShipOrders.inventoryReconcileState
    const submit = async () => {
      if (trackedSns.length) {
        await db.update(temuShipOrders).set({
          inventoryReconcileState: "submitted",
          inventoryReconcileAttempts: sql`array_append(${attempts}, ${attempt}::uuid)`,
        }).where(and(eq(temuShipOrders.storeId, store.id), inArray(temuShipOrders.deliveryOrderSn, trackedSns),
          isNull(state), not(shipmentHasDeduction(store.enterpriseId))))
      }
      return callTemuApi<{ expressBatchSn?: unknown }>(type, body, monitored)
    }
    const r = await submit().catch(async (err: unknown) => {
      const accepted = observed.state === "accepted"
      packingResultUnknown = accepted || observed.state === "sending" || observed.state === "uncertain"
      if (!store.isDemo) {
        await finishPackingSubmission(store.enterpriseId, attempt, accepted ? "accepted" : packingResultUnknown ? "uncertain" : null)
          .catch(() => console.error("[temu-ship] 装箱提交记录写入失败", attempt))
      }
      if (trackedSns.length && !accepted && !packingResultUnknown) {
        await db.update(temuShipOrders).set({
          inventoryReconcileState: sql`case when cardinality(${attempts}) = 1 then null else 'submitted' end`,
          inventoryReconcileAttempts: sql`nullif(array_remove(${attempts}, ${attempt}::uuid), '{}'::uuid[])`,
        }).where(and(eq(temuShipOrders.storeId, store.id), inArray(temuShipOrders.deliveryOrderSn, trackedSns),
          eq(state, "submitted"), sql`${attempt}::uuid = any(${attempts})`))
      }
      throw err
    })
    const expressBatchSn =
      str((r.result as { expressBatchSn?: unknown } | null)?.expressBatchSn, 64) ?? null
    const warnings: string[] = []
    if (!store.isDemo) {
      try {
        await finishPackingSubmission(store.enterpriseId, attempt, "accepted")
      } catch {
        warnings.push("本地提交记录待核实")
      }
      let inventoryError: string | undefined
      try {
        inventoryError = await shipmentShippedHook({
          storeId: store.id, enterpriseId: store.enterpriseId, userId: userCtxId,
          deliveryOrderSns: q.deliveryOrderSns, warehouseId, factoryDirect, skipInventory, trackedSns,
        })
      } catch {
        inventoryError = "本地库存处理未完成"
      }
      if (inventoryError && trackedSns.length) {
        // submitted 仍可通过官方快照恢复。记录原因失败也不能让用户重发官方订单。
        try {
          await db.update(temuShipOrders)
            .set({ inventoryReconcileState: "pending", inventoryReconcileError: inventoryError, inventoryReconcileAttempts: null })
            .where(and(eq(temuShipOrders.storeId, store.id), inArray(temuShipOrders.deliveryOrderSn, trackedSns),
              isNotNull(temuShipOrders.inventoryReconcileState)))
        } catch {
          console.error("[temu-ship] 已发货订单的本地异常信息写入失败", store.id)
        }
        warnings.push(inventoryError + "，请在库存出入的「TEMU发货单同步 → 待对账」核对并补扣")
      } else if (inventoryError) {
        warnings.push(inventoryError)
      }
    }
    let pendingSyncSns = q.deliveryOrderSns
    try {
      const { presentSns } = await upsertFromOfficial(store.id, built, q.deliveryOrderSns)
      const synced = await db.select({ sn: temuShipOrders.deliveryOrderSn }).from(temuShipOrders)
        .where(and(eq(temuShipOrders.storeId, store.id), inArray(temuShipOrders.deliveryOrderSn, presentSns),
          inArray(temuShipOrders.status, [1, 2, 3, 6])))
      pendingSyncSns = q.deliveryOrderSns.filter(sn => !synced.some(r => r.sn === sn))
    } catch (err) {
      const detail = await toWorkbenchError(store.id, err).catch(() => "本地同步暂不可用")
      warnings.push(`本地发货状态回查失败（${detail}），稍后将自动同步`)
    }
    invalidateTemuCache(store.enterpriseId)
    return { ok: true as const, expressBatchSn, pendingSyncSns, warning: warnings.length ? "官方已发货成功。" + warnings.join("。") : undefined }
  } catch (err) {
    const detail = await toWorkbenchError(store.id, err)
    return { ok: false as const, uncertain: packingResultUnknown, error: packingResultUnknown ? `${detail}。发货结果待确认，请先刷新并核对官方发货状态` : detail }
  }
}

/* ─── 发货单跟踪写操作 ─── */

/** 取消发货单（仅装箱前有效，官方 cancel 传单号字符串） */
export async function cancelShipOrderAction(input: unknown) {
  let q: typeof temuShipCancelSchema._output
  try {
    q = temuShipCancelSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    await callTemuApi("bg.shiporder.cancel", { deliveryOrderSn: q.deliveryOrderSn }, built)
    let followUpWarning: string | undefined
    try {
      await upsertFromOfficial(guard.store.id, built, [q.deliveryOrderSn])
      invalidateTemuCache(guard.store.enterpriseId)
    } catch (err) {
      followUpWarning = `官方已取消；本地回查失败（${await toWorkbenchError(guard.store.id, err)}），状态稍后自动同步`
    }
    return { ok: true as const, warning: followUpWarning }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

export interface TemuShipPackageInfo {
  packageSn: string
  skcNum: number | null
  packageDetails: Array<{ productSkuId: number | null; skuNum: number | null }>
}

/** 发货单包裹查询（package.get，调整包裹弹窗回显） */
export async function getShipPackagesAction(input: { store: string; deliveryOrderSn: string }) {
  const guard = await requireTemuStore(input.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const r = await callTemuApi<{ packageInfo?: unknown }>(
      "bg.shiporder.package.get",
      { deliveryOrderSn: input.deliveryOrderSn },
      built,
    )
    const rows: TemuShipPackageInfo[] = asList(
      (r.result as { packageInfo?: unknown } | null)?.packageInfo,
    ).map((p) => ({
      packageSn: str(p.packageSn, 64) ?? "",
      skcNum: num(p.skcNum),
      packageDetails: asList(p.packageDetails).map((d) => ({
        productSkuId: num(d.productSkuId),
        skuNum: num(d.skuNum),
      })),
    }))
    return { ok: true as const, rows: rows.filter((p) => p.packageSn) }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/** 调整发货单包裹（package.edit；同款分箱合计校验） */
export async function editShipPackagesAction(input: unknown) {
  let q: typeof temuShipPackageEditSchema._output
  try {
    q = temuShipPackageEditSchema.parse(input)
  } catch {
    return { ok: false as const, error: "参数错误" }
  }
  const err = refineShipPackageSum(q)
  if (err) return { ok: false as const, error: err }
  const guard = await requireTemuStore(q.store, "temu_ship")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  const orders = [{ sn: q.deliveryOrderSn, deliverOrderDetailInfos: q.deliverOrderDetailInfos, packageInfos: q.packageInfos }]
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const { store: _s, ...body } = q
    void _s
    await submitShipPackages("bg.shiporder.package.edit", body, built, guard.store, orders)
    let followUpWarning: string | undefined
    try {
      await upsertFromOfficial(guard.store.id, built, [q.deliveryOrderSn])
      invalidateTemuCache(guard.store.enterpriseId)
    } catch (err) {
      followUpWarning = `官方已调整包裹；本地回查失败（${await toWorkbenchError(guard.store.id, err)}），状态稍后自动同步`
    }
    return { ok: true as const, warning: followUpWarning }
  } catch (err2) {
    return { ok: false as const, error: await packageSubmissionError(guard.store.id, err2, orders) }
  }
}

/** 修改发货物流（logistics.change by expressBatchSn；payload 同 packing.send 三选一） */
export async function changeShipLogisticsAction(input: unknown) {
  const parsed = temuShipLogisticsChangeSchema.safeParse(input)
  if (!parsed.success)
    return { ok: false as const, error: `参数错误：${parsed.error.issues[0]?.message ?? "入参不合法"}` }
  const q = parsed.data
  const guard = await requireTemuWriteStore(q.store, "temu_ship", "temu_change_shipment_logistics")
  if (!guard.ok) return { ok: false as const, error: guard.error }
  try {
    const built = await getTemuCallContext(guard.store)
    if ("error" in built) return { ok: false as const, error: built.error }
    const p = q.payload
    const body: Record<string, unknown> = {
      expressBatchSn: q.expressBatchSn,
      deliveryAddressId: q.deliveryAddressId,
      deliverMethod: p.deliverMethod,
      ...(q.predictPackageVolume ? { predictPackageVolume: q.predictPackageVolume } : {}),
    }
    if (p.deliverMethod === 1) {
      body.selfDeliveryInfo = {
        driverName: p.driverName,
        plateNumber: p.plateNumber,
        expressPackageNum: p.expressPackageNum,
      }
    } else if (p.deliverMethod === 2) {
      const info: Record<string, unknown> = {
        expressCompanyId: p.expressCompanyId,
        expressCompanyName: p.expressCompanyName,
        predictTotalPackageWeight: p.predictTotalPackageWeight,
        expressPackageNum: p.expressPackageNum,
      }
      if (p.expectPickUpGoodsTime != null) info.expectPickUpGoodsTime = p.expectPickUpGoodsTime
      if (p.pickupMethod != null) info.pickupMethod = p.pickupMethod
      if (p.predictId != null) info.predictId = p.predictId
      if (p.selfDeliverSitePhone) info.selfDeliverSitePhone = p.selfDeliverSitePhone
      if (p.selfDeliverSiteAddress) info.selfDeliverSiteAddress = p.selfDeliverSiteAddress
      if (p.selfDeliverSiteUserCode) info.selfDeliverSiteUserCode = p.selfDeliverSiteUserCode
      if (p.selfDeliverSiteCompanyCode)
        info.selfDeliverSiteCompanyCode = p.selfDeliverSiteCompanyCode
      body.thirdPartyDeliveryInfo = info
    } else {
      body.thirdPartyExpressDeliveryInfoVO = {
        expressCompanyId: p.expressCompanyId,
        expressCompanyName: p.expressCompanyName,
        expressDeliverySn: p.expressDeliverySn,
        expressPackageNum: p.expressPackageNum,
      }
    }
    const response = await callTemuApi<{ expressBatchSn?: unknown }>(
      "bg.shiporder.logistics.change", body, built)
    invalidateTemuCache(guard.store.enterpriseId)
    return { ok: true as const, expressBatchSn: str(response.result?.expressBatchSn, 64) }
  } catch (err) {
    return { ok: false as const, error: await toWorkbenchError(guard.store.id, err) }
  }
}

/* ─── 库存联动参考查询（发货台/备货列表展示用，批次4） ─── */

/** 按货号批量查库存参考（发货台行内/备货列表）：库存合计 + 已创建未装箱(status=0)。
 *  codes = 发货台 skcExtCode / 备货 productSn；企业级聚合（全部店铺视图同样适用）；
 *  归一化货号匹配（B049≡B49）。shipState：发货状态 auto/manual（无档案=null）。
 *  snKey：该入参货号的归一 key——前端按归一口径合并累计扣减预览（同服务端 assertShipmentStock）。 */
export async function getShipInventoryRefAction(input: {
  store?: string
  codes: string[]
  mainWarehouseOnly?: boolean
}) {
  const codes = (input.codes ?? []).filter((c) => typeof c === "string" && c.trim()).slice(0, 200)
  if (codes.length === 0)
    return {
      ok: true as const,
      rows: {} as Record<
        string,
        {
          totalQty: number
          pendingUnpacked: number
          shipState: "auto" | "manual" | null
          /** 归一化货号（B049≡B49 命中同一档案同 key；扣减预览累计键） */
          snKey: string
          /** 档案装箱数（每箱件数；自动创建发货拆包裹默认值，无档案=null） */
          cartonQty: number | null
          /** 库存档案款名（商品信息页货号悬停联动；无档案=null） */
          name: string | null
        }
      >,
    }
  let enterpriseId: string
  try {
    const ctx = await requireTemuContext("temu_purchase", "temu_ship")
    enterpriseId = ctx.user.enterpriseId!
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : "登录状态失效" }
  }

  const mainWarehouse = input.mainWarehouseOnly ? await getMainWarehouseId(enterpriseId) : null
  // 档案（发货状态）与库存合计：按归一化货号匹配（撞码取字典序首条，同 loadProductMapBySnKey）
  const [products, stockRows] = await Promise.all([
    db
      .select({
        id: inventoryProducts.id,
        code: inventoryProducts.productCode,
        name: inventoryProducts.name,
        shipState: inventoryProducts.shipState,
        cartonQty: inventoryProducts.cartonQty,
      })
      .from(inventoryProducts)
      .where(eq(inventoryProducts.enterpriseId, enterpriseId))
      .orderBy(asc(inventoryProducts.productCode)),
    db
      .select({
        productId: inventoryStocks.productId,
        qty: sql<number>`coalesce(sum(${inventoryStocks.qty}), 0)::int`,
      })
      .from(inventoryStocks)
      .where(and(eq(inventoryStocks.enterpriseId, enterpriseId),
        mainWarehouse ? eq(inventoryStocks.warehouseId, mainWarehouse) : undefined))
      .groupBy(inventoryStocks.productId),
  ])
  const productByKey = new Map<
    string,
    {
      id: string
      code: string
      name: string
      shipState: "auto" | "manual"
      cartonQty: number | null
    }
  >()
  for (const p of products) {
    const key = normalizeSn(p.code)
    if (!productByKey.has(key)) productByKey.set(key, p)
  }
  const stockByProduct = new Map(stockRows.map((r) => [r.productId, r.qty]))

  // 已创建未装箱：本地发货单 status=0 按 skcExtCode 汇总 deliverSkcNum（可带店铺过滤），
  // 结果按归一化货号聚合
  const storeIds = input.mainWarehouseOnly ? [] : input.store
    ? (
        await db
          .select({ id: temuStores.id })
          .from(temuStores)
          .where(and(eq(temuStores.id, input.store), eq(temuStores.enterpriseId, enterpriseId)))
      ).map((s) => s.id)
    : (
        await db
          .select({ id: temuStores.id })
          .from(temuStores)
          .where(eq(temuStores.enterpriseId, enterpriseId))
      ).map((s) => s.id)
  const pendingByKey = new Map<string, number>()
  if (storeIds.length) {
    // 查询仅按店铺+待装箱拉行（待装箱单量有限），不带货号精确过滤：变体写法（B049≡B49）
    // 的在库单会被 inArray 漏计，归一匹配在 JS 完成以与聚合口径一致
    const wanted = new Set(codes.map(normalizeSn))
    const pending = await db
      .select({
        code: temuShipOrders.skcExtCode,
        qty: sql<number>`coalesce(sum(${temuShipOrders.deliverSkcNum}), 0)::int`,
      })
      .from(temuShipOrders)
      .where(and(inArray(temuShipOrders.storeId, storeIds), eq(temuShipOrders.status, 0)))
      .groupBy(temuShipOrders.skcExtCode)
    for (const p of pending) {
      if (!p.code) continue
      const key = normalizeSn(p.code)
      if (!wanted.has(key)) continue
      pendingByKey.set(key, (pendingByKey.get(key) ?? 0) + p.qty)
    }
  }

  const rows: Record<
    string,
    {
      totalQty: number
      pendingUnpacked: number
      shipState: "auto" | "manual" | null
      snKey: string
      cartonQty: number | null
      name: string | null
    }
  > = {}
  for (const c of codes) {
    const key = normalizeSn(c)
    const product = productByKey.get(key)
    rows[c] = {
      totalQty: product ? (stockByProduct.get(product.id) ?? 0) : 0,
      pendingUnpacked: pendingByKey.get(key) ?? 0,
      shipState: input.mainWarehouseOnly && !mainWarehouse ? null : product?.shipState ?? null,
      snKey: key,
      cartonQty: product?.cartonQty ?? null,
      name: product?.name ?? null,
    }
  }
  return { ok: true as const, rows }
}

/** 按货号批量查库存档案款名（商品信息页货号悬停联动专用轻量查询）。
 *  getShipInventoryRefAction 是发货台重型口径（连带全量库存聚合 + 全店铺待装箱
 *  发货单共 4 段查询），悬停只需 name——此处仅查 product_code/name 两列，
 *  归一化匹配（B049≡B49）在 JS 完成，撞码取字典序首条（同上 productByKey 口径）。 */
export async function getSnNamesAction(input: { codes: string[] }) {
  const codes = (input.codes ?? [])
    .filter((c) => typeof c === "string" && c.trim())
    .slice(0, 200)
  if (codes.length === 0) {
    return { ok: true as const, names: {} as Record<string, string | null> }
  }
  let enterpriseId: string
  try {
    const ctx = await requireTemuContext("temu_products")
    enterpriseId = ctx.user.enterpriseId!
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : "登录状态失效" }
  }

  const products = await db
    .select({ code: inventoryProducts.productCode, name: inventoryProducts.name })
    .from(inventoryProducts)
    .where(eq(inventoryProducts.enterpriseId, enterpriseId))
    .orderBy(asc(inventoryProducts.productCode))
  const nameByKey = new Map<string, string>()
  for (const p of products) {
    const key = normalizeSn(p.code)
    if (!nameByKey.has(key)) nameByKey.set(key, p.name)
  }
  const names: Record<string, string | null> = {}
  for (const c of codes) names[c] = nameByKey.get(normalizeSn(c)) ?? null
  return { ok: true as const, names }
}

/** 待装箱/待仓库收货发货单「需要打印条码」标记（发货单列表行内徽标）：
 *  发货单行 skcExtCode 对应库存档案且未预贴条码（barcode_pre_pasted=false）→ 该单标记。
 *  未建档货号不标记（无法判断，沿用发货台「打印条码」按钮人工判断）。 */
export async function getShipOrdersNeedingBarcodeAction(input: {
  sns: string[]
  stores?: string[]
  batch?: { storeId: string; deliveryOrderSn: string }[]
}) {
  const sns = (input?.sns ?? [])
    .filter((s) => typeof s === "string" && s.trim())
    .slice(0, 100)
  if (sns.length === 0) return { ok: true as const, sns: [] as string[] }
  let enterpriseId: string
  try {
    const ctx = await requireTemuContext("temu_ship")
    enterpriseId = ctx.user.enterpriseId!
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : "登录状态失效" }
  }

  if (input.stores && !temuShipListQuerySchema.shape.stores.safeParse(input.stores).success) {
    return { ok: false as const, error: "店铺参数错误" }
  }
  const storeIds = (
    await db
      .select({ id: temuStores.id })
      .from(temuStores)
      .where(and(eq(temuStores.enterpriseId, enterpriseId),
        input.stores ? and(inArray(temuStores.id, input.stores), eq(temuStores.enabled, true)) : undefined))
  ).map((s) => s.id)
  if (storeIds.length === 0) return { ok: true as const, sns: [] as string[] }

  const scoped = input.batch ? new Map<string, string[]>() : undefined
  if (scoped) {
    const batch = temuShipListQuerySchema.shape.batch.unwrap().max(100).safeParse(input.batch)
    if (!batch.success) return { ok: false as const, error: "请核对本页单据范围" }
    for (const { storeId, deliveryOrderSn } of batch.data) {
      if (!storeIds.includes(storeId)) return { ok: false as const, error: "本批单据不在所选店铺内" }
      const orders = scoped.get(storeId) ?? []
      orders.push(deliveryOrderSn)
      scoped.set(storeId, orders)
    }
  }

  // 归一化货号匹配（B049≡B49）：发货单行 skcExtCode 与档案 product_code 各自归一后比对
  const [orderRows, productRows] = await Promise.all([
    db
      .selectDistinct({ sn: temuShipOrders.deliveryOrderSn, extCode: temuShipOrders.skcExtCode })
      .from(temuShipOrders)
      .where(
        and(
          shipListScope(storeIds, scoped),
          inArray(temuShipOrders.deliveryOrderSn, sns),
          // status=0 待装箱 + status=1 待仓库收货（收货后打印已无意义不再标记）
          inArray(temuShipOrders.status, [0, 1]),
        ),
      ),
    db
      .select({ code: inventoryProducts.productCode })
      .from(inventoryProducts)
      .where(
        and(
          eq(inventoryProducts.enterpriseId, enterpriseId),
          sql`coalesce(${inventoryProducts.barcodePrePasted}, false) = false`,
        ),
      ),
  ])
  const needKeys = new Set(productRows.map((p) => normalizeSn(p.code)))
  const result = new Set<string>()
  for (const r of orderRows) {
    if (r.extCode && needKeys.has(normalizeSn(r.extCode))) result.add(r.sn)
  }
  return { ok: true as const, sns: [...result] }
}

/** 标记发货单「已打印」（操作列行级绿勾）：前端**成功打开官方打印页**后调用——
 *  仅请求 dataKey 不开页的路径（待装箱两步确认 requestShipBoxMark）不算。
 *  kind=boxMark 打包标签 / barcode 商品条码；只写本站展示态，不调官方接口。 */
export async function markShipPrintedAction(input: {
  store: string
  sns: string[]
  kind: "boxMark" | "barcode"
}) {
  const sns = (input?.sns ?? [])
    .filter((s) => typeof s === "string" && s.trim())
    .slice(0, 100)
  if (input?.kind !== "boxMark" && input?.kind !== "barcode") {
    return { ok: false as const, error: "参数错误" }
  }
  if (sns.length === 0) return { ok: true as const }
  const guard = await requireTemuStore(input.store, "temu_ship")
  if (!guard.ok) return guard
  await db
    .update(temuShipOrders)
    .set(input.kind === "boxMark" ? { boxMarkPrintedAt: new Date() } : { barcodePrintedAt: new Date() })
    .where(
      and(
        eq(temuShipOrders.storeId, guard.store.id),
        inArray(temuShipOrders.deliveryOrderSn, sns),
      ),
    )
  return { ok: true as const }
}

/* ─── 物流公司偏好配置（自动预约发货；企业级，迁移 0093） ─── */


export type TemuLogisticsPrefItem = { expressCompanyId: number; expressCompanyName: string }

/** 校验并规范化偏好数组（≤50 项、id 整数、名称 1-120、按 id 去重保序） */
function parsePrefList(raw: unknown, label: string): TemuLogisticsPrefItem[] {
  if (!Array.isArray(raw)) throw new Error(`${label}须为数组`)
  const out: TemuLogisticsPrefItem[] = []
  const seen = new Set<number>()
  for (const it of raw.slice(0, 50)) {
    const id = Number((it as { expressCompanyId?: unknown })?.expressCompanyId)
    const name = (it as { expressCompanyName?: unknown })?.expressCompanyName
    if (!Number.isInteger(id) || typeof name !== "string" || !name.trim() || name.length > 120) {
      throw new Error(`${label}项须含物流公司 id 与名称`)
    }
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ expressCompanyId: id, expressCompanyName: name.trim() })
  }
  return out
}

/** 读物流公司偏好（优先顺序+黑名单；无行回落空数组） */
export async function getLogisticsConfigAction() {
  let enterpriseId: string
  try {
    const ctx = await requireTemuContext("temu_ship")
    enterpriseId = ctx.user.enterpriseId!
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : "登录状态失效" }
  }
  const [row] = await db
    .select({ priority: temuLogisticsConfig.priority, blacklist: temuLogisticsConfig.blacklist })
    .from(temuLogisticsConfig)
    .where(eq(temuLogisticsConfig.enterpriseId, enterpriseId))
    .limit(1)
  return {
    ok: true as const,
    priority: (row?.priority ?? []) as TemuLogisticsPrefItem[],
    blacklist: (row?.blacklist ?? []) as TemuLogisticsPrefItem[],
  }
}

/** 保存物流公司偏好（upsert 每企业一行；两数组可只传其一=保持现值，
 *  同时出现在黑名单的优先项自动从优先顺序剔除） */
export async function updateLogisticsConfigAction(input: {
  priority?: unknown
  blacklist?: unknown
}) {
  let enterpriseId: string
  let userId: string
  try {
    const ctx = await requireTemuContext("temu_ship")
    enterpriseId = ctx.user.enterpriseId!
    userId = ctx.user.id
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : "登录状态失效" }
  }
  try {
    const [current] = await db
      .select({ priority: temuLogisticsConfig.priority, blacklist: temuLogisticsConfig.blacklist })
      .from(temuLogisticsConfig)
      .where(eq(temuLogisticsConfig.enterpriseId, enterpriseId))
      .limit(1)
    const priority =
      input.priority === undefined
        ? ((current?.priority ?? []) as TemuLogisticsPrefItem[])
        : parsePrefList(input.priority, "优先顺序")
    const blacklist =
      input.blacklist === undefined
        ? ((current?.blacklist ?? []) as TemuLogisticsPrefItem[])
        : parsePrefList(input.blacklist, "黑名单")
    const blackIds = new Set(blacklist.map((b) => b.expressCompanyId))
    const finalPriority = priority.filter((p) => !blackIds.has(p.expressCompanyId))
    await db
      .insert(temuLogisticsConfig)
      .values({ enterpriseId, priority: finalPriority, blacklist, updatedBy: userId, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: temuLogisticsConfig.enterpriseId,
        set: { priority: finalPriority, blacklist, updatedBy: userId, updatedAt: new Date() },
      })
    return { ok: true as const, priority: finalPriority, blacklist }
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : "保存失败" }
  }
}

/* ─── TEMU 发货单同步（库存出入 tab；官方后台发的单不走本系统 packing.send，
       无 ship_deduct 流水——此入口供人工核对后一键补扣，2026-11-09） ─── */

export interface TemuSyncShipOrderRow {
  deliveryOrderSn: string
  storeId: string
  /** 归属店铺名（跨店同单号去重后留存的店） */
  storeName: string | null
  subPurchaseOrderSn: string | null
  productSkcId: number | null
  skcExtCode: string | null
  /** 商品名（确认弹窗汇总展示用） */
  productName: string | null
  /** 主图（发货单快照 kwcdn 优先，temu_product 转存/主图兜底） */
  mainImageUrl: string | null
  mainImageCosUrl: string | null
  /** 发货数量（SKC 件） */
  deliverSkcNum: number | null
  /** 收货仓库 */
  subWarehouseName: string | null
  /** 发货仓库（卖家发货地址 id；官方后台直发存量单可能为空） */
  deliveryAddressId: number | null
  /** 发货仓库标签（mall.address 按店映射；查不到降级「地址 {id}」） */
  deliveryAddressLabel: string | null
  /** 物流公司 / 运单号 */
  expressCompany: string | null
  expressDeliverySn: string | null
  /** 货号当前库存合计（归一化匹配档案；未建档 0） */
  totalQty: number
  status: number
  statusLabel: string
  deliverTime: string | null
  receiveTime: string | null
  /** 工厂直发单不参与库存扣减（货从工厂直发 TEMU），列表恒排除 */
  factoryDirect: boolean
  /** 已有 ship_deduct 流水（幂等键 refId=单号） */
  synced: boolean
  reconciliationReason: string | null
}

function shipmentHasDeduction(enterpriseId: string) {
  return sql`exists (select 1 from inventory_movement m where m.enterprise_id = ${enterpriseId}
    and m.type = 'ship_deduct' and m.ref_type = 'ship_order' and m.ref_id = ${temuShipOrders.deliveryOrderSn})`
}

/**
 * TEMU 发货单同步列表（库存出入 tab 子视图）：本企业各店本地发货单快照，
 * 已发货（deliverTime 非空）、非工厂直发，按发货日期（北京日界，fromDay/toDay
 * 为 yyyy-MM-dd 含两端）筛选，标注是否已扣减并附带货号当前库存合计（扣减后
 * 预览=totalQty−数量）。行附店铺名与发货仓库标签（mall.address 按店 30s 缓存，
 * 查不到降级「地址 {id}」）；返回 warehouses=当前筛选结果中出现过的发货地址选项。
 * fresh=true（进入子视图/点刷新）时各店实时拉取官方最新单（freshPullStore，
 * 与发货页列表共用：最新一页落库 + 基准单号核对收敛官方已移除单），失败降级本地数据。
 */
export async function getTemuSyncShipOrdersAction(input: {
  fromDay?: string
  toDay?: string
  /** 发货出库筛选：pending=待出库（待仓库收货 [1]，默认）/ done=已出库已收货（[2,3,6]）/
   *  all=全部已发货（[1,2,3,6]，排除 0 未发货/4 退货/5 取消——无扣减意义） */
  statusGroup?: "pending" | "done" | "all" | "reconcile"
  onlyUnsynced?: boolean
  /** 发货仓库筛选（卖家发货地址 id；空=全部仓库） */
  warehouseId?: number
  /** 实时拉取官方最新单（进入子视图/手动刷新；筛选变化不带） */
  fresh?: boolean
}): Promise<
  | {
      ok: true
      rows: TemuSyncShipOrderRow[]
      total: number
      /** 发货仓库下拉选项（当前筛选结果中出现过的地址，label zh-CN 排序） */
      warehouses: Array<{ id: number; label: string }>
      /** fresh 实时拉取统计（两次官方调用返回行数合计 / 收敛为已取消的单数） */
      freshStats?: { fetched: number; missing: number }
      /** fresh 部分店铺失败/跳过提示（全店成功无此字段） */
      freshWarning?: string
    }
  | { ok: false; error: string }
> {
  const g = await requireInventory()
  if (!g.ok) return { ok: false, error: g.error }
  const denied = temuAccessError(g.ctx, "temu_ship")
  if (denied) return { ok: false, error: denied }
  const { enterpriseId } = g

  // 整行取回（StoreRow）：storeName 直接 select、发货仓库标签加载需要店铺上下文。
  // 排除演示店铺（沙箱数据不进库存决策口径）
  const storeRows = await db
    .select()
    .from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false)))
  if (storeRows.length === 0) return { ok: true, rows: [], total: 0, warehouses: [] }
  const ids = storeRows.map((s) => s.id)

  const statusList =
    input.statusGroup === "done"
      ? [2, 3, 6]
      : input.statusGroup === "all"
        ? [1, 2, 3, 6]
        : [1] // 默认待出库（待仓库收货）：已发出、仓库未确认——正是库存该扣未扣的窗口
  const reconcile = input.statusGroup === "reconcile"
  const conds = [
    inArray(temuShipOrders.storeId, ids),
    shipmentAllowsStockDeduction(enterpriseId),
  ]
  if (reconcile) {
    conds.push(isNotNull(temuShipOrders.inventoryReconcileState), shipmentConfirmed(), not(shipmentHasDeduction(enterpriseId)))
  } else {
    conds.push(inArray(temuShipOrders.status, statusList), isNotNull(temuShipOrders.deliverTime))
  }
  if (!reconcile && input.fromDay && /^\d{4}-\d{2}-\d{2}$/.test(input.fromDay)) {
    conds.push(gte(temuShipOrders.deliverTime, new Date(`${input.fromDay}T00:00:00+08:00`)))
  }
  if (!reconcile && input.toDay && /^\d{4}-\d{2}-\d{2}$/.test(input.toDay)) {
    const end = new Date(new Date(`${input.toDay}T00:00:00+08:00`).getTime() + 86400_000)
    conds.push(lt(temuShipOrders.deliverTime, end))
  }
  // 跨店去重（同 loadTemuShipStats 口径）：官方 shiporderv2 同主体跨店可见，同一物理
  // 发货单会在多店各落一行（本地唯一键=店+单号）——保留 captured_at 最新一行
  // （最新鲜快照；同刻平手取 store_id 最小），子查询限定本次店铺集合防跨企业单号碰撞；
  // 单店唯一键天然无重复，不加
  if (ids.length > 1) {
    const mirror = alias(temuShipOrders, "x")
    conds.push(
      sql`not exists (
        select 1 from temu_ship_order x
        where x.delivery_order_sn = ${temuShipOrders.deliveryOrderSn}
          and ${inArray(sql`x.store_id`, ids)}
          ${reconcile ? sql`and x.inventory_reconcile_state is not null and x.factory_direct is not true
            and ${shipmentConfirmed(mirror)}` : sql``}
          and (
            x.captured_at > ${temuShipOrders.capturedAt}
            or (x.captured_at = ${temuShipOrders.capturedAt} and x.store_id < ${temuShipOrders.storeId})
          )
      )`,
    )
  }

  const fetchRows = () =>
    db
      .select({
        order: temuShipOrders,
        storeName: temuStores.name,
        productName: temuProducts.productName,
        mainImageCosUrl: temuProducts.mainImageCosUrl,
        mainImageUrl: temuProducts.mainImageUrl,
      })
      .from(temuShipOrders)
      .leftJoin(temuStores, eq(temuStores.id, temuShipOrders.storeId))
      .leftJoin(
        temuProducts,
        and(
          eq(temuProducts.storeId, temuShipOrders.storeId),
          sql`cast(${temuShipOrders.productSkcId} as varchar) = ${temuProducts.productSkcId}`,
        ),
      )
      .where(and(...conds))
      .orderBy(desc(temuShipOrders.deliverTime))
      .limit(500)

  // fresh 实时拉取（口径同发货页列表）：各店并行 ①裸查最新一页落库 ②基准单号核对
  // 收敛官方已移除单。同一应用下的店铺由客户端统一排队。
  // 未录入 token 的店静默跳过（本就无官方数据可拉）；其余失败进 freshWarning 降级本地。
  let freshStats: { fetched: number; missing: number } | undefined
  let freshWarning: string | undefined
  if (input.fresh) {
    const baseline = await fetchRows()
    // 按店分组基准单号（跨店去重后归属行；deliverTime 最新 ≤50——官方单次回查上限）
    const snsByStore = new Map<string, string[]>()
    const rowMetaBySn = new Map<string, { status: number; born: Date }>()
    for (const r of baseline) {
      const list = snsByStore.get(r.order.storeId) ?? []
      if (list.length < 50) list.push(r.order.deliveryOrderSn)
      snsByStore.set(r.order.storeId, list)
      rowMetaBySn.set(r.order.deliveryOrderSn, {
        status: r.order.status,
        born: r.order.deliveryOrderCreateTime ?? r.order.capturedAt,
      })
    }
    const pullable = storeRows.filter((s) => !!s.accessTokenEncrypted)
    const problems: string[] = []
    let fetched = 0
    let missing = 0
    await Promise.all(
      pullable.map(async (store) => {
        try {
          const built = await getTemuCallContext(store)
          if ("error" in built) {
            problems.push(`${store.name}（${built.error}）`)
            return
          }
          const r = await freshPullStore(store.id, built, snsByStore.get(store.id) ?? [], rowMetaBySn)
          fetched += r.fetched
          missing += r.missing
        } catch (err) {
          problems.push(`${store.name}（${await toWorkbenchError(store.id, err)}）`)
        }
      }),
    )
    freshStats = { fetched, missing }
    if (problems.length > 0) {
      freshWarning =
        problems.length === pullable.length
          ? `实时拉取失败/跳过：${problems.join("、")}，已返回本地数据`
          : `实时拉取部分失败：${problems.join("、")}（其余店铺已实时核对）`
    }
  }

  const rows = await fetchRows()

  // 货号当前库存合计（同 getShipInventoryRefAction 口径：归一化匹配档案 + 全仓 sum）
  const [productMap, stockRows] = await Promise.all([
    loadProductMapBySnKey(enterpriseId),
    db
      .select({
        productId: inventoryStocks.productId,
        qty: sql<number>`coalesce(sum(${inventoryStocks.qty}), 0)::int`,
      })
      .from(inventoryStocks)
      .where(eq(inventoryStocks.enterpriseId, enterpriseId))
      .groupBy(inventoryStocks.productId),
  ])
  const stockByProduct = new Map(stockRows.map((r) => [r.productId, r.qty]))
  const totalQtyOf = (extCode: string | null): number => {
    if (!extCode) return 0
    const product = productMap.get(normalizeSn(extCode))
    return product ? (stockByProduct.get(product.id) ?? 0) : 0
  }

  const deducted = await getDeductedShipmentSns(enterpriseId, rows.map((r) => r.order.deliveryOrderSn))
  // 发货仓库标签：按结果中出现的店铺拉 mall.address 映射（30s 缓存、失败空表降级），
  // 再跨店合并全局映射——同主体地址 id 全局唯一，一店标签缺失时另一店可补
  const storeById = new Map(storeRows.map((s) => [s.id, s]))
  const labelMaps = new Map(
    await Promise.all(
      [...new Set(rows.map((r) => r.order.storeId))].map(async (sid) => {
        const store = storeById.get(sid)
        return [
          sid,
          store ? await loadMallAddressLabels(store) : new Map<number, string>(),
        ] as const
      }),
    ),
  )
  const mergedLabels = new Map<number, string>()
  for (const m of labelMaps.values()) {
    for (const [id, label] of m) if (!mergedLabels.has(id)) mergedLabels.set(id, label)
  }
  let mapped: TemuSyncShipOrderRow[] = rows.map((r) => ({
    deliveryOrderSn: r.order.deliveryOrderSn,
    storeId: r.order.storeId,
    storeName: r.storeName,
    subPurchaseOrderSn: r.order.subPurchaseOrderSn,
    productSkcId: r.order.productSkcId ?? null,
    skcExtCode: r.order.skcExtCode,
    productName: r.productName,
    mainImageUrl: r.order.productSkcPicture ?? r.mainImageUrl ?? null,
    mainImageCosUrl: r.mainImageCosUrl ?? null,
    deliverSkcNum: r.order.deliverSkcNum,
    subWarehouseName: r.order.subWarehouseName ?? null,
    deliveryAddressId: r.order.deliveryAddressId ?? null,
    deliveryAddressLabel:
      r.order.deliveryAddressId != null
        ? (labelMaps.get(r.order.storeId)?.get(r.order.deliveryAddressId) ??
          mergedLabels.get(r.order.deliveryAddressId) ??
          `地址 ${r.order.deliveryAddressId}`)
        : null,
    expressCompany: r.order.expressCompany ?? null,
    expressDeliverySn: r.order.expressDeliverySn ?? null,
    totalQty: totalQtyOf(r.order.skcExtCode),
    status: r.order.status,
    statusLabel: SHIP_ORDER_STATUS[r.order.status] ?? `状态 ${r.order.status}`,
    deliverTime: r.order.deliverTime?.toISOString() ?? null,
    receiveTime: r.order.receiveTime?.toISOString() ?? null,
    factoryDirect: r.order.factoryDirect ?? false,
    synced: deducted.has(r.order.deliveryOrderSn),
    reconciliationReason: r.order.inventoryReconcileState && !deducted.has(r.order.deliveryOrderSn)
      ? r.order.inventoryReconcileError ?? "官方已发货，库存待扣减" : null,
  }))
  if (input.onlyUnsynced) mapped = mapped.filter((r) => !r.synced)
  // 发货仓库筛选选项：当前筛选结果（日期/状态/仅未同步）中出现过的地址，先于仓库
  // 过滤计算——选项不随已选仓库收缩；标签优先取跨店合并映射，全 miss 降级「地址 {id}」
  const addrIds = new Set<number>()
  for (const r of mapped) {
    if (r.deliveryAddressId != null) addrIds.add(r.deliveryAddressId)
  }
  const warehouses = [...addrIds]
    .map((id) => ({ id, label: mergedLabels.get(id) ?? `地址 ${id}` }))
    .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"))
  if (input.warehouseId != null) {
    mapped = mapped.filter((r) => r.deliveryAddressId === input.warehouseId)
  }
  const total = mapped.length
  return {
    ok: true,
    rows: mapped,
    total,
    warehouses,
    ...(freshStats ? { freshStats } : {}),
    ...(freshWarning ? { freshWarning } : {}),
  }
}

/** 同步扣减（人工核对后触发）：全店待扣单货号需求按归一化码合并成总量预检缺口
 *  （跨店同货号合计缺口也拦截；全过才扣，避免部分成功）→
 *  deductShipmentInventory（幂等 per 单号：事务内查重+单号咨询锁串行化，
 *  流水 reason=后台发货人工核对） */
export async function syncTemuShipDeductAction(input: {
  orders: Array<{ storeId: string; sn: string }>
}): Promise<
  | { ok: true; deducted: number }
  | { ok: false; error: string; shortages?: Array<{ productCode: string; needed: number; available: number }> }
> {
  const g = await requireInventory()
  if (!g.ok) return { ok: false, error: g.error }
  const denied = temuAccessError(g.ctx, "temu_ship")
  if (denied) return { ok: false, error: denied }
  const { enterpriseId, ctx } = g

  const orders = (input.orders ?? []).filter((o) => o?.storeId && o?.sn).slice(0, 100)
  if (orders.length === 0) return { ok: false, error: "未选择要同步的发货单" }

  // 店铺归属校验（防跨企业越权）
  const ownStores = await db
    .select({ id: temuStores.id })
    .from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false)))
  const ownIds = new Set(ownStores.map((s) => s.id))
  // 按单号去重：同一物理发货单可能被多店同步各落一行（前端列表已跨店去重，此处
  // 防御性兜底）——重复计入会把同单数量算两份，预检误报库存不足
  const seenSn = new Set<string>()
  const byStore = new Map<string, string[]>()
  for (const o of orders) {
    if (!ownIds.has(o.storeId)) return { ok: false, error: "存在无权操作的店铺发货单" }
    if (seenSn.has(o.sn)) continue
    seenSn.add(o.sn)
    const list = byStore.get(o.storeId) ?? []
    list.push(o.sn)
    byStore.set(o.storeId, list)
  }

  const warehouseId = await getMainWarehouseId(enterpriseId)
  if (!warehouseId) return { ok: false, error: "库存未初始化（无主仓），无法扣减" }

  // 已扣单剔除（幂等；预检与扣减都只对未扣单）
  const deducted = await getDeductedShipmentSns(enterpriseId, [...seenSn])

  // 全店合计预检：各店待扣单的货号需求按归一化码合并成总量后与主仓统一比较
  // （库存档案与库存行是企业级，两店发同一货号映射同一 stock 行——逐店独立预检
  //  各自通过与同一库存比较会漏掉跨店合计缺口，扣减阶段才失败产生部分扣减）；
  //  任一货号不足即整体不动，返回缺口明细
  const toDeduct: Array<{ storeId: string; sns: string[]; trackedSns: string[] }> = []
  for (const [storeId, sns0] of byStore) {
    const sns = [...new Set(sns0)].filter((sn) => !deducted.has(sn))
    if (sns.length === 0) continue
    const eligible = await db.select({
      sn: temuShipOrders.deliveryOrderSn,
      reconcileState: temuShipOrders.inventoryReconcileState,
    }).from(temuShipOrders)
      .where(and(eq(temuShipOrders.storeId, storeId), inArray(temuShipOrders.deliveryOrderSn, sns),
        shipmentAllowsStockDeduction(enterpriseId),
        or(shipmentConfirmed(), shipmentHasDeduction(enterpriseId))))
    if (eligible.length !== sns.length) {
      return { ok: false, error: "仅可补扣本店已确认发货的非工厂直发单，请刷新后核对" }
    }
    toDeduct.push({ storeId, sns, trackedSns: eligible.filter((r) => r.reconcileState).map((r) => r.sn) })
  }
  const allShortages: Array<{ productCode: string; needed: number; available: number }> = []
  if (toDeduct.length > 0) {
    const check = await db.transaction((tx) =>
      assertShipmentStockAggregated(tx, enterpriseId, toDeduct, warehouseId),
    )
    if (!check.ok) allShortages.push(...check.shortages)
  }
  if (allShortages.length > 0) {
    const detail = allShortages
      .slice(0, 5)
      .map((s) => `${s.productCode}（需 ${s.needed}，库存 ${s.available}）`)
      .join("、")
    return {
      ok: false,
      error: `库存不足，未执行扣减：${detail}${allShortages.length > 5 ? ` 等 ${allShortages.length} 项` : ""}。可先补录入库或改为手动出库调整。`,
      shortages: allShortages,
    }
  }
  if (toDeduct.length === 0) return { ok: true, deducted: 0 }

  let deductedCount = 0
  const errors: string[] = []
  for (const { storeId, sns, trackedSns } of toDeduct) {
    const r = await deductShipmentInventory(
      enterpriseId,
      storeId,
      sns,
      warehouseId,
      ctx.user.id,
      "TEMU 后台发货人工核对扣减",
      trackedSns,
    )
    if (r.error) errors.push(r.error)
    deductedCount += r.deducted
  }
  if (errors.length > 0) {
    const detail = errors.join("；")
    return { ok: false, error: deductedCount ? `已扣 ${deductedCount} 张，其他单据需核对：${detail}` : detail }
  }
  return { ok: true, deducted: deductedCount }
}
