import { getShipPredictVolumeAction, packingMatchAction } from "@/server/actions/temu-ship"
import { DEFAULT_VOLUME_M3, estimatedKg, validVolume } from "@/lib/temu/shipping-estimates"
import { chunk } from "./ship-auto-ship-plan"

/** 同一张报价只能覆盖一批，预检、总体积、比价和提交使用同一份名单。 */
export function packingBatches<T>(rows: readonly T[]) {
  return chunk(rows, 50)
}

/** 仅重查滞后的装箱校验，不再申请箱唛。手填重量也必须通过打印和物流资格校验。 */
export async function reservationEstimate(
  input: { store: string; deliveryOrderSns: string[] },
  current: () => boolean,
  manualKg?: number,
  manualVolume?: string,
) {
  let match = await packingMatchAction(input)
  const pending = match.ok
    ? match.deliveryOrderSnNotPrintBox.length > 0 ||
      (match.ableUsePlatformExpress !== false && manualKg == null && estimatedKg(match.skuSumWeight) == null)
    : "boxMarkPending" in match && match.boxMarkPending
  if (pending && current()) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    if (!current()) return null
    match = await packingMatchAction(input)
  }
  if (!current()) return null
  if (!match.ok) throw new Error(match.error)
  if (match.deliveryOrderSnNotPrintBox.length) {
    const rejected = input.deliveryOrderSns.filter(sn => match.deliveryOrderSnNotPrintBox.includes(sn))
    if (!rejected.length) throw new Error("平台返回的未打印单号与本批不符，请重新核对")
    return { rejected }
  }
  if (match.ableUsePlatformExpress === false) throw new Error("该组不可使用平台推荐物流")
  const kg = manualKg ?? estimatedKg(match.skuSumWeight)
  if (manualVolume != null) return { match, kg, vol: manualVolume.trim(), notice: "" }
  // 与批量装箱一致，预估体积允许为空。体积缺失不能抹掉已经取得的 SKU 重量。
  const volume = await getShipPredictVolumeAction(input).catch(() => null)
  if (!volume?.ok) return { match, kg, vol: "", notice: volume?.error ?? "发货总体积查询失败" }
  if (validVolume(volume.predictVolume)) return { match, kg, vol: volume.predictVolume, notice: "" }
  return { match, kg, vol: DEFAULT_VOLUME_M3, notice: `TEMU 未返回有效体积。已预填 ${DEFAULT_VOLUME_M3} m³，请核对后再发货。` }
}
