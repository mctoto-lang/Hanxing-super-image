"use server"

import { and, asc, eq, gte, inArray, sql } from "drizzle-orm"
import { loadProducingBySn, readInventoryAnalysis } from "@/server/services/inventory-analysis"
import { z } from "zod"
import { db } from "@/db/client"
import {
  inventoryFactories,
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

/** 在产量按货号：余量（数量−已入库−已直发）+ 未完结生产单总量（Σ数量，不减） */
/** 建议量取整：max(建议, MOQ) → 装箱数向上取整 → 卡库存上限 */
function roundUpSuggest(
  raw: number,
  moq: number | null,
  cartonQty: number | null,
  upper: number | null,
  have: number,
): number {
  let v = Math.max(raw, moq ?? 0)
  if (cartonQty && cartonQty > 0) v = Math.ceil(v / cartonQty) * cartonQty
  if (upper != null) v = Math.min(v, Math.max(0, upper - have))
  return Math.max(0, v)
}

export type ReplenishAdviceRow = {
  productId: string
  productCode: string
  name: string
  imageUrl: string | null
  totalQty: number
  producingQty: number
  stockUpper: number | null
  moq: number | null
  cartonQty: number | null
  leadTimeDays: number | null
  /** 加权日销（0.7×近7天均+0.3×近30天均；有销速数据时 >0） */
  dailySales: number
  /** 目标覆盖量（销速轨） */
  targetQty: number | null
  suggestQty: number
  /** 滞销（判定窗销量 ≤ 上限且有库存；与六态同口径 deriveStockStatus） */
  stagnant: boolean
  /** 预计到货（今天+生产周期） */
  expectedDate: string | null
}

export async function getReplenishmentAdviceAction(input: unknown = {}) {
  const g = await requireInventory()
  if (!g.ok) return { ok: false as const, error: g.error }
  const q = adviceQuerySchema.safeParse(input)
  if (!q.success) return { ok: false as const, error: "参数错误" }

  const products = await db
    .select()
    .from(inventoryProducts)
    .where(eq(inventoryProducts.enterpriseId, g.enterpriseId))
    .orderBy(asc(inventoryProducts.productCode))
  if (products.length === 0) return { ok: true as const, rows: [] as ReplenishAdviceRow[] }
  const ids = products.map((p) => p.id)

  const cfg = await getInventoryStatusConfig(g.enterpriseId)
  const [stockRows, producing, sales, temuNet] = await Promise.all([
    db
      .select({
        productId: inventoryStocks.productId,
        qty: sql<number>`coalesce(sum(${inventoryStocks.qty}), 0)::int`,
      })
      .from(inventoryStocks)
      .where(
        and(eq(inventoryStocks.enterpriseId, g.enterpriseId), inArray(inventoryStocks.productId, ids)),
      )
      .groupBy(inventoryStocks.productId),
    loadProducingBySn(g.enterpriseId),
    loadDailySalesBySn(g.enterpriseId, cfg.stagnantDays),
    loadTemuNetStockBySn(g.enterpriseId),
  ])
  const stockMap = new Map(stockRows.map((r) => [r.productId, r.qty]))

  const today = new Date()
  const rows: ReplenishAdviceRow[] = []
  for (const p of products) {
    const totalQty = stockMap.get(p.id) ?? 0
    const producingQty = producing.get(p.productCode)?.remain ?? 0
    const temuStock = temuNet.get(normalizeSn(p.productCode)) ?? 0
    const dailySales = blendedDailySales(sales, p.productCode)
    // 滞销标记（清仓视角）：与预警处同口径 deriveStockStatus（窗口销量 ≤ 上限即滞销）
    const stagnantQty = stagnantWindowQtyOf(sales, p.productCode)
    const stagnant =
      deriveStockStatus({
        productionState: p.productionState,
        totalQty,
        temuNetStock: temuStock,
        producingQty,
        dailySales,
        stagnantWindowQty: stagnantQty,
        stagnantMaxQty: cfg.stagnantMaxQty,
        thresholdDays: cfg.thresholdDays,
      }).status === "stagnant"

    // 仅「持续生产」货号生成建议（停止生产=售罄即停产不补货）；
    // 销速单轨——无销速数据不出建议（滞销行除外）
    if (p.productionState !== "active") continue

    let targetQty: number | null = null
    let rawSuggest = 0
    if (dailySales > 0) {
      const lead = p.leadTimeDays ?? 0
      targetQty = Math.ceil(dailySales * (lead + q.data.bufferDays))
      rawSuggest = targetQty - totalQty - producingQty - temuStock
    }
    if (rawSuggest <= 0 && !stagnant) continue

    const expected = new Date(today.getTime() + (p.leadTimeDays ?? 0) * 86400000)
      .toISOString()
      .slice(0, 10)
    rows.push({
      productId: p.id,
      productCode: p.productCode,
      name: p.name,
      imageUrl: p.imageUrl,
      totalQty,
      producingQty,
      stockUpper: p.stockUpper,
      moq: p.moq,
      cartonQty: p.cartonQty,
      leadTimeDays: p.leadTimeDays,
      dailySales,
      targetQty,
      suggestQty: roundUpSuggest(
        rawSuggest,
        p.moq,
        p.cartonQty,
        p.stockUpper,
        totalQty + producingQty + temuStock,
      ),
      stagnant,
      expectedDate: expected,
    })
  }
  return { ok: true as const, rows, bufferDays: q.data.bufferDays }
}

/** 补货建议批量生成生产单（每行一单，统一工厂；日期=今天） */
export async function createProductionOrdersFromAdviceAction(input: {
  factoryId: string
  items: Array<{ productId: string; qty: number }>
}) {
  const g = await requireInventory()
  if (!g.ok) return { ok: false as const, error: g.error }
  if (!input?.factoryId || !Array.isArray(input.items) || input.items.length === 0) {
    return { ok: false as const, error: "请选择工厂并勾选建议行" }
  }
  // 工厂归属预检（防跨租户 factoryId 把生产单挂到他企业工厂）
  const [factory] = await db
    .select({ id: inventoryFactories.id })
    .from(inventoryFactories)
    .where(
      and(
        eq(inventoryFactories.id, input.factoryId),
        eq(inventoryFactories.enterpriseId, g.enterpriseId),
      ),
    )
    .limit(1)
  if (!factory) return { ok: false as const, error: "工厂不存在" }
  const today = new Date().toISOString().slice(0, 10)
  let created = 0
  for (const item of input.items.slice(0, 100)) {
    const qty = Math.floor(Number(item.qty))
    if (!Number.isInteger(qty) || qty <= 0) continue
    const [product] = await db
      .select({ id: inventoryProducts.id, leadTimeDays: inventoryProducts.leadTimeDays })
      .from(inventoryProducts)
      .where(
        and(eq(inventoryProducts.id, item.productId), eq(inventoryProducts.enterpriseId, g.enterpriseId)),
      )
      .limit(1)
    if (!product) continue
    const expected =
      product.leadTimeDays != null
        ? new Date(Date.now() + product.leadTimeDays * 86400000).toISOString().slice(0, 10)
        : null
    await db.insert(inventoryProductionOrders).values({
      enterpriseId: g.enterpriseId,
      productId: product.id,
      factoryId: input.factoryId,
      quantity: qty,
      productionDate: today,
      expectedDate: expected,
      note: "补货建议生成",
      createdBy: g.ctx.user.id,
    })
    created++
  }
  return { ok: true as const, created }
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
