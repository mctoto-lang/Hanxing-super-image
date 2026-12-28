import { randomUUID } from "node:crypto"
import { and, eq, inArray, sql } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { db } from "@/db/client"
import { enterprises, inventoryDirectShips, inventoryFactories, inventoryMovements, inventoryProductionOrders, inventoryProducts,
  inventorySnapshots, inventoryStocks, inventoryWarehouses, openConnections, openStoreGrants, openTemuAppGrants, productionWaybills,
  systemSettings, users, type ModuleName, temuApps, temuProducts, temuSalesOverviews, temuShipOrders, temuSkuMaps, temuStores } from "@/db/schema"
import { POST as mcpPost } from "@/app/api/open/mcp/route"
import { GET, POST } from "@/app/api/open/v1/[...path]/route"
import { getReplenishmentAdviceAction, getInventoryAnalysisAction } from "@/server/actions/inventory-analysis"
import { getInventoryOverviewAction, searchProductsAction } from "@/server/actions/inventory"
import { permissionGroups, openOperations, receiptRequests } from "@/db/schema"
import { listProductionReviews, decideProductionReview } from "@/server/actions/production-review"
import { reviewProductionReceipt } from "@/server/services/open-platform/production-review"
import { permissionSummary } from "@/server/services/open-platform/permission-summary"
import { changeLogistics, logisticsHistory, previewLogistics } from "@/lib/open-platform/shipment-logistics"
import { processOpenTemuQueueOnce } from "@/server/services/open-platform/temu-write-worker"
import { temuLogisticsConfig } from "@/db/schema/temu"
import { setOpenConnectionScopes, revokeOpenConnection, deleteOpenConnection, setReceiptApprovers, setOpenConnectionEnabled, updateOpenGrantMatrix, listOpenCalls } from "@/server/actions/open-platform"
import { mcpTemuTools, mcpInventoryTools, adviceScope, receiptRequestScope } from "@/lib/open-platform/mcp-business"
import { businessExamples } from "@/lib/open-platform/documentation"
import { addDirectShipAction, createProductionOrderAction, updateProductionOrderAction, deleteProductionOrderAction,
  receiveProductionAction, getProductionOrderDetailAction, listProductionOrdersAction } from "@/server/actions/inventory-production"
import { productionReadScope } from "@/lib/open-platform/inventory-catalog"
import { reconcileAction } from "@/lib/open-platform/shipment-reconciliation"
import { reconcileShipmentStock } from "@/server/services/open-platform/shipment-reconciliation"
import { getOperationReceipt } from "@/server/services/open-platform/operation-receipts"
import { keyDigest, newConnectionKey, type OpenRequest } from "@/server/services/open-platform/access"
import { encrypt } from "@/lib/crypto"
import { encryptTemuSecret } from "@/lib/temu-api/app-config"
import { toBjDay } from "@/lib/temu-bj-day"
import { redis } from "@/lib/redis"
import type { TemuAction } from "@/lib/open-platform/temu-catalog"

const session = vi.hoisted(() => ({ id: "" }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => ({ user: { id: session.id } }) }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))
const tenants: string[] = []
const connections: string[] = []
let enterpriseId: string, main: string, legacy: string, factoryId: string, foreignOrder: string
let storeA: string, storeB: string, storeC: string, reader: string, planner: string, writer: string
const tokenA = "fixture-a-" + randomUUID(), tokenB = "fixture-b-" + randomUUID()

async function connection(scopes: string[], grants: { storeId: string; action: TemuAction }[] = []) {
  const key = newConnectionKey()
  const [row] = await db.insert(openConnections).values({ enterpriseId, name: "测试连接", scopes, createdBy: randomUUID(), keyHash: keyDigest(key) }).returning()
  connections.push(row!.id)
  if (grants.length) await db.insert(openStoreGrants).values(grants.map(g => ({ ...g, enterpriseId, connectionId: row!.id })))
  return { id: row!.id, key }
}
async function rest(key: string, path: string, input?: object) {
  const request = new Request("http://localhost:3000/api/open/v1/" + path, { method: input ? "POST" : "GET",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: input ? JSON.stringify(input) : undefined })
  const res = await (input ? POST : GET)(request, { params: Promise.resolve({ path: path.split("?")[0]!.split("/") }) })
  return { status: res.status, ...await res.json() }
}
async function mcp(key: string, name?: string, args: object = {}) {
  const req = new Request("http://localhost:3000/api/open/mcp", { method: "POST", headers: {
    Authorization: "Bearer " + key, Accept: "application/json, text/event-stream", "Content-Type": "application/json",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list", params: name ? { name, arguments: args } : {} }) })
  const res = await mcpPost(req)
  const body = await res.text()
  return JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? body.split(/\r?\n/).find(line => line.startsWith("data:"))!.slice(5) : body).result
}
async function stock(code: string, qty: number) {
  const [row] = await db.insert(inventoryProducts).values({ enterpriseId, productCode: code, name: "测试款 " + code }).returning()
  await db.insert(inventoryStocks).values({ enterpriseId, productId: row!.id, warehouseId: main, qty })
  return row!.id
}
async function ship(storeId: string, sn: string, overrides: Partial<typeof temuShipOrders.$inferInsert> = {}) {
  await db.insert(temuShipOrders).values({ storeId, deliveryOrderSn: sn, status: 1, capturedAt: new Date(), contentHash: randomUUID(),
    skcExtCode: "TEST-SHIP", deliverSkcNum: 3, deliverPackageNum: 1, deliverTime: new Date("2026-01-04T16:00:00Z"), ...overrides })
}
beforeAll(async () => {
  const [own, foreign] = await db.insert(enterprises).values(["本企业", "外企业"].map(name => ({ name, slug: randomUUID(),
    enabledModules: ["inventory","open_platform","temu","temu_ship","temu_products","temu_purchase"] satisfies ModuleName[] }))).returning()
  tenants.push(own!.id, foreign!.id)
  enterpriseId = own!.id
  const [owner] = await db.insert(users).values({ enterpriseId, username: randomUUID(), passwordHash: "test", enterpriseRole: "owner" }).returning()
  session.id = owner!.id
  const wh = await db.insert(inventoryWarehouses).values([{ enterpriseId, code: "main", name: "主仓" }, { enterpriseId, code: "yiwu", name: "历史仓" }]).returning()
  main = wh[0]!.id; legacy = wh[1]!.id
  const factories = await db.insert(inventoryFactories).values(tenants.map(id => ({ enterpriseId: id, code: "F1", name: "样品厂" }))).returning()
  factoryId = factories[0]!.id
  const [foreignProduct] = await db.insert(inventoryProducts).values({ enterpriseId: foreign!.id, productCode: "000731", name: "外企业商品" }).returning()
  const [order] = await db.insert(inventoryProductionOrders).values({ enterpriseId: foreign!.id, factoryId: factories[1]!.id,
    productId: foreignProduct!.id, quantity: 1000, productionDate: "2026-01-01" }).returning()
  foreignOrder = order!.id
  const [app] = await db.insert(temuApps).values({ enterpriseId, name: "测试应用", appKey: "fixture", appSecretEncrypted: encryptTemuSecret("test-key") }).returning()
  const stores = await db.insert(temuStores).values([tokenA, tokenB, "unselected"].map((t, i) => ({ enterpriseId, name: "测试店" + i,
    appId: app!.id, accessTokenEncrypted: encrypt(t), tokenState: "active" as const }))).returning()
  ;[storeA, storeB, storeC] = stores.map(s => s.id) as [string, string, string]
  reader = (await connection(["inventory.read"])).key
  planner = (await connection([productionReadScope])).key
  writer = (await connection(["inventory.inbound", "inventory.outbound"])).key
})
afterEach(() => vi.unstubAllGlobals())
afterAll(async () => {
  if (connections.length) await redis.del(...connections.map(id => "hanxing:open:" + id + ":rate"))
  if (session.id) await db.delete(users).where(eq(users.id, session.id))
  if (tenants.length) await db.delete(enterprises).where(inArray(enterprises.id, tenants))
})

describe("库存与履约的开放平台验收", () => {
  it("独立生产授权、分页、同款分批、逐笔直发和入库、显式物流刷新及撤权", async () => {
    const id = await stock("P100", 60)
    const [first, second] = await db.insert(inventoryProductionOrders).values([
      { enterpriseId, productId: id, factoryId, quantity: 100, directQty: 50, shippedQty: 40, status: "factory_shipped" as const,
        productionDate: "2026-03-02", expectedDate: "2026-03-10", auxBarcode: true, note: "第一批" },
      { enterpriseId, productId: id, factoryId, quantity: 12, productionDate: "2026-03-01" },
      { enterpriseId, productId: id, factoryId, quantity: 1, status: "finished" as const, productionDate: "2026-03-01" },
    ]).returning()
    const [, direct] = await db.insert(inventoryDirectShips).values([
      { enterpriseId, productId: id, orderId: first!.id, destType: "temu" as const, qty: 30, shipDate: "2026-03-03", temuRef: "TEMU-30" },
      { enterpriseId, productId: id, orderId: first!.id, destType: "warehouse" as const, warehouseId: main, qty: 20, shipDate: "2026-03-04" },
    ]).returning()
    await db.insert(inventoryMovements).values([
      { type: "production_in" as const, refType: "production_order", refId: first!.id, qtyChange: 15, qtyBefore: 20, qtyAfter: 35 },
      { type: "production_in" as const, refType: "production_order", refId: first!.id, qtyChange: 25, qtyBefore: 35, qtyAfter: 60 },
      { type: "factory_direct" as const, refType: "direct_ship", refId: direct!.id, qtyChange: 20, qtyBefore: 0, qtyAfter: 20 },
      { type: "reversal" as const, refType: "production_order", refId: second!.id, qtyChange: -1, qtyBefore: 61, qtyAfter: 60 },
    ].map(row => ({ ...row, enterpriseId, productId: id, warehouseId: main })))
    const network = vi.fn(async () => Response.json({ error_code: 0, result: { status: "1", list: [{ datetime: "2026-03-05 09:00:00", remark: "运输中" }] } }))
    vi.stubGlobal("fetch", network)
    expect((await mcp(planner)).tools.map((t: {name: string}) => t.name).sort()).toEqual([
      "access_get_scope","inventory_get_production_order","inventory_list_production_orders","inventory_refresh_production_logistics"])
    expect((await rest(planner, "access")).data.warehouse).toBeNull()
    expect((await rest(reader, "inventory/production-orders")).status).toBe(403)
    const path = "inventory/production-orders?factoryId=" + factoryId + "&productCode=P100&limit=1"
    expect((await rest(planner, path)).data).toMatchObject({ total: 2, nextPage: 2, items: [{ orderId: first!.id }] })
    expect((await rest(planner, path + "&page=2")).data.items[0].orderId).toBe(second!.id)
    expect((await rest(planner, path + "&group=archived")).data.total).toBe(1)
    const detailPath = "inventory/production-order?orderId=" + first!.id
    const data = (await mcp(planner, "inventory_get_production_order", { orderId: first!.id })).structuredContent.data
    expect(data).toMatchObject({ order: { directQty: 50, shippedQty: 40, remainQty: 10, aux: { barcode: true } },
      product: { productCode: "P100" }, factory: { name: "样品厂" }, logistics: { waybill: null } })
    const site = await getProductionOrderDetailAction(first!.id)
    const page = await listProductionOrdersAction({ factoryId, group:"open", q:"P100" })
    if (!site.ok || !page.ok) throw Error("站内生产单样单不可读")
    expect(page.rows.map(r => r.id)).toEqual([first!.id,second!.id])
    expect(site.movements.map(m => m.id).sort()).toEqual(data.movements.map((m: {id: string}) => m.id).sort())
    expect(data.directShips).toHaveLength(2)
    expect(data.movements.map((m: {change: number}) => m.change).sort((a: number,b: number) => a-b)).toEqual([15,20,25])
    expect((await rest(planner, "inventory/production-order?orderId=" + foreignOrder)).status).toBe(404)
    await db.insert(systemSettings).values({ enterpriseId, key: "logistics_query", value: { enabled: true, value: encrypt("fixture-juhe") } })
    await db.insert(productionWaybills).values({ enterpriseId, orderId: first!.id, carrier: "ems", trackingNo: "TEST123" })
    expect((await rest(planner, detailPath)).data.logistics.waybill).toMatchObject({ checkedAt: null })
    expect(network).not.toHaveBeenCalled()
    const refresh = () => rest(planner, "inventory/production-order/logistics/refresh", { orderId: first!.id })
    const success = (await refresh()).data
    expect(success).toMatchObject({ refreshed: true, logistics: { waybill: { trace: { events: [{ description: "运输中" }] } } } })
    expect(network).toHaveBeenCalledTimes(1)
    network.mockRejectedValueOnce(new Error("mock timeout"))
    expect((await refresh()).data).toMatchObject({ refreshed: false, logistics: { waybill: { checkedAt: success.logistics.waybill.checkedAt, trace: success.logistics.waybill.trace } } })
    await db.update(openConnections).set({ scopes: [] }).where(eq(openConnections.keyHash, keyDigest(planner)))
    expect((await rest(planner, detailPath)).status).toBe(403)
    expect((await mcp(planner)).tools.map((t: {name: string}) => t.name)).toEqual(["access_get_scope"])
  })

  it("老库存权限读取企业合计、条码原文、最近 20 条和近 30 个北京日分析", async () => {
    const productId = await stock("000731", 35)
    const today = toBjDay(new Date())
    await db.insert(inventoryStocks).values({ enterpriseId, productId, warehouseId: legacy, qty: 5 })
    await db.insert(inventoryProductionOrders).values({ enterpriseId, productId, factoryId, quantity: 10, directQty: 3, shippedQty: 2, productionDate: today })
    await db.insert(temuSalesOverviews).values({ storeId: storeA, productSn: "000731", skcId: "123", capturedAt: new Date(),
      capturedDay: today, contentHash: randomUUID(), todaySalesVolume: 4, warehouseAvailableStock: 7 })
    await db.insert(inventoryMovements).values(Array.from({ length: 25 }, (_, i) => ({ enterpriseId, productId, warehouseId: main,
      type: "manual_in" as const, qtyBefore: i + 10, qtyChange: 1, qtyAfter: i + 11, reason: "记录 " + i,
      createdAt: new Date(Date.parse(today + "T00:00:01+08:00") + i * 1000) })))
    await db.insert(inventorySnapshots).values({ enterpriseId, productId, warehouseId: main, day: today, qty: 35 })
    const stockData = (await rest(reader, "inventory/stock?productCode=000731")).data
    expect(stockData.item).toMatchObject({ productCode: "000731", enterpriseBarcode: "000731", quantity: 35, totalQty: 40, producingQty: 5,
      temuStock: 7, dailySales: 4, availableDays: 13, availableDaysReason: null, statusLabel: expect.any(String), statusReason: expect.any(String) })
    const overview = await getInventoryOverviewAction({ q: "000731" })
    if (!overview.ok) throw Error(overview.error)
    expect(overview.rows[0]).toMatchObject({ mainQty: stockData.item.quantity, totalQty: stockData.item.totalQty,
      producingQty: stockData.item.producingQty, availableDays:stockData.item.availableDays, status:stockData.item.status })
    expect(stockData.temuBarcodes).toEqual([])
    const originalBarcode = stockData.item.enterpriseBarcode
    await db.update(inventoryProducts).set({barcodePrePasted: !stockData.item.barcodePrePasted, note:"档案修改无库存流水"}).where(eq(inventoryProducts.id,productId))
    expect((await rest(reader,"inventory/stock?productCode=000731")).data.item).toMatchObject({
      enterpriseBarcode:originalBarcode, barcodePrePasted:!stockData.item.barcodePrePasted })
    expect(stockData.recentMovements).toHaveLength(20)
    expect(stockData.recentMovements[19].reason).toBe("记录 5")
    const movement = (await rest(reader, "inventory/movements?productCode=000731&dateFrom=" + today + "&dateTo=" + today + "&limit=20&page=2")).data
    expect(movement).toMatchObject({ total: 25, inQty: 25, netChange: 25, currentQuantity: 40, nextPage: null })
    expect(movement.items).toHaveLength(5)
    const analysis = (await mcp(reader, "inventory_get_analysis")).structuredContent.data
    const dashboard = await getInventoryAnalysisAction()
    if (!dashboard.ok) throw Error(dashboard.error)
    expect(analysis.trend).toEqual(dashboard.trend)
    expect(analysis.flowDaily).toEqual(dashboard.flowDaily)
    expect(analysis.statusCounts).toEqual(dashboard.statusCounts)
    expect(analysis.trend).toContainEqual({ day: today, qty: 35 })
    expect(analysis.distribution).toContainEqual(expect.objectContaining({ productCode: "000731", totalQty: 40, producingQty: 5, temuStock: 7 }))
    expect(analysis.missingSnapshotDates).toHaveLength(29)
    expect(analysis.missingSnapshotDates).not.toContain(today)
    expect((await rest(writer, "inventory/analysis")).status).toBe(403)
  })

  it("整批不足回滚、同号并发不重扣、实收分次退货与流水回执", async () => {
    await stock("BATCH-A",10); await stock("BATCH-B",2)
    const operationId = randomUUID()
    const items = [{ productCode: "BATCH-A", quantity: 6 }, { productCode: "BATCH-B", quantity: 3 }]
    const path = "inventory/outbound/batch"
    const rejected = await rest(writer, path, { operationId, reason: "交接", items })
    expect(rejected).toMatchObject({ status: 409, error: { code: "insufficient_stock", message: expect.stringContaining("缺 1 件") } })
    const balance = async (code: string) => (await rest(reader, "inventory/stock?productCode=" + code)).data.item.quantity
    expect(await balance("BATCH-A")).toBe(10)
    expect(await balance("BATCH-B")).toBe(2)
    const approved = { operationId: randomUUID(), reason: "交接", items: [items[0]!, { productCode: "BATCH-B", quantity: 2 }] }
    const [a,b] = await Promise.all([rest(writer, path, approved), mcp(writer, "inventory_batch_outbound", approved)])
    expect(b.structuredContent.data).toEqual(a.data)
    expect(a.data.items).toMatchObject([{ before: 10, change: -6, after: 4 },{ before: 2, change: -2, after: 0 }])
    expect(new Set(a.data.items.map((m: {movementId: string}) => m.movementId)).size).toBe(2)
    expect((await rest(writer, "operations/receipt?operationId=" + approved.operationId)).data.receipt).toEqual(a.data)
    expect((await rest(writer, path, { ...approved, operationId: randomUUID(), items: Array(101).fill(items[0]) })).status).toBe(400)
    await stock("RETURN",10)
    const first = { operationId: randomUUID(), productCode: "RETURN", quantity: 3, reason: "退供实收第一批" }
    expect((await rest(reader, "inventory/inbound/return", first)).status).toBe(403)
    expect((await rest(writer, "inventory/inbound/return", first)).data.after).toBe(13)
    expect((await rest(writer, "inventory/inbound/return", first)).data.after).toBe(13)
    expect((await rest(writer, "inventory/inbound/return", { ...first, operationId: randomUUID(), quantity: 2 })).data.after).toBe(15)
    expect((await rest(reader, "inventory/movements?productCode=RETURN&type=return_in")).data).toMatchObject({ total: 2, inQty: 5 })
    expect((await rest(writer, "inventory/inbound/batch", { ...approved, operationId: randomUUID() })).data.items).toMatchObject([{ after: 10 },{ after: 2 }])
  })

  it("北京时间预约与发货统计跨店去重，先按业务日筛选再分页", async () => {
    const queryKey = (await connection([], [storeA, storeB].map(storeId => ({ storeId, action: "temu_list_shipments" })))).key
    const date = "2026-04-06", morning = new Date(date + "T09:00:00+08:00")
    const yesterday = new Date("2026-04-05T10:00:00+08:00"), tomorrow = new Date("2026-04-07T00:00:00+08:00")
    for (const store of [storeA, storeB, storeC]) await ship(store, "TODAY-A", { expectPickUpGoodsTime: morning, deliverTime: yesterday,
      status: 3, capturedAt: store === storeA ? morning : tomorrow, deliverPackageNum: store === storeA ? 9 : 2, expressCompany: "顺丰" })
    await ship(storeA, "TODAY-B", { deliverTime: morning, status: 2 })
    await ship(storeB, "TOMORROW-C", { expectPickUpGoodsTime: tomorrow, deliverTime: morning })
    await ship(storeB, "TODAY-CANCEL", { status: 5, deliverTime: morning })
    await ship(storeB, "TODAY-UNPACKED", { status: 0, deliverTime: morning })
    await ship(storeC, "UNSELECTED", { expectPickUpGoodsTime: morning })
    const path = "temu/shipments?date=" + date + "&storeIds=" + storeA + "&storeIds=" + storeB
    const pickup = (await rest(queryKey, path + "&view=pickup")).data
    expect(pickup).toMatchObject({ total: 1, totalPackages: 2, nextPage: null, items: [
      { storeId: storeB, deliveryOrderSn: "TODAY-A", dateBasis: "pickup", expressCompany: "顺丰", expectPickUpGoodsTime: morning.toISOString() }] })
    const shipping = (await mcp(queryKey, "temu_list_shipments", { date, storeIds: [storeB, storeA], view: "shipping" })).structuredContent.data
    expect(shipping).toMatchObject({ total: 2, totalPackages: 3 })
    expect(shipping.items).toContainEqual(expect.objectContaining({ deliveryOrderSn: "TODAY-B", dateBasis: "packing" }))
    expect((await rest(queryKey, path + "&view=pickup&storeIds=" + storeC)).status).toBe(403)
    for (let i = 0; i < 21; i++) await ship(storeA, "PAGE-" + i, { expectPickUpGoodsTime: morning })
    const p1 = (await rest(queryKey, path + "&view=pickup")).data, p2 = (await rest(queryKey, path + "&view=pickup&page=2")).data
    expect([p1.total,p1.nextPage,p2.nextPage]).toEqual([22,2,null])
    expect(new Set([...p1.items,...p2.items].map(r => r.deliveryOrderSn)).size).toBe(22)
  })

  it("平台码逐店配对官方 SKU 和原始码，包括一 SKU 多码、分页、空结果和单店失败", async () => {
    await stock("H017",3)
    await db.insert(temuProducts).values([{ storeId: storeA, productSn: "H017", productId: "701", productSkcId: "171" },
      { storeId: storeB, productSn: "H017", productId: "702", productSkcId: "172" }])
    await db.insert(temuSkuMaps).values([{ storeId: storeA, skcId: "171", skuId: "1711" }, { storeId: storeB, skcId: "172", skuId: "1721" }])
    const key = (await connection(["inventory.read"], [storeA,storeB,storeC].map(storeId => ({ storeId, action: "temu_list_products" })))).key
    let failB = false
    const calls: Record<string, unknown>[] = []
    const label = (sku: string, code: string, spec: string) => ({ productSkuDTO: { productSkuId: sku, specList: [spec] }, productSkuLabelCodeDTO: { labelCode: code } })
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      calls.push(body)
      expect(body.type).toBe("bg.glo.goods.labelv2.get")
      expect(body.return_data_key).toBeUndefined()
      expect([tokenA,tokenB]).toContain(body.access_token)
      if (body.access_token === tokenB && failB) return Response.json({ success: false, errorCode: 4000000, errorMsg: "测试错误" })
      const a = label("1711","0000910001","黑 S"), b = label("1712","0000910002","黑 M")
      const data = body.access_token === tokenB ? [label("1721","0000920001","红 S")] :
        body.page === 1 ? Array.from({ length: 100 }, (_, i) => i % 2 ? a : b) : [label("1711","0000910003","黑 S")]
      return Response.json({ success: true, errorCode: 1000000, result: { labelCodePageResult: { data, totalCount: body.access_token === tokenB ? 1 : 101 } } })
    })
    const path = "inventory/stock?productCode=H017&storeIds="
    expect((await rest(reader, path + storeA)).status).toBe(403)
    const first = (await rest(key, path + storeA)).data
    expect(first.item.enterpriseBarcode).toBe("H017")
    expect(first.temuBarcodes[0].items).toHaveLength(3)
    expect(first.temuBarcodes[0].items).toContainEqual({ skuId: "1712", labelCode: "0000910002", spec: "黑 M" })
    expect(calls.every(c => c.access_token === tokenA)).toBe(true)
    const both = (await rest(key, path + storeA + "," + storeB + "," + storeC)).data.temuBarcodes
    expect(both).toContainEqual(expect.objectContaining({ storeId: storeB, status: "found", items: [{ skuId: "1721",labelCode: "0000920001",spec: "红 S" }] }))
    expect(both).toContainEqual(expect.objectContaining({ storeId: storeC, status: "no_match" }))
    failB = true
    const partial = (await rest(key, path + storeA + "," + storeB)).data.temuBarcodes
    expect(partial).toContainEqual(expect.objectContaining({ storeId: storeA, status: "found" }))
    expect(partial).toContainEqual(expect.objectContaining({ storeId: storeB, status: "unavailable" }))
  })

  it("补扣强制同连接双授权，跨店物理单并发一次，撤权后不回显流水", async () => {
    await stock("TEST-SHIP",10)
    for (const store of [storeA,storeB]) await ship(store,"MIRROR")
    await ship(storeC,"UNRELATED-CANCELLATION",{ status:5, capturedAt:new Date(Date.now() + 60_000) })
    const path = "temu/shipments/reconcile-stock"
    const grant = (storeId: string) => ({ storeId, action: reconcileAction } as const)
    const onlyStore = await connection([], [grant(storeA)])
    const wrongStore = await connection(["inventory.outbound"], [grant(storeB), { storeId: storeA, action: "temu_list_shipments" }])
    const both = await connection(["inventory.outbound"], [grant(storeA),grant(storeB)])
    const input = (storeId: string) => ({ operationId: randomUUID(), orders: [{ storeId, deliveryOrderSn: "MIRROR" }] })
    for (const invalid of [writer,onlyStore.key,wrongStore.key]) {
      expect((await rest(invalid, path, input(storeA))).status).toBe(403)
      const denied = await mcp(invalid,reconcileAction,input(storeA))
      expect(denied?.structuredContent?.data).toBeUndefined()
    }
    expect((await rest(both.key, path, { operationId: randomUUID(), orders: [{ storeId: storeA, deliveryOrderSn: "NO-SUCH-ORDER" }] })).status).toBe(404)
    const request = { operationId: randomUUID(), orders: [input(storeA).orders[0]!,input(storeB).orders[0]!] }
    const denyNetwork = vi.fn(() => { throw Error("补扣不应请求外部平台") })
    vi.stubGlobal("fetch", denyNetwork)
    const [a,b] = await Promise.all([rest(both.key,path,request),mcp(both.key,reconcileAction,input(storeB))])
    const results = [a.data,b.structuredContent?.data]
    expect(results.map(r => r.items[0].status).sort()).toEqual(["already_deducted","deducted"])
    for (const r of results) {
      expect(r.items).toHaveLength(1)
      expect(r.items[0].movements).toMatchObject([{ before: 10, change: -3, after: 7 }])
    }
    expect((await rest(both.key,path,request)).data).toEqual(a.data)
    expect((await rest(reader,"inventory/stock?productCode=TEST-SHIP")).data.item.quantity).toBe(7)
    expect((await rest(reader,"inventory/movements?type=ship_deduct&refType=ship_order&refId=MIRROR")).data).toMatchObject({ total: 1, outQty: 3 })
    const receiptPath = "operations/receipt?operationId=" + request.operationId
    expect((await rest(both.key,receiptPath)).data).toMatchObject({ state: "succeeded", receipt: a.data })
    await db.delete(openStoreGrants).where(and(eq(openStoreGrants.connectionId,both.id),eq(openStoreGrants.storeId,storeB)))
    expect((await rest(both.key,receiptPath)).status).toBe(403)
    expect(denyNetwork).not.toHaveBeenCalled()
  })

  it("跨店缺口先阻断，逐单区分直发、退回、待确认，多货号能与待核实单并列回查", async () => {
    await stock("SKU-A",5); await stock("SKU-B",4)
    const key = (await connection(["inventory.outbound"], [storeA,storeB].map(storeId => ({ storeId, action: reconcileAction })))).key
    const path = "temu/shipments/reconcile-stock"
    await ship(storeA,"SHORT-A",{ skcExtCode:"SKU-A",deliverSkcNum:3 })
    await ship(storeB,"SHORT-B",{ skcExtCode:"SKU-A",deliverSkcNum:3 })
    const blockedId = randomUUID()
    const blocked = await rest(key,path,{ operationId: blockedId, orders: [{storeId:storeA,deliveryOrderSn:"SHORT-A"},{storeId:storeB,deliveryOrderSn:"SHORT-B"}] })
    expect(blocked.data).toMatchObject({ outcome:"blocked",shortages:[{productCode:"SKU-A",needed:6,available:5}] })
    expect((await rest(key,"operations/receipt?operationId=" + blockedId)).data.state).toBe("rejected")
    expect((await rest(reader,"inventory/stock?productCode=SKU-A")).data.item.quantity).toBe(5)
    for (const sn of ["SHORT-A","SHORT-B"]) {
      expect((await rest(reader,"inventory/movements?type=ship_deduct&refId=" + sn)).data.total).toBe(0)
    }
    await db.insert(temuProducts).values([{storeId:storeA,productId:"901",productSkcId:"911",productSn:"SKU-A"},{storeId:storeA,productId:"902",productSkcId:"912",productSn:"SKU-B"}])
    await db.insert(temuSkuMaps).values([{storeId:storeA,skcId:"911",skuId:"921"},{storeId:storeA,skcId:"912",skuId:"922"}])
    await ship(storeA,"MULTI-CODE",{skcExtCode:"SKU-A",deliverSkcNum:3,raw:{ packageDetailList:[{productSkuId:921,skuNum:1},{productSkuId:922,skuNum:2}] }})
    await ship(storeB,"MISSING-CODE",{skcExtCode:"UNKNOWN"})
    for (const [sn, overrides] of [["DIRECT",{factoryDirect:true}],["RETURNED",{status:4}],["CANCELLED",{status:5}],["UNCONFIRMED",{status:0,deliverTime:null}]] as const) await ship(storeB,sn,overrides)
    const sns = ["MISSING-CODE","DIRECT","RETURNED","CANCELLED","UNCONFIRMED"]
    const id = randomUUID()
    const partial = (await rest(key,path,{operationId:id, orders:[{storeId:storeA,deliveryOrderSn:"MULTI-CODE"},...sns.map(sn => ({storeId:storeB,deliveryOrderSn:sn}))]})).data
    expect(partial.outcome).toBe("partial")
    expect(partial.items[0].movements).toMatchObject([{productCode:"SKU-A",change:-1,after:4},{productCode:"SKU-B",change:-2,after:2}])
    expect(partial.items[1].status).toBe("pending_verification")
    expect(partial.items.slice(2).every((r: {status: string; reason?: string}) => r.status === "skipped" && r.reason)).toBe(true)
    expect((await rest(key,"operations/receipt?operationId="+id)).data).toMatchObject({ state:"uncertain",receipt:partial })
  })

  it("按店过账时平台将后一单改为已取消，首店已扣流水和部分回执一并提交", async () => {
    const code = "RACE-GROUP"
    await stock(code,10)
    await ship(storeA,"GROUP-OK",{skcExtCode:code,deliverSkcNum:2})
    await ship(storeB,"GROUP-CHANGED",{skcExtCode:code,deliverSkcNum:3})
    const key = (await connection(["inventory.outbound"],[storeA,storeB].map(storeId => ({storeId,action:reconcileAction})))).key
    const operationId = randomUUID()
    const input = { operationId, orders:[{storeId:storeA,deliveryOrderSn:"GROUP-OK"},{storeId:storeB,deliveryOrderSn:"GROUP-CHANGED"}] }
    // Hold the second snapshot uncommitted. The precheck sees the old state, then the posting row lock must wait.
    const locked = Promise.withResolvers<number>()
    const commit = Promise.withResolvers<void>()
    const updating = db.transaction(async tx => {
      const [backend] = await tx.execute<{ pid:number }>(sql`select pg_backend_pid() as pid`)
      await tx.update(temuShipOrders).set({status:5}).where(and(eq(temuShipOrders.storeId,storeB),eq(temuShipOrders.deliveryOrderSn,"GROUP-CHANGED")))
      locked.resolve(backend!.pid)
      await commit.promise
    })
    const holder = await locked.promise
    const posting = rest(key,"temu/shipments/reconcile-stock",input)
    try {
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity where datname=current_database() and ${holder}::integer = any(pg_blocking_pids(pid))`)
        expect(waiting.length).toBeGreaterThan(0)
      },{timeout:6000,interval:30})
    } finally {
      commit.resolve()
      await updating
    }
    const { data } = await posting
    expect(data).toMatchObject({outcome:"partial",items:[
      {storeId:storeA,status:"deducted",movements:[{productCode:code,before:10,after:8,change:-2}]},
      {storeId:storeB,status:"pending_verification",reason:expect.stringContaining("状态已变化"),movements:[]},
    ]})
    expect((await rest(key,"operations/receipt?operationId="+operationId)).data).toMatchObject({state:"uncertain",receipt:data})
    expect((await rest(reader,"inventory/movements?productCode="+code)).data).toMatchObject({total:1,currentQuantity:8})
  },12000)

  it("过账复核连接、主仓及应用继承授权，已撤的店铺权限不使用旧请求授权", async () => {
    await stock("REVOKED",10)
    await ship(storeB,"REVOKED-SHIP",{ skcExtCode:"REVOKED" })
    const client = await connection(["inventory.outbound"])
    const [store] = await db.select().from(temuStores).where(eq(temuStores.id,storeB))
    await db.insert(openTemuAppGrants).values({ enterpriseId, connectionId:client.id, appId:store!.appId!, action:reconcileAction })
    const ctx: OpenRequest = { actor:{ enterpriseId,connectionId:client.id,name:"复核测试",scopes:["inventory.outbound","temu.shipments.reconcile_stock"],
      stores:[{id:storeB,name:store!.name,actions:[reconcileAction]}] },action:reconcileAction,target:null,requestId:randomUUID() }
    const orders=[{ storeId:storeB, deliveryOrderSn:"REVOKED-SHIP" }]
    const stale = () => reconcileShipmentStock(ctx,{ operationId:randomUUID(),orders })
    const original = { operationId: randomUUID(), orders }
    const blocked = { operationId: randomUUID(), orders }
    await db.update(temuShipOrders).set({ deliverSkcNum: 11 })
      .where(and(eq(temuShipOrders.storeId, storeB), eq(temuShipOrders.deliveryOrderSn, "REVOKED-SHIP")))
    expect(await reconcileShipmentStock(ctx, blocked)).toMatchObject({ outcome: "blocked" })
    await db.update(temuShipOrders).set({ deliverSkcNum: 3 })
      .where(and(eq(temuShipOrders.storeId, storeB), eq(temuShipOrders.deliveryOrderSn, "REVOKED-SHIP")))
    expect(await reconcileShipmentStock(ctx, original)).toMatchObject({ outcome: "completed" })
    expect((await rest(client.key,"access")).data.stores).toContainEqual(expect.objectContaining({id:storeB,actions:[reconcileAction]}))
    await db.update(openConnections).set({ scopes:[] }).where(eq(openConnections.id,client.id))
    await expect(stale()).rejects.toMatchObject({status:403})
    await db.update(openConnections).set({ scopes:["inventory.outbound"] }).where(eq(openConnections.id,client.id))
    await db.delete(openTemuAppGrants).where(eq(openTemuAppGrants.connectionId,client.id))
    await expect(stale()).rejects.toMatchObject({status:403})
    for (const saved of [original, blocked]) {
      await expect(reconcileShipmentStock(ctx, saved)).rejects.toMatchObject({status:403})
      await expect(getOperationReceipt(ctx, { operationId: saved.operationId })).rejects.toMatchObject({status:403})
    }
    expect((await rest(reader,"inventory/stock?productCode=REVOKED")).data.item.quantity).toBe(7)
    expect((await rest(reader,"inventory/movements?type=ship_deduct&refId=REVOKED-SHIP")).data.total).toBe(1)
  })

  it("运营按今日可发需求核对现货差额，仓库追到在制单、交期及实际收货量", async () => {
    const code = "ROLE-ITEM", productId = await stock(code,50)
    const [order] = await db.insert(inventoryProductionOrders).values({ enterpriseId, productId, factoryId,
      quantity: 45, shippedQty:5, productionDate: "2026-03-01", expectedDate: "2026-03-12", status:"factory_shipped" }).returning()
    await db.insert(temuProducts).values({storeId:storeA,productId:"810", productSkcId:"811",productSn:code})
    const key = (await connection(["inventory.read",productionReadScope],[{storeId:storeA,action:"temu_list_purchase_orders"}])).key
    vi.stubGlobal("fetch", async (_url: unknown, init:RequestInit) => {
      const request = JSON.parse(String(init.body))
      expect(request.type).toBe("bg.glo.purchaseorder.get")
      expect(request.access_token).toBe(tokenA)
      return Response.json({ success:true,errorCode:1000000,result:{total:2,subOrderForSupplierList:[true,null].map((flag,i) => ({
        status:1, productSn:code, productSkcId:811,subPurchaseOrderSn:"ROLE-P-"+i,todayCanDeliver:flag,skuQuantityDetailList:[{productSkuId:812,purchaseQuantity:90,deliverQuantity:10}],
      }))}})
    })
    const args = {storeId:storeA,productCode:code}
    const ready = (await mcp(key,"temu_list_purchase_orders",{...args,deliveryToday:"yes"})).structuredContent.data
    const unknown = (await mcp(key,"temu_list_purchase_orders",{...args,deliveryToday:"unknown"})).structuredContent.data
    const available = (await rest(key,"inventory/stock?productCode="+code)).data
    const batches = (await rest(key,"inventory/production-orders?productCode="+code)).data
    expect(ready.items).toMatchObject([{subPurchaseOrderSn:"ROLE-P-0",purchaseTotal:90,deliverTotal:10}])
    expect(unknown.items).toMatchObject([{subPurchaseOrderSn:"ROLE-P-1",todayCanDeliver:null}])
    expect(ready.items[0].purchaseTotal - ready.items[0].deliverTotal - available.item.quantity).toBe(30)
    expect(batches.items).toMatchObject([{orderId:order!.id, status:"factory_shipped", factoryName:"样品厂", remainQty:40,expectedDate:"2026-03-12"}])
    expect(available.recentMovements).toHaveLength(0)
    expect((await rest(key,"inventory/movements?productCode="+code)).data.total).toBe(0)
  })
})

const requestName = "inventory_request_production_receipt"

async function call(key: string, name: string, args: object = {}) {
  const result = await mcp(key, name, args)
  expect(result, JSON.stringify(result?.content)).toHaveProperty("structuredContent.data")
  return result.structuredContent.data
}

async function ledger(productId: string) {
  return db.select().from(inventoryMovements).where(eq(inventoryMovements.productId, productId))
}

describe("MCP 生产管理与站内确认", () => {
  it("停产后网页和 MCP 均禁止新建，原单可编辑履约，恢复生产后可重新下单", async () => {
    const productCode = "STOPPED-ORDER"
    const productId = await stock(productCode, 3)
    const other = await stock("OTHER-ORDER", 1)
    const { key } = await connection(["inventory.production.create", "inventory.production.materials"])
    const fields = { factoryId, quantity: 12, productionDate: "2026-12-01" }
    const web = { ...fields, productId }
    const create = "inventory_create_production_order"
    const request = { ...fields, productCode, operationId: randomUUID() }
    const old = await call(key, create, request)
    const editable = await createProductionOrderAction({ ...fields, productId: other })
    if (!editable.ok) throw Error(editable.error)
    await db.update(inventoryProducts).set({ productionState: "stopped" }).where(eq(inventoryProducts.id, productId))
    expect(await searchProductsAction({ q: productCode, activeProductionOnly: true })).toMatchObject({ ok: true, rows: [] })
    expect(await searchProductsAction({ q: productCode })).toMatchObject({ rows: [{ id: productId }] })
    expect(await createProductionOrderAction(web)).toMatchObject({ ok: false, error: expect.stringContaining("停产") })
    expect((await updateProductionOrderAction(editable.order.id, web)).ok).toBe(false)
    expect((await mcp(key, create, { ...request, operationId: randomUUID() })).content[0].text).toContain("停产")
    expect(await call(key, create, request)).toEqual(old)
    expect((await updateProductionOrderAction(old.orderId, { ...web, note: "原单继续生产" })).ok).toBe(true)
    await call(key, "inventory_send_production_materials", { orderId: old.orderId, operationId: randomUUID() })
    expect((await receiveProductionAction({ orderId: old.orderId, qty: 12 })).ok).toBe(true)
    await db.update(inventoryProducts).set({ productionState: "active" }).where(eq(inventoryProducts.id, productId))
    expect((await createProductionOrderAction(web)).ok).toBe(true)
    expect((await call(key, create, { ...request, operationId: randomUUID() })).orderId).not.toBe(old.orderId)
  })

  it("首次接单、独立授权、刷新后并发确认、回执和 REST 隔离", { timeout: 20000 }, async () => {
    const productId = await stock("00081", 20)
    const { key, id } = await connection(["inventory.inbound", ...Object.values(mcpInventoryTools).map(t => t.permission)])
    const [saved] = await db.select().from(openConnections).where(eq(openConnections.id, id))
    const summary = await permissionSummary(saved!, enterpriseId, ["inventory","open_platform"])
    const visible = (await mcp(key)).tools.map((t: { name: string }) => t.name)
    expect(visible).toEqual(summary.visible)
    expect(visible).not.toContain("inventory_get_replenishment_advice")
    expect(visible).toContain(requestName)
    const other = await connection([receiptRequestScope])
    expect((await rest(other.key, "access")).data).toMatchObject({ permissions: [], warehouse: null, stores: [] })
    expect((await rest(key, "access")).data.permissions).not.toContain(receiptRequestScope)
    expect((await mcp(other.key, "inventory_inbound")).isError).toBe(true)
    expect((await mcp(writer, requestName)).isError).toBe(true)
    const [disabled] = await db.insert(inventoryFactories).values({ enterpriseId, name: "停用厂", code: "X", enabled: false }).returning()
    const [outside] = await db.select().from(inventoryFactories).where(eq(inventoryFactories.enterpriseId, tenants[1]!))
    expect((await call(key, "inventory_list_factories")).items).toEqual([{ code: "F1", factoryId, name: "样品厂" }])
    const create = { operationId: randomUUID(), productCode: "00081", factoryId, productionDate: "2026-12-01", quantity: 100 }
    for (const change of [{ factoryId: disabled!.id }, { factoryId: outside!.id }, { quantity: 0 }, { quantity: 1.1 }, { productCode: "81" }]) {
      expect((await mcp(key, "inventory_create_production_order", { ...create, ...change, operationId: randomUUID() })).isError).toBe(true)
    }
    const created = await call(key, "inventory_create_production_order", create)
    expect(created.status).toBe("materials_pending")
    expect(await call(key, "inventory_create_production_order", create)).toEqual(created)
    const orderId = created.orderId
    const ship = { operationId: randomUUID(), orderId, shipDate: "2026-12-05", boxQty: 4 }
    expect((await mcp(key, "inventory_register_factory_shipment", ship)).isError).toBe(true)
    expect(await call(key, "inventory_send_production_materials", { orderId, operationId: randomUUID(), auxManual: true })).toMatchObject({ status: "producing" })
    expect(await call(key, "inventory_register_factory_shipment", { ...ship, operationId: randomUUID() })).toMatchObject({ status: "factory_shipped", boxQty: 4 })
    const request = { orderId, operationId: randomUUID(), qty: 40, reason: "首批到货" }
    expect((await mcp(key, requestName, { ...request, operationId: randomUUID() })).content[0].text).toContain("no_approver")
    expect(await setReceiptApprovers(id, [{ kind: "member", subjectId: session.id }])).toMatchObject({ ok: true })
    const pending = await call(key, requestName, request)
    const { applicationId } = pending
    expect(pending.phase).toBe("awaiting_site_review")
    expect(await call(key, requestName, request)).toEqual(pending)
    expect((await mcp(key, requestName, { ...request, qty: 41 })).content[0].text).toContain("operation_conflict")
    expect(await ledger(productId)).toHaveLength(0)
    const lookup = { operationId: request.operationId }
    expect(await call(key, "operations_get_receipt", lookup)).toMatchObject({ state: "pending", receipt: pending })
    expect((await mcp(other.key, "operations_get_receipt", lookup)).isError).toBe(true)
    expect((await rest(key, "operations/receipt?operationId=" + request.operationId)).status).toBe(404)
    const review = await decideProductionReview({ applicationId, decision: "inspect" })
    if (review.kind !== "review") throw Error(JSON.stringify(review))
    expect(review.snapshot).toMatchObject({ stock: 20, remaining: 100 })
    expect(await receiveProductionAction({ orderId, qty: 30 })).toEqual({ ok: true })
    const refresh = await decideProductionReview({ applicationId, decision: "accept", expected: review.snapshot })
    if (refresh.kind !== "review") throw Error(JSON.stringify(refresh))
    expect(refresh).toMatchObject({ refreshed: true, blocked: null, snapshot: { stock: 50, remaining: 70 } })
    const decision = { applicationId, decision: "accept" as const, expected: refresh.snapshot }
    await expect(db.transaction(async tx => {
      expect((await reviewProductionReceipt(tx, enterpriseId, session.id, decision)).kind).toBe("received")
      throw Error("模拟写入失败")
    })).rejects.toThrow("模拟写入失败")
    expect(await ledger(productId)).toHaveLength(1)
    expect((await call(key, "operations_get_receipt", lookup)).state).toBe("pending")
    const [member] = await db.insert(users).values({ enterpriseId, username: randomUUID(), passwordHash: "test" }).returning()
    try {
      expect(await setReceiptApprovers(id, [session.id, member!.id].map(subjectId => ({ kind: "member", subjectId })))).toMatchObject({ ok: true })
      const results = await Promise.allSettled([session.id, member!.id].map(who =>
        db.transaction(tx => reviewProductionReceipt(tx, enterpriseId, who, decision))))
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1)
      expect((await decideProductionReview(decision)).kind).toBe("error")
    } finally { await db.delete(users).where(eq(users.id, member!.id)) }
    const movements = await ledger(productId)
    expect(movements).toHaveLength(2)
    const posted = movements.find(m => m.qtyChange === 40)!
    expect(posted).toMatchObject({ qtyBefore: 50, qtyAfter: 90, type: "production_in" })
    expect((await db.select().from(inventoryProductionOrders).where(eq(inventoryProductionOrders.id, orderId)))[0]).toMatchObject({ shippedQty: 70, createdBy: null })
    const done = await call(key, "operations_get_receipt", lookup)
    expect(done).toMatchObject({ state: "succeeded", receipt: { applicationId, phase: "received", movementId: posted.id } })
    expect(done.receipt).not.toHaveProperty("stock")
    expect(await call(key, requestName, request)).toEqual(done.receipt)
    const logs = (await listOpenCalls(lookup)).rows
    expect(logs.find(l => l.transport === "rest")?.operationReceipt).toBeNull()
    expect(logs.find(l => l.action === requestName)?.operationReceipt).toMatchObject({ phase: "received" })
  })

  it("手工入库与确认共用同一待收量，直发占用余量，删单冲正后保留审批记录", async () => {
    const productId = await stock("RACE-IN", 20)
    const [order] = await db.insert(inventoryProductionOrders).values({ enterpriseId, productId, factoryId, quantity: 100,
      productionDate: "2026-12-01", status: "producing" }).returning()
    const { id, key } = await connection([receiptRequestScope])
    const orderId = order!.id
    expect((await setReceiptApprovers(id, [{ kind: "member", subjectId: session.id }])).ok).toBe(true)
    const request = () => call(key, requestName, { orderId, operationId: randomUUID(), qty: 40, reason: "分批到货" })
    const first = await request()
    const second = await request()
    expect(first.applicationId).not.toBe(second.applicationId)
    expect((await addDirectShipAction({ orderId, shipDate: "2026-12-02", destType: "temu", qty: 20 })).ok).toBe(true)
    const inspect = async (applicationId: string) => {
      const review = await decideProductionReview({ applicationId, decision: "inspect" })
      if (review.kind !== "review") throw Error("没有可核对的申请")
      return { applicationId, expected: review.snapshot, decision: "accept" }
    }
    const a = await inspect(first.applicationId)
    expect(a.expected.remaining).toBe(80)
    expect((await decideProductionReview(a)).kind).toBe("received")
    const b = await inspect(second.applicationId)
    expect(b.expected.remaining).toBe(40)
    const [manual, approval] = await Promise.all([receiveProductionAction({ orderId, qty: 40 }), decideProductionReview(b)])
    expect(Number(manual.ok) + Number(approval.kind === "received")).toBe(1)
    expect((await db.select().from(inventoryProductionOrders).where(eq(inventoryProductionOrders.id, orderId)))[0])
      .toMatchObject({ status: "received", directQty: 20, shippedQty: 80 })
    expect((await ledger(productId)).filter(m => m.type === "production_in")).toHaveLength(2)
    expect(await deleteProductionOrderAction({ orderId, reason: "冲正测试" })).toMatchObject({ ok: true, reversed: 2 })
    const [balance] = await db.select().from(inventoryStocks).where(eq(inventoryStocks.productId, productId))
    expect(balance?.qty).toBe(20)
    expect((await db.select().from(receiptRequests).where(eq(receiptRequests.id, first.applicationId)))[0])
      .toMatchObject({ status: "received", reviewedBy: session.id })
    expect((await decideProductionReview(b)).kind).toBe("error")
    expect(await call(key, "operations_get_receipt", { operationId: second.operationId })).toMatchObject({
      receipt: { phase: manual.ok ? "invalidated" : "received" },
    })
  })

  it("删单与审批并发时冲正已入库数量，同单其余连接的待办失效，重放仍返回历史回执", async () => {
    const productId = await stock("DELETE-RACE", 20)
    const [order] = await db.insert(inventoryProductionOrders).values({ enterpriseId, productId, factoryId, quantity: 100,
      productionDate: "2026-12-01", status: "producing" }).returning()
    const orderId = order!.id
    const a = await connection([receiptRequestScope]), b = await connection([receiptRequestScope])
    for (const c of [a,b]) await setReceiptApprovers(c.id, [{ kind: "member", subjectId: session.id }])
    const request = { orderId, operationId: randomUUID(), qty: 10, reason: "核对待收" }
    const { applicationId } = await call(a.key, requestName, request)
    const waiting = await call(b.key, requestName, request)
    const inspected = await decideProductionReview({ applicationId, decision: "inspect" })
    if (inspected.kind !== "review") throw Error("未取得待办")
    const [removed, decision] = await Promise.all([
      deleteProductionOrderAction({ orderId, reason: "错单" }),
      decideProductionReview({ applicationId, decision: "accept", expected: inspected.snapshot }),
    ])
    expect(removed).toMatchObject({ ok: true, reversed: decision.kind === "received" ? 1 : 0 })
    expect(await call(a.key, requestName, request)).toMatchObject({ phase: decision.kind === "received" ? "received" : "invalidated" })
    expect(await call(b.key, requestName, request)).toMatchObject({ applicationId: waiting.applicationId, phase: "invalidated" })
    expect(await call(b.key, "operations_get_receipt", { operationId: request.operationId })).toMatchObject({
      state: "rejected", receipt: { phase: "invalidated" }, error: { code: "receipt_invalidated", message: "生产单已删除" },
    })
    expect((await listProductionReviews()).items.some(r => r.orderId === orderId)).toBe(false)
    expect((await db.select().from(inventoryStocks).where(eq(inventoryStocks.productId, productId)))[0]?.qty).toBe(20)
  })

  it("旧表单保留新增授权，撤销或删除连接使未完成申请失效", async () => {
    const productId = await stock("REVOKE-IN", 5)
    const [order] = await db.insert(inventoryProductionOrders).values({ enterpriseId, productId, factoryId, quantity: 10,
      productionDate: "2026-12-01", status: "producing" }).returning()
    for (const disable of [revokeOpenConnection, deleteOpenConnection]) {
      const { id, key } = await connection([receiptRequestScope], [{ storeId: storeA, action: "temu_list_stockable_products" }])
      expect((await setOpenConnectionScopes(id, [], [])).ok).toBe(true)
      expect((await call(key, "access_get_scope")).stores[0].actions).toContain("temu_list_stockable_products")
      expect((await setReceiptApprovers(id, [{ kind: "member", subjectId: session.id }])).ok).toBe(true)
      const { applicationId } = await call(key, requestName, { orderId: order!.id, operationId: randomUUID(), qty: 5, reason: "待办" })
      expect((await disable(id)).ok).toBe(true)
      expect((await decideProductionReview({ applicationId, decision: "inspect" })).kind).toBe("error")
      expect((await db.select().from(receiptRequests).where(eq(receiptRequests.id, applicationId)))[0]?.status).toBe("invalidated")
    }
    expect(await ledger(productId)).toHaveLength(0)
  })

  it("权限组与指定成员按连接实时生效，停用暂停，待收不足阻止过账，撤权后重授不恢复", async () => {
    const productId = await stock("GROUP-IN", 20)
    const [order] = await db.insert(inventoryProductionOrders).values({ enterpriseId, productId, factoryId, quantity: 100,
      productionDate: "2026-12-01", status: "producing" }).returning()
    const [group] = await db.insert(permissionGroups).values({ enterpriseId, name: "仓储", allowedPages: ["inventory"] }).returning()
    const [staff] = await db.insert(users).values({ enterpriseId, groupId: group!.id, username: randomUUID(), passwordHash: "test" }).returning()
    const admin = session.id
    const a = await connection([receiptRequestScope]), b = await connection([receiptRequestScope])
    const input = { orderId: order!.id, operationId: randomUUID(), qty: 40, reason: "分批入库" }
    try {
      expect((await setReceiptApprovers(a.id, [{ kind: "group", subjectId: group!.id }])).ok).toBe(true)
      expect((await setReceiptApprovers(b.id, [{ kind: "member", subjectId: admin }])).ok).toBe(true)
      const { applicationId } = await call(a.key, requestName, input)
      const second = await call(b.key, requestName, input)
      const inspect = { applicationId, decision: "inspect" }
      expect((await decideProductionReview(inspect)).kind).toBe("error")
      const pending = async () => (await listProductionReviews()).items.filter(r => r.orderId === order!.id).map(r => r.id)
      expect(await pending()).toEqual([second.applicationId])
      // 同一时间创建的 31 条待办按 UUID 稳定翻页，连接 A 的待办对当前账号不可见。
      const [base] = await db.select().from(receiptRequests).where(eq(receiptRequests.id, second.applicationId))
      const [op] = await db.select().from(openOperations).where(and(eq(openOperations.connectionId, b.id),
        eq(openOperations.operationId, input.operationId)))
      const ids = Array.from({ length: 30 }, () => randomUUID())
      await db.insert(openOperations).values(ids.map(operationId => ({ ...op!, id: randomUUID(), operationId })))
      await db.insert(receiptRequests).values(ids.map(operationId => ({ ...base!, id: randomUUID(), operationId })))
      const firstPage = await listProductionReviews()
      expect(firstPage.total).toBe(31)
      expect(firstPage.items).toHaveLength(30)
      const lastPage = await listProductionReviews(firstPage.next!)
      expect(lastPage.items).toHaveLength(1)
      expect(lastPage.next).toBeNull()
      expect(new Set([...firstPage.items, ...lastPage.items].map(row => row.id)).size).toBe(31)
      await db.delete(openOperations).where(and(eq(openOperations.connectionId, b.id), inArray(openOperations.operationId, ids)))
      expect((await setOpenConnectionEnabled(a.id, false)).ok).toBe(true)
      session.id = staff!.id
      expect(await pending()).toEqual([])
      expect((await decideProductionReview(inspect)).kind).toBe("error")
      session.id = admin
      expect((await setOpenConnectionEnabled(a.id, true)).ok).toBe(true)
      session.id = staff!.id
      expect(await pending()).toEqual([applicationId])
      expect((await decideProductionReview({ ...inspect, applicationId: second.applicationId })).kind).toBe("error")
      await db.update(users).set({ groupId: null }).where(eq(users.id, staff!.id))
      expect((await decideProductionReview(inspect)).kind).toBe("error")
      await db.update(users).set({ groupId: group!.id }).where(eq(users.id, staff!.id))
      await db.update(permissionGroups).set({ allowedPages: ["settings"] }).where(eq(permissionGroups.id, group!.id))
      expect((await decideProductionReview(inspect)).kind).toBe("error")
      await db.update(permissionGroups).set({ allowedPages: ["inventory"] }).where(eq(permissionGroups.id, group!.id))
      expect(await receiveProductionAction({ orderId: order!.id, qty: 80 })).toMatchObject({ ok: true })
      expect(await decideProductionReview({ ...inspect, decision: "accept" })).toMatchObject({ kind: "review", blocked: expect.stringContaining("不足") })
      expect(await decideProductionReview({ ...inspect, decision: "refuse", reason: "余量不足" })).toEqual({ kind: "refused" })
      expect(await call(a.key, requestName, input)).toMatchObject({ phase: "refused" })
      session.id = admin
      const edit = (granted: boolean) => updateOpenGrantMatrix([{ connectionId: b.id, kind: "stock", scope: receiptRequestScope, granted }])
      expect(await edit(false)).toMatchObject({ ok: true })
      expect((await mcp(b.key, requestName, input)).isError).toBe(true)
      expect(await edit(true)).toMatchObject({ ok: true })
      expect(await call(b.key, requestName, input)).toMatchObject({ phase: "invalidated" })
      expect((await db.select().from(receiptRequests).where(eq(receiptRequests.id, second.applicationId)))[0]?.status).toBe("invalidated")
      expect(await ledger(productId)).toHaveLength(1)
    } finally {
      session.id = admin
      await db.delete(users).where(eq(users.id, staff!.id))
    }
  })
})

describe("MCP 履约工具", () => {
  it("库存与补货权限缺一不可，企业多店加权日销、起订装箱和上限与站内一致", async () => {
    const productCode = "000ADVICE"
    const productId = await stock(productCode, 20)
    await db.update(inventoryProducts).set({ leadTimeDays: 5, moq: 80, cartonQty: 24, stockUpper: 140 }).where(eq(inventoryProducts.id, productId))
    await db.insert(inventoryProductionOrders).values({ enterpriseId, productId, factoryId, quantity: 10, productionDate: "2026-12-01" })
    const today = toBjDay(new Date())
    await db.insert(temuSalesOverviews).values([storeA, storeB].map(storeId => ({ storeId, productSn: productCode, skcId: "12391",
      todaySalesVolume: 5, warehouseAvailableStock: 12, waitDeliveryStock: 2, capturedDay: today, capturedAt: new Date(), contentHash: randomUUID() })))
    const name = "inventory_get_replenishment_advice"
    for (const key of [reader, (await connection([adviceScope])).key]) {
      expect((await mcp(key, name)).isError).toBe(true)
    }
    const { key } = await connection(["inventory.read", adviceScope], [{ storeId: storeA, action: "temu_list_products" }])
    expect((await mcp(key, name, { bufferDays: 61 })).isError).toBe(true)
    expect((await mcp(key, name, { storeId: storeA })).isError).toBe(true)
    const web = await getReplenishmentAdviceAction()
    const result = await call(key, name, { productCode })
    expect(result).toMatchObject({ bufferDays: 7, items: [{ productCode, dailySales: 10, totalQty: 20, producingQty: 10,
      temuStock: 20, targetQty: 120, suggestQty: 90 }] })
    expect(web.ok && web.rows.find(r => r.productCode === productCode)).toMatchObject(result.items[0])
    expect(JSON.stringify(result)).not.toContain(storeB)
    await db.update(inventoryProducts).set({ productionState: "stopped" }).where(eq(inventoryProducts.id, productId))
    expect((await call(key, name, { productCode })).items).toEqual([])
  })

  it("按指定店铺读取 200 条以外的申报快照，实时发货预检不创建操作和流水", { timeout: 30000 }, async () => {
    const actions = Object.keys(mcpTemuTools) as (keyof typeof mcpTemuTools)[]
    const { key, id } = await connection([], actions.map(action => ({ storeId: storeA, action })))
    const scoped = await call(key, "access_get_scope")
    expect(scoped.stores).toHaveLength(1)
    expect(scoped.stores[0].actions.sort()).toEqual(actions.sort())
    expect((await rest(key, "access")).data).toMatchObject({ stores: [], permissions: [], warehouse: null })
    const requests: { type: string; access_token: string }[] = []
    let ceiling: number | null = 6
    let removed = false, fail = false, capped = false
    const subPurchaseOrderSn = businessExamples.temu_precheck_ship_order.input.order.subPurchaseOrderSn
    const methods = ["bg.shiporder.staging.get", "bg.shiporder.receiveaddressv2.get", "bg.mall.address.get"]
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      requests.push(body)
      if (fail && body.type === methods[0]) return Response.json({ success: false, errorCode: 4000000, errorMsg: "测试读取失败" })
      const result = body.type === methods[0] ? { list: capped ? Array.from({ length: 50 }, (_, i) => ({
        subPurchaseOrderBasicVO: { subPurchaseOrderSn: "S" + body.pageNo + "-" + i },
      })) : removed ? [] : [{
        subPurchaseOrderBasicVO: { subPurchaseOrderSn, skcExtCode: "PRECHECK", receiveAddressInfo: { detailAddress: "禁止外显" } },
        orderDetailVOList: [{ productSkuId: 100101, skuDeliveryQuantityMaxLimit: ceiling, productSkuPurchaseQuantity: 6 }],
      }] } : body.type === methods[1] ? { subPurchaseReceiveAddressGroups: [201, 202].map(subWarehouseId => ({
        subWarehouseId, subWarehouseName: "测试仓", subPurchaseOrderSnList: [subPurchaseOrderSn],
        receiveAddressInfo: { phone: "禁止外显", receiverName: "禁止外显" },
      })) } : [{ id: 101, addressDetail: "禁止外显", isDefault: true }]
      return Response.json({ success: true, result })
    })
    const sn = { storeId: storeA, subPurchaseOrderSn }
    const check = { ...businessExamples.temu_precheck_ship_order.input, storeId: storeA }
    for (const action of actions) {
      expect((await mcp(key, action, { ...businessExamples[action].input, storeId: storeB })).isError).toBe(true)
    }
    await db.insert(temuProducts).values(Array.from({ length: 201 }, (_, i) => ({ storeId: storeA, productId: String(91000 + i),
      productSkcId: String(91000 + i), productSn: "PRECHECK" + i, skcStatus: 1 })))
    // 下架标记和在售状态冲突时，不能把该链接作为可申报商品返回。
    await db.insert(temuProducts).values({ storeId: storeA, productId: "91201", productSkcId: "91201",
      productSn: "PRECHECK201", skcStatus: 11, removeStatus: 1 })
    await db.insert(temuSalesOverviews).values({ storeId: storeA, productSn: "PRECHECK200", skcId: "91200",
      priceDetail: [{ canPurchase: true, productSkuId: 100101 }], capturedDay: toBjDay(new Date()), capturedAt: new Date(), contentHash: randomUUID() })
    const list = (params: object) => call(key, "temu_list_stockable_products", { storeId: storeA, search: "PRECHECK", limit: 100, ...params })
    expect((await list({})).items[0]).toMatchObject({ skus: [], capturedAt: null })
    expect(await list({ page: 3 })).toMatchObject({ nextPage: null, items: [{ productCode: "PRECHECK200" }] })
    expect(await list({ onlyCanPurchase: true })).toMatchObject({ items: [{ skus: [{ skuId: "100101", canPurchase: true }] }] })
    expect(requests).toHaveLength(0)
    const staging = await call(key, "temu_list_ship_staging", sn)
    expect(staging).toMatchObject({ complete: true, items: [{ subPurchaseOrderSn, skus: [{ skuDeliveryQuantityMaxLimit: 6 }] }] })
    const warehouses = await call(key, "temu_list_receiving_warehouses", sn)
    expect(warehouses.items).toHaveLength(2)
    const precheck = (overrides: object = {}) => call(key, "temu_precheck_ship_order", { ...check, ...overrides })
    expect(await precheck()).toMatchObject({ status: "passed", issues: [] })
    expect(await precheck({ subWarehouseId: undefined })).toMatchObject({ status: "blocked", issues: [{ field: "subWarehouseId" }] })
    expect((await precheck({ subWarehouseId: 555 })).status).toBe("blocked")
    expect((await precheck({ deliveryAddressId: 555 })).status).toBe("blocked")
    expect((await precheck({ order: { ...check.order, packageInfos: [{ packageDetailSaveInfos: [{ productSkuId: 100101, skuNum: 5 }] }] } })).status).toBe("blocked")
    ceiling = 5
    expect((await precheck()).status).toBe("blocked")
    ceiling = null
    expect((await precheck()).status).toBe("unknown")
    removed = true
    expect((await precheck()).status).toBe("blocked")
    capped = true
    expect(await call(key, "temu_list_ship_staging", { storeId: storeA, limit: 100, page: 2 }))
      .toMatchObject({ complete: false, nextPage: null })
    capped = false
    fail = true
    expect((await precheck()).status).toBe("unknown")
    expect(JSON.stringify([staging, warehouses])).not.toContain("禁止外显")
    expect(requests.every(r => r.access_token === tokenA && methods.includes(r.type))).toBe(true)
    expect(await db.select().from(openOperations).where(eq(openOperations.connectionId, id))).toHaveLength(0)
  })

  it("MCP 运单末 4 至 5 位匹配保留前导零，只查所选店铺，按最新快照去重后分页", async () => {
    const { key } = await connection([], [storeA, storeB].map(storeId => ({ storeId, action: "temu_list_shipments" })))
    const base = { storeIds: [storeA, storeB], expressDeliverySnSuffix: "0037" }
    const list = async (args: object) => (await mcp(key, "temu_list_shipments", args)).structuredContent.data
    const old = new Date("2026-01-01T00:00:00Z"), recent = new Date("2026-01-02T00:00:00Z")
    await ship(storeA, "TAIL-MIRROR", { expressDeliverySn: "F-10037", capturedAt: old })
    await ship(storeB, "TAIL-MIRROR", { expressDeliverySn: "F-20089", capturedAt: recent })
    await ship(storeA, "TAIL-RECHECKED", { expressDeliverySn: "F-19998", capturedAt: recent })
    await ship(storeB, "TAIL-RECHECKED", { expressDeliverySn: "F-29999", capturedAt: old, syncedAt: new Date("2026-01-03T00:00:00Z") })
    await ship(storeB, "TAIL-B", { expressDeliverySn: "OTHER-00037", expressBatchSn: "BATCH-B" })
    await ship(storeC, "TAIL-C", { expressDeliverySn: "HIDDEN-00037" })
    await ship(storeA, "TAIL-MIDDLE", { expressDeliverySn: "F-003710" })
    for (let i = 0; i < 20; i++) await ship(storeA, "TAIL-A-" + i, { expressDeliverySn: "F-a0037", expressBatchSn: "BATCH-A" })
    const p1 = await list(base), p2 = await list({ ...base, page: 2 })
    expect([p1.total, p1.totalPackages, p1.nextPage, p2.nextPage]).toEqual([21, 21, 2, null])
    const orders = [...p1.items, ...p2.items]
    expect(new Set(orders.map(r => r.deliveryOrderSn)).size).toBe(21)
    expect(orders).toContainEqual(expect.objectContaining({ storeId: storeB, deliveryOrderSn: "TAIL-B", expressBatchSn: "BATCH-B" }))
    expect(await list({ ...base, expressDeliverySnSuffix: "A0037" })).toMatchObject({ total: 20, nextPage: null })
    expect(await list({ ...base, expressDeliverySnSuffix: "9998" })).toMatchObject({ total: 0 })
    expect(await list({ ...base, expressDeliverySnSuffix: "9999" })).toMatchObject({ items: [{ storeId: storeB, deliveryOrderSn: "TAIL-RECHECKED" }] })
    expect(await list({ storeId: storeA, expressDeliverySnSuffix: "10037" })).toMatchObject({ total: 1 })
    expect(await list({ storeId: storeA, expressDeliverySn: "0037" })).toMatchObject({ total: 0 })
    expect((await mcp(key, "temu_list_shipments", { ...base, storeIds: [storeA, storeC] })).isError).toBe(true)
    expect((await mcp(key, "temu_list_shipments", { ...base, expressDeliverySn: "F-a0037" })).isError).toBe(true)
    expect((await rest(key, "temu/shipments?storeId=" + storeA + "&expressDeliverySnSuffix=0037")).status).toBe(400)
  })

  it("物流历史按同企业同操作店授权，原单、现单和尾号可追溯多次改约，不泄露其他回执字段", async () => {
    const source = await connection([], [{ storeId: storeA, action: "temu_list_shipments" }, { storeId: storeA, action: changeLogistics }])
    const auditor = await connection([], [{ storeId: storeA, action: logisticsHistory }])
    const [foreign] = await db.insert(openConnections).values({ enterpriseId: tenants[1]!, name: "异企", scopes: [],
      createdBy: randomUUID(), keyHash: keyDigest(newConnectionKey()) }).returning()
    const make = (day: number, old: string, current: string, state: "succeeded" | "uncertain" | "rejected" = "succeeded") => ({
      enterpriseId, connectionId: source.id, action: changeLogistics, operationId: randomUUID(), parameterHash: "test", storeId: storeA,
      createdAt: new Date(Date.UTC(2026, 0, day)), state, payload: { secret: "内部参数" },
      receipt: { previousBatchSn: "OLD-" + day, previousWaybill: old, previousCompany: "原物流", previousPickupAt: null,
        deliveryOrderSns: ["TRACE-ONE"], selected: { expressCompanyName: "新物流", pickupAt: "2026-01-07T13:00:00+08:00" },
        logisticsSnapshots: [{ deliveryOrderSn: "TRACE-ONE", expressBatchSn: "NEW-" + day, expressDeliverySn: current,
          expressCompany: "新物流", pickupAt: "2026-01-07T13:00:00+08:00", capturedAt: "2026-01-06T12:00:00+08:00" }],
        unrelated: "禁止外显" },
    })
    const first = make(1, "OLD-00037", "MID-67890")
    first.receipt.deliveryOrderSns.push("TRACE-TWO")
    first.receipt.logisticsSnapshots.unshift({ ...first.receipt.logisticsSnapshots[0]!, deliveryOrderSn: "TRACE-TWO", expressDeliverySn: "OTHER-5678" })
    await db.insert(openOperations).values([first, make(2, "MID-67890", "NEW-Z0123"),
      make(3, "NEW-Z0123", "UNCONFIRMED-1234", "uncertain"), make(4, "NEW-Z0123", "REJECTED-2345", "rejected"),
      { ...make(1, "OLD-00037", "HIDDEN-STORE"), storeId: storeB },
      { ...make(1, "OLD-00037", "HIDDEN-TENANT"), enterpriseId: tenants[1]!, connectionId: foreign!.id },
      { ...make(1, "OLD-00037", "HIDDEN-ACTION"), action: "temu_confirm_shipment" }])
    const args = { storeId: storeA, deliveryOrderSn: "TRACE-ONE" }
    const query = async (params: object) => {
      const response = await mcp(auditor.key, logisticsHistory, { storeId: storeA, ...params })
      expect(response.isError, response.content[0].text).not.toBe(true)
      return response.structuredContent.data.items
    }
    expect((await mcp(auditor.key)).tools.map((t: { name: string }) => t.name)).toEqual(["access_get_scope", logisticsHistory])
    expect((await rest(auditor.key, "access")).data.stores).toEqual([])
    expect((await mcp(source.key, logisticsHistory, args)).isError).toBe(true)
    expect((await mcp(auditor.key, logisticsHistory, { ...args, storeId: storeB })).isError).toBe(true)
    expect((await mcp(auditor.key, "operations_get_receipt", { operationId: first.operationId })).isError).toBe(true)
    const history = await query(args)
    expect(history).toMatchObject([
      { state: "rejected", currentWaybill: null, currentPickupAt: null },
      { state: "uncertain", currentWaybill: null, currentBatchSn: null, capturedAt: null },
      { state: "succeeded", previousWaybill: "MID-67890", currentWaybill: "NEW-Z0123", currentPickupAt: "2026-01-07T13:00:00+08:00" },
      { state: "succeeded", previousWaybill: "OLD-00037", currentWaybill: "MID-67890" },
    ])
    for (const secret of [source.id, first.operationId, "内部参数", "禁止外显", "HIDDEN-", "UNCONFIRMED-", "REJECTED-"]) {
      expect(JSON.stringify(history)).not.toContain(secret)
    }
    expect(await query({ expressDeliverySn: "NEW-Z0123" })).toEqual(history)
    expect(await query({ expressDeliverySnSuffix: "z0123" })).toEqual(history)
    expect(await query({ expressDeliverySnSuffix: "0037" })).toHaveLength(5)
    expect(await query({ expressDeliverySn: "OLD-00037" })).toHaveLength(5)
    expect(await query({ expressDeliverySn: "OTHER-5678" })).toMatchObject([{ deliveryOrderSn: "TRACE-TWO" }])
    expect(await query({ expressDeliverySnSuffix: "1234" })).toEqual([])
    expect(await updateOpenGrantMatrix([{ connectionId: auditor.id, kind: "temu", storeId: storeA, action: logisticsHistory, granted: false }])).toEqual({ ok: true })
    expect((await mcp(auditor.key, logisticsHistory, args)).isError).toBe(true)
    expect((await mcp(auditor.key)).tools.map((t: { name: string }) => t.name)).toEqual(["access_get_scope"])
    const [shop] = await db.select({ appId: temuStores.appId }).from(temuStores).where(eq(temuStores.id, storeA))
    const grant = { connectionId: auditor.id, kind: "temu-app", appId: shop!.appId, action: logisticsHistory }
    expect(await updateOpenGrantMatrix([{ ...grant, granted: true }])).toEqual({ ok: true })
    expect(await query(args)).toEqual(history)
    expect(await query({ ...args, storeId: storeB })).toMatchObject([{ currentWaybill: "HIDDEN-STORE" }])
    expect(await updateOpenGrantMatrix([{ ...grant, granted: false }])).toEqual({ ok: true })
    expect((await mcp(auditor.key, logisticsHistory, args)).isError).toBe(true)
  })

  it("物流改约仅同店双授权有效，撤回任一项后工具发现、回执和队列同步收紧", async () => {
    const { key, id } = await connection([], [
      { storeId: storeA, action: changeLogistics }, { storeId: storeB, action: "temu_list_shipments" },
    ])
    const names = async () => (await mcp(key)).tools.map((t: { name: string }) => t.name)
    expect(await names()).toEqual(["access_get_scope", "temu_list_shipments"])
    const q = { storeId: storeA, expressDeliverySn: "TEST-TRACK" }
    expect((await mcp(key, previewLogistics, q)).isError).toBe(true)
    const grant = { connectionId: id, kind: "temu", storeId: storeA, action: "temu_list_shipments" }
    expect(await updateOpenGrantMatrix([{ ...grant, granted: true }])).toEqual({ ok: true })
    expect(await names()).toEqual(expect.arrayContaining([previewLogistics, changeLogistics, "operations_get_receipt"]))
    expect((await rest(key, "access")).data.permissions).toEqual(["temu.shipments.read"])
    expect((await mcp(key, previewLogistics, { ...q, storeId: storeB })).isError).toBe(true)
    const operationId = randomUUID()
    await db.insert(openOperations).values({ operationId, enterpriseId, connectionId: id, storeId: storeA, action: changeLogistics,
      parameterHash: "fixture", state: "pending", payload: { operationId, storeId: storeA, previewId: randomUUID(), confirmed: true } })
    expect((await mcp(key, "operations_get_receipt", { operationId })).structuredContent.data.state).toBe("pending")
    await updateOpenGrantMatrix([{ ...grant, granted: false }])
    expect(await names()).not.toContain(previewLogistics)
    expect(await names()).not.toContain(changeLogistics)
    expect((await mcp(key, "operations_get_receipt", { operationId })).isError).toBe(true)
    const network = vi.fn()
    vi.stubGlobal("fetch", network)
    await processOpenTemuQueueOnce(enterpriseId)
    const [record] = await db.select().from(openOperations).where(eq(openOperations.operationId, operationId))
    expect(record).toMatchObject({ state: "rejected", error: { code: "store_permission_denied" } })
    expect(network).not.toHaveBeenCalled()
  })

  it("跨页整批改约、偏好、估算、费用确认、镜像防重与超时回查，不重发或动库存", { timeout: 90000 }, async () => {
    const grants = [storeA, storeB].flatMap(storeId => ([changeLogistics, "temu_list_shipments"] as const).map(action => ({ storeId, action })))
    const { key, id } = await connection([], grants)
    const mirror = await connection([], grants)
    const productId = await stock("LOGISTICS-TEST", 18)
    const company = (i: number) => ({ expressCompanyId: i, expressCompanyName: "快递 " + i })
    await db.insert(temuLogisticsConfig).values({ enterpriseId, priority: [company(3)], blacklist: [company(4)] })
    const date = toBjDay(new Date(Date.now() + 2 * 86400000))
    const at = (h: number) => date + "T" + h + ":00:00+08:00"
    const address = { receiverName: "不外显", phone: "00000000000", provinceName: "省", provinceCode: 1, cityName: "市",
      cityCode: 2, districtName: "区", districtCode: 3, detailAddress: "禁止外显" }
    const sns = Array.from({ length: 21 }, (_, i) => "FH-LOG-" + String(i).padStart(2, "0"))
    for (const storeId of [storeA, storeB]) {
      for (const sn of sns) await ship(storeId, sn, { skcExtCode: "LOGISTICS-TEST", deliveryAddressId: 12, subWarehouseId: 34,
        expressDeliverySn: "TRACK", expressBatchSn: "BATCH", expressCompanyId: 1, deliveryMethod: 2, receiveAddressInfo: address })
    }
    let ambiguous = true, incomplete = false, rejected = false, timeout = false, changed = false, loseSlot = false
    let batch = "BATCH"
    let pickupMethod: number | undefined = 1
    let fee: number | undefined = 7
    const writes: Record<string, unknown>[] = []
    const reads: string[][] = []
    const options = () => [1, 2, 4, 3].map(id => ({ ...company(id), pickupMethod: 0, predictId: id * 10,
      minSupplierChargeAmount: fee, maxSupplierChargeAmount: id === 3 ? undefined : 11,
      channelScheduleTimeList: [{ bjDate: date, bjStartTime: "09:30:00", bjEndTime: id === 1 || loseSlot ? "17:30" : "19:30" }] }))
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      if (![tokenA, tokenB].includes(body.access_token)) throw Error("测试禁止其他店铺")
      let result: unknown
      switch (body.type) {
        case "bg.shiporderv2.get": {
          const ids: string[] = body.deliveryOrderSnList ?? sns
          if (body.deliveryOrderSnList) reads.push(ids)
          else if (body.expressDeliverySnList?.[0] !== "TRACK") throw Error("未按运单精确查询")
          const list = ids.map(deliveryOrderSn => ({ deliveryOrderSn, status: rejected ? 2 : 1, deliveryMethod: 2, pickupMethod,
            expressBatchSn: changed ? "BATCH-NEW" : ambiguous && deliveryOrderSn === sns[20] ? "BATCH-OTHER" : batch,
            expressDeliverySn: changed ? "TRACK-NEW" : "TRACK", expressCompanyId: changed ? 3 : 1, expressCompany: changed ? "快递 3" : "快递 1",
            expectPickUpGoodsTime: Date.parse(at(changed ? 18 : 16)), skcExtCode: "LOGISTICS-TEST", deliverPackageNum: 1, deliverSkcNum: 3,
            receiveAddressInfo: address, deliveryAddressId: 12, subWarehouseId: 34 }))
          result = { list: incomplete && body.pageNo === 2 ? [] : list.slice((body.pageNo - 1) * 20, body.pageNo * 20), total: list.length }
          break
        }
        case "bg.shiporder.packing.match": case "bg.predict.volume.get": result = {}; break
        case "bg.shiporderv3.logisticsmatch.get":
          if (body.totalPackageNum !== 21 || body.predictTotalPackageWeight !== 1000 || body.predictVolume !== "0.01") throw Error("缺少整批比价字段")
          result = { list: options() }
          break
        case "bg.shiporder.logistics.change":
          writes.push(body)
          if (timeout) throw new DOMException("模拟网络中断", "AbortError")
          changed = true
          result = { expressBatchSn: "BATCH-NEW" }
          break
        default: throw Error("本测试不得发起其他操作")
      }
      return Response.json({ success: true, result, requestId: "MOCK-LOGISTICS" })
    })
    const query = { storeId: storeA, expressDeliverySn: "TRACK", pickupAt: at(18) }
    const preview = async (args: object = {}, token = key) => {
      const response = await mcp(token, previewLogistics, { ...query, ...args })
      expect(response.isError, response.content?.[0]?.text).not.toBe(true)
      return response.structuredContent.data
    }
    const submit = (previewId: string, extra: object = {}) => ({ storeId: storeA, previewId, operationId: randomUUID(), confirmed: true, ...extra })
    const receipt = async (operationId: string) => (await mcp(key, "operations_get_receipt", { operationId })).structuredContent.data
    expect(await preview()).toMatchObject({ status: "choose_batch", previewId: null, batchCandidates: ["BATCH", "BATCH-OTHER"] })
    ambiguous = false
    incomplete = true
    expect((await mcp(key, previewLogistics, query)).isError).toBe(true)
    incomplete = false
    rejected = true
    expect((await mcp(key, previewLogistics, query)).isError).toBe(true)
    rejected = false
    expect((await mcp(key, previewLogistics, query)).isError).toBe(true)
    pickupMethod = undefined
    const choices = await preview()
    expect(choices.status).toBe("choose_option")
    expect(choices.options.map((o: { expressCompanyId: number }) => o.expressCompanyId)).toEqual([3, 2, 1])
    expect(choices.batch.deliveryOrderSns).toEqual(sns)
    expect(choices.batch).toMatchObject({ defaultWeight: true, defaultVolume: true, weightKg: 1, volumeM3: 0.01, packageCount: 21 })
    expect(JSON.stringify(choices)).not.toContain("禁止外显")
    const original = await preview({ pickupAt: at(17) })
    expect(original.selected).toMatchObject({ expressCompanyId: 1, minFee: "7", maxFee: "11", feeIncomplete: false })
    expect(original.expiresAt).toMatch(/\+08:00$/)
    const expiresInQueue = submit(original.previewId)
    expect((await mcp(key, changeLogistics, expiresInQueue)).structuredContent.data.state).toBe("pending")
    await redis.del("hanxing:open:" + enterpriseId + ":" + id + ":logistics:" + original.previewId)
    await processOpenTemuQueueOnce(enterpriseId)
    expect(await receipt(expiresInQueue.operationId)).toMatchObject({ state: "rejected", error: { code: "preview_expired" } })
    expect(writes).toHaveLength(0)
    expect((await preview({ pickupAt: undefined, expressCompanyId: 2 })).selected.pickupAt).toBe(at(16))
    const first = await preview({ expressCompanyId: 3 })
    expect(first.selected).toMatchObject({ minFee: "7", maxFee: null, feeIncomplete: true })
    expect((await mcp(key, changeLogistics, submit(first.previewId))).isError).toBe(true)
    const accepted = { acceptIncompleteFee: true }
    const p = submit(first.previewId, accepted)
    expect((await mcp(mirror.key, changeLogistics, p)).isError).toBe(true)
    expect((await mcp(key, changeLogistics, { ...p, storeId: storeB })).isError).toBe(true)
    expect((await mcp(key, changeLogistics, p)).structuredContent.data.state).toBe("pending")
    fee = undefined
    await processOpenTemuQueueOnce(enterpriseId)
    expect(await receipt(p.operationId)).toMatchObject({ state: "rejected", error: { code: "logistics_changed" } })
    const second = await preview({ expressCompanyId: 3 })
    expect(second.selected).toMatchObject({ minFee: null, maxFee: null, feeIncomplete: true })
    const slot = submit(second.previewId, accepted)
    await mcp(key, changeLogistics, slot)
    loseSlot = true
    await processOpenTemuQueueOnce(enterpriseId)
    expect(await receipt(slot.operationId)).toMatchObject({ state: "rejected" })
    expect(writes).toHaveLength(0)
    loseSlot = false
    const third = await preview({ expressCompanyId: 3 })
    const other = await preview({ storeId: storeB, expressCompanyId: 3 }, mirror.key)
    const op = submit(third.previewId, accepted)
    const mirrorOp = submit(other.previewId, { ...accepted, storeId: storeB })
    const results = await Promise.all([mcp(key, changeLogistics, op), mcp(key, changeLogistics, op)])
    expect(results.every(r => r.structuredContent?.data.state === "pending")).toBe(true)
    expect((await mcp(mirror.key, changeLogistics, mirrorOp)).isError).toBe(true)
    expect((await mcp(key, changeLogistics, { ...op, previewId: first.previewId })).isError).toBe(true)
    timeout = true
    await processOpenTemuQueueOnce(enterpriseId)
    expect(await receipt(op.operationId)).toMatchObject({ state: "uncertain" })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ expressBatchSn: "BATCH", deliveryAddressId: 12, deliverMethod: 2, predictPackageVolume: "0.01",
      thirdPartyDeliveryInfo: { expressPackageNum: 21, predictId: 30, pickupMethod: 0, expressCompanyId: 3, expectPickUpGoodsTime: Date.parse(at(18)) } })
    expect((await mcp(mirror.key, changeLogistics, mirrorOp)).isError).toBe(true)
    changed = true
    const done = await receipt(op.operationId)
    expect(done).toMatchObject({ state: "succeeded", receipt: { expressBatchSn: "BATCH-NEW", previousBatchSn: "BATCH", followUpRequired: false } })
    expect((await mcp(mirror.key, changeLogistics, mirrorOp)).isError).toBe(true)
    expect(done.receipt.logisticsSnapshots).toHaveLength(21)
    expect(done.receipt.logisticsSnapshots[0].expressDeliverySn).toBe("TRACK-NEW")
    const follower = await connection([], [{ storeId: storeA, action: logisticsHistory }])
    const trace = async (page: number) => (await mcp(follower.key, logisticsHistory,
      { storeId: storeA, expressDeliverySn: "TRACK-NEW", page })).structuredContent.data
    const p1 = await trace(1)
    expect(p1.nextPage).toBe(2)
    expect(p1.items).toHaveLength(20)
    expect(p1.items[0]).toMatchObject({ previousWaybill: "TRACK", currentWaybill: "TRACK-NEW",
      previousPickupAt: at(16), currentPickupAt: at(18), state: "succeeded" })
    const p2 = await trace(2)
    expect(new Set([...p1.items, ...p2.items].filter(r => r.state === "succeeded").map(r => r.deliveryOrderSn)).size).toBe(21)
    expect(reads.every(a => a.length <= 20)).toBe(true)
    await redis.del("hanxing:open:" + enterpriseId + ":" + id + ":logistics:" + third.previewId)
    expect((await mcp(key, changeLogistics, op)).structuredContent.data.state).toBe("succeeded")
    expect((await mcp(key, changeLogistics, submit(third.previewId, accepted))).isError).toBe(true)
    expect(writes).toHaveLength(1)

    // A separate batch receives an immediate official acknowledgement and full read-back.
    batch = "BATCH-NEXT"
    changed = false
    timeout = false
    fee = 9
    await db.update(temuShipOrders).set({ expressBatchSn: batch })
      .where(and(eq(temuShipOrders.storeId, storeB), eq(temuShipOrders.expressBatchSn, "BATCH")))
    const next = await preview({ storeId: storeB, expressCompanyId: 3 })
    const normal = submit(next.previewId, { ...accepted, storeId: storeB })
    expect((await mcp(key, changeLogistics, normal)).structuredContent.data.state).toBe("pending")
    await processOpenTemuQueueOnce(enterpriseId)
    expect(await receipt(normal.operationId)).toMatchObject({ state: "succeeded",
      receipt: { phase: "accepted", previousBatchSn: batch, expressBatchSn: "BATCH-NEW", followUpRequired: false } })
    expect(writes).toHaveLength(2)
    expect((await db.select().from(inventoryStocks).where(eq(inventoryStocks.productId, productId)))[0]?.qty).toBe(18)
    expect(await db.select().from(inventoryMovements).where(eq(inventoryMovements.productId, productId))).toHaveLength(0)
  })
})
