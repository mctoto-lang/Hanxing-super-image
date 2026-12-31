import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  packingDestinationError, reservationFocus, selectedShipStores, shipmentGroups, shipmentRoutes,
  uniqueTargets, type ShipTarget,
} from "@/lib/temu/auto-shipment"
import { defaultPickup, parsePickupSlots, pickupMs, validPickup } from "@/lib/temu/pickup-windows"
import { logisticsBatchKg } from "@/lib/temu/shipping-estimates"
import { packingBatches } from "@/components/temu/ship-packing-estimate"
import { prepareReservation, reservationEstimate, reviewUncertain } from "@/components/temu/ship-reservation-prep"

const api = vi.hoisted(() => ({
  getMallAddressesAction: vi.fn(), getReservationRowsAction: vi.fn(), getShipInventoryRefAction: vi.fn(),
  requestShipBoxMarkQuiet: vi.fn(), readReservationPackagesAction: vi.fn(),
  packingMatchAction: vi.fn(), getShipPredictVolumeAction: vi.fn(),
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
  const requested = new Set<string>()
  api.requestShipBoxMarkQuiet.mockImplementation(async (_store, sns: string[]) => {
    sns.forEach(sn => requested.add(sn))
    return { ok: true }
  })
  api.getReservationRowsAction.mockImplementation(async ({ store, deliveryOrderSns }) => ({
    ok: true, issues: [], rows: rows.filter(r => r.storeId === store && deliveryOrderSns.includes(r.deliveryOrderSn))
      .map(r => ({ ...r, isPrintBoxMark: r.isPrintBoxMark || requested.has(r.deliveryOrderSn) })),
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

it("箱唛延迟同步时只重查未确认单据，用回查后的包数，不重复申领", async () => {
  vi.useFakeTimers()
  const a = order("A", "A1"), b = { ...order("A", "A2"), isPrintBoxMark: true }
  const reply = (rows: typeof a[]) => ({ ok: true, issues: [], rows })
  api.getReservationRowsAction.mockResolvedValueOnce(reply([a, b])).mockResolvedValueOnce(reply([a]))
    .mockResolvedValueOnce(reply([{ ...a, isPrintBoxMark: true, deliverPackageNum: 2 }]))
  api.readReservationPackagesAction.mockImplementation(async q => packages(q).map(entry => {
    if (entry.sn === "A1") entry.result.rows.push({ packageSn: "PK-A1b" })
    return entry
  }))
  const pending = prepare([a, b])
  await vi.runAllTimersAsync()
  const plan = await pending
  expect(plan.issues).toEqual([])
  expect(plan.groups[0]?.rows.map(r => r.deliverPackageNum)).toEqual([2, 1])
  expect(api.getReservationRowsAction.mock.calls.map(([v]) => v.deliveryOrderSns)).toEqual([["A1","A2"], ["A1"], ["A1"]])
  expect(api.requestShipBoxMarkQuiet).toHaveBeenCalledTimes(1)
})

it("标签申请失败且官方未确认时，不能凭可查到的包裹号继续发货", async () => {
  const row = order("A")
  setup([row])
  api.requestShipBoxMarkQuiet.mockResolvedValue({ ok: false, error: "官方未受理箱唛" })
  const result = await prepare([row])
  expect(result.groups).toEqual([])
  expect(result.issues[0]?.reason).toContain("未受理箱唛")
  expect(api.readReservationPackagesAction).not.toHaveBeenCalled()
})

const group = { store: "A", deliveryOrderSns: ["A1", "A2"] }
const match = { ok: true, skuSumWeight: 3485, deliveryOrderSnNotPrintBox: [] }

it("批量装箱 51 单按 50 + 1 分别预检、估重和估体积，保留原来的单号顺序", async () => {
  const ids = Array.from({ length: 51 }, (_, i) => "FH-" + i)
  const batches = packingBatches(ids)
  expect(batches.map(b => b.length)).toEqual([50, 1])
  expect(batches.flat()).toEqual(ids)
  api.packingMatchAction.mockResolvedValueOnce({ ...match, skuSumWeight: 50100 }).mockResolvedValueOnce(match)
  api.getShipPredictVolumeAction.mockResolvedValueOnce({ ok: true, predictVolume: "1.1" })
    .mockResolvedValueOnce({ ok: true, predictVolume: "0.2" })
  const estimates = []
  for (const deliveryOrderSns of batches) estimates.push(await reservationEstimate({ store: "A", deliveryOrderSns }, () => true))
  expect(estimates).toMatchObject([{ kg: 51, vol: "1.1" }, { kg: 4, vol: "0.2" }])
  const inputs = batches.map(deliveryOrderSns => [{ store: "A", deliveryOrderSns }])
  expect(api.packingMatchAction.mock.calls).toEqual(inputs)
  expect(api.getShipPredictVolumeAction.mock.calls).toEqual(inputs)
})

it("更换物流优先使用完整 SKU 总重，回退时仅取同一批次一致的总重一次", () => {
  const row = { expressBatchSn: "B1", predictTotalPackageWeight: 6000 }
  expect(logisticsBatchKg(3485, [row, row])).toBe(4)
  expect(logisticsBatchKg(null, [row, row, row])).toBe(6)
  expect(logisticsBatchKg(null, [row, { ...row, expressBatchSn: "B2" }])).toBeNull()
  expect(logisticsBatchKg(null, [row, { ...row, predictTotalPackageWeight: 2000 }])).toBeNull()
  expect(logisticsBatchKg(null, [])).toBeNull()
})

it.each([null, "0", "NaN", ""])("体积为空或无效（%s）仍保留批量装箱同口径的重量，显式提示默认值", async predictVolume => {
  api.packingMatchAction.mockResolvedValue(match)
  api.getShipPredictVolumeAction.mockResolvedValue({ ok: true, predictVolume })
  expect(await reservationEstimate(group, () => true)).toEqual({ match, kg: 4, vol: "0.01", notice: expect.stringContaining("预填") })
  expect(api.packingMatchAction).toHaveBeenCalledWith(group)
  expect(api.getShipPredictVolumeAction).toHaveBeenCalledWith(group)
})

it.each([
  { ...match, skuSumWeight: 0 }, { ...match, skuSumWeight: null },
  { ...match, deliveryOrderSnNotPrintBox: ["A2"] }, { ok: false, boxMarkPending: true },
])("重量或标签延迟时重查一次，只按完整名单预估体积", async first => {
  vi.useFakeTimers()
  api.packingMatchAction.mockResolvedValueOnce(first).mockResolvedValueOnce(match)
  api.getShipPredictVolumeAction.mockResolvedValue({ ok: true, predictVolume: "0.14" })
  const pending = reservationEstimate(group, () => true)
  await vi.runAllTimersAsync()
  expect(await pending).toMatchObject({ kg: 4, vol: "0.14" })
  expect(api.packingMatchAction.mock.calls).toEqual([[group], [group]])
  expect(api.getShipPredictVolumeAction).toHaveBeenCalledTimes(1)
  expect(api.requestShipBoxMarkQuiet).not.toHaveBeenCalled()
})

it("体积接口报错时保留重量和原始原因，不能将通信失败当成默认体积自动报价", async () => {
  api.packingMatchAction.mockResolvedValue(match)
  api.getShipPredictVolumeAction.mockResolvedValue({ ok: false, error: "4000000 SYSTEM_EXCEPTION" })
  expect(await reservationEstimate(group, () => true)).toEqual({ match, kg: 4, vol: "", notice: "4000000 SYSTEM_EXCEPTION" })
  expect(await reservationEstimate(group, () => true, 4, "0.5")).toEqual({ match, kg: 4, vol: "0.5", notice: "" })
  expect(api.getShipPredictVolumeAction).toHaveBeenCalledTimes(1)
})

it("重量仍空时保留体积，支持只手填重量，手填数值也不能绕过标签检查", async () => {
  vi.useFakeTimers()
  api.packingMatchAction.mockResolvedValue({ ...match, skuSumWeight: null })
  api.getShipPredictVolumeAction.mockResolvedValue({ ok: true, predictVolume: "0.3" })
  const pending = reservationEstimate(group, () => true)
  await vi.runAllTimersAsync()
  expect(await pending).toMatchObject({ kg: null, vol: "0.3" })
  expect(await reservationEstimate(group, () => true, 6)).toMatchObject({ kg: 6, vol: "0.3" })
  api.packingMatchAction.mockResolvedValue({ ...match, deliveryOrderSnNotPrintBox: ["A2"] })
  const rejected = reservationEstimate(group, () => true, 6, "0.5")
  await vi.runAllTimersAsync()
  expect(await rejected).toEqual({ rejected: ["A2"] })
})

it("明确要求商品条码时保留原错误，不能当作箱唛延时或绕过校验", async () => {
  api.packingMatchAction.mockResolvedValue({ ok: false, boxMarkPending: false, error: "请先打印商品条码" })
  await expect(reservationEstimate(group, () => true, 5, "0.2")).rejects.toThrow("商品条码")
  expect(api.packingMatchAction).toHaveBeenCalledTimes(1)
  expect(api.getShipPredictVolumeAction).not.toHaveBeenCalled()
})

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

it("操作店原地址失效时不借用默认仓，也不换店申请标签", async () => {
  const row = { ...order("A"), deliveryAddressId: 999 }
  setup([row])
  const result = await prepare([row])
  expect(result.groups).toEqual([])
  expect(result.issues).toMatchObject([{ storeId: "A", state: "skipped", reason: expect.stringContaining("原发货地址") }])
  expect(api.getMallAddressesAction.mock.calls).toEqual([["A"]])
  expect(api.requestShipBoxMarkQuiet).not.toHaveBeenCalled()
  expect(api.readReservationPackagesAction).not.toHaveBeenCalled()
})

it("按请求的店铺和单号核对，忽略异店镜像和批次外返回的单据", async () => {
  const target = order("A", "shared")
  api.getReservationRowsAction.mockResolvedValue({
    ok: true, issues: [], rows: [order("B", "shared"), order("A", "other")],
    confirmedShipments: [{ ...order("B", "shared"), state: "accepted" }],
  })
  const result = await prepare([target])
  expect(result.groups).toEqual([])
  expect(result.issues).toMatchObject([{ storeId: "A", deliveryOrderSn: "shared", state: "skipped" }])
  expect(api.requestShipBoxMarkQuiet).not.toHaveBeenCalled()
  const uncertain = { ...target, state: "uncertain" as const, reason: "待核实" }
  expect(await reviewUncertain([uncertain])).toEqual([uncertain])
})

it("未确认店铺的跳过项保留在明细中，不能用展示店回查失败批次", () => {
  const ambiguous = { ...order("B"), confirmed: false, state: "skipped" as const, reason: "多店可见" }
  const failed = { ...order("A"), state: "failed" as const, reason: "明确失败" }
  const accepted = { ...order("C"), state: "accepted" as const, reason: "" }
  expect(reservationFocus([ambiguous, failed])).toEqual({
    status: "pending", targets: [failed], results: [ambiguous, failed],
  })
  expect(reservationFocus([ambiguous, failed, accepted])).toEqual({
    status: "shipping", targets: [accepted], results: [ambiguous, failed, accepted],
  })
})

it("同一收货仓下地址变化后，快捷勾选和预约拆组，手动装箱不混用首单地址", () => {
  const receiveAddress = { receiverName: "测试", phone: "", provinceName: "", provinceCode: 1,
    cityName: "", cityCode: 2, districtName: "", districtCode: 3, detailAddress: "北门" }
  const first = { ...order("A", "first"), receiveAddress }
  const second = { ...order("A", "second"), receiveAddress: { ...receiveAddress } }
  const changed = { ...second, receiveAddress: { ...receiveAddress, detailAddress: "南门" } }
  expect(packingDestinationError([first, second])).toBe("")
  expect(packingDestinationError([first, changed])).toContain("分批装箱")
  expect(packingDestinationError([first, { ...second, receiveAddress: null }])).toContain("缺少")
  expect(packingDestinationError([first, { ...second, subWarehouseId: 602 }])).toContain("分批装箱")
  expect(shipmentRoutes([first, second])).toHaveLength(1)
  expect(shipmentRoutes([first, changed])).toHaveLength(2)
  expect(shipmentGroups([first, changed]).map(group => group.rows)).toEqual([[first], [changed]])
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

it("标签锁仍有效的单等平台确认，不重复申请或连带阻断同组新单", async () => {
  vi.useFakeTimers()
  const rows = [{ ...order("A", "A1"), labelRequested: true }, order("A", "A2")]
  setup(rows)
  const promise = prepare(rows)
  await vi.runAllTimersAsync()
  const result = await promise
  expect(result.groups[0]?.rows.map(r => r.deliveryOrderSn)).toEqual(["A2"])
  expect(result.issues).toMatchObject([{ deliveryOrderSn: "A1", reason: expect.stringContaining("箱唛") }])
  expect(api.readReservationPackagesAction.mock.calls).toEqual([[{ store: "A", sns: ["A2"] }]])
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
