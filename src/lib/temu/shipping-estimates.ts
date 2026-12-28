/** 平台推荐物流按整千克比价和发货。零重和未返回不能当作已称重。 */
export function estimatedKg(grams: number | null): number | null {
  return grams != null && Number.isFinite(grams) && grams > 0 ? Math.ceil(grams / 1000) : null
}

/** 仅用于更换整批物流。发货单可能逐行重复同一个批次总重，不能按单相加。 */
export function logisticsBatchKg(
  skuGrams: number | null,
  rows: readonly { expressBatchSn: string | null; predictTotalPackageWeight?: number | null }[],
): number | null {
  const kg = estimatedKg(skuGrams)
  if (kg != null) return kg
  const first = rows[0]
  if (!first?.expressBatchSn || !rows.every(r => r.expressBatchSn === first.expressBatchSn &&
    r.predictTotalPackageWeight === first.predictTotalPackageWeight)) return null
  return estimatedKg(first.predictTotalPackageWeight ?? null)
}

export const DEFAULT_VOLUME_M3 = "0.01"

export function validVolume(value: string | null | undefined): value is string {
  return !!value && value.length <= 32 && /^(?:\d+\.?\d*|\.\d+)$/.test(value) && Number(value) > 0
}
