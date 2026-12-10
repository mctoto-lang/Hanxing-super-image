import { createHash, randomBytes, randomUUID } from "node:crypto"
import { and, eq, isNull } from "drizzle-orm"
import { ZodError } from "zod"
import { db } from "@/db/client"
import { enterprises, openCalls, openConnections, type ModuleName } from "@/db/schema"
import { redis } from "@/lib/redis"
import { connectionLimit, inventoryScopeOptions, receiptScope, stockReadScope } from "@/lib/open-platform/catalog"
import { enabledTemuActions, temuActions, type StoreAccess } from "@/lib/open-platform/temu-catalog"
import { isTemuWriteAction } from "@/lib/open-platform/temu-write-catalog"
import { authorizedStores } from "./store-grants"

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
  stores: StoreAccess[]
}

export type OpenRequest = {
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

export function effectiveScopes(modules: ModuleName[], scopes: string[]) {
  const effective: string[] = modules.includes("inventory")
    ? inventoryScopeOptions.filter(option => scopes.includes(option.value)).map(option => option.value) : []
  if (effective.some(scope => scope !== stockReadScope)) effective.push(receiptScope)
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
      disabledAt: openConnections.disabledAt,
      modules: enterprises.enabledModules, status: enterprises.status,
    }).from(openConnections).innerJoin(enterprises, eq(enterprises.id, openConnections.enterpriseId))
      .where(and(eq(openConnections.keyHash, keyDigest(token)), isNull(openConnections.deletedAt))).limit(1)
    if (!record) throw unauthorized()
    const actor = { connectionId: record.connectionId, enterpriseId: record.enterpriseId, name: record.name,
      scopes: effectiveScopes(record.modules, record.scopes), stores: [] as StoreAccess[] }
    context = { actor, requestId, action, target: null }
    if (record.revokedAt || record.disabledAt) throw unauthorized()
    if (record.status !== "active" || !record.modules.includes("open_platform")) {
      throw new OpenApiError(403, "platform_disabled", "企业开放平台未启用")
    }
    const counter = await redis.eval(consumeRate, 1, `hanxing:open:${record.connectionId}:rate`)
    if (Number(counter) > connectionLimit) throw new OpenApiError(429, "rate_limited", "已达到该连接每分钟的调用额度")
    actor.stores = await authorizedStores(actor.enterpriseId, actor.connectionId, enabledTemuActions(tab => record.modules.includes(tab)))
    actor.scopes.push(...new Set(actor.stores.flatMap(store => store.actions.map(name => temuActions[name].permission))))
    if (!actor.scopes.includes(receiptScope) && actor.stores.some(store => store.actions.some(isTemuWriteAction))) {
      actor.scopes.push(receiptScope)
    }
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
