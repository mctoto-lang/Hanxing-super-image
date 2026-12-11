import { randomUUID } from "node:crypto"
import { and, eq, inArray, sql } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { db } from "@/db/client"
import { enterprises, inventoryDirectShips, inventoryFactories, inventoryMovements, inventoryProductionOrders, inventoryProducts,
  inventorySnapshots, inventoryStocks, inventoryWarehouses, openConnections, openStoreGrants, openTemuAppGrants, productionWaybills,
  systemSettings, users, type ModuleName, temuApps, temuProducts, temuSalesOverviews, temuShipOrders, temuSkuMaps, temuStores } from "@/db/schema"
import { POST as mcpPost } from "@/app/api/open/mcp/route"
import { GET, POST } from "@/app/api/open/v1/[...path]/route"
import { getInventoryAnalysisAction } from "@/server/actions/inventory-analysis"
import { getInventoryOverviewAction } from "@/server/actions/inventory"
import { getProductionOrderDetailAction, listProductionOrdersAction } from "@/server/actions/inventory-production"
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
      expect(request.type).toBe("bg.purchaseorderv2.get")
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
