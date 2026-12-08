/** 2026-11-20 起，TEMU 对部分海外备货单校验每包内每个 SKU 的非零件数。 */
export const OVERSEAS_MIN_SKU_PER_PACKAGE = 5

export function smallPackageSku(packages: ReadonlyArray<Readonly<Record<number, number>>>): string | null {
  for (const [index, pkg] of packages.entries()) {
    for (const [skuId, qty] of Object.entries(pkg)) {
      if (qty > 0 && qty < OVERSEAS_MIN_SKU_PER_PACKAGE) {
        return `第 ${index + 1} 包的 SKU ${skuId} 为 ${qty} 件`
      }
    }
  }
  return null
}

/** 海外仓区只能用于提醒。是否强制校验这张单据由 TEMU 的业务回执决定。 */
export function overseasPackageWarning(packages: ReadonlyArray<Readonly<Record<number, number>>>): string | null {
  const small = smallPackageSku(packages)
  return small && `${small}。部分海外备货单要求每包内同一 SKU 为 0 或至少 ${OVERSEAS_MIN_SKU_PER_PACKAGE} 件。`
}
