"use server"

import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { temuShipOrders } from "@/db/schema"
import { redis } from "@/lib/redis"
import { parsePickupSlots, validPickup } from "@/lib/temu/pickup-windows"
import { validVolume } from "@/lib/temu/shipping-estimates"
import { requireTemuWriteStore } from "@/server/services/temu-access"
import { temuShipLogisticsMatchSchema } from "@/server/schemas/temu"
import {
  getLogisticsConfigAction, getLogisticsMatchAction, getMallAddressesAction, getShipPackagesAction, getReservationRowsAction, sendPackingAction,
} from "./temu-ship"

type Quote = {
  fingerprint: string
  sns: string[]
  address: number
  destination: number
  weight: number
  volume: string
  packageCounts: number[]
  options: Array<{ index: number; id: number; name: string; predictId: number | null; windows: unknown[] }>
}

function quoteKey(enterprise: string, store: string, id: string) {
  return `temu:reservation:${enterprise}:${store}:${id}`
}

// 只保存影响本次报价的字段摘要。状态回查更新时间和打印标记会正常变化。
async function orderSnapshot(store: string, sns: string[], destination: number) {
  const t = temuShipOrders
  const rows = await db.select({
    sn: t.deliveryOrderSn, qty: t.deliverSkcNum, skc: t.productSkcId, code: t.skcExtCode,
    from: t.deliveryAddressId, to: t.receiveAddressInfo, packages: t.deliverPackageNum,
  }).from(t).where(and(eq(t.storeId, store), eq(t.status, 0), eq(t.subWarehouseId, destination),
    inArray(t.deliveryOrderSn, sns))).orderBy(t.deliveryOrderSn)
  if (rows.length !== sns.length) return null
  // 待装箱的包数可能从 0 变成实数。按单独立核对，避免有一单为 0 就放过整批的包数变化。
  const bySn = new Map(rows.map(r => [r.sn, r.packages]))
  const fingerprint = createHash("sha256").update(JSON.stringify(rows.map(r => ({ ...r, packages: undefined })))).digest("hex")
  return { fingerprint, counts: sns.map(sn => bySn.get(sn) ?? 0), addresses: rows.map(r => r.to) }
}

const quoteSchema = temuShipLogisticsMatchSchema.extend({
  packageCounts: z.array(z.int().positive()).min(1).max(50).optional(),
})

/** 将预览的每批单号和平台报价绑定，提交时无需信任浏览器回传的重量、报价或时间窗。 */
export async function quoteReservationAction(input: unknown) {
  const parsed = quoteSchema.safeParse(input)
  if (!parsed.success) return { ok: false as const, error: "请核对收发地址、包裹数和重量" }
  const q = parsed.data
  if (!validVolume(q.predictVolume)) {
    return { ok: false as const, error: "体积无效，请核实后重新比价" }
  }
  const guard = await requireTemuWriteStore(q.store, "temu_ship", "temu_confirm_shipment")
  if (!guard.ok) return guard
  if (q.predictTotalPackageWeight % 1000 !== 0) return { ok: false as const, error: "重量须为整千克" }
  const snapshot = await orderSnapshot(q.store, q.deliveryOrderSns, q.subWarehouseId)
  if (!snapshot) return { ok: false as const, error: "发货单范围或状态变化，请重新核对" }
  const address = JSON.stringify(q.receiveAddressInfo)
  if (snapshot.addresses.some(value => {
    const parsedAddress = quoteSchema.shape.receiveAddressInfo.safeParse(value)
    return !parsedAddress.success || JSON.stringify(parsedAddress.data) !== address
  })) return { ok: false as const, error: "收货地址不同或已变化，请重新核对" }
  const packageCounts = q.packageCounts ?? snapshot.counts
  if (packageCounts.length !== snapshot.counts.length || packageCounts.some(n => n <= 0) ||
    packageCounts.reduce((sum, n) => sum + n, 0) !== q.totalPackageNum ||
    snapshot.counts.some((n, i) => n > 0 && n !== packageCounts[i])) {
    return { ok: false as const, error: "包裹数量不一致，请重新核对" }
  }
  const result = await getLogisticsMatchAction(q)
  if (!result.ok) return result
  const quote: Quote = {
    fingerprint: snapshot.fingerprint, sns: q.deliveryOrderSns, address: q.deliveryAddressId, destination: q.subWarehouseId,
    weight: q.predictTotalPackageWeight, volume: q.predictVolume, packageCounts,
    options: result.list.flatMap((o, index) => o.expressCompanyId && o.expressCompanyName && o.pickupMethod !== 1
      ? [{ index, id: o.expressCompanyId, name: o.expressCompanyName, predictId: o.predictId, windows: o.channelScheduleTimeList }] : []),
  }
  const quoteId = randomUUID()
  await redis.set(quoteKey(guard.store.enterpriseId, q.store, quoteId), JSON.stringify(quote), "EX", 900)
  return { ...result, quoteId, list: result.list.map((o, optionIndex) => ({ ...o, optionIndex })) }
}

const reservationSchema = z.object({
  store: z.string().uuid(), quoteId: z.string().uuid(), companyId: z.number().int().positive(),
  optionIndex: z.int().nonnegative().optional(),
  pickup: z.number().int().positive(), skipInventory: z.boolean(),
})

export async function sendReservationAction(input: unknown) {
  const parsed = reservationSchema.safeParse(input)
  if (!parsed.success) return { ok: false as const, error: "请先确认物流公司和取货时间" }
  const { store, quoteId, companyId, pickup, skipInventory } = parsed.data
  const guard = await requireTemuWriteStore(store, "temu_ship", "temu_confirm_shipment")
  if (!guard.ok) return guard
  const raw = await redis.get(quoteKey(guard.store.enterpriseId, store, quoteId))
  if (!raw) return { ok: false as const, error: "报价已过期，请重新比价" }
  const quote = JSON.parse(raw) as Quote
  const options = quote.options.filter(o => o.id === companyId &&
    (parsed.data.optionIndex == null || o.index === parsed.data.optionIndex))
  const option = options.length === 1 ? options[0] : undefined
  if (!quote.packageCounts || !option) return { ok: false as const, error: "无法确定所选物流报价，请重新比价" }
  const config = await getLogisticsConfigAction()
  if (!config.ok || config.blacklist.some(c => c.expressCompanyId === companyId)) {
    return { ok: false as const, error: "物流公司不可用，请重新核对" }
  }
  const checked = await getReservationRowsAction({ store, deliveryOrderSns: quote.sns })
  if (!checked.ok) return checked
  const waitingForLabels = checked.rows.filter(r => !r.isDemo && r.isPrintBoxMark !== true)
  if (!checked.issues.length && waitingForLabels.length) {
    return { ok: false as const, error: `TEMU 未确认 ${waitingForLabels.map(r => r.deliveryOrderSn).join("、")} 的打包标签（箱唛），本批未发货，请重新核对` }
  }
  if (checked.issues.length || checked.rows.some(r => r.subWarehouseId !== quote.destination)) {
    // 本次没有提交整批。仅已有提交记录的单据需要回查，其余可重新选中并比价。
    const issues = new Map(checked.issues.map(issue => [issue.deliveryOrderSn, issue]))
    for (const confirmed of checked.confirmedShipments) issues.set(confirmed.deliveryOrderSn, confirmed)
    const outcomes = quote.sns.map(deliveryOrderSn => ({
      ...(issues.get(deliveryOrderSn) ?? { deliveryOrderSn, storeId: store, state: "skipped" as const,
        reason: "同批单据状态或收货仓变化，本单未提交，请重新核对并比价" }),
      confirmed: true,
    }))
    return { ok: false as const, uncertain: checked.issues.some(i => i.state === "uncertain"),
      outcomes, error: checked.issues[0]?.reason ?? "收货仓已变化，请重新核对" }
  }
  const current = await orderSnapshot(store, quote.sns, quote.destination)
  if (current?.fingerprint !== quote.fingerprint ||
    current.counts.some((n, i) => n > 0 && n !== quote.packageCounts[i])) {
    return { ok: false as const, error: "单据、包裹数或地址变化，请重新核对并比价" }
  }
  const addresses = await getMallAddressesAction(store)
  if (!addresses.ok || !addresses.rows.some(a => a.id === quote.address)) {
    return { ok: false as const, error: "发货地址不可用，请重新核对" }
  }
  if (!validPickup(parsePickupSlots(option.windows), pickup)) {
    return { ok: false as const, error: "取货时间已失效，请重新预约" }
  }
  // 仍走共享提交出口，按企业和发货单号防重，复核库存后才真正提交。
  const r = await sendPackingAction({
    store, deliveryOrderSns: quote.sns, deliveryAddressId: quote.address,
    predictPackageVolume: quote.volume, skipInventory,
    payload: { deliverMethod: 2, expressCompanyId: option.id, expressCompanyName: option.name,
      predictTotalPackageWeight: quote.weight, expectPickUpGoodsTime: pickup, pickupMethod: 0,
      predictId: option.predictId ?? undefined, expressPackageNum: quote.packageCounts.reduce((sum, n) => sum + n, 0) },
  })
  if (r.ok) return r
  return { ok: false as const, error: r.error,
    uncertain: ("uncertain" in r && r.uncertain) || ("code" in r && r.code === "shipment_already_submitted") }
}

/** 限制单次请求的并发量，避免浏览器为每个包裹排队发送一次 Server Action。 */
export async function readReservationPackagesAction(input: unknown) {
  const { store, sns } = z.object({ store: z.string().uuid(),
    sns: z.array(z.string().min(1).max(64)).min(1).max(4) }).parse(input)
  return Promise.all(sns.map(async sn => {
    const result = await getShipPackagesAction({ store, deliveryOrderSn: sn })
    return { sn, result }
  }))
}
