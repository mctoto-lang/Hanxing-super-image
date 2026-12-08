import { randomUUID } from "node:crypto"
import { and, eq, isNull, or, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { productionWaybills } from "@/db/schema/inventory"
import { decrypt, encrypt } from "@/lib/crypto"
import { needsPhoneTail, type OrderLogistics, type PhoneVerification, type Waybill } from "@/lib/logistics"
import type { InventoryTx } from "./inventory-core"
import { readLogisticsConfig } from "./logistics-config"
import { queryJuheExpress } from "./juhe-express"

function orderScope(enterpriseId: string, orderId: string) {
  return and(eq(productionWaybills.enterpriseId, enterpriseId), eq(productionWaybills.orderId, orderId))
}

export async function readOrderLogistics(enterpriseId: string, orderId: string): Promise<OrderLogistics> {
  const config = await readLogisticsConfig(enterpriseId)
  if (!config.enabled) return { enabled: false, waybill: null }
  const [bill] = await db.select({
    carrier: productionWaybills.carrier, trackingNo: productionWaybills.trackingNo, version: productionWaybills.version,
    trace: productionWaybills.trace, checkedAt: productionWaybills.checkedAt, lastError: productionWaybills.lastError,
    hasPhone: sql<boolean>`${productionWaybills.phoneEncrypted} is not null`,
  }).from(productionWaybills).where(orderScope(enterpriseId, orderId))
  return { enabled: true, waybill: bill ? { ...bill, checkedAt: bill.checkedAt?.toISOString() ?? null } : null }
}

/** 编辑生产单和登记工厂出货共用；调用方在同一事务中已锁定生产单。 */
export async function saveOrderWaybill(tx: InventoryTx, enterpriseId: string, orderId: string,
  expectedVersion: string | null, waybill: Waybill | null) {
  const config = await readLogisticsConfig(enterpriseId, tx)
  if (!config.enabled) return "本企业未开通物流查询"
  const scope = orderScope(enterpriseId, orderId)
  const [current] = await tx.select().from(productionWaybills).where(scope)
  if ((current?.version ?? null) !== expectedVersion) return "运单已更新，请重新打开弹窗后再试"
  if (current && waybill?.carrier === current.carrier && waybill.trackingNo === current.trackingNo) return null
  if (current) await tx.delete(productionWaybills).where(scope)
  if (waybill) await tx.insert(productionWaybills).values({ enterpriseId, orderId, ...waybill })
  return null
}

export async function refreshOrderWaybill(enterpriseId: string, orderId: string, version: string, phone?: PhoneVerification) {
  const config = await readLogisticsConfig(enterpriseId)
  if (!config.enabled) return { ok: false as const, error: "本企业未开通物流查询" }
  const scope = and(orderScope(enterpriseId, orderId), eq(productionWaybills.version, version))
  const [bill] = await db.select().from(productionWaybills).where(scope)
  const changed = "运单已变更，请重新打开详情查看当前运单"
  if (!bill) return { ok: false as const, error: changed }
  if (needsPhoneTail(bill.carrier) && !phone && !bill.phoneEncrypted) {
    return { ok: false as const, error: "查询该快递需要寄件人或收件人手机尾四位", phoneRequired: true }
  }

  // A short lease covers multiple app instances. A crashed instance cannot block future manual refreshes.
  const requestId = randomUUID()
  const [claim] = await db.update(productionWaybills).set({ requestId, requestStartedAt: sql`now()` })
    .where(and(scope, or(isNull(productionWaybills.requestId),
      sql`${productionWaybills.requestStartedAt} < now() - interval '45 seconds'`)))
    .returning({ orderId: productionWaybills.orderId })
  if (!claim) return { ok: false as const, error: "运单已变更或正在查询，请稍后查看详情" }
  const activeRequest = and(scope, eq(productionWaybills.requestId, requestId))
  const release = { requestId: null, requestStartedAt: null }
  try {
    let verification = phone
    if (!verification && bill.phoneEncrypted && bill.phoneKind) {
      verification = { kind: bill.phoneKind, tail: decrypt(bill.phoneEncrypted) }
    }
    const result = await queryJuheExpress(decrypt(config.encryptedKey), bill, verification)
    const verificationUpdate = phone ? { phoneKind: phone.kind, phoneEncrypted: encrypt(phone.tail) } : {}
    const changes = result.ok
      ? { trace: result.trace, checkedAt: new Date(), lastError: null, ...verificationUpdate }
      : { lastError: result.error, ...(result.phoneRequired ? { phoneKind: null, phoneEncrypted: null } : verificationUpdate) }
    const [saved] = await db.update(productionWaybills).set({ ...release, ...changes })
      .where(activeRequest).returning({ orderId: productionWaybills.orderId })
    if (!saved) return { ok: false as const, error: changed }
    if (!result.ok) return { ok: false as const, error: result.error, phoneRequired: result.phoneRequired }
    return { ok: true as const }
  } catch {
    const error = "物流查询未完成，请联系超管检查配置后再手动刷新"
    await db.update(productionWaybills).set({ ...release, lastError: error }).where(activeRequest)
    return { ok: false as const, error }
  }
}
