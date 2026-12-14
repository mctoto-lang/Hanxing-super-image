import { and, asc, eq, gte, lt, lte, inArray, sql } from "drizzle-orm"
import { db } from "@/db/client"
import {
  inventoryMovements,
  inventoryProducts,
  inventoryProductionOrders,
  inventorySnapshots,
  inventoryStocks,
} from "@/db/schema"
import {
  blendedDailySales,
  deriveStockStatus,
  getInventoryStatusConfig,
  loadDailySalesBySn,
  loadTemuNetStockBySn,
  normalizeSn,
  stagnantWindowQtyOf,
  type MovementType,
  type StockStatus,
} from "@/server/services/inventory-core"

import { BJ_DAY_MS, lastDaysRange, toBjDay } from "@/lib/temu-bj-day"

export async function loadProducingBySn(enterpriseId: string, reader: Pick<typeof db, "select"> = db, ids?: string[]) {
  const rows = await reader
    .select({
      productCode: inventoryProducts.productCode,
      remain: sql<number>`coalesce(sum(${inventoryProductionOrders.quantity} - ${inventoryProductionOrders.shippedQty} - ${inventoryProductionOrders.directQty}), 0)::int`,
      orderQty: sql<number>`coalesce(sum(${inventoryProductionOrders.quantity}), 0)::int`,
    })
    .from(inventoryProductionOrders)
    .innerJoin(inventoryProducts, eq(inventoryProductionOrders.productId, inventoryProducts.id))
    .where(
      and(
        eq(inventoryProductionOrders.enterpriseId, enterpriseId),
        ids ? inArray(inventoryProductionOrders.productId, ids) : undefined,
        inArray(inventoryProductionOrders.status, ["materials_pending", "producing", "factory_shipped"]),
      ),
    )
    .groupBy(inventoryProducts.productCode)
  return new Map(rows.map((r) => [r.productCode, r]))
}

export type AnalysisFlowTypeRow = {
  type: MovementType
  count: number
  /** 件数净额（正=入库方向 负=出库方向；调拨成对一正一负） */
  qty: number
}

export type AnalysisTopSalesRow = {
  productCode: string
  name: string
  imageUrl: string | null
  /** 加权日销（0.7×近7天均+0.3×近30天均） */
  dailySales: number
  totalQty: number
  producingQty: number
  temuStock: number
  /** 可售天数 = (仓库+TEMU净+在产)÷日销（保留 1 位小数；无销速=null） */
  availableDays: number | null
}

/** 待处理清单行（补货/滞销/清仓合并；status 对应六态之一） */
export type AnalysisPendingRow = {
  productCode: string
  name: string
  imageUrl: string | null
  status: "restock" | "stagnant" | "clearance"
  totalQty: number
  temuStock: number
  producingQty: number
  dailySales: number
  availableDays: number | null
  /** 补货缺口（仅 restock 行：阈值覆盖量 − 现有可用，向上取整） */
  gapQty: number | null
  /** 最后变动时间（滞销/清仓参考；无流水=null） */
  lastMovementAt: string | null
}

/** 库存分布树图行（全量货号；三口径值由前端树图切换展示，块面积按 √数量缩放） */
export type AnalysisTreemapRow = {
  productCode: string
  name: string
  imageUrl: string | null
  status: StockStatus
  totalQty: number
  temuStock: number
  producingQty: number
  /** 未完结生产单总量（Σ数量，不减已入库/直发；无库存大方块展示用） */
  producingOrderQty: number
}

/** 库存分析页一次取数（Bento 三卡）：总量趋势 + 出入库流量 + 库存分布树图（全量货号）。
 *  前端窗口固定近 30 天；legacy 字段（cards/statusCounts/flowTypes/daysBuckets/pending）保留。 */
export async function readInventoryAnalysis(enterpriseId: string, win: number) {
  const range = lastDaysRange(win)
  const sinceDay = toBjDay(range.from)
  const throughDay = toBjDay(range.to)
  const sinceTs = range.from.toISOString()
  const endTs = new Date(range.to.getTime() + BJ_DAY_MS).toISOString()

  const products = await db
    .select()
    .from(inventoryProducts)
    .where(eq(inventoryProducts.enterpriseId, enterpriseId))
  if (products.length === 0) {
    return {
      ok: true as const,
      window: win, dateFrom: sinceDay, dateTo: throughDay,
      thresholdDays: (await getInventoryStatusConfig(enterpriseId)).thresholdDays,
      cards: {
        totalQty: 0,
        productCount: 0,
        stockedCount: 0,
        outOfStockCount: 0,
        restockCount: 0,
        stagnantCount: 0,
        discontinuedCount: 0,
        clearanceCount: 0,
      },
      statusCounts: { normal: 0, restock: 0, out_of_stock: 0, stagnant: 0, discontinued: 0, clearance: 0 },
      trend: [],
      flowDaily: [],
      flowTypes: [] as AnalysisFlowTypeRow[],
      topSales: [] as AnalysisTopSalesRow[],
      treemap: [] as AnalysisTreemapRow[],
      daysBuckets: [],
      pending: [] as AnalysisPendingRow[],
    }
  }
  const ids = products.map((p) => p.id)
  const cfg = await getInventoryStatusConfig(enterpriseId)

  const [stockRows, producing, sales, temuNet, trendRows, flowRows, typeRows] = await Promise.all([
    db
      .select({
        productId: inventoryStocks.productId,
        qty: inventoryStocks.qty,
      })
      .from(inventoryStocks)
      .where(and(eq(inventoryStocks.enterpriseId, enterpriseId), inArray(inventoryStocks.productId, ids))),
    loadProducingBySn(enterpriseId),
    loadDailySalesBySn(enterpriseId, cfg.stagnantDays),
    loadTemuNetStockBySn(enterpriseId),
    db
      .select({
        day: inventorySnapshots.day,
        qty: sql<number>`coalesce(sum(${inventorySnapshots.qty}), 0)::int`,
      })
      .from(inventorySnapshots)
      .where(and(eq(inventorySnapshots.enterpriseId, enterpriseId), gte(inventorySnapshots.day, sinceDay), lte(inventorySnapshots.day, throughDay)))
      .groupBy(inventorySnapshots.day)
      .orderBy(asc(inventorySnapshots.day)),
    db.execute<{ day: string; in_qty: number; out_qty: number }>(sql`
      select to_char(date_trunc('day', created_at AT TIME ZONE 'Asia/Shanghai'), 'YYYY-MM-DD') as day,
             coalesce(sum(case when qty_change > 0 then qty_change else 0 end), 0)::int as in_qty,
             coalesce(sum(case when qty_change < 0 then -qty_change else 0 end), 0)::int as out_qty
      from inventory_movement
      where enterprise_id = ${enterpriseId} and created_at >= ${sinceTs}::timestamptz and created_at < ${endTs}::timestamptz
      group by 1
      order by 1
    `),
    db
      .select({
        type: inventoryMovements.type,
        count: sql<number>`count(*)::int`,
        qty: sql<number>`coalesce(sum(${inventoryMovements.qtyChange}), 0)::int`,
      })
      .from(inventoryMovements)
      .where(
        and(
          eq(inventoryMovements.enterpriseId, enterpriseId),
          gte(inventoryMovements.createdAt, new Date(sinceTs)), lt(inventoryMovements.createdAt, new Date(endTs)),
        ),
      )
      .groupBy(inventoryMovements.type),
  ])

  // 合计（单仓制；保留按货号累加兼容历史多仓行）
  const totalMap = new Map<string, number>()
  for (const r of stockRows) {
    totalMap.set(r.productId, (totalMap.get(r.productId) ?? 0) + r.qty)
  }

  // 六态计数 + 销速 TOP + 可售天数分布 + 待处理清单（口径与总览/预警完全一致）
  let totalQtyAll = 0
  let stockedCount = 0
  const statusCounts: Record<StockStatus, number> = {
    normal: 0,
    restock: 0,
    out_of_stock: 0,
    stagnant: 0,
    discontinued: 0,
    clearance: 0,
  }
  const topSales: AnalysisTopSalesRow[] = []
  const treemapRows: AnalysisTreemapRow[] = []
  const pendingRestock: Array<AnalysisPendingRow & { id: string }> = []
  const pendingOthers: Array<AnalysisPendingRow & { id: string }> = []
  const bucketCounts = [0, 0, 0, 0, 0]
  let noSalesCount = 0
  for (const p of products) {
    const total = totalMap.get(p.id) ?? 0
    totalQtyAll += total
    if (total > 0) stockedCount++
    const producingQty = producing.get(p.productCode)?.remain ?? 0
    const temuStock = temuNet.get(normalizeSn(p.productCode)) ?? 0
    const dailySales = blendedDailySales(sales, p.productCode)
    const { status, availableDays } = deriveStockStatus({
      productionState: p.productionState,
      totalQty: total,
      temuNetStock: temuStock,
      producingQty,
      dailySales,
      stagnantWindowQty: stagnantWindowQtyOf(sales, p.productCode),
      stagnantMaxQty: cfg.stagnantMaxQty,
      thresholdDays: cfg.thresholdDays,
    })
    statusCounts[status]++
    treemapRows.push({
      productCode: p.productCode,
      name: p.name,
      imageUrl: p.imageUrl,
      status,
      totalQty: total,
      temuStock,
      producingQty,
      producingOrderQty: producing.get(p.productCode)?.orderQty ?? 0,
    })
    if (dailySales > 0) {
      topSales.push({
        productCode: p.productCode,
        name: p.name,
        imageUrl: p.imageUrl,
        dailySales,
        totalQty: total,
        producingQty,
        temuStock,
        availableDays,
      })
      // 可售天数分布仅统计有库存货号（缺货数在 KPI 卡）
      if (total > 0 && availableDays != null) {
        if (availableDays <= 7) bucketCounts[0]++
        else if (availableDays <= 14) bucketCounts[1]++
        else if (availableDays <= 30) bucketCounts[2]++
        else if (availableDays <= 60) bucketCounts[3]++
        else bucketCounts[4]++
      }
    } else if (total > 0) {
      noSalesCount++
    }
    if (status === "restock" || status === "stagnant" || status === "clearance") {
      const row = {
        id: p.id,
        productCode: p.productCode,
        name: p.name,
        imageUrl: p.imageUrl,
        status,
        totalQty: total,
        temuStock,
        producingQty,
        dailySales,
        availableDays,
        gapQty:
          status === "restock" && dailySales > 0
            ? Math.max(0, Math.ceil(cfg.thresholdDays * dailySales - (total + temuStock + producingQty)))
            : null,
        lastMovementAt: null as string | null,
      }
      if (status === "restock") pendingRestock.push(row)
      else pendingOthers.push(row)
    }
  }
  topSales.sort((a, b) => b.dailySales - a.dailySales)
  treemapRows.sort((a, b) => b.totalQty - a.totalQty)
  const daysBuckets = [
    { bucket: "≤7天", count: bucketCounts[0] },
    { bucket: "8-14天", count: bucketCounts[1] },
    { bucket: "15-30天", count: bucketCounts[2] },
    { bucket: "31-60天", count: bucketCounts[3] },
    { bucket: ">60天", count: bucketCounts[4] },
    { bucket: "无销速", count: noSalesCount },
  ]

  // 待处理清单：补货（可售天数升序=最急在前）→ 滞销/清仓（锁仓量降序），上限 50；
  // 附最后变动时间（滞销/清仓参考）
  pendingRestock.sort((a, b) => (a.availableDays ?? 0) - (b.availableDays ?? 0))
  pendingOthers.sort((a, b) => b.totalQty - a.totalQty)
  const pendingSlice = [...pendingRestock, ...pendingOthers].slice(0, 50)
  const lastMvMap = new Map<string, string>()
  if (pendingSlice.length > 0) {
    const lastMvRows = await db
      .select({
        productId: inventoryMovements.productId,
        last: sql<string>`max(${inventoryMovements.createdAt})`,
      })
      .from(inventoryMovements)
      .where(inArray(inventoryMovements.productId, pendingSlice.map((s) => s.id)))
      .groupBy(inventoryMovements.productId)
    for (const r of lastMvRows) lastMvMap.set(r.productId, String(r.last))
  }

  return {
    ok: true as const,
    window: win, dateFrom: sinceDay, dateTo: throughDay,
    thresholdDays: cfg.thresholdDays,
    cards: {
      totalQty: totalQtyAll,
      productCount: products.length,
      stockedCount,
      outOfStockCount: statusCounts.out_of_stock,
      restockCount: statusCounts.restock,
      stagnantCount: statusCounts.stagnant,
      discontinuedCount: statusCounts.discontinued,
      clearanceCount: statusCounts.clearance,
    },
    statusCounts,
    trend: trendRows.map((r) => ({ day: String(r.day), qty: r.qty })),
    flowDaily: flowRows.map((r) => ({ day: r.day, inQty: r.in_qty, outQty: r.out_qty })),
    flowTypes: typeRows.map((r): AnalysisFlowTypeRow => ({ type: r.type, count: r.count, qty: r.qty })),
    topSales: topSales.slice(0, 10),
    treemap: treemapRows,
    daysBuckets,
    pending: pendingSlice.map(({ id, ...row }) => ({
      ...row,
      lastMovementAt: lastMvMap.get(id) ?? null,
    })),
  }
}
