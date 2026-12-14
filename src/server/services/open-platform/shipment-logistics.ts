import { createHash, randomUUID } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { temuLogisticsConfig, temuStores } from "@/db/schema/temu"
import { redis } from "@/lib/redis"
import {
  logisticsBatch, logisticsChoice, logisticsPreviewInput, logisticsSlot, previewLogistics,
  type ChangeInput, type PreviewInput, type PreviewResult,
} from "@/lib/open-platform/shipment-logistics"
import {
  changeShipLogisticsAction, getLogisticsMatchAction, getShipPredictVolumeAction, packingMatchAction,
  type TemuShipLogisticsOption,
} from "@/server/actions/temu-ship"
import { runAuthorizedTemuQuery } from "@/server/services/temu-query-scope"
import { OpenApiError, type OpenRequest } from "./access"
import { bjTime, changed, currentBatch, observeLogistics, type LogisticsStore } from "./shipment-logistics-source"

const lifetime = 600
const snapshot = z.object({
  enterpriseId: z.uuid(), connectionId: z.uuid(), storeId: z.uuid(), expiresAt: z.number(),
  expressDeliverySn: z.string(), batch: logisticsBatch, selected: logisticsChoice, revision: z.string(),
})
type Owner = { enterpriseId: string; connectionId: string }
type Option = PreviewResult["options"][number]
// TEMU may include a zero seconds component in the schedule.
const slotSchema = z.object({
  bjDate: z.string(), bjStartTime: z.string(), bjEndTime: z.string(),
}).transform(s => ({
  bjDate: s.bjDate, bjStartTime: s.bjStartTime.replace(/^(\d\d:\d\d):00$/, "$1"),
  bjEndTime: s.bjEndTime.replace(/^(\d\d:\d\d):00$/, "$1"),
})).pipe(logisticsSlot)

function price(value: string | null) {
  return value && /^\d+(\.\d+)?$/.test(value) && Number.isFinite(Number(value)) ? String(Number(value)) : null
}
function optionsFor(list: TemuShipLogisticsOption[], target: number, now: number) {
  const choices = new Map<number, { option: Option; predictId: number | null; windows: string[] }>()
  const ambiguous = new Set<number>()
  for (const item of list) {
    const { expressCompanyId: id, expressCompanyName: name } = item
    if (!id || !name || (item.pickupMethod != null && item.pickupMethod !== 0)) continue
    if (choices.has(id)) { ambiguous.add(id); continue }
    const windows: string[] = []
    const slots = item.channelScheduleTimeList.flatMap(raw => {
      const slot = slotSchema.safeParse(raw)
      if (!slot.success) return []
      const { bjDate, bjStartTime, bjEndTime } = slot.data
      const start = Date.parse(bjDate + "T" + bjStartTime + ":00+08:00")
      const end = Date.parse(bjDate + "T" + bjEndTime + ":00+08:00")
      if (start > end || end <= now) return []
      if (target > now && target >= start && target <= end) windows.push(bjStartTime + "-" + bjEndTime)
      return [slot.data]
    })
    if (!slots.length) continue
    const minFee = price(item.minSupplierChargeAmount), maxFee = price(item.maxSupplierChargeAmount)
    if (minFee && maxFee && Number(minFee) > Number(maxFee)) continue
    choices.set(id, { predictId: item.predictId, windows: windows.sort(), option: { expressCompanyId: id, expressCompanyName: name,
      minFee, maxFee, feeIncomplete: minFee === null || maxFee === null, slots, availableAtTarget: windows.length > 0 } })
  }
  for (const id of ambiguous) choices.delete(id)
  return choices
}

function unavailable(): never {
  throw new OpenApiError(502, "logistics_quote_unavailable", "无法核实整批物流报价，请稍后重新预览")
}

async function quote(store: LogisticsStore, input: PreviewInput) {
  const { storeId, expressDeliverySn } = input
  const base: PreviewResult = { storeId, expressDeliverySn, status: "choose_option",
    batchCandidates: [], batch: null, selected: null, options: [], previewId: null, expiresAt: null }
  const source = await currentBatch(store, expressDeliverySn, input.expressBatchSn)
  if (source.candidates) {
    base.status = "choose_batch"
    base.batchCandidates = source.candidates
    return { result: base }
  }
  const { first, orders, address } = source
  const sns = orders.map(r => r.deliveryOrderSn)
  const packageCount = orders.reduce((sum, row) => sum + row.deliverPackageNum, 0)
  const [config] = await db.select().from(temuLogisticsConfig).where(eq(temuLogisticsConfig.enterpriseId, store.enterpriseId))
  const blocked = new Set(config?.blacklist.map(c => c.expressCompanyId))
  const priority = new Map(config?.priority.map((c, i) => [c.expressCompanyId, i]))
  const groups = []
  let grams = 0, volume = 0, missingWeight = false, missingVolume = false
  for (let i = 0; i < sns.length; i += 50) {
    const group = { store: storeId, deliveryOrderSns: sns.slice(i, i + 50) }
    groups.push(group)
    const [match, predicted] = await Promise.all([packingMatchAction(group), getShipPredictVolumeAction(group)])
    if (match.ok && match.skuSumWeight && match.skuSumWeight > 0) grams += match.skuSumWeight
    else missingWeight = true
    const v = predicted.ok ? Number(predicted.predictVolume) : 0
    if (Number.isFinite(v) && v > 0) volume += v
    else missingVolume = true
  }
  // shiporderv2 can repeat the total batch weight on every line. Never sum it per order.
  if (missingWeight && first.predictTotalPackageWeight && first.predictTotalPackageWeight > 0 &&
    orders.every(o => o.predictTotalPackageWeight === first.predictTotalPackageWeight)) {
    grams = first.predictTotalPackageWeight
    missingWeight = false
  }
  const weightKg = missingWeight ? 1 : Math.max(1, Math.ceil(grams / 1000))
  const volumeM3 = missingVolume ? 0.01 : Number(volume.toFixed(8))
  const current = { expressCompanyId: first.expressCompanyId, expressCompanyName: first.expressCompany,
    pickupAt: first.expectPickUpGoodsTime ? bjTime(first.expectPickUpGoodsTime) : null }
  const batch = logisticsBatch.parse({ expressBatchSn: first.expressBatchSn, deliveryOrderSns: sns, packageCount,
    current, weightKg, volumeM3, defaultWeight: missingWeight, defaultVolume: missingVolume })
  base.batch = batch
  const target = input.pickupAt ? Date.parse(input.pickupAt) : first.expectPickUpGoodsTime ?? 0
  let choices: ReturnType<typeof optionsFor> | undefined
  let mostUsed: number | null = null
  for (const group of groups) {
    const result = await getLogisticsMatchAction({ ...group, receiveAddressInfo: address,
      deliveryAddressId: first.deliveryAddressId, subWarehouseId: first.subWarehouseId,
      predictTotalPackageWeight: weightKg * 1000, totalPackageNum: packageCount, predictVolume: String(volumeM3) })
    if (!result.ok) unavailable()
    const available = optionsFor(result.list, target, Date.now())
    if (!choices) {
      choices = available
      mostUsed = result.mostUsed?.expressCompanyId ?? null
    } else {
      // Quotes for the same batch must agree across all chunks.
      for (const [id, entry] of choices) {
        if (JSON.stringify(entry.option) !== JSON.stringify(available.get(id)?.option)) choices.delete(id)
      }
    }
  }
  if (!choices) unavailable()
  const rank = (id: number) => priority.get(id) ?? (id === mostUsed ? priority.size : priority.size + 1)
  base.options = [...choices.values()].map(item => item.option).filter(o => !blocked.has(o.expressCompanyId))
    .sort((a, b) => Number(b.availableAtTarget) - Number(a.availableAtTarget) || rank(a.expressCompanyId) - rank(b.expressCompanyId))
  const id = input.expressCompanyId ?? first.expressCompanyId
  const chosen = base.options.find(o => o.expressCompanyId === id && o.availableAtTarget)
  if (!chosen || target % 60000 !== 0 || (id === current.expressCompanyId && target === first.expectPickUpGoodsTime)) return { result: base }
  base.status = "ready"
  const pickupAt = bjTime(target)
  base.selected = logisticsChoice.parse({ ...chosen, pickupAt })
  const revision = createHash("sha256").update(JSON.stringify([
    store.enterpriseId, store.id, store.appId, store.mallId, store.accessTokenEncrypted, first.deliveryAddressId,
    first.subWarehouseId, Object.entries(address).sort(), orders.map(o => [o.deliveryOrderSn, o.deliverPackageNum]),
    batch, base.selected, choices.get(id)?.windows,
  ])).digest("hex")
  return { result: base, revision, deliveryAddressId: first.deliveryAddressId, predictId: choices.get(id)?.predictId }
}

function cacheKey(owner: Owner, id: string) {
  return "hanxing:open:" + owner.enterpriseId + ":" + owner.connectionId + ":logistics:" + id
}

export async function previewShipmentLogistics(context: OpenRequest, raw: unknown) {
  const input = logisticsPreviewInput.parse(raw)
  const { storeId, expressDeliverySn } = input
  const { enterpriseId, connectionId, stores } = context.actor
  if (!stores.some(s => s.id === storeId && s.actions.includes(previewLogistics) && s.actions.includes("temu_list_shipments"))) {
    throw new OpenApiError(403, "store_permission_denied", "需要同店发货单查询与改约权限")
  }
  context.storeId = storeId
  context.target = expressDeliverySn
  const [store] = await db.select().from(temuStores).where(and(eq(temuStores.id, storeId), eq(temuStores.enterpriseId, enterpriseId),
    eq(temuStores.enabled, true), eq(temuStores.isDemo, false)))
  if (!store) throw new OpenApiError(403, "store_unavailable", "店铺不可用")
  const { result, revision } = await runAuthorizedTemuQuery({ store, tab: "temu_ship", warehouseRead: false }, () => quote(store, input))
  if (!revision) return result
  const expiresAt = Date.now() + lifetime * 1000
  const previewId = randomUUID()
  const data = snapshot.parse({ ...result, enterpriseId, connectionId, expiresAt, revision })
  await redis.set(cacheKey(context.actor, previewId), JSON.stringify(data), "EX", lifetime)
  return { ...result, previewId, expiresAt: bjTime(expiresAt) }
}

export async function readLogisticsPreview(owner: Owner, input: ChangeInput) {
  const raw = await redis.get(cacheKey(owner, input.previewId))
  const saved = snapshot.safeParse(raw && JSON.parse(raw))
  if (!saved.success || saved.data.enterpriseId !== owner.enterpriseId || saved.data.connectionId !== owner.connectionId ||
    saved.data.storeId !== input.storeId || saved.data.expiresAt <= Date.now()) {
    throw new OpenApiError(409, "preview_expired", "预览已过期或不属于当前连接及店铺，请重新预览")
  }
  if (saved.data.selected.feeIncomplete && !input.acceptIncompleteFee) {
    throw new OpenApiError(409, "fee_confirmation_required", "运费未知或报价不完整，请先让用户明确接受")
  }
  return saved.data
}

export async function executeLogisticsChange(store: LogisticsStore, owner: Owner, input: ChangeInput) {
  const saved = await readLogisticsPreview(owner, input)
  const { batch, selected, expressDeliverySn } = saved
  const fresh = await runAuthorizedTemuQuery({ store, tab: "temu_ship", warehouseRead: false }, () => quote(store, {
    storeId: store.id, expressDeliverySn, expressBatchSn: batch.expressBatchSn,
    expressCompanyId: selected.expressCompanyId, pickupAt: selected.pickupAt,
  }))
  if (!fresh.revision || saved.revision !== fresh.revision || saved.expiresAt <= Date.now() || Date.parse(selected.pickupAt) <= Date.now()) changed()
  const response = await changeShipLogisticsAction({
    store: store.id, expressBatchSn: batch.expressBatchSn, deliveryAddressId: fresh.deliveryAddressId,
    payload: { deliverMethod: 2, pickupMethod: 0, expressCompanyId: selected.expressCompanyId,
      expressCompanyName: selected.expressCompanyName, expectPickUpGoodsTime: Date.parse(selected.pickupAt),
      predictTotalPackageWeight: batch.weightKg * 1000, predictId: fresh.predictId ?? undefined,
      expressPackageNum: batch.packageCount },
  })
  if (!response.ok) throw new OpenApiError(422, "logistics_change_failed", "改约未通过，请核对原操作回执")
  const observed = await observeLogistics(store, batch.deliveryOrderSns).catch(() => [])
  const confirmed = observed.length === batch.deliveryOrderSns.length && observed.every(o =>
    o.expressCompanyId === selected.expressCompanyId && o.pickupAt === selected.pickupAt &&
    o.expressBatchSn === response.expressBatchSn)
  return { receipt: { expressBatchSn: response.expressBatchSn, logisticsSnapshots: observed,
    followUpRequired: !confirmed }, awaitingEvidence: !confirmed }
}
