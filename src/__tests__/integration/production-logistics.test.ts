import { randomUUID } from "node:crypto"
import { and, eq, inArray } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "@/db/client"
import {
  enterprises, inventoryFactories, inventoryProductionOrders, inventoryProducts,
  inventoryStocks, inventoryWarehouses, permissionGroups, systemSettings, users,
} from "@/db/schema"
import { getLogisticsSettingAction, saveLogisticsSettingAction } from "@/server/actions/logistics-config"
import {
  getProductionLogisticsAction, getProductionOrderDetailAction, queryProductionLogisticsAction,
  registerFactoryShipAction, updateProductionOrderAction,
} from "@/server/actions/inventory-production"
import { logisticsSettingKey } from "@/server/services/logistics-config"

const session = vi.hoisted(() => ({ id: "" }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => ({ user: { id: session.id } }) }))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))

async function tenant() {
  const [ent] = await db.insert(enterprises).values({ name: "物流测试", slug: randomUUID(), enabledModules: ["inventory"] }).returning()
  const [member] = await db.insert(users).values({ username: randomUUID(), enterpriseId: ent.id, passwordHash: "fixture" }).returning()
  const [factory] = await db.insert(inventoryFactories).values({ enterpriseId: ent.id, code: "F", name: "工厂" }).returning()
  const [product] = await db.insert(inventoryProducts).values({ enterpriseId: ent.id, productCode: "P", name: "成品" }).returning()
  return { id: ent.id, user: member.id, factoryId: factory.id, productId: product.id }
}
type Tenant = Awaited<ReturnType<typeof tenant>>
let a: Tenant, b: Tenant, admin: string
async function newOrder(t: Tenant) {
  const [o] = await db.insert(inventoryProductionOrders).values({ enterpriseId: t.id, factoryId: t.factoryId,
    productId: t.productId, quantity: 20, productionDate: "2026-12-01", status: "producing" }).returning()
  return o.id
}
async function config(t: Tenant, apiKey: string, enabled = true) {
  session.id = admin
  const form = new FormData()
  form.set("enterpriseId", t.id)
  form.set("apiKey", apiKey)
  form.set("enabled", String(enabled))
  return saveLogisticsSettingAction(form)
}
function queryBill(input: { orderId: string; version: string; phone?: { kind: string; tail: string } }) {
  const form = new FormData()
  form.set("orderId", input.orderId)
  form.set("version", input.version)
  if (input.phone) {
    form.set("kind", input.phone.kind)
    form.set("tail", input.phone.tail)
  }
  return queryProductionLogisticsAction(form)
}
const shipment = { boxQty: 2, shipDate: "2026-12-02" }
async function register(t: Tenant, carrier = "ems") {
  session.id = t.user
  const orderId = await newOrder(t)
  const trackingNo = randomUUID()
  expect(await registerFactoryShipAction({ orderId, ...shipment, logistics: { version: null, waybill: { carrier, trackingNo } } })).toMatchObject({ ok: true })
  const r = await getProductionLogisticsAction(orderId)
  if (!r.ok || !r.logistics.waybill) throw Error("未创建测试运单")
  return { orderId, version: r.logistics.waybill.version, trackingNo }
}
function success() {
  return Response.json({ error_code: 0, result: { status: "1", status_detail: "IN_TRANSIT", list: [
    { datetime: "2026-12-01 12:00:00", remark: "揽收" }, { datetime: "2026-12-02 11:00:00", remark: "运输中" },
  ] } })
}
const upstream = vi.fn<typeof fetch>()
beforeAll(async () => {
  a = await tenant()
  b = await tenant()
  const [user] = await db.insert(users).values({ username: randomUUID(), isSuperAdmin: true, passwordHash: "fixture" }).returning()
  admin = user.id
})
beforeEach(async () => {
  vi.stubGlobal("fetch", upstream.mockReset().mockImplementation(async () => success()))
  await config(a, "test-a-key")
  await config(b, "test-b-key")
})
afterEach(() => { vi.unstubAllGlobals() })
afterAll(async () => {
  await db.delete(enterprises).where(inArray(enterprises.id, [a.id, b.id]))
  await db.delete(users).where(inArray(users.id, [a.user, b.user, admin]))
})

describe("企业生产单物流", () => {
  it("只有手动查件才发请求，轨迹按时间显示且不改变入库和生产状态", async () => {
    const bill = await register(a)
    const [warehouse] = await db.insert(inventoryWarehouses)
      .values({ enterpriseId: a.id, code: "main", name: "主仓" }).returning()
    const [stock] = await db.insert(inventoryStocks)
      .values({ enterpriseId: a.id, productId: a.productId, warehouseId: warehouse.id, qty: 7 }).returning()
    const detail = () => getProductionOrderDetailAction(bill.orderId)
    const before = await detail()
    expect(upstream).toHaveBeenCalledTimes(0)
    expect(await queryBill(bill)).toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(1)
    const after = await detail()
    expect(upstream).toHaveBeenCalledTimes(1)
    if (!before.ok || !after.ok) throw Error("详情不可用")
    expect(after.order).toEqual(before.order)
    expect(after.movements).toEqual(before.movements)
    expect(after.logistics.waybill?.trace).toMatchObject({ status: "运输中", events: [{ description: "运输中" }, { description: "揽收" }] })
    expect(after.logistics.waybill?.checkedAt).toBeTruthy()
    upstream.mockResolvedValueOnce(Response.json({ error_code: 0, result: {
      com: "ems", no: bill.trackingNo, status: "1", status_detail: "SIGNED",
      list: [{ datetime: "2026-12-03 09:00:00", remark: "已签收" }],
    } }))
    expect(await queryBill(bill)).toMatchObject({ ok: true })
    expect(await detail()).toMatchObject({
      order: before.order, movements: before.movements, logistics: { waybill: { trace: { status: "已签收" } } },
    })
    expect(await db.select().from(inventoryStocks).where(eq(inventoryStocks.id, stock.id))).toEqual([stock])
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it("超管分别配置加密 Key，替换、关闭、跨企业和无库存权限均按所属企业生效", async () => {
    const first = await register(a), second = await register(b)
    session.id = a.user
    await expect(getLogisticsSettingAction(a.id)).rejects.toThrow()
    await expect(saveLogisticsSettingAction(new FormData())).rejects.toThrow()
    expect(await queryBill(second)).toMatchObject({ ok: false })
    expect(await getProductionLogisticsAction(second.orderId)).toMatchObject({ ok: false })
    expect(upstream).not.toHaveBeenCalled()
    await config(a, "rotated-test-key")
    await config(a, "")
    expect(await getLogisticsSettingAction(a.id)).toEqual({ enabled: true, hasKey: true })
    const [stored] = await db.select().from(systemSettings).where(and(eq(systemSettings.enterpriseId, a.id), eq(systemSettings.key, logisticsSettingKey)))
    expect(JSON.stringify(stored.value)).not.toContain("rotated-test-key")
    session.id = a.user
    await queryBill(first)
    await config(a, "", false)
    session.id = a.user
    expect(await queryBill(first)).toMatchObject({ ok: false })
    expect(await getProductionLogisticsAction(first.orderId)).toMatchObject({ ok: true, logistics: { enabled: false, waybill: null } })
    session.id = b.user
    await queryBill(second)
    expect(upstream.mock.calls.map(([, init]) => (init?.body as URLSearchParams).get("key"))).toEqual(["rotated-test-key", "test-b-key"])
    const [group] = await db.insert(permissionGroups).values({ enterpriseId: b.id, name: "仅个人设置", allowedPages: ["settings"] }).returning()
    await db.update(users).set({ groupId: group.id }).where(eq(users.id, b.user))
    try {
      expect(await queryBill(second)).toMatchObject({ ok: false })
      expect(await getProductionLogisticsAction(second.orderId)).toMatchObject({ ok: false })
      expect(upstream).toHaveBeenCalledTimes(2)
    } finally { await db.update(users).set({ groupId: null }).where(eq(users.id, b.user)) }
    await db.update(enterprises).set({ enabledModules: [] }).where(eq(enterprises.id, b.id))
    try {
      expect(await queryBill(second)).toMatchObject({ ok: false })
      expect(upstream).toHaveBeenCalledTimes(2)
    } finally { await db.update(enterprises).set({ enabledModules: ["inventory"] }).where(eq(enterprises.id, b.id)) }
  })

  it("空单号仍能出货，已发单可补录，旧页面重登保留运单，过期表单整体回滚", async () => {
    await db.delete(systemSettings).where(and(eq(systemSettings.enterpriseId, a.id), eq(systemSettings.key, logisticsSettingKey)))
    expect(await config(a, "")).toMatchObject({ ok: false })
    session.id = a.user
    const orderId = await newOrder(a)
    expect(await registerFactoryShipAction({ orderId, ...shipment })).toMatchObject({ ok: true })
    expect(await getProductionLogisticsAction(orderId)).toMatchObject({ logistics: { enabled: false } })
    await config(a, "test-a-key")
    session.id = a.user
    const logistics = { version: null, waybill: { carrier: "yt", trackingNo: "123456" } }
    expect(await registerFactoryShipAction({ orderId, ...shipment, logistics })).toMatchObject({ ok: true })
    await registerFactoryShipAction({ orderId, ...shipment })
    expect(await registerFactoryShipAction({ orderId, ...shipment, boxQty: 9, logistics })).toMatchObject({ ok: false })
    const detail = await getProductionOrderDetailAction(orderId)
    expect(detail).toMatchObject({ order: { factoryBoxQty: 2, factoryShipDate: shipment.shipDate }, logistics: { waybill: logistics.waybill } })
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each(["materials_pending", "producing", "factory_shipped"] as const)("编辑 %s 单据可保存成品运单，并保留原生产和发货状态", async status => {
    session.id = a.user
    const orderId = await newOrder(a)
    if (status === "factory_shipped") {
      expect(await registerFactoryShipAction({ orderId, ...shipment })).toMatchObject({ ok: true })
    } else if (status === "materials_pending") {
      await db.update(inventoryProductionOrders).set({ status }).where(eq(inventoryProductionOrders.id, orderId))
    }
    const before = await getProductionOrderDetailAction(orderId)
    if (!before.ok) throw Error("未找到测试生产单")
    const { productId, factoryId, quantity, productionDate } = before.order
    const data = { productId, factoryId, quantity, productionDate }
    const waybill = { carrier: "ems", trackingNo: "EDIT-001" }
    expect(await updateProductionOrderAction(orderId, { ...data, logistics: { version: null, waybill } })).toMatchObject({ ok: true })
    const saved = await getProductionOrderDetailAction(orderId)
    if (!saved.ok || !saved.logistics.waybill) throw Error("未找到已保存的运单")
    expect(saved).toMatchObject({
      order: { status, factoryBoxQty: before.order.factoryBoxQty, factoryShipDate: before.order.factoryShipDate },
      movements: before.movements, logistics: { waybill: { ...waybill, trace: null } },
    })
    // 编辑其他字段和旧出货页都应保留现有运单。
    expect(await updateProductionOrderAction(orderId, { ...data, note: "已核对" })).toMatchObject({ ok: true })
    expect(await getProductionLogisticsAction(orderId)).toMatchObject({ logistics: { waybill: saved.logistics.waybill } })
    expect(await updateProductionOrderAction(orderId, { ...data, logistics: { version: saved.logistics.waybill.version, waybill: null } })).toMatchObject({ ok: true })
    expect(await getProductionLogisticsAction(orderId)).toMatchObject({ logistics: { waybill: null } })
    expect(upstream).not.toHaveBeenCalled()
  })

  it("编辑与工厂出货共用运单版本，旧草稿、跨企业和未开通的修改均不写入", async () => {
    const bill = await register(a)
    const data = { productId: a.productId, factoryId: a.factoryId, quantity: 20, productionDate: "2026-12-01" }
    const waybill = { carrier: "ems", trackingNo: "SHIP-002" }
    expect(await registerFactoryShipAction({ orderId: bill.orderId, ...shipment, logistics: { version: bill.version, waybill } })).toMatchObject({ ok: true })
    const edit = { ...data, note: "不应写入", logistics: { version: bill.version, waybill: { carrier: "sf", trackingNo: "EDIT-002" } } }
    expect(await updateProductionOrderAction(bill.orderId, edit)).toMatchObject({ ok: false, error: expect.stringContaining("运单已更新") })
    session.id = b.user
    expect(await updateProductionOrderAction(bill.orderId, edit)).toMatchObject({ ok: false })
    await config(a, "", false)
    session.id = a.user
    expect(await updateProductionOrderAction(bill.orderId, edit)).toMatchObject({ ok: false, error: expect.stringContaining("未开通") })
    await config(a, "")
    session.id = a.user
    expect(await getProductionOrderDetailAction(bill.orderId)).toMatchObject({ order: { note: null }, logistics: { waybill } })
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each(["sf", "zto", "kye"])("%s 验证手机尾四位，保留前导零和上次成功轨迹", async carrier => {
    const bill = await register(a, carrier)
    expect(await queryBill(bill)).toMatchObject({ ok: false, phoneRequired: true })
    expect(await queryBill({ ...bill, phone: { kind: "sender", tail: "123" } })).toMatchObject({ ok: false })
    expect(upstream).not.toHaveBeenCalled()
    await queryBill({ ...bill, phone: { kind: "sender", tail: "0123" } })
    const read = () => getProductionLogisticsAction(bill.orderId)
    const good = await read()
    if (!good.ok || !good.logistics.waybill) throw Error("缺少运单")
    for (const [code, hint] of [[204304, "暂无物流"], [10003, "超管"], [204305, "手机尾号"]] as const) {
      upstream.mockResolvedValueOnce(Response.json({ error_code: code, result: null }))
      expect(await queryBill(bill)).toMatchObject({ ok: false, error: expect.stringContaining(hint) })
      expect(await read()).toMatchObject({ logistics: { waybill: { trace: good.logistics.waybill.trace, checkedAt: good.logistics.waybill.checkedAt } } })
    }
    for (const [url, init] of upstream.mock.calls) {
      expect(url).toBe("https://v.juhe.cn/exp/index")
      expect((init?.body as URLSearchParams).get("senderPhone")).toBe("0123")
    }
    expect(good.logistics.waybill).not.toHaveProperty("phoneEncrypted")
    expect(good.logistics.waybill).not.toHaveProperty("tail")
  })

  it("上游超时后保留最近成功记录，只在下一次手动查询时重试", async () => {
    const bill = await register(a)
    await queryBill(bill)
    const before = await getProductionLogisticsAction(bill.orderId)
    if (!before.ok || !before.logistics.waybill) throw Error("缺少成功记录")
    upstream.mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"))
    expect(await queryBill(bill)).toMatchObject({ ok: false, error: expect.stringContaining("手动刷新") })
    expect(await getProductionLogisticsAction(bill.orderId)).toMatchObject({ logistics: { waybill: {
      trace: before.logistics.waybill.trace, checkedAt: before.logistics.waybill.checkedAt,
    } } })
    expect(upstream).toHaveBeenCalledTimes(2)
    expect(await queryBill(bill)).toMatchObject({ ok: true })
    expect(upstream).toHaveBeenCalledTimes(3)
  })

  it("合并进行中的重复点击，更正单号后拒绝迟到响应", async () => {
    const bill = await register(a)
    let signal!: () => void, finish!: (r: Response) => void
    const started = new Promise<void>(resolve => { signal = resolve })
    upstream.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; signal() }))
    const oldQuery = queryBill(bill)
    await started
    try {
      expect(await queryBill(bill)).toMatchObject({ ok: false })
      expect(upstream).toHaveBeenCalledTimes(1)
      expect(await registerFactoryShipAction({ orderId: bill.orderId, ...shipment, logistics: {
        version: bill.version, waybill: { carrier: "ems", trackingNo: "CORRECTED" },
      } })).toMatchObject({ ok: true })
    } finally { finish(success()) }
    expect(await oldQuery).toMatchObject({ ok: false })
    expect(await getProductionLogisticsAction(bill.orderId)).toMatchObject({ logistics: { waybill: { trackingNo: "CORRECTED", trace: null, checkedAt: null } } })
  })
})
