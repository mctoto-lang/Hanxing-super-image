import { toBjDay } from "@/lib/temu-bj-day"
import { addDays } from "./production-operations"
import type { InventoryTx } from "./inventory-core"
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { inventoryProducts, inventoryStocks } from "@/db/schema"
import { loadProducingBySn } from "./inventory-analysis"
import {
  blendedDailySales,
  deriveStockStatus,
  getInventoryStatusConfig,
  loadDailySalesBySn,
  loadTemuNetStockBySn,
  normalizeSn,
  stagnantWindowQtyOf,
} from "@/server/services/inventory-core"

/** 建议量取整：max(建议, MOQ) → 装箱数向上取整 → 卡库存上限 */
function roundUpSuggest(
  raw: number,
  moq: number | null,
  cartonQty: number | null,
  upper: number | null,
  have: number,
): number {
  if (raw <= 0) return 0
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
  temuStock: number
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
  confirmationReasons: string[]
  /** 滞销（判定窗销量 ≤ 上限且有库存；与六态同口径 deriveStockStatus） */
  stagnant: boolean
  /** 预计到货（今天+生产周期） */
  expectedDate: string | null
}

export async function readReplenishmentAdvice(enterpriseId: string, bufferDays: number,
  filter: { ids?: string[]; code?: string; after?: string; limit?: number } = {},
  reader: Pick<InventoryTx, "select" | "selectDistinct" | "selectDistinctOn"> = db, today = toBjDay(new Date())) {
  const products = await reader
    .select()
    .from(inventoryProducts)
    .where(and(eq(inventoryProducts.enterpriseId, enterpriseId), eq(inventoryProducts.productionState, "active"),
      filter.ids ? inArray(inventoryProducts.id, filter.ids) : undefined,
      filter.code ? eq(inventoryProducts.productCode, filter.code) : undefined,
      filter.after ? gt(inventoryProducts.productCode, filter.after) : undefined))
    .orderBy(asc(inventoryProducts.productCode))
    .limit(filter.limit ?? 2147483647)
  const cursor = filter.limit && products.length === filter.limit ? products.at(-1)?.productCode : undefined
  if (products.length === 0) return { ok: true as const, rows: [] as ReplenishAdviceRow[], bufferDays, cursor }
  const codes = filter.code || filter.ids || filter.limit ? products.map(p => p.productCode) : undefined
  const ids = products.map((p) => p.id)

  const cfg = await getInventoryStatusConfig(enterpriseId, reader)
  const [stockRows, producing, sales, temuNet] = await Promise.all([
    reader
      .select({
        productId: inventoryStocks.productId,
        qty: sql<number>`coalesce(sum(${inventoryStocks.qty}), 0)::int`,
      })
      .from(inventoryStocks)
      .where(
        and(eq(inventoryStocks.enterpriseId, enterpriseId), inArray(inventoryStocks.productId, ids)),
      )
      .groupBy(inventoryStocks.productId),
    loadProducingBySn(enterpriseId, reader, codes ? ids : undefined),
    loadDailySalesBySn(enterpriseId, cfg.stagnantDays, reader, codes),
    loadTemuNetStockBySn(enterpriseId, reader, codes),
  ])
  const stockMap = new Map(stockRows.map((r) => [r.productId, r.qty]))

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
      targetQty = Math.ceil(dailySales * (lead + bufferDays))
      rawSuggest = targetQty - totalQty - producingQty - temuStock
    }
    if (rawSuggest <= 0 && !stagnant) continue

    const suggestQty = roundUpSuggest(rawSuggest, p.moq, p.cartonQty, p.stockUpper, totalQty + producingQty + temuStock)
    const confirmationReasons: string[] = []
    if (suggestQty > 0) {
      if (stagnant) confirmationReasons.push("滞销")
      if (p.moq && suggestQty < p.moq) confirmationReasons.push("未达起订量")
      if (p.cartonQty && suggestQty % p.cartonQty !== 0) confirmationReasons.push("未满整箱")
    }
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
      temuStock,
      targetQty,
      suggestQty, confirmationReasons, stagnant,
      expectedDate: addDays(today, p.leadTimeDays),
    })
  }
  return { ok: true as const, rows, bufferDays, cursor }
}

/** 按货号游标分段计算，只有真正产生建议的行才占用 MCP 页码。 */
export async function advicePage(enterpriseId: string, days: number, code: string | undefined, page: number, limit: number) {
  let after: string | undefined
  let skip = (page - 1) * limit
  const items: ReplenishAdviceRow[] = []
  do {
    const result = await readReplenishmentAdvice(enterpriseId, days, { code, after, limit: Math.max(64, limit) })
    for (const row of result.rows) {
      if (skip > 0) { skip--; continue }
      if (items.length === limit) return { bufferDays: days, items, nextPage: page + 1 }
      items.push(row)
    }
    after = result.cursor
  } while (after)
  return { bufferDays: days, items, nextPage: null }
}
