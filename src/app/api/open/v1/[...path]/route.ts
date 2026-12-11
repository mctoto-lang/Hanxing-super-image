import { isJsonContentType, readRequestBody } from "@modelcontextprotocol/server"
import { z } from "zod"
import { actionNames, openActions, type OpenAction } from "@/lib/open-platform/catalog"
import { errorResponse, OpenApiError, withOpenRequest } from "@/server/services/open-platform/access"
import { executeOpenAction } from "@/server/services/open-platform/actions"

type RouteContext = { params: Promise<{ path: string[] }> }

const numericFields = new Map(actionNames.map(name => {
  const schema = z.toJSONSchema(openActions[name].input)
  const fields = Object.entries(schema.properties ?? {}).filter(([, field]) => {
    if (typeof field !== "object") return false
    return field.type === "number" || field.type === "integer" || field.anyOf?.every(item =>
      typeof item === "object" && (item.type === "number" || item.type === "integer"))
  }).map(([key]) => key)
  return [name, new Set(fields)] as const
}))

function queryInput(action: OpenAction, params: URLSearchParams) {
  const input: Record<string, unknown> = Object.create(null)
  for (const [key, value] of params) {
    if (key === "storeIds" && (action === "temu_list_shipments" || action === "inventory_get_stock")) {
      input[key] = params.getAll(key).flatMap(value => value.split(","))
      continue
    }
    if (Object.hasOwn(input, key)) throw new OpenApiError(400, "invalid_parameters", "参数不能重复")
    input[key] = numericFields.get(action)?.has(key) && value.trim() ? Number(value) : value
  }
  return input
}

async function jsonInput(req: Request, params: URLSearchParams) {
  if (params.size) throw new OpenApiError(400, "invalid_parameters", "此接口的参数须放在 JSON 请求体中")
  if (!isJsonContentType(req.headers.get("content-type") ?? "")) {
    throw new OpenApiError(415, "invalid_content_type", "写入接口需要 application/json")
  }
  const body = await readRequestBody(req, 65536)
  if (body.tooLarge) throw new OpenApiError(413, "request_too_large", "请求超过大小限制")
  try {
    return JSON.parse(body.text)
  } catch {
    throw new OpenApiError(400, "invalid_parameters", "请求体需要有效的 JSON")
  }
}

async function dispatch(req: Request, { params }: RouteContext) {
  const path = "/" + (await params).path.join("/")
  const action = actionNames.find(name => openActions[name].path === path)
  return withOpenRequest(req, "rest", action ?? "unknown", async context => {
    if (!action) throw new OpenApiError(404, "unknown_action", "没有此接口")
    const method = openActions[action].method
    if (req.method !== method && !(req.method === "HEAD" && method === "GET")) {
      context.error = new OpenApiError(405, "method_not_allowed", "此接口支持 " + method)
      const response = errorResponse(context.error, context.requestId)
      response.headers.set("Allow", method === "GET" ? "GET, HEAD, OPTIONS" : "POST, OPTIONS")
      return response
    }
    const search = new URL(req.url).searchParams
    const input = method === "POST" ? await jsonInput(req, search) : queryInput(action, search)
    const result = await executeOpenAction(context, action, input)
    return req.method === "HEAD" ? new Response(null) : Response.json(result, { status: context.status ?? 200 })
  })
}

export { dispatch as GET, dispatch as HEAD, dispatch as POST, dispatch as PUT, dispatch as PATCH, dispatch as DELETE }
