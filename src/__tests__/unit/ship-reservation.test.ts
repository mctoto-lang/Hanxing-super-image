import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { selectedShipStores, shipmentGroups, uniqueTargets, type ShipTarget } from "@/lib/temu/auto-shipment"
import { defaultPickup, parsePickupSlots, pickupMs, validPickup } from "@/lib/temu/pickup-windows"
import { prepareReservation, reviewUncertain } from "@/components/temu/ship-reservation-prep"

const api = vi.hoisted(() => ({
  getMallAddressesAction: vi.fn(), getReservationRowsAction: vi.fn(), getShipInventoryRefAction: vi.fn(),
  requestShipBoxMarkQuiet: vi.fn(), readReservationPackagesAction: vi.fn(),
}))
vi.mock("@/server/actions/temu-ship", () => api)
vi.mock("@/components/temu/ship-packing", () => api)
vi.mock("@/server/actions/temu-reservation", () => api)

function order(storeId: string, deliveryOrderSn = storeId, quantity = 1, at = "09:00", priorityShip = false) {
  return { storeId, deliveryOrderSn, confirmed: true, skcExtCode: storeId === "B" ? "B049" : "B49",
    priorityShip, deliveryOrderCreateTime: "2026-12-12T" + at + ":00+08:00", deliverSkcNum: quantity,
    subWarehouseId: 601, subWarehouseName: "收货仓", deliveryAddressId: 501, isPrintBoxMark: false,
    packageSns: [] as string[], deliverPackageNum: 1 }
}

function setup(rows: ReturnType<typeof order>[]) {
  api.getReservationRowsAction.mockImplementation(async ({ store, deliveryOrderSns }) => ({
    ok: true, issues: [], rows: rows.filter(r => r.storeId === store && deliveryOrderSns.includes(r.deliveryOrderSn)),
  }))
}
function packages({ sns }: { sns: string[] }) {
  return sns.map(sn => ({ sn, result: { ok: true, rows: [{ packageSn: "PK-" + sn }] } }))
}
const prepare = (rows: ShipTarget[], linked = true, locked = new Set<string>()) =>
  prepareReservation(rows, linked, locked, vi.fn(), () => false)
beforeEach(() => {
  vi.resetAllMocks()
  api.getMallAddressesAction.mockResolvedValue({ ok: true, rows: [{ id: 501, isDefault: true }] })
  api.requestShipBoxMarkQuiet.mockResolvedValue({ ok: true })
  api.readReservationPackagesAction.mockImplementation(async q => packages(q))
  const stock = { totalQty: 10, snKey: "B49", shipState: "auto" }
  api.getShipInventoryRefAction.mockResolvedValue({ ok: true, rows: { B049: stock, B49: stock } })
})
afterEach(() => vi.useRealTimers())

it("全部主体默认全店，应用空集后保留，单主体只读当前店，重复单据不猜测操作店", () => {
  const all = ["A", "B", "C"]
  expect(selectedShipStores(all, "B", true, null, true)).toEqual(all)
  expect(selectedShipStores(all, "B", true, "", true)).toEqual([])
  expect(selectedShipStores(all, "B", true, "C,A,foreign", true)).toEqual(["A", "C"])
  expect(selectedShipStores(all, "B", false, "C,A", true)).toEqual(["B"])
  expect(uniqueTargets([order("A"), order("B", "A")])).toMatchObject([{ confirmed: false }])
})

it("同货号主仓共享 10 件，B 优先 6 件，C 优先缺 2 件不占库存，A 普通 4 件仍发", async () => {
  const rows = [order("A", "A", 4), order("C", "C", 6, "10:00", true), order("B", "B", 6, "09:30", true)]
  setup(rows)
  const plan = await prepare([...rows, rows[2]!])
  expect(plan.groups.map(g => g.store)).toEqual(["B", "A"])
  expect(plan.stock.get("B")).toMatchObject({ before: 10, after: 4 })
  expect(plan.stock.get("A")).toMatchObject({ before: 4, after: 0 })
  expect(plan.issues).toMatchObject([{ deliveryOrderSn: "C", reason: expect.stringContaining("缺 2 件") }])
  expect(api.requestShipBoxMarkQuiet.mock.calls).toEqual([["B", ["B"]], ["A", ["A"]]])
  expect(api.getShipInventoryRefAction).toHaveBeenCalledWith(expect.objectContaining({ mainWarehouseOnly: true }))
  expect((await prepare(rows, false)).groups).toHaveLength(3)
})

it("10 单只为未打印的 3 单申领，已打印但包裹未回传只重查，重开同一计划不重复申请", async () => {
  vi.useFakeTimers()
  const rows = Array.from({ length: 10 }, (_, i) => ({ ...order("X", "SN" + i), isPrintBoxMark: i < 7 }))
  setup(rows)
  const locked = new Set<string>()
  api.readReservationPackagesAction.mockImplementation(async q => packages(q).filter(r => r.sn !== "SN0"))
  const promise = prepare(rows, true, locked)
  await vi.runAllTimersAsync()
  const plan = await promise
  expect(plan.groups[0]?.rows).toHaveLength(9)
  expect(plan.issues).toMatchObject([{ deliveryOrderSn: "SN0" }])
  expect(api.requestShipBoxMarkQuiet.mock.calls).toEqual([["X", ["SN7", "SN8", "SN9"]]])
  expect(api.readReservationPackagesAction.mock.calls.filter(([q]) => q.sns.includes("SN0"))).toHaveLength(3)
  api.readReservationPackagesAction.mockImplementation(async q => packages(q))
  expect((await prepare(rows, true, locked)).issues).toHaveLength(0)
  expect(api.requestShipBoxMarkQuiet).toHaveBeenCalledTimes(1)
})

it("退出时停止后续申请，未确认操作店不读取该店资料", async () => {
  const rows = [order("A"), order("B"), { ...order("C"), confirmed: false }]
  setup(rows)
  let cancelled = false
  api.requestShipBoxMarkQuiet.mockImplementation(async () => { cancelled = true; return { ok: true } })
  await expect(prepareReservation(rows, true, new Set(), vi.fn(), () => cancelled)).rejects.toThrow("已退出")
  expect(api.getMallAddressesAction.mock.calls).toEqual([["A"], ["B"]])
  expect(api.requestShipBoxMarkQuiet).toHaveBeenCalledTimes(1)
  expect(api.readReservationPackagesAction).not.toHaveBeenCalled()
})

it("25 单跨页核对只发给对应店铺，非本批单不参与，演示店不占真实库存", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ ...order("A", "SN" + i), isDemo: true }))
  setup([...rows, order("A", "旧单")])
  const result = await prepare(rows)
  expect(api.getReservationRowsAction.mock.calls.map(([v]) => v.deliveryOrderSns.length)).toEqual([20, 5])
  expect(api.getShipInventoryRefAction).not.toHaveBeenCalled()
  expect(result.groups[0]?.rows).toHaveLength(25)
  expect(result.groups[0]?.rows.map(r => r.deliveryOrderSn)).not.toContain("旧单")
})

it.each([49, 50, 51])("相同地址和仓库 %i 单按 50 切批，地址、收货仓、店铺互相隔离", n => {
  const rows = Array.from({ length: n }, (_, i) => order("A", "SN" + i))
  const result = shipmentGroups([...rows, { ...order("A", "y"), deliveryAddressId: 502 },
    { ...order("A", "z"), subWarehouseId: 602 }, order("B")])
  expect(result.map(g => g.rows.length)).toEqual(n === 51 ? [50, 1, 1, 1, 1] : [n, 1, 1, 1])
  expect(new Set(result.map(g => g.key)).size).toEqual(result.length)
})

it("只选择北京时区分钟窗口，间隔、过去时间、非真实日期、空时间均不能提交", () => {
  const day = "2026-12-12"
  const slots = parsePickupSlots([
    { bjDate: day, bjStartTime: "16:00", bjEndTime: "16:45" },
    { bjDate: day, bjStartTime: "18:30:00", bjEndTime: "20:00" },
    { bjDate: "2026-02-30", bjStartTime: "16:00", bjEndTime: "19:00" },
    { bjDate: day, bjStartTime: "22:00", bjEndTime: "19:00" },
  ])
  const now = pickupMs(day, "15:00")
  expect(slots).toHaveLength(2)
  expect(defaultPickup(slots, now)).toMatchObject({ hour: "18", min: "30" })
  expect(validPickup(slots, pickupMs(day, "18:00"), now)).toBe(false)
  expect(validPickup(slots, null, now)).toBe(false)
  expect(validPickup(slots, pickupMs(day, "18:30"), now)).toBe(true)
  expect(validPickup(slots, pickupMs(day, "18:30"), pickupMs(day, "18:30"))).toBe(false)
  expect(defaultPickup(slots, pickupMs(day, "20:00"))).toBeNull()
})

it("标签锁仍有效的单只查包裹，不连带阻断同组新单", async () => {
  const rows = [{ ...order("A", "A1"), labelRequested: true }, order("A", "A2")]
  setup(rows)
  expect((await prepare(rows)).groups[0]?.rows).toHaveLength(2)
  expect(api.requestShipBoxMarkQuiet.mock.calls).toEqual([["A", ["A2"]]])
})

it("包裹回传过多或过少只跳过异常单，不把错误包数计入同组报价", async () => {
  vi.useFakeTimers()
  const rows = [order("A", "A1"), { ...order("A", "A2"), deliverPackageNum: 2 }, order("A", "A3")]
  setup(rows)
  api.readReservationPackagesAction.mockImplementation(async q => packages(q).map(entry => {
    if (entry.sn === "A1") entry.result.rows.push({ packageSn: "extra" })
    return entry
  }))
  const pending = prepare(rows)
  await vi.runAllTimersAsync()
  const plan = await pending
  expect(plan.groups.flatMap(g => g.rows.map(r => r.deliveryOrderSn))).toEqual(["A3"])
  expect(plan.issues.map(r => r.deliveryOrderSn)).toEqual(["A1", "A2"])
  expect(api.requestShipBoxMarkQuiet).toHaveBeenCalledTimes(1)
})

it("响应丢失后只回查结果，确认成功和仍待核实的单均不能重复提交", async () => {
  const rows = ["A1", "A2"].map(deliveryOrderSn => ({
    storeId: "A", deliveryOrderSn, state: "uncertain" as const, reason: "无回执", confirmed: true,
  }))
  api.getReservationRowsAction.mockResolvedValue({ ok: true, confirmedShipments: [{ ...rows[0], state: "accepted" }] })
  const result = await reviewUncertain(rows)
  expect(result.map(r => r.state)).toEqual(["accepted", "uncertain"])
  expect(api.getReservationRowsAction.mock.calls).toEqual([[{ store: "A", deliveryOrderSns: ["A1", "A2"] }]])
  expect(api.requestShipBoxMarkQuiet).not.toHaveBeenCalled()
})
