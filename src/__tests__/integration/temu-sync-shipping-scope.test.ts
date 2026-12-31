import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises, users, temuApps, temuStores, temuProducts, temuSalesOverviews,
  temuAdsDailies, temuShipOrders, temuShipPackages, temuPriorityLinks, inventoryMovements, inventoryProducts, inventoryStocks, inventoryWarehouses } from "@/db/schema"
import { MODULE_NAMES } from "@/db/schema/_shared"
import { encrypt } from "@/lib/crypto"
import { getTemuProductsPageAction, setTemuShippingMainAction } from "@/server/actions/temu"
import {
  getReservationRowsAction, autoCreateShipOrderAction, createShipOrderAction, getTemuShipOrdersAction, getShipExpressOptionsAction, getShipBoxMarkPrintUrlAction,
  getShipBarcodePrintUrlAction, getShipExpressNoteAction, packingMatchAction, sendPackingAction,
} from "@/server/actions/temu-ship"
import { quoteReservationAction, sendReservationAction } from "@/server/actions/temu-reservation"
import { prepareReservation, reservationEstimate } from "@/components/temu/ship-reservation-prep"
import { packingRowsForStore, reservationTarget } from "@/lib/temu/auto-shipment"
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
    { storeId: x, deliveryOrderSn: "B-1", expressDeliverySn: "waybill-B" },
    { storeId: y, deliveryOrderSn: "B-1", expressDeliverySn: "waybill-B" },
    { storeId: y, deliveryOrderSn: "B-2", expressDeliverySn: "waybill-B" },
  ].map(order => ({ ...order, expressCompanyId: 123, status: 0, contentHash: "fixture", capturedAt: new Date() })))
  const calls: Array<{ type: string; access_token: string; deliveryOrderSnList?: string[] }> = []
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    if (url === "https://openapi.kuajingmaihuo.com/waybill") return new Response("test-label", { headers: { "Content-Type": "application/pdf" } })
    const body = JSON.parse(init.body)
    calls.push(body)
    const results: Record<string, unknown> = {
      "bg.logistics.boxmarkinfo.get": "mock-print-key",
      "bg.shiporder.express.note.get": { tmsChildWaybillSnNoteDetails: [{ childWaybillSn: "child-B", childWaybillNote: "https://openapi.kuajingmaihuo.com/waybill" }] },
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

const receiptAddress = {
  receiverName: "验收", phone: "00000000", provinceName: "省", provinceCode: 11,
  cityName: "市", cityCode: 22, districtName: "区", districtCode: 33, detailAddress: "测试收货点",
}
const receipt = {
  deliveryAddressId: 101, subWarehouseId: 601, receiveAddressInfo: receiptAddress,
  productSkcId: 8123, isPrintBoxMark: true, deliverPackageNum: 1, deliverSkcNum: 1,
}
const slot = { bjDate: "2099-03-01", bjStartTime: "18:30", bjEndTime: "20:00" }
const validTime = Date.parse(slot.bjDate + "T18:30:00+08:00")

it("预约核对遇到持续 4000000 只拆一次，保留同店正常单，旧快照不能放行失败单", { timeout: 18_000 }, async () => {
  const ids = ["READ-OK", "READ-FAIL"]
  const calls: Array<{ type: string; access_token: string; deliveryOrderSnList: string[] }> = []
  let failing = false
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    const sns: string[] = body.deliveryOrderSnList
    if (failing && sns.includes(ids[1])) {
      return Response.json({ success: false, errorCode: "4000000", errorMsg: "SYSTEM_EXCEPTION", requestId: "REQ-READ" })
    }
    return Response.json({ success: true, result: { list: sns.map(deliveryOrderSn => ({ ...receipt, deliveryOrderSn, status: 0 })) } })
  }))
  const input = { store: x, deliveryOrderSns: ids }
  expect(await getReservationRowsAction(input)).toMatchObject({ ok: true, issues: [], rows: [{}, {}] })
  calls.length = 0
  failing = true
  expect(await getReservationRowsAction(input)).toMatchObject({
    ok: true, rows: [{ deliveryOrderSn: ids[0], storeId: x }], confirmedShipments: [],
    issues: [{ deliveryOrderSn: ids[1], storeId: x, state: "skipped", reason: expect.stringMatching(/4000000.*SYSTEM_EXCEPTION.*REQ-READ/) }],
  })
  expect(calls.map(c => c.deliveryOrderSnList)).toEqual([ids, ids, [ids[0]], [ids[1]]])
  expect(calls.every(c => c.type === "bg.shiporderv2.get" && c.access_token === "test-0")).toBe(true)
})

it.each([{}, { total: 1, list: [] }, { list: [{ deliveryOrderSn: "WRONG-SN", status: 0 }] }])(
  "查单成功却缺失列表、被截断或串单时不写入无关订单，不放行预约 %o", async result => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result })))
    expect(await getReservationRowsAction({ store: x, deliveryOrderSns: ["EXPECTED-SN"] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("回执不完整") })
    const foreignRows = await db.select().from(temuShipOrders)
      .where(and(eq(temuShipOrders.storeId, x), eq(temuShipOrders.deliveryOrderSn, "WRONG-SN")))
    expect(foreignRows).toHaveLength(0)
  },
)

it("单张预约查询连续两次 SYSTEM_EXCEPTION，恢复后等待箱唛同步并按装箱重量比价", { timeout: 25_000 }, async () => {
  const sn = "READ-SINGLE"
  const calls: Array<{ type: string; access_token: string }> = []
  const forType = (type: string) => calls.filter(c => c.type === type)
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    const lookups = forType("bg.shiporderv2.get").length
    if (body.type === "bg.shiporderv2.get" && lookups < 3) {
      return Response.json({ success: false, errorCode: 4000000, errorMsg: "SYSTEM_EXCEPTION" })
    }
    if (body.type === "bg.shiporder.packing.match" && forType(body.type).length === 1) {
      return Response.json({ success: false, errorCode: 2000000, errorMsg: "存在未打印打包标签的发货单，请打印后重试" })
    }
    const results: Record<string, unknown> = {
      "bg.mall.address.get": [{ id: 101, addressLabel: "发货点" }],
      "bg.shiporderv2.get": { list: [{ ...receipt, deliveryOrderSn: sn, status: 0, deliverSkcNum: 20,
        isPrintBoxMark: lookups >= 5, deliverPackageNum: lookups >= 5 ? 3 : 0 }] },
      "bg.logistics.boxmarkinfo.get": "mock-only",
      "bg.shiporder.package.get": { packageInfo: [1, 2, 3].map(i => ({ packageSn: "PK-READ-" + i })) },
      "bg.shiporder.packing.match": { skuSumWeight: "5800", ableUsePlatformExpress: true },
      "bg.predict.volume.get": { predictVolume: 0.5 },
      "bg.shiporderv3.logisticsmatch.get": { list: [{ expressCompanyId: 123, expressCompanyName: "预约",
        predictId: 1, channelScheduleTimeList: [slot] }] },
    }
    return Response.json({ success: true, result: results[body.type] })
  }))
  const plan = await prepareReservation([{ storeId: x, deliveryOrderSn: sn, confirmed: true }], false, new Set(), vi.fn(), () => false)
  expect(plan.issues).toEqual([])
  expect(plan.groups).toMatchObject([{ store: x, rows: [{ deliveryOrderSn: sn, deliverPackageNum: 3, isPrintBoxMark: true }] }])
  const input = { store: x, deliveryOrderSns: [sn] }
  const estimate = await reservationEstimate(input, () => true)
  if (!estimate?.kg) throw new Error("未能回填重量")
  expect(estimate).toMatchObject({ kg: 6, vol: "0.5" })
  const price = await quoteReservationAction({ ...receipt, ...input, packageCounts: [3], totalPackageNum: 3,
    predictTotalPackageWeight: estimate.kg * 1000, predictVolume: estimate.vol })
  expect(price).toMatchObject({ ok: true })
  expect(forType("bg.shiporderv2.get")).toHaveLength(5)
  expect(forType("bg.logistics.boxmarkinfo.get")).toHaveLength(1)
  expect(forType("bg.shiporder.packing.match")).toHaveLength(2)
  expect(forType("bg.shiporderv3.logisticsmatch.get")[0]).toMatchObject({
    deliveryOrderSns: [sn], predictVolume: "0.5", predictTotalPackageWeight: 6000, totalPackageNum: 3,
  })
  expect(forType("bg.shiporder.packing.send")).toHaveLength(0)
  expect(calls.every(c => c.access_token === "test-0")).toBe(true)
})

it("多店镜像按操作店发货，商品匹配和仓库筛选不改提交店，建单批次只关联回执店", async () => {
  const sn = "RESERVATION-MIRROR"
  await db.insert(temuProducts).values({ storeId: y, productSkcId: "714151", productName: "所属店商品",
    skcStatus: 1, lastSeenAt: new Date() })
  await db.insert(temuShipOrders).values([x, y].map(storeId => ({
    storeId, deliveryOrderSn: sn, productSkcId: 714151, deliveryAddressId: storeId === x ? 101 : 202,
    isPrintBoxMark: storeId === x,
    status: 0, contentHash: "mirror", capturedAt: stamp,
  })))
  await db.insert(temuShipPackages).values([x, y].map(storeId => ({
    storeId, deliveryOrderSn: sn, packageSn: storeId === x ? "PK-X" : "PK-Y", capturedAt: stamp,
  })))
  const calls: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const { access_token } = JSON.parse(init.body)
    calls.push(access_token)
    return Response.json({ success: true, result: [{ id: access_token === "test-0" ? 101 : 202, addressLabel: "地址" }] })
  }))
  const scope = { store: x, stores: [x, y], statusPreset: "pending", deliveryOrderSn: sn }
  const current = { storeId: x, deliveryAddressId: 101, isPrintBoxMark: true, productName: null, packageSns: ["PK-X"] }
  expect(await getTemuShipOrdersAction(scope)).toMatchObject({ rows: [{ ...current, reservationStoreId: x }] })
  expect(calls).toEqual(["test-0"])
  expect(await getTemuShipOrdersAction({ ...scope, store: y })).toMatchObject({
    rows: [{ storeId: y, reservationStoreId: y, deliveryAddressId: 202, packageSns: ["PK-Y"] }],
  })
  const filtered = await getTemuShipOrdersAction({ ...scope, warehouseStore: y, warehouseId: 202 })
  if (!filtered.ok) throw new Error(filtered.error)
  expect(filtered.rows).toMatchObject([{ storeId: y, deliveryAddressId: 202, reservationStoreId: x }])
  expect(packingRowsForStore(filtered.rows, x)).toMatchObject([current])
  const ambiguous = await getTemuShipOrdersAction({ ...scope, store: z, stores: [x, y, z] })
  if (!ambiguous.ok) throw new Error(ambiguous.error)
  expect(ambiguous.rows.map(reservationTarget)).toMatchObject([{ confirmed: false }])
  expect(packingRowsForStore(ambiguous.rows, z)).toEqual([])
  await db.insert(temuShipOrders).values({ storeId: z, deliveryOrderSn: sn, status: 1, contentHash: "older",
    capturedAt: new Date(stamp.getTime() - 1000), syncedAt: new Date(stamp.getTime() - 1000) })
  const stale = await getTemuShipOrdersAction({ ...scope, store: z, stores: [z, y, x] })
  if (!stale.ok) throw new Error(stale.error)
  expect(stale.rows).toMatchObject([{ status: 0, reservationStoreId: null }])
  expect(packingRowsForStore(stale.rows, z)).toEqual([])
  calls.length = 0
  const batch = [{ storeId: y, deliveryOrderSn: sn }]
  expect(await getTemuShipOrdersAction({ ...scope, batch })).toMatchObject({
    rows: [{ storeId: y, reservationStoreId: y, sourceStoreIds: [y] }],
  })
  expect(calls).not.toContain("test-0")
  expect(await getTemuShipOrdersAction({ ...scope, batch: [...batch, { storeId: x, deliveryOrderSn: sn }] })).toMatchObject({ ok: false })
})

it("五张共享单走操作店，独家单仍可跨店预约，地址、包裹、报价和提交使用对应店铺", { timeout: 30_000 }, async () => {
  const shared = Array.from({ length: 5 }, (_, i) => "SHARED-RESERVE-" + i)
  const solo = "SOLO-RESERVE"
  const code = "SHIP-SCOPE"
  await db.insert(temuProducts).values({ storeId: y, productSkcId: "718222", productName: "只在另一店建档",
    skcStatus: 1, lastSeenAt: stamp })
  await db.insert(temuShipOrders).values([x, y].flatMap(storeId =>
    (storeId === x ? shared : [...shared, solo]).map(deliveryOrderSn => ({
      storeId, deliveryOrderSn, productSkcId: 718222, skcExtCode: code, deliveryAddressId: deliveryOrderSn === solo ? 202 : 101,
      status: 0, contentHash: "mock", capturedAt: stamp,
    }))))
  const calls: Array<{ type: string; access_token: string; deliveryOrderSnList?: string[]; deliveryOrderSn?: string;
    deliveryOrderSns?: string[]; deliveryAddressId?: number }> = []
  const printed = new Set<string>()
  const sent = new Set<string>()
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (body.type === "bg.logistics.boxmarkinfo.get") {
      for (const sn of body.deliveryOrderSnList) printed.add(sn)
    }
    if (body.type === "bg.shiporder.packing.send") {
      for (const sn of body.deliveryOrderSnList) sent.add(sn)
    }
    const results: Record<string, unknown> = {
      "bg.mall.address.get": [{ id: body.access_token === "test-0" ? 101 : 202, addressLabel: "本店仓库" }],
      "bg.shiporderv2.get": { list: (body.deliveryOrderSnList ?? []).map((sn: string) => ({
        ...receipt, deliveryOrderSn: sn, productSkcId: 718222, skcExtCode: code,
        status: sent.has(sn) ? 1 : 0, isPrintBoxMark: printed.has(sn), deliveryAddressId: sn === solo ? 202 : 101,
      })) },
      "bg.logistics.boxmarkinfo.get": "mock-only",
      "bg.shiporder.package.get": { packageInfo: [{ packageSn: "PK-" + body.deliveryOrderSn }] },
      "bg.shiporderv3.logisticsmatch.get": { list: [{ expressCompanyId: 123, expressCompanyName: "预约",
        predictId: 1, channelScheduleTimeList: [slot] }] },
      "bg.shiporder.packing.send": { expressBatchSn: "mock-batch-" + body.deliveryAddressId },
    }
    return Response.json({ success: true, errorCode: 1000000, result: results[body.type] ?? {} })
  }))
  const list = await getTemuShipOrdersAction({ store: x, stores: [y, x], statusPreset: "pending", skcExtCode: code })
  if (!list.ok) throw new Error(list.error)
  expect(list.total).toBe(6)
  expect(packingRowsForStore(list.rows, x).map(r => r.deliveryOrderSn).sort()).toEqual(shared)
  const plan = await prepareReservation(list.rows.map(reservationTarget), false, new Set(), vi.fn(), () => false)
  expect(plan.issues).toEqual([])
  expect(plan.groups).toHaveLength(2)
  for (const group of plan.groups) {
    const sns = group.rows.map(row => row.deliveryOrderSn)
    const own = group.store === x
    expect(sns).toEqual(own ? shared : [solo])
    expect(group.addressId).toBe(own ? 101 : 202)
    const quote = await quoteReservationAction({ ...receipt, store: group.store, deliveryOrderSns: sns,
      deliveryAddressId: group.addressId, totalPackageNum: sns.length, predictTotalPackageWeight: 5000, predictVolume: "0.2" })
    if (!quote.ok) throw new Error(quote.error)
    expect(await sendReservationAction({ store: group.store, quoteId: quote.quoteId, companyId: 123,
      pickup: validTime, skipInventory: true })).toMatchObject({ ok: true })
  }
  const labels = calls.filter(c => c.type === "bg.logistics.boxmarkinfo.get")
  expect(labels).toHaveLength(2)
  expect(labels.find(c => c.access_token === "test-0")?.deliveryOrderSnList).toEqual(shared)
  expect(labels.find(c => c.access_token === "test-2")?.deliveryOrderSnList).toEqual([solo])
  const packages = calls.filter(c => c.type === "bg.shiporder.package.get")
  expect(packages).toHaveLength(6)
  for (const call of packages) {
    expect(call.access_token).toBe(call.deliveryOrderSn === solo ? "test-2" : "test-0")
  }
  for (const type of ["bg.shiporderv3.logisticsmatch.get", "bg.shiporder.packing.send"]) {
    const requests = calls.filter(c => c.type === type).map(c => ({
      token: c.access_token, address: c.deliveryAddressId, sns: c.deliveryOrderSns ?? c.deliveryOrderSnList,
    }))
    expect(requests).toHaveLength(2)
    expect(requests).toContainEqual({ token: "test-0", address: 101, sns: shared })
    expect(requests).toContainEqual({ token: "test-2", address: 202, sns: [solo] })
  }
})

it("预约绑定收货地址、逐单包数和具体报价，混合批次只将已提交单列为受理", { timeout: 30_000 }, async () => {
  const sns = ["QUOTE-A", "QUOTE-B"]
  let count = 1
  const writes: Array<{ thirdPartyDeliveryInfo: { predictId: number } }> = []
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.type === "bg.shiporder.packing.send") writes.push(body)
    const result: Record<string, unknown> = {
      "bg.mall.address.get": [{ id: 101, addressLabel: "发货点" }],
      "bg.shiporderv2.get": { list: (body.deliveryOrderSnList ?? []).map((sn: string) => ({
        ...receipt, deliveryOrderSn: sn, status: 0, deliverPackageNum: sn === "QUOTE-A" ? count : 0,
      })) },
      "bg.shiporderv3.logisticsmatch.get": { list: [10, 20].map(predictId => ({
        expressCompanyId: 321, expressCompanyName: "同公司多报价", predictId, channelScheduleTimeList: [slot],
      })) },
      "bg.shiporder.packing.send": { expressBatchSn: "B-QUOTE" },
    }
    return Response.json({ success: true, errorCode: 1000000, result: result[body.type] ?? {} })
  }))
  await getReservationRowsAction({ store: x, deliveryOrderSns: sns })
  const input = { ...receipt, store: x, deliveryOrderSns: sns, totalPackageNum: 2, packageCounts: [1, 1],
    predictTotalPackageWeight: 3000, predictVolume: "0.2" }
  expect(await quoteReservationAction({ ...input, receiveAddressInfo: { ...receiptAddress, detailAddress: "另一地址" } })).toMatchObject({ ok: false })
  expect(await quoteReservationAction({ ...input, packageCounts: [2, 1] })).toMatchObject({ ok: false })
  const all = await quoteReservationAction(input)
  if (!all.ok) throw new Error(all.error)
  const args = { store: x, quoteId: all.quoteId, companyId: 321, pickup: validTime, skipInventory: true }
  expect(await sendReservationAction(args)).toMatchObject({ ok: false })
  count = 2
  expect(await sendReservationAction({ ...args, optionIndex: 1 })).toMatchObject({ ok: false, error: expect.stringContaining("包裹") })
  expect(writes).toHaveLength(0)
  count = 1
  await getReservationRowsAction({ store: x, deliveryOrderSns: sns })
  const first = await quoteReservationAction({ ...input, deliveryOrderSns: [sns[0]], packageCounts: [1], totalPackageNum: 1 })
  if (!first.ok) throw new Error(first.error)
  expect(await sendReservationAction({ ...args, quoteId: first.quoteId, optionIndex: 1 })).toMatchObject({ ok: true })
  expect(await sendReservationAction({ ...args, optionIndex: 1 })).toMatchObject({ ok: false, outcomes: [
    { deliveryOrderSn: sns[0], state: "accepted" }, { deliveryOrderSn: sns[1], state: "skipped" },
  ] })
  expect(writes).toMatchObject([{ thirdPartyDeliveryInfo: { predictId: 20 } }])
})

// 真正经过按店限流、20 单回查和逐单 upsert，需等整条链结束后才能切换下一用例的 fetch。
it("跨页定位只核对建单店，50+1 每批独立报价、按原参数提交，阻断跨店、超窗、重复和变更", { timeout: 60_000 }, async () => {
  const ids = Array.from({ length: 51 }, (_, i) => "R-" + i)
  const calls: Array<{ type: string; access_token: string; deliveryOrderSnList?: string[] }> = []
  const sent = new Set<string>()
  let changed = false
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (body.type === "bg.shiporder.packing.send") {
      for (const sn of body.deliveryOrderSnList) sent.add(sn)
    }
    const results: Record<string, unknown> = {
      "bg.mall.address.get": [{ id: 101, addressLabel: "发货点" }],
      "bg.shiporderv2.get": { list: (body.deliveryOrderSnList ?? []).map((sn: string) => ({
        ...receipt, deliveryOrderSn: sn, status: sent.has(sn) && sn !== "R-50" ? 1 : 0, deliverSkcNum: changed ? 2 : 1,
      })) },
      "bg.shiporderv3.logisticsmatch.get": { list: [{ expressCompanyId: 123, expressCompanyName: "预约",
        predictId: body.totalPackageNum === 50 ? 501 : 502, channelScheduleTimeList: [slot] }] },
      "bg.shiporder.packing.send": { expressBatchSn: "batch" },
    }
    return Response.json({ success: true, errorCode: 1000000, result: results[body.type] ?? {} })
  }))
  const query = { store: x, stores: [x, y], fresh: true, statusPreset: "pending",
    batch: ids.map(deliveryOrderSn => ({ storeId: y, deliveryOrderSn })) }
  expect(await getTemuShipOrdersAction({ ...query, stores: [x] })).toMatchObject({ ok: false })
  expect(calls).toHaveLength(0)
  const list = await getTemuShipOrdersAction(query)
  expect(list).toMatchObject({ ok: true, total: 51 })
  if (!list.ok) throw new Error(list.error)
  expect(list.rows).toHaveLength(20)
  expect(new Set(list.matchingSns)).toEqual(new Set(ids))
  expect(calls.filter(c => c.type === "bg.shiporderv2.get").map(c => c.deliveryOrderSnList?.length)).toEqual([20, 20, 11])
  await db.insert(temuPriorityLinks).values({ enterpriseId: enterprise, storeId: y, productSkcId: "8123" })
  expect(await getReservationRowsAction({ store: y, deliveryOrderSns: [ids[0]] }))
    .toMatchObject({ ok: true, rows: [{ priorityShip: true, storeId: y }] })
  expect(await getReservationRowsAction({ store: foreign, deliveryOrderSns: [ids[0]] })).toMatchObject({ ok: false })
  async function quote(sns: string[], weight: number, volume: string) {
    const result = await quoteReservationAction({ ...receipt, store: y, deliveryOrderSns: sns,
      totalPackageNum: sns.length, predictTotalPackageWeight: weight, predictVolume: volume })
    if (!result.ok) throw new Error(result.error)
    return { store: y, quoteId: result.quoteId, companyId: 123, pickup: validTime, skipInventory: true }
  }
  const first = await quote(ids.slice(0, 50), 54000, "1.66")
  const second = await quote(ids.slice(50), 2000, "0.21")
  expect(await sendReservationAction({ ...second, pickup: validTime - 60000 })).toMatchObject({ ok: false })
  expect(await sendReservationAction({ ...first, store: x })).toMatchObject({ ok: false })
  changed = true
  expect(await sendReservationAction(second)).toMatchObject({ ok: false, error: expect.stringContaining("变化") })
  changed = false
  expect(sent.size).toBe(0)
  expect(await sendReservationAction(first)).toMatchObject({ ok: true, pendingSyncSns: [] })
  expect(await sendReservationAction(second)).toMatchObject({ ok: true, pendingSyncSns: ["R-50"] })
  expect(await sendReservationAction(second)).toMatchObject({ ok: false, uncertain: true })
  const writes = calls.filter(c => c.type === "bg.shiporder.packing.send")
  expect(writes).toHaveLength(2)
  expect(writes).toMatchObject([
    { deliveryOrderSnList: ids.slice(0, 50), predictPackageVolume: "1.66", thirdPartyDeliveryInfo: {
      predictId: 501, expressPackageNum: 50, predictTotalPackageWeight: 54000, expectPickUpGoodsTime: validTime } },
    { deliveryOrderSnList: ids.slice(50), predictPackageVolume: "0.21", thirdPartyDeliveryInfo: {
      predictId: 502, expressPackageNum: 1, predictTotalPackageWeight: 2000, expectPickUpGoodsTime: validTime } },
  ])
  expect(new Set(calls.map(call => call.access_token))).toEqual(new Set(["test-2"]))
})

it("平台丢失建单、首次打包标签回执时，网络层和再次点击都不重复写入", { timeout: 20_000 }, async () => {
  const sn = "timeout-label"
  await db.insert(temuShipOrders).values({ storeId: x, deliveryOrderSn: sn,
    isPrintBoxMark: false, status: 0, contentHash: "timeout", capturedAt: new Date() })
  const calls: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    calls.push(JSON.parse(init.body).type)
    throw new TypeError("fetch failed")
  }))
  const input = { store: x, groups: [{
    deliveryAddressId: 101, subWarehouseId: 601, receiveAddressInfo: receiptAddress,
    orders: [{ subPurchaseOrderSn: "timeout-create", deliverOrderDetailInfos: [{ productSkuId: 123, deliverSkuNum: 8 }],
      packageInfos: [{ packageDetailSaveInfos: [{ productSkuId: 123, skuNum: 8 }] }] }],
  }] }
  const create = () => autoCreateShipOrderAction(input)
  const label = () => getShipBoxMarkPrintUrlAction({ store: x, deliveryOrderSns: [sn] })
  for (const request of [create, label]) {
    expect(await request()).toMatchObject({ ok: false, error: expect.stringContaining("待核实") })
    expect(await request()).toMatchObject({ ok: false })
  }
  expect(await createShipOrderAction({ ...input, store: y })).toMatchObject({ ok: false, error: expect.stringContaining("已操作") })
  expect(calls).toEqual(["bg.shiporderv3.create", "bg.logistics.boxmarkinfo.get"])
})

it("跨主体库存分配只认主仓，成功两单扣两次，跳过单不申请标签或扣库存", { timeout: 30_000 }, async () => {
  const [main, other] = await db.insert(inventoryWarehouses).values(["main", "other"].map(code =>
    ({ enterpriseId: enterprise, code, name: code }))).returning()
  const [product] = await db.insert(inventoryProducts).values({
    enterpriseId: enterprise, name: "同货号", productCode: "B49", createdBy: session.id,
  }).returning()
  await db.insert(inventoryStocks).values([main, other].map(wh => ({
    enterpriseId: enterprise, warehouseId: wh.id, productId: product.id, qty: wh.id === main.id ? 10 : 100,
  })))
  await db.insert(temuPriorityLinks).values([y, z].map(storeId => ({ enterpriseId: enterprise, storeId, productSkcId: "9001" })))
  const orders = [x, y, z].map((storeId, i) => ({
    storeId, confirmed: true, deliveryOrderSn: "PR-" + i, deliverSkcNum: i === 0 ? 4 : 6,
    skcExtCode: i === 1 ? "B049" : "B49", deliveryOrderCreateTime: Date.now() - (4 - i) * 60000,
  }))
  const labels: string[] = [], sent: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.type === "bg.logistics.boxmarkinfo.get") labels.push(...body.deliveryOrderSnList)
    if (body.type === "bg.shiporder.packing.send") sent.push(...body.deliveryOrderSnList)
    const results: Record<string, unknown> = {
      "bg.mall.address.get": [{ id: 101, addressLabel: "发货点" }],
      "bg.shiporderv2.get": { list: orders.filter(r => body.deliveryOrderSnList?.includes(r.deliveryOrderSn))
        .map(row => ({ ...receipt, ...row, status: sent.includes(row.deliveryOrderSn) ? 1 : 0, productSkcId: 9001,
          isPrintBoxMark: labels.includes(row.deliveryOrderSn) })) },
      "bg.logistics.boxmarkinfo.get": "label-test-only",
      "bg.shiporder.package.get": { packageInfo: [{ packageSn: "PK-" + body.deliveryOrderSn }] },
      "bg.shiporderv3.logisticsmatch.get": { list: [{ expressCompanyId: 123, expressCompanyName: "预约",
        predictId: 1, channelScheduleTimeList: [slot] }] },
      "bg.shiporder.packing.send": { expressBatchSn: "batch-inventory" },
    }
    return Response.json({ success: true, errorCode: 1000000, result: results[body.type] ?? {} })
  }))
  const plan = await prepareReservation(orders, true, new Set(), vi.fn(), () => false)
  expect(plan.issues).toMatchObject([{ deliveryOrderSn: "PR-2", reason: expect.stringContaining("缺 2 件") }])
  expect(labels).toEqual(["PR-1", "PR-0"])
  const balance = async () => (await db.select().from(inventoryStocks)
    .where(and(eq(inventoryStocks.warehouseId, main.id), eq(inventoryStocks.productId, product.id))))[0]?.qty
  expect(await balance()).toBe(10)
  for (const group of plan.groups) {
    const quote = await quoteReservationAction({ ...receipt, store: group.store, predictVolume: "0.2",
      deliveryOrderSns: group.rows.map(r => r.deliveryOrderSn), totalPackageNum: 1, predictTotalPackageWeight: 2000 })
    if (!quote.ok) throw new Error(quote.error)
    const result = await sendReservationAction({ store: group.store, quoteId: quote.quoteId,
      companyId: 123, pickup: validTime, skipInventory: false })
    expect(result).toMatchObject({ ok: true })
  }
  expect(sent).toEqual(["PR-1", "PR-0"])
  expect(await balance()).toBe(0)
  const movements = await db.select().from(inventoryMovements).where(eq(inventoryMovements.productId, product.id))
  expect(movements).toHaveLength(2)
  expect(movements).toEqual(expect.arrayContaining([
    expect.objectContaining({ refId: "PR-1", qtyBefore: 10, qtyChange: -6, qtyAfter: 4 }),
    expect.objectContaining({ refId: "PR-0", qtyBefore: 4, qtyChange: -4, qtyAfter: 0 }),
  ]))
})
