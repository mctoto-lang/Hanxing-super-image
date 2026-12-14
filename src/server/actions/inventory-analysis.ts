"use server"

import { and, asc, eq, gte, inArray, sql } from "drizzle-orm"
import { placeAdviceBatch, type AdviceBatch } from "@/server/services/advice-batch"
import { readReplenishmentAdvice } from "@/server/services/replenishment-advice"
import { loadProducingBySn, readInventoryAnalysis } from "@/server/services/inventory-analysis"
import { z } from "zod"
import { db } from "@/db/client"
import {
  inventoryProducts,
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
  requireInventory,
  stagnantWindowQtyOf,
} from "@/server/services/inventory-core"

/**
 * 库存分析 action 层：补货建议（销速单轨，仅「持续生产」货号；
 * 无销速数据不出建议）、预警汇总（六态口径）、货号趋势、
 * 库存分析页（健康驾驶舱：KPI/六态分布/趋势组合/销速 TOP/待处理清单）。
 *
 * 销速 = 加权日销（0.7×近7天均+0.3×近30天均，inventory-core blendedDailySales；
 * 数据源 temu_sales_overview，productSn 按归一化货号聚合 B049≡B49）。
 * 可售天数 = (仓库库存+TEMU净库存+在产)÷日销；补货阈值企业级配置。
 */

const adviceQuerySchema = z.object({
  bufferDays: z.number().int().min(0).max(60).default(7),
})

export type { ReplenishAdviceRow } from "@/server/services/replenishment-advice"

export async function getReplenishmentAdviceAction(input: unknown = {}) {
  const g = await requireInventory()
  if (!g.ok) return { ok: false as const, error: g.error }
  const q = adviceQuerySchema.safeParse(input)
  if (!q.success) return { ok: false as const, error: "参数错误" }

  return readReplenishmentAdvice(g.enterpriseId, q.data.bufferDays)
}

/** 补货建议整批复核并建单，独立手工建单继续走生产管理。 */
export async function createProductionOrdersFromAdviceAction(input: AdviceBatch) {
  const g = await requireInventory()
  if (!g.ok) return { ok: false as const, error: g.error }
  return placeAdviceBatch(g.enterpriseId, g.ctx.user.id, input)
}

/** 每日预警汇总（总览顶部 Alert 条）：六态口径，与总览状态完全一致
 *  （补货=可售天数<企业阈值；滞销=窗口销量≤上限且有库存——2026-11-19 起
 *  滞销判定优先于清仓：停产但有库存且窗口零销量的货号同样判滞销并进入本
 *  预警，处置指引按清仓处理；纯停产（无库存）与清仓不入预警） */
export async function getInventoryAlertSummaryAction() {
  const g = await requireInventory()
  if (!g.ok) return { ok: false as const, error: g.error }
  const products = await db
    .select({
      id: inventoryProducts.id,
      code: inventoryProducts.productCode,
      state: inventoryProducts.productionState,
    })
    .from(inventoryProducts)
    .where(eq(inventoryProducts.enterpriseId, g.enterpriseId))
  if (products.length === 0) return { ok: true as const, outOfStock: [], restock: [], stagnant: [] }
  const ids = products.map((p) => p.id)
  const cfg = await getInventoryStatusConfig(g.enterpriseId)
  const [stockRows, producing, sales, temuNet] = await Promise.all([
    db
      .select({ productId: inventoryStocks.productId, qty: sql<number>`coalesce(sum(${inventoryStocks.qty}), 0)::int` })
      .from(inventoryStocks)
      .where(and(eq(inventoryStocks.enterpriseId, g.enterpriseId), inArray(inventoryStocks.productId, ids)))
      .groupBy(inventoryStocks.productId),
    loadProducingBySn(g.enterpriseId),
    loadDailySalesBySn(g.enterpriseId, cfg.stagnantDays),
    loadTemuNetStockBySn(g.enterpriseId),
  ])
  const stockMap = new Map(stockRows.map((r) => [r.productId, r.qty]))
  const outOfStock: string[] = []
  const restock: string[] = []
  const stagnant: string[] = []
  for (const p of products) {
    const { status } = deriveStockStatus({
      productionState: p.state,
      totalQty: stockMap.get(p.id) ?? 0,
      temuNetStock: temuNet.get(normalizeSn(p.code)) ?? 0,
      producingQty: producing.get(p.code)?.remain ?? 0,
      dailySales: blendedDailySales(sales, p.code),
      stagnantWindowQty: stagnantWindowQtyOf(sales, p.code),
      stagnantMaxQty: cfg.stagnantMaxQty,
      thresholdDays: cfg.thresholdDays,
    })
    if (status === "out_of_stock") outOfStock.push(p.code)
    else if (status === "restock") restock.push(p.code)
    else if (status === "stagnant") stagnant.push(p.code)
  }
  return { ok: true as const, outOfStock, restock, stagnant }
}

/** 货号库存趋势（近 N 天两仓合计，基于日快照） */
export async function getProductTrendAction(productId: string, days = 30) {
  const g = await requireInventory()
  if (!g.ok) return { ok: false as const, error: g.error }
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)
  const rows = await db
    .select({
      day: inventorySnapshots.day,
      qty: sql<number>`coalesce(sum(${inventorySnapshots.qty}), 0)::int`,
    })
    .from(inventorySnapshots)
    .where(
      and(
        eq(inventorySnapshots.enterpriseId, g.enterpriseId),
        eq(inventorySnapshots.productId, productId),
        gte(inventorySnapshots.day, since),
      ),
    )
    .groupBy(inventorySnapshots.day)
    .orderBy(asc(inventorySnapshots.day))
  return { ok: true as const, points: rows.map((r) => ({ day: String(r.day), qty: r.qty })) }
}

/* ─── 库存分析页 ─── */

const analysisQuerySchema = z.object({
  window: z.union([z.literal(7), z.literal(14), z.literal(30)]).default(30),
})

export type { AnalysisFlowTypeRow, AnalysisTopSalesRow, AnalysisPendingRow, AnalysisTreemapRow } from "@/server/services/inventory-analysis"

export async function getInventoryAnalysisAction(input: unknown = {}) {
  const g = await requireInventory()
  if (!g.ok) return { ok: false as const, error: g.error }
  const q = analysisQuerySchema.safeParse(input)
  if (!q.success) return { ok: false as const, error: "参数错误" }
  return readInventoryAnalysis(g.enterpriseId, q.data.window)
}
