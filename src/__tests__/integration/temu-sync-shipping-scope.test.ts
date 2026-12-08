import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises, users, temuApps, temuStores, temuProducts, temuSalesOverviews,
  temuAdsDailies, temuShipOrders } from "@/db/schema"
import { MODULE_NAMES } from "@/db/schema/_shared"
import { encrypt } from "@/lib/crypto"
import { getTemuProductsPageAction, setTemuShippingMainAction } from "@/server/actions/temu"
import {
  getTemuShipOrdersAction, getShipExpressOptionsAction, getShipBoxMarkPrintUrlAction,
  getShipBarcodePrintUrlAction, getShipExpressNoteAction, packingMatchAction, sendPackingAction,
} from "@/server/actions/temu-ship"
import { recordSyncResult, syncErrorText } from "@/server/services/temu-sync-issues"
import { temuDayStr } from "@/server/services/temu-time"

const session = vi.hoisted(() => ({ id: "" }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => ({ user: { id: session.id } }) }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))
vi.mock("@/server/services/temu-cache", () => ({
  temuCached: (_key: string, load: () => unknown) => load(), invalidateTemuCache: vi.fn(),
}))
vi.mock("@/lib/temu-api/app-config", () => ({
  getTemuAppCredential: async () => ({ appKey: "scope-test", appSecret: "fixture" }),
}))

const enterprise = randomUUID(), otherEnterprise = randomUUID()
const appA = randomUUID(), appB = randomUUID()
const [x, member, y, z, foreign] = Array.from({ length: 5 }, () => randomUUID())
const stamp = new Date("2026-11-05T09:40:00Z")
beforeAll(async () => {
  await db.insert(enterprises).values([enterprise, otherEnterprise].map(id => ({
    id, name: "TEMU 范围回归", slug: id, enabledModules: [...MODULE_NAMES],
  })))
  const [owner] = await db.insert(users).values({ enterpriseId: enterprise, username: randomUUID(),
    passwordHash: "fixture", enterpriseRole: "owner" }).returning()
  session.id = owner.id
  await db.insert(temuApps).values([appA, appB].map(id => ({ id, name: id, enterpriseId: enterprise })))
  await db.insert(temuStores).values([x, member, y, z, foreign].map((id, i) => ({
    id, name: "店铺" + i, enterpriseId: id === foreign ? otherEnterprise : enterprise,
    appId: id === foreign ? null : i < 2 ? appA : appB, enabled: true,
    accessTokenEncrypted: encrypt("test-" + i), tokenState: "active",
  })))
})
afterAll(async () => { await db.delete(enterprises).where(inArray(enterprises.id, [enterprise, otherEnterprise])); vi.unstubAllGlobals() })

it("主店按主体原子改选，并发保存后只有一家，同名外企店无权设置", async () => {
  await setTemuShippingMainAction({ id: x, selected: true })
  await setTemuShippingMainAction({ id: y, selected: true })
  const read = () => db.select({ id: temuStores.id }).from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterprise), eq(temuStores.isShippingMain, true)))
  await setTemuShippingMainAction({ id: member, selected: true })
  expect((await read()).map(s => s.id).sort()).toEqual([member, y].sort())
  await Promise.all([x, member].map(id => setTemuShippingMainAction({ id, selected: true })))
  const selected = (await read()).map(s => s.id)
  expect(selected).toContain(y)
  expect(selected.filter(id => id === x || id === member)).toHaveLength(1)
  await expect(setTemuShippingMainAction({ id: foreign, selected: true })).rejects.toThrow()
})

it("同步提示隐藏上游错误中回显的 Authorization、JSON 密钥和私有链接", () => {
  const message = '无权限 Authorization: Bearer mocked-bearer, {"access_token":"mocked-token","app_secret":"mocked-secret"} https://example.test/asset?token=mocked-url'
  const reason = syncErrorText(new Error(message))
  expect(reason).toContain("无权限")
  expect(reason).not.toMatch(/mocked-|example\.test/)
})

it("多项失败与旧数据时间按实际行显示，翻页、空结果恢复和旧请求回写互不串店", async () => {
  await db.insert(temuProducts).values(Array.from({ length: 21 }, (_, i) => ({
    storeId: x, productSkcId: "sc" + i, productId: "p" + i, productName: "范围商品",
    skcCreatedAt: 100 - i, skcStatus: 1, lastSeenAt: new Date(2026, 11, 4),
    ...(i === 0 ? { mainImageCosUrl: "existing-image", imageDataAt: stamp } : {}),
  })))
  await db.insert(temuProducts).values({ storeId: y, productSkcId: "sc0", productName: "范围商品",
    skcStatus: 1, lastSeenAt: new Date(2026, 10, 1) })
  await db.insert(temuSalesOverviews).values({ storeId: y, skcId: "sc0", capturedAt: new Date(),
    capturedDay: temuDayStr(), todaySalesVolume: 99, overview: { hotTag: true }, contentHash: "fixture" })
  await db.insert(temuAdsDailies).values({ storeId: x, date: "2026-10-02", updatedAt: stamp })
  const fail = new Date(), recovered = new Date(fail.getTime() + 1000)
  await recordSyncResult(x, "api-ads-reports", [""], fail, "230016701：has no permission")
  await recordSyncResult(x, "product-image-mirror", ["skc:sc0","skc:sc1"], fail, "图片服务器超时")
  await recordSyncResult(x, "api-goods-list", [""], fail, "商品资料超时")
  const page = (n: number) => getTemuProductsPageAction(undefined, "范围商品", undefined, n, undefined, "name", appA)
  const first = await page(1), second = await page(2)
  expect(first.rows).toHaveLength(20)
  expect(second.rows).toHaveLength(1)
  expect(second.rows[0].syncIssues).toHaveLength(2)
  const issues = first.rows[0].syncIssues!
  expect(issues).toHaveLength(3)
  expect(issues).toContainEqual(expect.objectContaining({ title: "所属店铺广告报表未更新", dataAt: stamp.toISOString(), reason: "230016701：has no permission" }))
  expect(issues).toContainEqual(expect.objectContaining({ title: "本链接商品主图未更新", dataAt: stamp.toISOString() }))
  expect(issues).toContainEqual(expect.objectContaining({ title: "所属店铺商品资料未更新", hasData: true, dataAt: null }))
  expect(first.rows[1].syncIssues).toContainEqual(expect.objectContaining({ source: "product-image-mirror", dataAt: null, hasData: false }))
  expect(first.salesInfo.latest[first.rows[0].id]).toBeUndefined()
  const normal = await getTemuProductsPageAction(y, undefined, "hot", 1)
  expect(normal.rows[0].syncIssues).toEqual([])
  expect(normal.salesInfo.latest[normal.rows[0].id].todaySalesVolume).toBe(99)
  expect((await getTemuProductsPageAction(undefined, "范围商品", "hot", 1)).rows).toHaveLength(0)
  await recordSyncResult(x, "api-ads-reports", [""], recovered, null)
  await recordSyncResult(x, "api-ads-reports", [""], fail, "较早重试")
  expect((await page(1)).rows[0].syncIssues?.map(i => i.source)).toEqual(["api-goods-list", "product-image-mirror"])
  await recordSyncResult(x, "api-ads-reports", [""], new Date(+recovered + 1), "再次失败")
  expect((await page(1)).rows[0].syncIssues?.find(i => i.source === "api-ads-reports")?.dataAt).toBe(stamp.toISOString())
})

it("同一 SKC 的镜像归属变化后，分页合并保留每行实际店铺的销量和库存", async () => {
  const name = "跨店同款销量回归"
  const skcId = "shared-sales-skc"
  const shops = [{ storeId: x, sales: 5, stock: 20 }, { storeId: y, sales: 9, stock: 60 }]
  await db.insert(temuProducts).values(shops.map(({ storeId }, index) => ({
    storeId, productSkcId: skcId, productName: name, lastSeenAt: new Date(Date.UTC(2026, 11, 2 - index)),
  })))
  await db.insert(temuSalesOverviews).values(shops.map(({ storeId, sales, stock }) => ({
    storeId, skcId, capturedAt: new Date(), capturedDay: temuDayStr(), contentHash: "fixture",
    todaySalesVolume: sales, warehouseAvailableStock: stock,
  })))
  const load = () => getTemuProductsPageAction(undefined, name, undefined, 1, undefined, "name")
  const first = await load()
  expect(first.rows).toMatchObject([{ storeId: x }])
  await db.update(temuProducts).set({ lastSeenAt: new Date("2026-12-03T00:00:00Z") })
    .where(and(eq(temuProducts.storeId, y), eq(temuProducts.productSkcId, skcId)))
  const next = await load()
  expect(next.rows).toMatchObject([{ storeId: y }])
  const merged = { ...first.salesInfo.latest, ...next.salesInfo.latest }
  expect(merged[first.rows[0].id]).toMatchObject({ todaySalesVolume: 5, warehouseAvailableStock: 20 })
  expect(merged[next.rows[0].id]).toMatchObject({ todaySalesVolume: 9, warehouseAvailableStock: 60 })
})

it("待装箱与待收货只刷新选店，合并单只占一页位，按店提交", async () => {
  const now = new Date()
  const fixtures = [[x,"SHARED",1],[member,"SHARED",1],[y,"Y",1],[z,"Z",1],
    [x,"X-P",0],[y,"Y-P",0],[z,"Z-P",0]] as const
  await db.insert(temuShipOrders).values(fixtures.map(([storeId, deliveryOrderSn, status]) => ({
    storeId, deliveryOrderSn, status, capturedAt: now, deliveryOrderCreateTime: now,
    expressCompany: "物流商", expressCompanyId: 1, contentHash: "fixture",
  })))
  const calls: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const b = JSON.parse(init.body)
    if (b.type === "bg.shiporderv2.get") calls.push(b.access_token)
    return Response.json({ success: true, errorCode: 1000000, result: { list: [] } })
  }))
  const load = (stores: string[], statusPreset: string, page: number, fresh = false, operator = x) =>
    getTemuShipOrdersAction({ store: operator, stores, statusPreset, page, fresh, pageSize: 1 })
  const solo = await load([x], "shipping", 1)
  expect(solo.ok && solo.rows[0].deliveryOrderSn).toBe("SHARED")
  for (const status of ["pending", "shipping"]) {
    calls.length = 0
    const [a,b] = [await load([x,y], status, 1, true), await load([x,y], status, 2)]
    expect(a.ok && a.total).toBe(2)
    expect(b.ok && b.total).toBe(2)
    expect(a.ok && b.ok && a.rows[0].deliveryOrderSn !== b.rows[0].deliveryOrderSn).toBe(true)
    expect([...new Set(calls)].sort()).toEqual(["test-0","test-2"])
  }
  const shared = await load([x,member], "shipping", 1, false, member)
  expect(shared.ok && shared.total).toBe(1)
  expect(shared.ok && shared.rows[0]).toMatchObject({ storeId: member, sourceStoreIds: [x,member].sort() })
  const express = await getShipExpressOptionsAction({ store:x, stores:[x,member], statusPreset:"shipping" })
  expect(express.ok && express.rows[0].count).toBe(1)
  calls.length = 0
  const twoStart = performance.now()
  await load([x,y], "shipping", 1)
  const twoLocal = performance.now()
  await load([x,y], "shipping", 1, true)
  const twoFresh = performance.now()
  const twoCalls = calls.length
  calls.length = 0
  const allStart = performance.now()
  await load([x,y,z], "shipping", 1)
  const allLocal = performance.now()
  const all = await load([x,y,z], "shipping", 1, true)
  expect(all.ok && all.total).toBe(3)
  expect([...new Set(calls)].sort()).toEqual(["test-0","test-2","test-3"])
  console.info("本地模拟网关（毫秒）", { twoFirst: Math.round(twoLocal-twoStart),
    twoRefresh: Math.round(twoFresh-twoLocal), twoCalls, threeFirst: Math.round(allLocal-allStart),
    threeRefresh: Math.round(performance.now()-allLocal), threeCalls: calls.length })
  calls.length = 0
  const empty = await load([], "shipping", 1, true)
  expect(empty.ok && empty.rows).toEqual([])
  expect(calls).toHaveLength(0)
  expect((await load([x,foreign], "shipping", 1, true)).ok).toBe(false)
  expect((await load([x,y], "done", 1, true)).ok).toBe(false)
  expect((await packingMatchAction({ store:x, deliveryOrderSns:["X-P","Y-P"] })).ok).toBe(false)
  expect((await getShipBoxMarkPrintUrlAction({ store:x, deliveryOrderSns:["X-P","Y-P"] })).ok).toBe(false)
  expect(calls).toHaveLength(0)
})

it("镜像单的物流商筛选、仓库筛选和展示使用同一店铺快照", async () => {
  const earlier = new Date("2026-12-01T00:00:00Z")
  const later = new Date("2026-12-02T00:00:00Z")
  await db.insert(temuShipOrders).values([
    { storeId: x, deliveryOrderSn: "FILTER-MIRROR", status: 1, deliveryAddressId: 101, expressCompanyId: 11, capturedAt: earlier },
    { storeId: member, deliveryOrderSn: "FILTER-MIRROR", status: 1, deliveryAddressId: 202, expressCompanyId: 22, capturedAt: later },
    { storeId: x, deliveryOrderSn: "FILTER-STATUS", status: 0, capturedAt: later },
    { storeId: member, deliveryOrderSn: "FILTER-STATUS", status: 1, capturedAt: earlier, syncedAt: new Date("2026-12-03T00:00:00Z") },
  ].map(row => ({ ...row, contentHash: "fixture" })))
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: [] })))
  try {
    const scope = { store: x, stores: [x, member], statusPreset: "shipping" }
    const order = { ...scope, deliveryOrderSn: "FILTER-MIRROR" }
    const list = await getTemuShipOrdersAction({ ...order, expressCompanyId: 11 })
    expect(list).toMatchObject({ total: 1, rows: [{ storeId: x, expressCompanyId: 11 }] })
    const byWarehouse = { warehouseStore: member, warehouseId: 202 }
    const other = await getTemuShipOrdersAction({ ...order, ...byWarehouse })
    expect(other).toMatchObject({ total: 1, rows: [{ storeId: member, deliveryAddressId: 202, expressCompanyId: 22 }] })
    const options = await getShipExpressOptionsAction({ ...scope, ...byWarehouse })
    expect(options).toMatchObject({ rows: [{ id: 22, count: 1 }] })
    const pending = await getTemuShipOrdersAction({ ...scope, statusPreset: "pending", deliveryOrderSn: "FILTER-STATUS" })
    expect(pending).toMatchObject({ total: 0, rows: [] })
  } finally {
    await db.delete(temuShipOrders).where(and(inArray(temuShipOrders.storeId, [x, member]),
      inArray(temuShipOrders.deliveryOrderSn, ["FILTER-MIRROR", "FILTER-STATUS"])))
    vi.unstubAllGlobals()
  }
})

it("打包标签、运单标签和预约装箱只使用操作店的凭证", { timeout: 20_000 }, async () => {
  await db.insert(temuShipOrders).values([
    { storeId: x, deliveryOrderSn: "A-1", expressDeliverySn: "waybill-A" },
    { storeId: y, deliveryOrderSn: "B-1", expressDeliverySn: "waybill-B" },
    { storeId: y, deliveryOrderSn: "B-2", expressDeliverySn: "waybill-B" },
  ].map(order => ({ ...order, expressCompanyId: 123, status: 0, contentHash: "fixture", capturedAt: new Date() })))
  const calls: Array<{ type: string; access_token: string; deliveryOrderSnList?: string[] }> = []
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    if (url === "https://label.test/waybill") return new Response("test-label", { headers: { "Content-Type": "application/pdf" } })
    const body = JSON.parse(init.body)
    calls.push(body)
    const results: Record<string, unknown> = {
      "bg.logistics.boxmarkinfo.get": "mock-print-key",
      "bg.shiporder.express.note.get": { tmsChildWaybillSnNoteDetails: [{ childWaybillSn: "child-B", childWaybillNote: "https://label.test/waybill" }] },
      "bg.shiporder.packing.send": { expressBatchSn: "mock-batch" },
      "bg.shiporderv2.get": { list: [] },
    }
    return Response.json({ success: true, errorCode: 1000000, result: results[body.type] ?? {} })
  }))
  const ids = ["B-1", "B-2"]
  const pack = (deliveryOrderSns: string[]) => sendPackingAction({
    store: y, deliveryOrderSns, deliveryAddressId: 101,
    payload: { deliverMethod: 2, expressCompanyId: 123, expressCompanyName: "物流商",
      predictTotalPackageWeight: 1000, expressPackageNum: 2, pickupMethod: 0 },
  })
  const waybill = (sn: string) => ({ expressCompanyId: 123, expressDeliverySn: sn })
  expect(await getShipExpressNoteAction({ store: y, notes: [waybill("waybill-A"), waybill("waybill-B")] })).toMatchObject({ ok: false })
  expect(await pack(["A-1","B-1"])).toMatchObject({ ok: false })
  expect(calls).toHaveLength(0)
  expect(await getShipBoxMarkPrintUrlAction({ store: y, deliveryOrderSns: ids })).toMatchObject({ ok: true })
  expect(await getShipExpressNoteAction({ store: y, notes: [waybill("waybill-B")] })).toMatchObject({ ok: true, results: [{ ok: true }] })
  expect(await getShipBarcodePrintUrlAction({ store: y, productSkuIds: [999], onlyThisStore: true })).toMatchObject({
    ok: false, error: expect.stringContaining("当前操作店铺"),
  })
  expect(await packingMatchAction({ store: y, deliveryOrderSns: ids })).toMatchObject({ ok: true })
  expect(await pack(ids)).toMatchObject({ ok: true })
  expect(calls.find(call => call.type === "bg.shiporder.packing.send")?.deliveryOrderSnList).toEqual(ids)
  expect(new Set(calls.map(call => call.access_token))).toEqual(new Set(["test-2"]))
})
