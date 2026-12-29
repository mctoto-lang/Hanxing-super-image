import { and, asc, desc, eq, gte, inArray, notExists, or, sql, type SQLWrapper } from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import { createHash } from "node:crypto"
import { db } from "@/db/client"
import {
  inventoryMovementTypeEnum,
  inventoryMovements,
  inventorySettings,
  inventoryStocks,
  temuSalesOverviews,
  temuSkuMaps,
  temuProducts,
  temuStores,
} from "@/db/schema"
import { requireEnterpriseContext, type UserContext } from "@/lib/auth/session"
import { MODULE_LABELS } from "@/lib/modules"
import { temuDayStr } from "@/server/services/temu-time"

/**
 * 库存变动统一入口（事务核心，非 action；库存域与 TEMU 联动共用）
 *
 * 所有库存变动必须走 applyMovements：同事务内「行锁读当前量 → 更新库存明细 →
 * 写变动流水（含前/后值）」。流水不可删改，错账用反向流水冲正。
 * 并发安全：SELECT ... FOR UPDATE 行锁，两笔并发扣减不会双花。
 */

/** 库存域守卫结果：企业上下文 + inventory 模块权限（可看即可用口径） */
export type InventoryGuard =
  | { ok: true; ctx: UserContext; enterpriseId: string }
  | { ok: false; error: string }

/** 库存域守卫：企业上下文 + inventory 模块权限（各 action 文件共用） */
export async function requireInventory(): Promise<InventoryGuard> {
  let ctx: UserContext
  try {
    ctx = await requireEnterpriseContext()
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "登录状态失效" }
  }
  if (!ctx.canAccess("inventory")) {
    return {
      ok: false,
      error: `当前账号没有「${MODULE_LABELS.inventory}」页面权限，无法执行该操作`,
    }
  }
  const enterpriseId = ctx.user.enterpriseId
  if (!enterpriseId) return { ok: false, error: "当前用户无企业归属" }
  return { ok: true, ctx, enterpriseId }
}

export type InventoryTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/* ─── 销速口径（六态状态/补货建议共用）─── */

/** 补货阈值兜底值（inventory_settings 无行时使用；总览页可配置） */
export const DEFAULT_RESTOCK_THRESHOLD_DAYS = 14

/** 滞销判定兜底值：近 30 天销量 ≤ 0 件（与旧口径「有数据且加权日销 0」等价） */
export const DEFAULT_STAGNANT_DAYS = 30
export const DEFAULT_STAGNANT_MAX_QTY = 0

/** 状态判定配置（inventory_settings 按企业读；无行回落默认值。总览/预警/分析/补货共用） */
export type InventoryStatusConfig = {
  /** 补货阈值（天） */
  thresholdDays: number
  /** 滞销判定天数 N（近 N 天窗口） */
  stagnantDays: number
  /** 滞销判定销量上限（件）：窗口合计 ≤ 此值判滞销 */
  stagnantMaxQty: number
}

/** 状态判定三件套（一次查询带回补货阈值 + 滞销判定天数/上限；无行回落默认值） */
export async function getInventoryStatusConfig(enterpriseId: string, reader: Pick<InventoryTx, "select"> = db): Promise<InventoryStatusConfig> {
  const [row] = await reader
    .select({
      days: inventorySettings.restockThresholdDays,
      stagnantDays: inventorySettings.stagnantDays,
      stagnantMaxQty: inventorySettings.stagnantMaxQty,
    })
    .from(inventorySettings)
    .where(eq(inventorySettings.enterpriseId, enterpriseId))
    .limit(1)
  return {
    thresholdDays: row?.days ?? DEFAULT_RESTOCK_THRESHOLD_DAYS,
    stagnantDays: row?.stagnantDays ?? DEFAULT_STAGNANT_DAYS,
    stagnantMaxQty: row?.stagnantMaxQty ?? DEFAULT_STAGNANT_MAX_QTY,
  }
}

/**
 * 货号归一化 key：把首个数字串的前导零去掉（B049≡B49≡B007，早期货号补零差异），
 * 保留字母前缀与其余部分（B9001 与 D9001 是不同货号，不能并）。
 * 用于 TEMU productSn/skcExtCode ↔ 档案 productCode 匹配
 * （销速聚合/装箱扣减/参考查询），展示一律用原串。
 * 口径与 temu.ts 款名搜索的 SQL regexp 镜像逐字对齐（trim 前置、保留原数字位数）。
 */
export function normalizeSn(sn: string): string {
  // 首个数字串去前导零用纯正则（至少保留一位数字）：String(Number(m)) 对
  // ≥16 位有效数字串会产生精度碰撞/科学计数法，与 SQL 镜像（保留原数字）不一致
  return sn.trim().replace(/[0-9]+/, (m) => m.replace(/^0+(?=\d)/, ""))
}

/** 与 normalizeSn 的 trim 和首个数字串去零规则保持一致。 */
export function normalizedProductSn(column: SQLWrapper) {
  const trimChars = " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
  return sql<string>`regexp_replace(btrim(${column}, ${trimChars}), '^([^0-9]*)0+([0-9])', '\\1\\2')`
}

export type DailySalesLoad = {
  /** 近 7 天销量合计（按归一化货号，跨店合并） */
  sum7Map: Map<string, number>
  /** 近 30 天销量合计（按归一化货号） */
  sum30Map: Map<string, number>
  /** 近 7/30 天内有数据的天集合（求均用，多店不虚增） */
  days7Set: Set<string>
  days30Set: Set<string>
  /** 近 stagnantDays 天销量合计（滞销判定窗，天数企业级可配；含今日） */
  sumStagnantMap: Map<string, number>
}

/** 北京日界日期串回退 n 天（YYYY-MM-DD 字符串日期直接构造） */
function bjDayMinus(dayStr: string, days: number): string {
  const d = new Date(`${dayStr}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

/**
 * 销速底座（数据源 = temu_sales_overview，productSn 按归一化 key 聚合）：
 * 近 7 天与近 30 天两窗合计 + 全局有数据天集 + 滞销判定窗（stagnantDays 天，
 * 企业级可配）。企业无店铺时返回空集合（=无销速）。
 * 窗口端点按北京日界精确构造（N 天窗含今日：bjToday−(N−1)），
 * 与 capturedDay（北京时间数据日）同口径，不随数据库会话时区漂移。
 */
export async function loadDailySalesBySn(
  enterpriseId: string,
  stagnantDays: number = DEFAULT_STAGNANT_DAYS,
  reader: Pick<InventoryTx, "select" | "selectDistinct"> = db,
  codes?: string[],
): Promise<DailySalesLoad> {
  const since7 = bjDayMinus(temuDayStr(), 6)
  const since30 = bjDayMinus(temuDayStr(), 29)
  const sinceStagnant = bjDayMinus(temuDayStr(), Math.max(1, stagnantDays) - 1)
  // 查询窗取三者最早，一次查询内存聚三窗（不随窗口配置增加查询次数）
  const since = sinceStagnant < since30 ? sinceStagnant : since30
  const storeRows = await reader
    .select({ id: temuStores.id })
    .from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false)))
  if (storeRows.length === 0) {
    return {
      sum7Map: new Map(),
      sum30Map: new Map(),
      days7Set: new Set(),
      days30Set: new Set(),
      sumStagnantMap: new Map(),
    }
  }
  // 分母仍按企业全部有效采集日计算，不能随单品筛选变化。
  const globalDays = codes ? await reader.selectDistinct({ day: temuSalesOverviews.capturedDay })
    .from(temuSalesOverviews).where(and(
      inArray(temuSalesOverviews.storeId, storeRows.map(s => s.id)),
      gte(temuSalesOverviews.capturedDay, since30), sql`${temuSalesOverviews.productSn} is not null`,
    )) : []
  const sn = normalizedProductSn(temuSalesOverviews.productSn)
  const rows = await reader
    .select({
      productSn: temuSalesOverviews.productSn,
      capturedDay: temuSalesOverviews.capturedDay,
      qty: sql<number>`coalesce(sum(coalesce(${temuSalesOverviews.todaySalesVolume}, 0)), 0)::int`,
    })
    .from(temuSalesOverviews)
    .where(
      and(
        inArray(temuSalesOverviews.storeId, storeRows.map((s) => s.id)),
        gte(temuSalesOverviews.capturedDay, since),
        codes ? inArray(sn, codes.map(normalizeSn)) : undefined,
        sql`${temuSalesOverviews.productSn} is not null`,
      ),
    )
    .groupBy(temuSalesOverviews.productSn, temuSalesOverviews.capturedDay)

  const sum7Map = new Map<string, number>()
  const sum30Map = new Map<string, number>()
  const days7Set = new Set<string>()
  const days30Set = new Set<string>()
  const sumStagnantMap = new Map<string, number>()
  for (const { day } of globalDays) {
    if (day >= since7) days7Set.add(day)
    days30Set.add(day)
  }
  for (const r of rows) {
    const key = normalizeSn(r.productSn!)
    const day = String(r.capturedDay)
    if (day >= since7) {
      sum7Map.set(key, (sum7Map.get(key) ?? 0) + r.qty)
      days7Set.add(day)
    }
    if (day >= since30) {
      sum30Map.set(key, (sum30Map.get(key) ?? 0) + r.qty)
      days30Set.add(day)
    }
    if (day >= sinceStagnant) {
      sumStagnantMap.set(key, (sumStagnantMap.get(key) ?? 0) + r.qty)
    }
  }
  return { sum7Map, sum30Map, days7Set, days30Set, sumStagnantMap }
}

/**
 * 加权日销 = 0.7×近7天均 + 0.3×近30天均（保留 1 位小数；无销速数据返回 0）。
 * 近期趋势权重高、30 天窗平滑单日波动。
 */
export function blendedDailySales(load: DailySalesLoad, productCode: string): number {
  const key = normalizeSn(productCode)
  const q7 = load.sum7Map.get(key)
  const q30 = load.sum30Map.get(key)
  if (q7 == null && q30 == null) return 0
  const rate =
    0.7 * ((q7 ?? 0) / Math.max(1, load.days7Set.size)) +
    0.3 * ((q30 ?? 0) / Math.max(1, load.days30Set.size))
  return Math.round(rate * 10) / 10
}

/** 滞销判定窗销量（近 stagnantDays 天合计；null=窗口内无销售行=未铺货/新品，
 *  不判滞销保持正常态）。窗口合计 ≤ 上限即滞销（上限 0=零销量，默认口径）。 */
export function stagnantWindowQtyOf(load: DailySalesLoad, productCode: string): number | null {
  return load.sumStagnantMap.get(normalizeSn(productCode)) ?? null
}

/**
 * TEMU 净库存（按归一化货号）：每 (店,SKC) 取最新日行，净额 = 仓内库存 − 待发货库存
 * （待发货无参考价值：TEMU 自动创建备货单会推高该值），跨店跨 SKC 求和。
 * 列 0089 起 syncing，历史行无待发货值视作 0；净额为负（备货单噪声）按 0 计。
 * 只扫近 90 天（北京日界）：超窗未同步的 SKC 本就视为 0（消费方 map.get(...) ?? 0），
 * 避免随表增长全表 selectDistinctOn 线性劣化。
 */
export async function loadTemuNetStockBySn(enterpriseId: string, reader: Pick<InventoryTx, "select" | "selectDistinctOn"> = db, codes?: string[]): Promise<Map<string, number>> {
  const storeRows = await reader
    .select({ id: temuStores.id })
    .from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false)))
  if (storeRows.length === 0) return new Map()
  const subquery = reader
    .selectDistinctOn(
      [temuSalesOverviews.storeId, temuSalesOverviews.skcId],
      {
        productSn: temuSalesOverviews.productSn,
        warehouse: temuSalesOverviews.warehouseAvailableStock,
        waitDelivery: temuSalesOverviews.waitDeliveryStock,
      },
    )
    .from(temuSalesOverviews)
    .where(
      and(
        inArray(temuSalesOverviews.storeId, storeRows.map((s) => s.id)),
        gte(temuSalesOverviews.capturedDay, bjDayMinus(temuDayStr(), 90)),
        sql`${temuSalesOverviews.productSn} is not null`,
      ),
    )
    .orderBy(
      temuSalesOverviews.storeId,
      temuSalesOverviews.skcId,
      desc(temuSalesOverviews.capturedDay),
      desc(temuSalesOverviews.capturedAt),
    )

  // 必须先选出每个 SKC 最新记录，再按货号过滤，避免命中旧的货号。
  const current = subquery.as("current_stock")
  const sn = normalizedProductSn(current.productSn)
  const latest = codes ? await reader.select().from(current).where(inArray(sn, codes.map(normalizeSn))) : await subquery
  const map = new Map<string, number>()
  for (const r of latest) {
    const net = Math.max(0, (r.warehouse ?? 0) - (r.waitDelivery ?? 0))
    if (net <= 0) continue
    const key = normalizeSn(r.productSn!)
    map.set(key, (map.get(key) ?? 0) + net)
  }
  return map
}

/* ─── 六态库存状态 ─── */

/** 六态：正常/补货/缺货/滞销/停产/清仓（详见 deriveStockStatus） */
export type StockStatus =
  | "normal"
  | "restock"
  | "out_of_stock"
  | "stagnant"
  | "discontinued"
  | "clearance"

/**
 * 六态推导（可售天数 = (仓库库存+TEMU净库存+在产余量) ÷ 加权日销）：
 * - 停止生产分支：库存0=停产（discontinued）；有库存时滞销判定优先于清仓——
 *   窗口销量 ≤ 上限=滞销（stagnant），否则=清仓（clearance）
 * - 持续生产：库存0=缺货；滞销判定窗（企业级可配 N 天）有销售行且合计 ≤ 上限
 *   =滞销（stagnant，先于补货/正常判定——滞销货不需要补货警示）；
 *   日销>0 且 可售天数<阈值=补货（restock）；其余（含无销速数据未铺货/新品）=正常
 */
export function deriveStockStatus(args: {
  productionState: "active" | "stopped"
  /** 自有仓库存合计 */
  totalQty: number
  temuNetStock: number
  producingQty: number
  dailySales: number
  /** 滞销判定窗销量合计（近 N 天；null=窗口内无销售行，不判滞销） */
  stagnantWindowQty: number | null
  /** 滞销判定销量上限（件）：窗口合计 ≤ 此值判滞销 */
  stagnantMaxQty: number
  thresholdDays: number
}): { status: StockStatus; availableDays: number | null } {
  const availableDays =
    args.dailySales > 0
      ? Math.round(
          ((args.totalQty + args.temuNetStock + args.producingQty) / args.dailySales) * 10,
        ) / 10
      : null
  if (args.productionState === "stopped") {
    // 无库存=停产仍最高优先；有库存时滞销判定优先于清仓显示（2026-11-19 口径）
    if (args.totalQty <= 0) return { status: "discontinued", availableDays }
    if (args.stagnantWindowQty != null && args.stagnantWindowQty <= args.stagnantMaxQty) {
      return { status: "stagnant", availableDays }
    }
    return { status: "clearance", availableDays }
  }
  if (args.totalQty <= 0) return { status: "out_of_stock", availableDays }
  // 滞销窗口径优先于补货/正常：窗口销量 ≤ 上限即滞销（滞销货不需要补货警示）
  if (args.stagnantWindowQty != null && args.stagnantWindowQty <= args.stagnantMaxQty) {
    return { status: "stagnant", availableDays }
  }
  if (args.dailySales > 0) {
    return { status: availableDays! < args.thresholdDays ? "restock" : "normal", availableDays }
  }
  return { status: "normal", availableDays }
}

export type MovementType = (typeof inventoryMovementTypeEnum.enumValues)[number]

export type MovementInput = {
  enterpriseId: string
  productId: string
  warehouseId: string
  type: MovementType
  /** 正=入库 负=出库 */
  qtyChange: number
  boxQty?: number | null
  refType?: string | null
  refId?: string | null
  reason?: string | null
  createdBy?: string | null
  /** allowNegative=true 时允许扣成负数（仅内部冲正用；常规出入库/发货扣减不允许） */
  allowNegative?: boolean
}

/** 库存不足错误（qtyChange<0 且余量不够；带货号/仓库定位信息供上层组装报错） */
export class InsufficientStockError extends Error {
  constructor(
    public readonly productId: string,
    public readonly warehouseId: string,
    public readonly needed: number,
    public readonly available: number,
  ) {
    super(
      `InsufficientStock: product=${productId} warehouse=${warehouseId} needed=${needed} available=${available}`,
    )
  }
}

/** 同一货号首次入账时也要与其他写方串行。冲突插入会等待已有事务，再锁定已提交的余额。 */
export async function lockStockBalance(tx: InventoryTx, scope: Pick<MovementInput, "enterpriseId" | "productId" | "warehouseId">) {
  const lock = () => tx.select({ id: inventoryStocks.id, qty: inventoryStocks.qty }).from(inventoryStocks)
    .where(and(eq(inventoryStocks.enterpriseId, scope.enterpriseId), eq(inventoryStocks.productId, scope.productId),
      eq(inventoryStocks.warehouseId, scope.warehouseId))).for("update")
  const [existing] = await lock()
  if (existing) return existing
  await tx.insert(inventoryStocks).values({ enterpriseId: scope.enterpriseId, productId: scope.productId, warehouseId: scope.warehouseId, qty: 0 })
    .onConflictDoNothing({ target: [inventoryStocks.productId, inventoryStocks.warehouseId] })
  const [created] = await lock()
  if (!created) throw new Error("未能锁定企业库存明细")
  return created
}

/**
 * 统一变动入口。items 内多条变动同事务原子提交（调拨=两条、批量=多条）。
 * 任一条不足整批回滚（InsufficientStockError）。
 */
export async function applyMovements(tx: InventoryTx, items: MovementInput[]): Promise<string[]> {
  const movementIds: string[] = []
  for (const m of items) {
    if (!Number.isInteger(m.qtyChange) || m.qtyChange === 0) {
      throw new Error(`变动数量必须为非零整数：${m.productId}`)
    }
    const row = await lockStockBalance(tx, m)
    const before = row.qty
    const after = before + m.qtyChange
    if (after < 0 && !m.allowNegative) {
      throw new InsufficientStockError(
        m.productId,
        m.warehouseId,
        -m.qtyChange,
        before,
      )
    }

    await tx.update(inventoryStocks).set({ qty: after, updatedAt: new Date() })
      .where(and(eq(inventoryStocks.id, row.id), eq(inventoryStocks.enterpriseId, m.enterpriseId)))

    const [movement] = await tx.insert(inventoryMovements).values({
      enterpriseId: m.enterpriseId,
      productId: m.productId,
      warehouseId: m.warehouseId,
      type: m.type,
      qtyChange: m.qtyChange,
      qtyBefore: before,
      qtyAfter: after,
      boxQty: m.boxQty ?? null,
      refType: m.refType ?? null,
      refId: m.refId ?? null,
      reason: m.reason ?? null,
      createdBy: m.createdBy ?? null,
    }).returning({ id: inventoryMovements.id })
    movementIds.push(movement!.id)
  }
  return movementIds
}

/** 汇总单仓当前量（只读，无锁；阻断预检/展示用，权威校验仍在事务内 applyMovements） */
export async function getStockQty(
  productId: string,
  warehouseId: string,
): Promise<number> {
  const [row] = await db
    .select({ qty: inventoryStocks.qty })
    .from(inventoryStocks)
    .where(
      and(
        eq(inventoryStocks.productId, productId),
        eq(inventoryStocks.warehouseId, warehouseId),
      ),
    )
    .limit(1)
  return row?.qty ?? 0
}

/** 事务版 getStockQty（FOR UPDATE 行锁，装箱硬阻断校验用） */
export async function getStockQtyForUpdate(
  tx: InventoryTx,
  productId: string,
  warehouseId: string,
): Promise<number> {
  const [row] = await tx
    .select({ qty: inventoryStocks.qty })
    .from(inventoryStocks)
    .where(
      and(
        eq(inventoryStocks.productId, productId),
        eq(inventoryStocks.warehouseId, warehouseId),
      ),
    )
    .for("update")
  return row?.qty ?? 0
}

/** 按货号数组批量取各仓库存（{productId, warehouseId, qty}[]；展示/参考列用） */
export async function getStockRows(productIds: string[]) {
  if (productIds.length === 0) return []
  return db
    .select({
      productId: inventoryStocks.productId,
      warehouseId: inventoryStocks.warehouseId,
      qty: inventoryStocks.qty,
    })
    .from(inventoryStocks)
    .where(inArray(inventoryStocks.productId, productIds))
}

/* ─── TEMU 装箱发货联动（批次4）：硬阻断校验 + 成功后扣减 ─── */

import {
  inventoryProducts as _invProducts,
  inventoryWarehouses as _invWarehouses,
  temuShipOrders,
} from "@/db/schema"

export interface ShipmentStockItem {
  /** 归一化货号 key（B049≡B49，匹配档案用） */
  snKey: string
  /** 货号展示串（发货单行 skcExtCode 原串） */
  productCode: string
  deliveryOrderSn: string
  qty: number
}

/** 已收到发货成功回执时允许官方快照短暂滞后；终态退货、取消除外。 */
export function shipmentConfirmed(order: {
  status: SQLWrapper; deliverTime: SQLWrapper; inventoryReconcileState: SQLWrapper
} = temuShipOrders) {
  return sql`(${order.status} not in (4, 5) and
    (${order.inventoryReconcileState} = 'pending' or
      (${order.status} in (1, 2, 3, 6) and ${order.deliverTime} is not null)))`
}

/** 工厂直发适用于整张物理单。其他真实店铺更新的终态快照也能否决旧记录。 */
export function shipmentAllowsStockDeduction(enterpriseId: string) {
  const mirror = alias(temuShipOrders, "deduction_mirror")
  // A nested select keeps the outer order columns qualified in projections as well as WHERE.
  return notExists(db.select({ id: mirror.id }).from(mirror)
    .innerJoin(temuStores, eq(temuStores.id, mirror.storeId))
    .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false),
      eq(mirror.deliveryOrderSn, temuShipOrders.deliveryOrderSn),
      or(eq(mirror.factoryDirect, true), and(inArray(mirror.status, [4, 5]), gte(mirror.capturedAt, temuShipOrders.capturedAt))))))
}

/** 读发货单行并按归一化货号聚合数量（skcExtCode × deliverSkcNum；未建档/无货号行跳过） */
export async function loadShipmentItems(
  storeId: string,
  deliveryOrderSns: string[],
  reader: Pick<InventoryTx, "select"> = db,
  resolveSkus = false,
): Promise<ShipmentStockItem[]> {
  const rows = await reader
    .select({
      sn: temuShipOrders.deliveryOrderSn,
      extCode: temuShipOrders.skcExtCode,
      qty: temuShipOrders.deliverSkcNum,
      ...(resolveSkus ? { raw: temuShipOrders.raw } : {}),
    })
    .from(temuShipOrders)
    .where(
      and(eq(temuShipOrders.storeId, storeId), inArray(temuShipOrders.deliveryOrderSn, deliveryOrderSns)),
    )
  // Repairing a known shipment can use its SKU lines. Only resolve them through this store's catalog.
  const details = new Map<string, Array<{ skuId: string; qty: number }>>()
  if (resolveSkus) {
    for (const row of rows) {
      const lines = row.raw?.packageDetailList
      if (Array.isArray(lines) && lines.length) {
        details.set(row.sn, lines.map(line => ({ skuId: String(line?.productSkuId ?? ""), qty: Number(line?.skuNum) })))
      }
    }
  }
  const skuIds = [...new Set([...details.values()].flat().map(line => line.skuId))]
  const mapped = skuIds.length ? await reader.select({ id: temuSkuMaps.skuId, code: temuProducts.productSn })
    .from(temuSkuMaps).innerJoin(temuProducts, and(eq(temuProducts.storeId, storeId), eq(temuProducts.productSkcId, temuSkuMaps.skcId)))
    .where(and(eq(temuSkuMaps.storeId, storeId), inArray(temuSkuMaps.skuId, skuIds))) : []
  const codes = new Map(mapped.map(r => [r.id, r.code]))
  const merged = new Map<string, ShipmentStockItem>()
  for (const row of rows) {
    const detail = details.get(row.sn)
    const lines = detail ? detail.map(line => ({ code: codes.get(line.skuId), qty: line.qty })) : [{ code: row.extCode, qty: row.qty }]
    if (!lines.every(line => line.code && Number.isSafeInteger(line.qty) && line.qty! > 0)) continue
    if (detail && row.qty != null && detail.reduce((sum, line) => sum + line.qty, 0) !== row.qty) continue
    for (const { code, qty } of lines) {
      const snKey = normalizeSn(code!)
      const key = row.sn + "|" + snKey
      const item = merged.get(key)
      if (item) item.qty += qty!
      else merged.set(key, { snKey, productCode: code!, deliveryOrderSn: row.sn, qty: qty! })
    }
  }
  return [...merged.values()]
}

/**
 * 企业档案 → 归一化码映射（装箱校验/扣减/参考查询共用）。
 * 全量按 productCode 升序读入，撞码（如同时存在 B49 与 B049 两条档案）取字典序首条，
 * 保证行为确定。
 */
export async function loadProductMapBySnKey(
  enterpriseId: string,
  reader: Pick<InventoryTx, "select"> = db,
): Promise<Map<string, { id: string; code: string }>> {
  const products = await reader
    .select({ id: _invProducts.id, code: _invProducts.productCode })
    .from(_invProducts)
    .where(eq(_invProducts.enterpriseId, enterpriseId))
    .orderBy(asc(_invProducts.productCode))
  const map = new Map<string, { id: string; code: string }>()
  for (const p of products) {
    const key = normalizeSn(p.code)
    if (!map.has(key)) map.set(key, p)
  }
  return map
}

/**
 * 装箱硬阻断校验（packing.send 前）：按所选仓逐货号核对「仓库存 ≥ 本单数量」。
 * 未建档货号不参与库存体系（跳过校验，也不扣减）；不足返回缺口明细。
 * 事务内行锁读，与扣减/手动出入库并发安全。
 */
export async function assertShipmentStock(
  tx: InventoryTx,
  enterpriseId: string,
  storeId: string,
  deliveryOrderSns: string[],
  warehouseId: string,
): Promise<{ ok: true; trackedSns: string[] } | { ok: false; shortages: Array<{ productCode: string; needed: number; available: number }> }> {
  const items = await loadShipmentItems(storeId, deliveryOrderSns, tx)
  if (items.length === 0) return { ok: true, trackedSns: [] }

  const productMap = await loadProductMapBySnKey(enterpriseId, tx)

  const shortages: Array<{ productCode: string; needed: number; available: number }> = []
  // 同货号多单合并需求量（按归一化码）
  const needByCode = new Map<string, number>()
  const trackedSns = new Set<string>()
  for (const item of items) {
    if (!productMap.has(item.snKey)) continue // 未建档货号跳过
    trackedSns.add(item.deliveryOrderSn)
    needByCode.set(item.snKey, (needByCode.get(item.snKey) ?? 0) + item.qty)
  }
  for (const [snKey, needed] of needByCode) {
    const product = productMap.get(snKey)!
    const available = await getStockQtyForUpdate(tx, product.id, warehouseId)
    if (available < needed) shortages.push({ productCode: product.code, needed, available })
  }
  return shortages.length > 0 ? { ok: false, shortages } : { ok: true, trackedSns: [...trackedSns] }
}

/**
 * 多店合计库存预检（后台发货人工同步扣减用）：各店待扣单的货号需求按归一化码
 * 合并成总量后与所选仓统一比较。库存档案与库存行是企业级——两店发同一归一化
 * 货号会映射到同一 product/stock 行，逐店独立预检（assertShipmentStock）各自
 * 与同一库存比较会漏掉跨店合计缺口，到扣减阶段才失败产生部分扣减。
 * 口径同 assertShipmentStock：未建档货号跳过；事务内行锁读。
 */
export async function assertShipmentStockAggregated(
  tx: InventoryTx,
  enterpriseId: string,
  orders: Array<{ storeId: string; sns: string[] }>,
  warehouseId: string,
  resolveSkus = false,
): Promise<
  { ok: true } | { ok: false; shortages: Array<{ productCode: string; needed: number; available: number }> }
> {
  const productMap = await loadProductMapBySnKey(enterpriseId, tx)
  // 各店待扣单需求按归一化货号合并成总量（跨店同货号累计）
  const settled = await lockShipmentDeductions(tx, enterpriseId, orders.flatMap((o) => o.sns))
  const needByCode = new Map<string, number>()
  for (const { storeId, sns } of orders) {
    const items = await loadShipmentItems(storeId, sns, tx, resolveSkus)
    for (const item of items) {
      if (settled.has(item.deliveryOrderSn)) continue
      if (!productMap.has(item.snKey)) continue // 未建档货号跳过
      needByCode.set(item.snKey, (needByCode.get(item.snKey) ?? 0) + item.qty)
    }
  }
  const shortages: Array<{ productCode: string; needed: number; available: number }> = []
  const requirements = [...needByCode].map(([key, needed]) => ({ product: productMap.get(key)!, needed }))
  // Bulk warehouse adjustments also acquire balance locks in product ID order.
  for (const { product, needed } of requirements.sort((a, b) => a.product.id.localeCompare(b.product.id))) {
    const available = await getStockQtyForUpdate(tx, product.id, warehouseId)
    if (available < needed) shortages.push({ productCode: product.code, needed, available })
  }
  return shortages.length > 0 ? { ok: false, shortages } : { ok: true }
}

/** ship_deduct 幂等咨询锁键：`企业|单号` SHA-1 前 8 字节作有符号 64 位整数
 *  （十进制串）——pg_advisory_xact_lock 单 bigint 键空间，全域碰撞概率可忽略 */
function shipDeductLockKey(enterpriseId: string, sn: string): string {
  return createHash("sha1")
    .update(`ship_deduct:${enterpriseId}:${sn}`)
    .digest()
    .readBigInt64BE(0)
    .toString()
}

export async function getDeductedShipmentSns(
  enterpriseId: string,
  sns: string[],
  reader: Pick<InventoryTx, "select"> = db,
): Promise<Set<string>> {
  if (!sns.length) return new Set()
  const rows = await reader.select({ sn: inventoryMovements.refId }).from(inventoryMovements)
    .where(and(
      eq(inventoryMovements.enterpriseId, enterpriseId), eq(inventoryMovements.type, "ship_deduct"),
      eq(inventoryMovements.refType, "ship_order"), inArray(inventoryMovements.refId, sns),
    ))
  return new Set(rows.flatMap(({ sn }) => sn ? [sn] : []))
}

/** 预检和扣减按同一顺序锁定物理单号，在锁内取得已扣流水。 */
export async function lockShipmentDeductions(tx: InventoryTx, enterpriseId: string, sns: string[]) {
  const sorted = [...new Set(sns)].sort()
  for (const sn of sorted) {
    await tx.execute(sql`select pg_advisory_xact_lock(${shipDeductLockKey(enterpriseId, sn)}::bigint)`)
  }
  return getDeductedShipmentSns(enterpriseId, sorted, tx)
}

/** ship_deduct 幂等唯一索引（inv_mv_ship_deduct_uq，0096）冲突判定（23505+索引名） */
function isShipDeductUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "23505" &&
    String((err as Error).message).includes("inv_mv_ship_deduct_uq")
  )
}

/**
 * 装箱成功后扣减（shipmentShippedHook 实装）：
 * 按货号聚合逐项扣所选仓 + 「发货扣减」流水（refId=发货单号）；
 * 幂等：已存在 ship_deduct 流水的单号跳过（回查重放不双扣）。查重在扣减事务内、
 * 按单号取事务级咨询锁串行化——人工同步入口（syncTemuShipDeductAction）可并发
 * 重复提交同单（双开标签页/两用户），事务外查重存在「两次查重都通过→先后双扣」
 * 窗口（inventory_movement 对 refId 原无唯一约束）；0096 部分唯一索引为数据库
 * 级兜底。未建档货号跳过。返回扣减条数（0=全部跳过也视为成功）。
 */
export async function deductShipmentInventory(
  enterpriseId: string,
  storeId: string,
  deliveryOrderSns: string[],
  warehouseId: string,
  userId: string | null,
  /** 流水备注（默认「TEMU 装箱发货扣减」；后台发货人工核对同步用不同文案） */
  reason = "TEMU 装箱发货扣减",
  trackedSns: string[] = [],
  database: Pick<InventoryTx, "transaction"> = db,
  resolveSkus = false,
): Promise<{ deducted: number; error?: string }> {
  try {
    return await database.transaction(async (tx) => {
      // 单号级事务咨询锁（按单号排序取，防并发多单交叉死锁）：并发重复提交同单
      // 在此串行化，后到者等先到方提交后在下方查重看到其流水，整单跳过
      const sns = [...new Set([...deliveryOrderSns, ...trackedSns])]
      const deductedSns = await lockShipmentDeductions(tx, enterpriseId, sns)
      const outstanding = sns.filter(sn => !deductedSns.has(sn))
      if (outstanding.length) {
        // 与官方同步、直发标记的更新串行，在真正写流水的事务里重新判断。
        await tx.select({ id: temuShipOrders.id }).from(temuShipOrders)
          .where(and(inArray(temuShipOrders.deliveryOrderSn, outstanding),
            inArray(temuShipOrders.storeId, tx.select({ id: temuStores.id }).from(temuStores)
              .where(and(eq(temuStores.enterpriseId, enterpriseId), eq(temuStores.isDemo, false))))))
          .orderBy(asc(temuShipOrders.id)).for("update")
        const eligible = await tx.select({ sn: temuShipOrders.deliveryOrderSn }).from(temuShipOrders)
          .where(and(eq(temuShipOrders.storeId, storeId), inArray(temuShipOrders.deliveryOrderSn, outstanding),
            shipmentConfirmed(), shipmentAllowsStockDeduction(enterpriseId)))
        if (eligible.length !== outstanding.length) {
          return { deducted: 0, error: "发货状态已变化，请刷新核对。退货、取消或工厂直发单无法扣减" }
        }
      }
      const items = await loadShipmentItems(storeId, deliveryOrderSns, tx, resolveSkus)
      const productMap = await loadProductMapBySnKey(enterpriseId, tx)
      const unmapped = new Set(resolveSkus ? items.filter(item => !productMap.has(item.snKey)).map(item => item.deliveryOrderSn) : [])
      const todo = items.filter((i) => !deductedSns.has(i.deliveryOrderSn) && !unmapped.has(i.deliveryOrderSn) && productMap.has(i.snKey))

      // 需求量按 (货号×单号) 逐单扣：每单调用一次（流水 refId=单号）；
      // 同货号多单顺序扣减，第二单不足时 InsufficientStockError 上抛
      for (const item of todo) {
        await applyMovements(tx, [
          {
            enterpriseId,
            productId: productMap.get(item.snKey)!.id,
            warehouseId,
            type: "ship_deduct",
            qtyChange: -item.qty,
            refType: "ship_order",
            refId: item.deliveryOrderSn,
            reason,
            createdBy: userId,
          },
        ])
      }
      // 同一事务结清有扣减流水的单据；跨店镜像共用企业级单号幂等键。
      const settled = [...deductedSns, ...todo.map((item) => item.deliveryOrderSn)]
      if (settled.length) {
        await tx.update(temuShipOrders)
          .set({ inventoryReconcileState: null, inventoryReconcileError: null, inventoryReconcileAttempts: null })
          .where(and(
            inArray(temuShipOrders.storeId, tx.select({ id: temuStores.id }).from(temuStores)
              .where(eq(temuStores.enterpriseId, enterpriseId))),
            inArray(temuShipOrders.deliveryOrderSn, settled),
            sql`${temuShipOrders.inventoryReconcileState} is not null`,
          ))
      }
      const unresolved = trackedSns.filter((sn) => !settled.includes(sn))
      if (unresolved.length) {
        return { deducted: todo.length, error: `请核对发货数量和库存货号档案：${unresolved.join("、")}` }
      }
      return { deducted: todo.length }
    })
  } catch (err) {
    if (err instanceof InsufficientStockError) {
      return { deducted: 0, error: "预检后库存发生变化，可用数量不足" }
    }
    if (isShipDeductUniqueViolation(err)) {
      // 咨询锁漏网（理论上仅未来绕过本函数的新写入路径）：0096 唯一索引兜底拦截，
      // 本事务已整体回滚无部分扣减；重试即自动跳过已扣单
      return {
        deducted: 0,
        error: "该发货单已存在扣减流水（并发提交冲突），请重试；已扣单会自动跳过",
      }
    }
    throw err
  }
}

/** 主仓 id（默认发货仓；企业无仓时返回 null=库存未初始化，联动降级跳过） */
export async function getMainWarehouse(enterpriseId: string) {
  const [row] = await db
    .select({ id: _invWarehouses.id, name: _invWarehouses.name })
    .from(_invWarehouses)
    .where(and(eq(_invWarehouses.enterpriseId, enterpriseId), eq(_invWarehouses.code, "main")))
    .limit(1)
  return row ?? null
}

export async function getMainWarehouseId(enterpriseId: string): Promise<string | null> {
  return (await getMainWarehouse(enterpriseId))?.id ?? null
}
