import { and, asc, eq, isNotNull, isNull, lt, notExists, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import { db } from "@/db/client"
import { openOperations } from "@/db/schema/open-platform"
import { isQueuedTemuAction, queuedTemuActions, type QueuedTemuAction } from "@/lib/open-platform/temu-write-catalog"
import { changeLogistics, logisticsChangeInput } from "@/lib/open-platform/shipment-logistics"
import { executeLogisticsChange, readLogisticsPreview } from "./shipment-logistics"
import type { TemuMutationEvent } from "@/lib/temu-api/client"
import { isUniqueViolation } from "@/server/services/db-errors"
import { runAuthorizedTemuMutation } from "@/server/services/temu-mutation-scope"
import { loadTemuOperationStore, OpenApiError } from "./access"
import type { OperationRow } from "./operation-receipts"
import { applyTemuBusinessWrite } from "./temu-write-business"

const upstreamMethods: Record<QueuedTemuAction, string> = {
  temu_apply_stocking: "bg.glo.purchaseorder.apply",
  temu_stage_purchase_orders: "bg.glo.shiporder.staging.add",
  temu_create_ship_order: "bg.shiporderv3.create",
  temu_confirm_shipment: "bg.shiporder.packing.send",
  [changeLogistics]: "bg.shiporder.logistics.change",
  temu_publish_from_template: "bg.glo.goods.add",
  temu_update_carousel: "bg.glo.goods.edit.pictures.submit",
  temu_update_video: "bg.glo.goods.edit.pictures.submit",
}

const leaseDuration = 15 * 60 * 1000
const waitingError = { status: 409, code: "temu_result_unconfirmed", message: "TEMU 结果待核实，请按回执中的单据或商品标识回查" }
const running = alias(openOperations, "running_temu_operation")

function failure(error: unknown) {
  if (error instanceof OpenApiError) return { status: error.status, code: error.code, message: error.message }
  return { status: 503, code: "temu_operation_failed", message: "本次 TEMU 操作暂未执行，请在调用记录中核对结果" }
}

async function claimTemuOperation(enterpriseId?: string) {
  const now = new Date()
  const tenant = enterpriseId ? eq(openOperations.enterpriseId, enterpriseId) : undefined
  await db.update(openOperations).set({
    state: "uncertain", payload: null, error: waitingError, updatedAt: now,
    receipt: sql`coalesce(${openOperations.receipt}, '{}'::jsonb) || '{"phase":"awaiting_confirmation"}'::jsonb`,
  }).where(and(tenant, eq(openOperations.state, "pending"), isNotNull(openOperations.storeId),
    isNotNull(openOperations.startedAt), lt(openOperations.updatedAt, new Date(now.getTime() - leaseDuration))))

  try {
    return await db.transaction(async tx => {
      const [next] = await tx.select({ id: openOperations.id }).from(openOperations).where(and(
        tenant, eq(openOperations.state, "pending"), isNotNull(openOperations.storeId), isNotNull(openOperations.payload),
        isNull(openOperations.startedAt), notExists(tx.select({ id: running.id }).from(running).where(and(
          eq(running.storeId, openOperations.storeId), eq(running.state, "pending"), isNotNull(running.startedAt),
        ))),
      )).orderBy(asc(openOperations.createdAt), asc(openOperations.id)).limit(1).for("update", { skipLocked: true })
      if (!next) return null
      const [job] = await tx.update(openOperations).set({ startedAt: now, updatedAt: now })
        .where(eq(openOperations.id, next.id)).returning()
      return job ?? null
    })
  } catch (error) {
    // If two workers saw different pending jobs for the same store, the running-store index chooses one.
    if (isUniqueViolation(error)) return null
    throw error
  }
}

function jobTargets(payload: Record<string, unknown>) {
  const result: Record<string, unknown> = {}
  for (const key of ["productId", "productSkcId", "templateId", "vid", "slot", "deliveryOrderSns", "subPurchaseOrderSns"] as const) {
    if (payload[key] !== undefined) result[key] = payload[key]
  }
  if (payload.order && typeof payload.order === "object" && "subPurchaseOrderSn" in payload.order) {
    result.subPurchaseOrderSn = payload.order.subPurchaseOrderSn
  }
  return result
}

function officialId(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return null
  const id = String(value)
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(id) ? id : null
}

function officialReceipt(event: TemuMutationEvent, action: QueuedTemuAction) {
  if (event.state === "sending") return {}
  const receipt: Record<string, unknown> = { upstreamRequestId: officialId(event.requestId) }
  if (event.state !== "accepted") {
    receipt.upstreamCode = typeof event.errorCode === "number" ? event.errorCode : null
    return receipt
  }
  if (!event.result || typeof event.result !== "object") return receipt
  const result = event.result as Record<string, unknown>
  if (action === "temu_publish_from_template") receipt.productId = officialId(result.productId)
  if (action === "temu_apply_stocking") receipt.purchaseOrderSn = officialId(result.purchaseOrderSn)
  if (action === "temu_confirm_shipment" || action === changeLogistics) receipt.expressBatchSn = officialId(result.expressBatchSn)
  if (action === "temu_create_ship_order") {
    const orders = Array.isArray(result.deliveryOrders) ? result.deliveryOrders : []
    const numbers = orders.slice(0, 50).map(order => officialId(typeof order === "object" && order !== null ? order.deliveryOrderSn : order)).filter(Boolean)
    if (numbers.length) receipt.deliveryOrderSns = numbers
  }
  return receipt
}

async function processTemuOperation(job: OperationRow) {
  const { action } = job
  const leased = and(eq(openOperations.id, job.id), eq(openOperations.state, "pending"), eq(openOperations.startedAt, job.startedAt!))
  type Update = Pick<OperationRow, "state" | "receipt" | "error">
  async function finalize(update: Update) {
    await db.update(openOperations).set({ ...update, payload: null, updatedAt: new Date() }).where(leased)
    return update.state
  }

  if (!isQueuedTemuAction(action) || !job.payload) {
    return finalize({ state: "rejected", receipt: null, error: failure(new OpenApiError(400, "invalid_operation", "操作数据不可用")) })
  }
  const input = queuedTemuActions[action].input.safeParse(job.payload)
  if (!input.success || input.data.storeId !== job.storeId || input.data.operationId !== job.operationId) {
    return finalize({ state: "rejected", receipt: null, error: failure(new OpenApiError(400, "invalid_operation", "操作数据不符合规范")) })
  }

  const recorded: { event: TemuMutationEvent | null; receipt: Record<string, unknown> } = {
    event: null, receipt: action === changeLogistics ? { ...job.receipt } : jobTargets(input.data),
  }
  const heartbeat = setInterval(() => {
    void db.update(openOperations).set({ updatedAt: new Date() }).where(leased).catch(() => undefined)
  }, 30_000)
  heartbeat.unref()

  try {
    const store = await loadTemuOperationStore(job, action)
    const isLogistics = action === changeLogistics
    const result = await runAuthorizedTemuMutation({
      action, store,
      monitor: {
        apiType: upstreamMethods[action],
        async onEvent(event) {
          if (event.state === "sending") {
            if (recorded.event) throw new Error("同一操作只能提交一次 TEMU 写请求")
            if (isLogistics) {
              const saved = await readLogisticsPreview(job, logisticsChangeInput.parse(input.data))
              if (Date.parse(saved.selected.pickupAt) <= Date.now()) {
                throw new OpenApiError(409, "logistics_changed", "取货时间已过，请重新预览并确认")
              }
            }
            const current = await loadTemuOperationStore(job, action)
            if (current.accessTokenEncrypted !== store.accessTokenEncrypted || current.appId !== store.appId || current.mallId !== store.mallId) {
              throw new OpenApiError(409, "store_credentials_changed", "店铺凭证已更新，请重新提交已确认的业务操作")
            }
          }
          const phase = event.state === "sending" ? "submitting" : event.state
          const receipt = { ...recorded.receipt, ...officialReceipt(event, action), phase }
          if (event.state !== "sending") {
            recorded.event = event
            recorded.receipt = receipt
          }
          const [checkpoint] = await db.update(openOperations).set({ receipt, updatedAt: new Date() }).where(leased).returning({ id: openOperations.id })
          if (!checkpoint) throw new Error("TEMU 写入任务已失去认领")
          recorded.event = event
          recorded.receipt = receipt
        },
      },
    }, (): ReturnType<typeof applyTemuBusinessWrite> => isLogistics
      ? executeLogisticsChange(store, job, logisticsChangeInput.parse(input.data))
      : applyTemuBusinessWrite(action, store, input.data))

    const receipt = { ...recorded.receipt, ...result.receipt }
    if (result.rejected) return finalize({ state: "rejected", receipt: { ...receipt, phase: "rejected" }, error: failure(result.rejected) })
    if (recorded.event?.state !== "accepted" || result.awaitingEvidence) {
      return finalize({ state: "uncertain", receipt: { ...receipt, phase: "awaiting_confirmation" }, error: waitingError })
    }
    return finalize({ state: "succeeded", receipt: { ...receipt, phase: "accepted" }, error: null })
  } catch (error) {
    const event = recorded.event?.state
    // Goods ID and delivery order numbers are durable evidence even if the later local sync failed.
    if (event === "accepted" && (
      (action === "temu_publish_from_template" && recorded.receipt.productId) ||
      (action === "temu_create_ship_order" && recorded.receipt.deliveryOrderSns) ||
      action === "temu_confirm_shipment"
    )) return finalize({ state: "succeeded", receipt: { ...recorded.receipt, phase: "accepted", followUpRequired: true }, error: null })
    if (event === "sending" || event === "accepted" || event === "uncertain") {
      return finalize({ state: "uncertain", receipt: { ...recorded.receipt, phase: "awaiting_confirmation" }, error: waitingError })
    }
    const rejected = event === "rejected"
      ? { status: 422, code: "temu_rejected", message: "TEMU 拒绝本次提交，请按回执中的官方错误码核对" }
      : failure(error)
    const detail = error instanceof OpenApiError && error.code === "minimum_package_quantity" ? failure(error) : rejected
    return finalize({ state: "rejected", receipt: { ...recorded.receipt, phase: "rejected" }, error: detail })
  } finally {
    clearInterval(heartbeat)
  }
}

export async function processOpenTemuQueueOnce(enterpriseId?: string, reportError = false) {
  try {
    const job = await claimTemuOperation(enterpriseId)
    if (!job) return []
    const state = await processTemuOperation(job)
    return [{ processed: state === "succeeded" ? 1 : 0, failed: state === "succeeded" ? 0 : 1 }]
  } catch {
    // Driver errors can embed the pending payload. Keep it out of process logs.
    if (reportError) throw new Error("操作队列暂不可用")
    console.error("[worker:open-temu] 操作队列暂不可用")
    return []
  }
}
