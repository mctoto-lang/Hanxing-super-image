import { and, eq, inArray, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { inventoryProducts, inventoryProductionOrders, inventoryStocks } from "@/db/schema/inventory"
import { blendedDailySales, deriveStockStatus, getInventoryStatusConfig, loadDailySalesBySn, loadTemuNetStockBySn,
  normalizeSn, stagnantWindowQtyOf, type StockStatus } from "./inventory-core"

export type InventoryOverviewRow = {
  id: string
  productCode: string
  name: string
  imageUrl: string | null
  cartonQty: number | null
  leadTimeDays: number | null
  stockUpper: number | null
  moq: number | null
  barcodePrePasted: boolean
  productionState: "active" | "stopped"
  shipState: "auto" | "manual"
  note: string | null
  totalQty: number
  /** 主仓库存（单仓制出入库/调整的写入口径；历史义乌仓行不计入） */
  mainQty: number
  /** 在产余量 = Σ(数量−已入库−直发) 未完结生产单 */
  producingQty: number
  /** TEMU 净库存（仓内−待发货；归一化货号聚合，0089 起有值） */
  temuStock: number
  /** 加权日销 = 0.7×近7天均 + 0.3×近30天均（无销速=0） */
  dailySales: number
  /** 可售天数 = (仓库+TEMU净+在产)÷日销（无销速=null） */
  availableDays: number | null
  /** 六态：正常/补货/缺货/滞销/停产/清仓（详见 inventory-core deriveStockStatus） */
  status: StockStatus
  stagnantWindowQty: number | null
}

export async function inventoryOverviewRows(enterpriseId: string, products: (typeof inventoryProducts.$inferSelect)[], mainWhId: string | null) {
  const cfg = await getInventoryStatusConfig(enterpriseId)
  if (products.length === 0) {
    return {
      ok: true as const,
      rows: [] as InventoryOverviewRow[],
      ...cfg,
    }
  }

  const ids = products.map((p) => p.id)
  const [stockRows, producingRows, sales, temuNet] = await Promise.all([
    db
      .select({
        productId: inventoryStocks.productId,
        total: sql<number>`coalesce(sum(${inventoryStocks.qty}), 0)::int`,
        mainTotal: sql<number>`coalesce(sum(${inventoryStocks.qty}) filter (where ${inventoryStocks.warehouseId} = ${mainWhId}), 0)::int`,
      })
      .from(inventoryStocks)
      .where(
        and(
          eq(inventoryStocks.enterpriseId, enterpriseId),
          inArray(inventoryStocks.productId, ids),
        ),
      )
      .groupBy(inventoryStocks.productId),
    db
      .select({
        productId: inventoryProductionOrders.productId,
        remain: sql<number>`coalesce(sum(${inventoryProductionOrders.quantity} - ${inventoryProductionOrders.shippedQty} - ${inventoryProductionOrders.directQty}), 0)::int`,
      })
      .from(inventoryProductionOrders)
      .where(
        and(
          eq(inventoryProductionOrders.enterpriseId, enterpriseId),
          inArray(inventoryProductionOrders.status, [
            "materials_pending",
            "producing",
            "factory_shipped",
          ]),
          inArray(inventoryProductionOrders.productId, ids),
        ),
      )
      .groupBy(inventoryProductionOrders.productId),
    loadDailySalesBySn(enterpriseId, cfg.stagnantDays),
    loadTemuNetStockBySn(enterpriseId),
  ])

  const stockMap = new Map(stockRows.map((r) => [r.productId, r]))
  const producingMap = new Map(producingRows.map((r) => [r.productId, r.remain]))

  const rows: InventoryOverviewRow[] = products.map((p) => {
    const totalQty = stockMap.get(p.id)?.total ?? 0
    const mainQty = stockMap.get(p.id)?.mainTotal ?? 0
    const producingQty = producingMap.get(p.id) ?? 0
    const snKey = normalizeSn(p.productCode)
    const temuStock = temuNet.get(snKey) ?? 0
    const dailySales = blendedDailySales(sales, p.productCode)
    const { status, availableDays } = deriveStockStatus({
      productionState: p.productionState,
      totalQty,
      temuNetStock: temuStock,
      producingQty,
      dailySales,
      stagnantWindowQty: stagnantWindowQtyOf(sales, p.productCode),
      stagnantMaxQty: cfg.stagnantMaxQty,
      thresholdDays: cfg.thresholdDays,
    })
    return {
      id: p.id,
      productCode: p.productCode,
      name: p.name,
      imageUrl: p.imageUrl,
      cartonQty: p.cartonQty,
      leadTimeDays: p.leadTimeDays,
      stockUpper: p.stockUpper,
      moq: p.moq,
      barcodePrePasted: p.barcodePrePasted,
      productionState: p.productionState,
      shipState: p.shipState,
      note: p.note,
      totalQty,
      mainQty,
      producingQty,
      temuStock,
      dailySales,
      availableDays,
      status,
      stagnantWindowQty: stagnantWindowQtyOf(sales, p.productCode),
    }
  })

  return { ok: true as const, rows, ...cfg }
}
