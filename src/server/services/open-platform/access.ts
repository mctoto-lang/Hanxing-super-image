import { createHash, randomBytes, randomUUID } from "node:crypto"
import { and, asc, eq, exists, inArray, isNull } from "drizzle-orm"
import { ZodError } from "zod"
import { db } from "@/db/client"
import { enterprises, openCalls, openConnections, temuApps, temuStores, type ModuleName } from "@/db/schema"
import { redis } from "@/lib/redis"
import { connectionLimit, inventoryScopeOptions, receiptScope } from "@/lib/open-platform/catalog"
import { adviceScope, businessScopes, isMcpTemu, mcpInventoryTools } from "@/lib/open-platform/mcp-business"
import { enabledTemuActions, temuActions, type StoreAccess } from "@/lib/open-platform/temu-catalog"
import { reconcileAction } from "@/lib/open-platform/shipment-reconciliation"
import { isQueuedTemuAction, queuedTemuActions, type QueuedTemuAction } from "@/lib/open-platform/temu-write-catalog"
import { changeLogistics, previewLogistics } from "@/lib/open-platform/shipment-logistics"
import type { DbTx } from "../credits-service"
import { authorizedStores, temuStoreGrantRows } from "./store-grants"

import { loadUserContext, type UserContext } from "@/lib/auth/user-context"
import { generationKinds, generationModule, type GenerationKind } from "@/lib/open-platform/generation-catalog"

export class OpenApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export type OpenActor = {
  connectionId: string
  enterpriseId: string
  name: string
  scopes: string[]
  generation?: { member: UserContext; kinds: GenerationKind[] }
  stores: StoreAccess[]
}

export function assertReconcileStores(actor: OpenActor, orders: { storeId: string }[]) {
  if (!actor.scopes.includes("inventory.outbound")) throw new OpenApiError(403, "permission_denied", "主仓未授权登记出库")
  const permitted = new Set(actor.stores.filter(store => store.actions.includes(reconcileAction)).map(store => store.id))
  if (!orders.length || orders.some(o => !permitted.has(o.storeId))) throw new OpenApiError(403, "store_permission_denied", "目标店铺未授权发货库存补扣")
}

export async function lockReconcileAuthorization(tx: DbTx, actor: OpenActor, ids: string[]) {
  // Grant edits serialize on the connection. Recheck before posting stock or returning a receipt.
  const [connection] = await tx.select({ scopes: openConnections.scopes, modules: enterprises.enabledModules }).from(openConnections)
    .innerJoin(enterprises, eq(enterprises.id, openConnections.enterpriseId))
    .where(and(eq(openConnections.id, actor.connectionId), eq(openConnections.enterpriseId, actor.enterpriseId),
      eq(enterprises.status, "active"), isNull(openConnections.revokedAt), isNull(openConnections.disabledAt), isNull(openConnections.deletedAt)))
    .for("share")
  if (!connection?.scopes.includes("inventory.outbound") || !(["open_platform","inventory","temu","temu_ship"] as const).every(m => connection.modules.includes(m))) {
    throw new OpenApiError(403, "permission_denied", "连接或补扣所需的模块及主仓授权已失效")
  }
  const stores = await tx.select({ id: temuStores.id, appId: temuStores.appId }).from(temuStores)
    .where(and(eq(temuStores.enterpriseId, actor.enterpriseId), eq(temuStores.enabled, true), eq(temuStores.isDemo, false),
      inArray(temuStores.id, ids))).orderBy(asc(temuStores.id)).for("share")
  if (stores.length !== ids.length) throw new OpenApiError(403, "store_permission_denied", "所选补扣店铺不可用")
  // Application enablement and store reassignment affect inherited grants independently of connection edits.
  const appIds = [...new Set(stores.flatMap(s => s.appId ? [s.appId] : []))]
  if (appIds.length) await tx.select({ id: temuApps.id }).from(temuApps).where(and(eq(temuApps.enterpriseId, actor.enterpriseId),
    inArray(temuApps.id, appIds))).orderBy(asc(temuApps.id)).for("share")
  const grants = temuStoreGrantRows(actor.enterpriseId, actor.connectionId, [reconcileAction], undefined, tx).as("allowed_stores")
  const granted = await tx.selectDistinct({ id: grants.id }).from(grants).where(inArray(grants.id, ids))
  if (granted.length !== ids.length) throw new OpenApiError(403, "store_permission_denied", "目标店铺的补扣授权已失效")
}

export type OpenRequest = {
  transport?: "rest" | "mcp"
  requestId: string
  actor: OpenActor
  action: string
  target: string | null
  operationId?: string
  storeId?: string
  status?: number
  error?: OpenApiError
}

export function newConnectionKey() {
  return "hxk_" + randomBytes(32).toString("base64url")
}

export function keyDigest(key: string) {
  return createHash("sha256").update(key).digest("hex")
}

export function effectiveScopes(modules: ModuleName[], scopes: string[], transport: "rest" | "mcp" = "rest") {
  const effective: string[] = modules.includes("inventory")
    ? inventoryScopeOptions.filter(option => scopes.includes(option.value)).map(option => option.value) : []
  if (effective.some(scope => ["inventory.inbound", "inventory.outbound", "inventory.stocktake"].includes(scope))) effective.push(receiptScope)
  if (transport === "mcp" && modules.includes("inventory")) {
    for (const { value } of businessScopes) {
      if (scopes.includes(value) && (value !== adviceScope || effective.includes("inventory.read"))) effective.push(value)
    }
    if (!effective.includes(receiptScope) && Object.values(mcpInventoryTools).some(t => !t.readOnly && effective.includes(t.permission))) effective.push(receiptScope)
  }
  return effective
}

function unauthorized() {
  return new OpenApiError(401, "invalid_key", "请提供有效的企业 Bearer 密钥")
}

function serviceError() {
  return new OpenApiError(503, "service_unavailable", "服务暂时不可用，请稍后重试")
}

export function publicError(err: unknown): OpenApiError {
  if (err instanceof OpenApiError) return err
  if (err instanceof ZodError) return new OpenApiError(400, "invalid_parameters", "输入参数与接口规范不符")
  return serviceError()
}

function reportUnexpected(requestId: string, failure: unknown) {
  if (!(failure instanceof Error) || failure instanceof OpenApiError || failure instanceof ZodError) return
  const cause = failure.cause instanceof Error ? failure.cause : failure
  const code = "code" in cause && typeof cause.code === "string" ? cause.code : cause.name
  // Postgres and upstream error messages may contain query parameters. Log only the code and call site.
  const location = cause.stack?.split("\n").find(line => line.trim().startsWith("at "))?.trim()
  console.error("[open-platform]", requestId, code, location ?? "")
}

export function errorResponse(error: OpenApiError, requestId: string) {
  const headers = new Headers({ "X-Request-Id": requestId, "Cache-Control": "no-store" })
  if (error.status === 401) headers.set("WWW-Authenticate", 'Bearer realm="Open Platform"')
  if (error.status === 429) headers.set("Retry-After", "60")
  return Response.json({ requestId, error: { code: error.code, message: error.message } }, { status: error.status, headers })
}

// All authenticated requests share the same per-connection budget across both transports.
const consumeRate = `local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return n`

export async function withOpenRequest(
  req: Request,
  transport: "rest" | "mcp",
  action: string,
  handle: (context: OpenRequest) => Promise<Response>,
): Promise<Response> {
  const requestId = randomUUID()
  let context: OpenRequest | undefined
  let response: Response
  try {
    const token = /^Bearer (hxk_[A-Za-z0-9_-]{43})$/i.exec(req.headers.get("authorization") ?? "")?.[1]
    if (!token) throw unauthorized()
    const [record] = await db.select({
      connectionId: openConnections.id, enterpriseId: openConnections.enterpriseId,
      name: openConnections.name, scopes: openConnections.scopes, revokedAt: openConnections.revokedAt,
      disabledAt: openConnections.disabledAt, generationUserId: openConnections.generationUserId,
      generationKinds: openConnections.generationKinds,
      modules: enterprises.enabledModules, status: enterprises.status,
    }).from(openConnections).innerJoin(enterprises, eq(enterprises.id, openConnections.enterpriseId))
      .where(and(eq(openConnections.keyHash, keyDigest(token)), isNull(openConnections.deletedAt))).limit(1)
    if (!record) throw unauthorized()
    const actor: OpenActor = { connectionId: record.connectionId, enterpriseId: record.enterpriseId, name: record.name,
      scopes: effectiveScopes(record.modules, record.scopes, transport), stores: [] as StoreAccess[] }
    context = { actor, requestId, action, transport, target: null }
    if (record.revokedAt || record.disabledAt) throw unauthorized()
    if (record.status !== "active" || !record.modules.includes("open_platform")) {
      throw new OpenApiError(403, "platform_disabled", "企业开放平台未启用")
    }
    const counter = await redis.eval(consumeRate, 1, `hanxing:open:${record.connectionId}:rate`)
    if (Number(counter) > connectionLimit) throw new OpenApiError(429, "rate_limited", "已达到该连接每分钟的调用额度")
    await resolveOpenAccess(actor, record, transport)
    response = await handle(context)
  } catch (err) {
    reportUnexpected(requestId, err)
    const error = publicError(err)
    if (context) context.error = error
    response = errorResponse(error, requestId)
  }

  if (context) {
    try {
      await db.insert(openCalls).values({
        requestId, enterpriseId: context.actor.enterpriseId, connectionId: context.actor.connectionId,
        transport, action: context.action, target: context.target,
        operationId: context.operationId,
        storeId: context.storeId,
        status: context.error?.status ?? context.status ?? response.status,
        errorCode: context.error?.code ?? (response.status >= 400 ? "protocol_error" : null),
      })
    } catch (err) {
      reportUnexpected(requestId, err)
      return errorResponse(serviceError(), requestId)
    }
  }
  // Rebuild headers since transport implementations can return immutable Responses.
  const headers = new Headers(response.headers)
  headers.set("X-Request-Id", requestId)
  headers.set("Cache-Control", "no-store")
  return new Response(response.body, { status: response.status, headers })
}

export async function resolveOpenAccess(actor: OpenActor, record: { modules: ModuleName[]; generationUserId: string | null; generationKinds: string[] }, transport: "rest" | "mcp") {
  if (transport === "mcp" && record.generationUserId && record.generationKinds.length) {
    const member = await loadUserContext(record.generationUserId)
    if (member?.enterprise?.id === actor.enterpriseId && !member.user.isSuperAdmin) {
      const kinds = generationKinds.filter(kind => record.generationKinds.includes(kind) && member.canAccess(generationModule[kind]))
      if (kinds.length) {
        actor.generation = { member, kinds }
        actor.scopes.push(...kinds.map(kind => "generation." + kind))
      }
    }
  }
  actor.stores = await authorizedStores(actor.enterpriseId, actor.connectionId, enabledTemuActions(tab => record.modules.includes(tab)).filter(name => transport === "mcp" || !isMcpTemu(name)))
  for (const store of actor.stores) {
    if (!store.actions.includes(changeLogistics)) continue
    if (store.actions.includes("temu_list_shipments")) store.actions.push(previewLogistics)
    else store.actions = store.actions.filter(name => name !== changeLogistics)
  }
  actor.stores = actor.stores.filter(store => store.actions.length)
  if (!actor.scopes.includes("inventory.outbound")) {
    actor.stores = actor.stores.map(store => ({ ...store, actions: store.actions.filter(a => a !== "temu_reconcile_shipment_inventory") }))
      .filter(store => store.actions.length > 0)
  }
  actor.scopes.push(...new Set(actor.stores.flatMap(store => store.actions.map(name => temuActions[name].permission))))
  if (!actor.scopes.includes(receiptScope) && actor.stores.some(store => store.actions.some(isQueuedTemuAction))) {
    actor.scopes.push(receiptScope)
  }
}

export async function loadTemuOperationStore(job: Pick<OpenActor, "enterpriseId" | "connectionId"> & { storeId: string | null }, action: QueuedTemuAction) {
  if (!job.storeId) throw new OpenApiError(403, "store_permission_denied", "未选定店铺")
  const [row] = await db.select({ store: temuStores, modules: enterprises.enabledModules }).from(temuStores)
    .innerJoin(openConnections, and(eq(openConnections.id, job.connectionId), eq(openConnections.enterpriseId, temuStores.enterpriseId)))
    .innerJoin(enterprises, eq(enterprises.id, temuStores.enterpriseId))
    .where(and(eq(temuStores.enterpriseId, job.enterpriseId), eq(temuStores.id, job.storeId),
      exists(temuStoreGrantRows(job.enterpriseId, job.connectionId, [action], job.storeId)),
      action === changeLogistics ? exists(temuStoreGrantRows(job.enterpriseId, job.connectionId, ["temu_list_shipments"], job.storeId)) : undefined,
      eq(enterprises.status, "active"), isNull(openConnections.revokedAt), isNull(openConnections.disabledAt),
      isNull(openConnections.deletedAt))).limit(1)
  if (!row || !row.modules.includes("open_platform") || !row.modules.includes("temu") || !row.modules.includes(queuedTemuActions[action].tab)) {
    throw new OpenApiError(403, "store_permission_denied", "连接、企业或店铺授权已变更")
  }
  return row.store
}
