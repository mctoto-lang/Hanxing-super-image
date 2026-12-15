import { Server, createMcpHandler, isJsonContentType, readRequestBody } from "@modelcontextprotocol/server"
import { z } from "zod"
import { env } from "@/lib/env"
import { actionNames, isOpenAction, mcpSharedActions, outputSchema } from "@/lib/open-platform/catalog"
import { OpenApiError, publicError, withOpenRequest, type OpenRequest } from "@/server/services/open-platform/access"
import { businessNames, businessTools, isBusinessTool } from "@/lib/open-platform/mcp-business"
import { logisticsHistory } from "@/lib/open-platform/shipment-logistics"
import { executeBusinessTool } from "@/server/services/open-platform/business-tools"
import { executeOpenAction } from "@/server/services/open-platform/actions"

import { generationTools, generationToolNames, isGenerationTool, supportsGenerationTool } from "@/lib/open-platform/generation-catalog"
import { discoverGenerationKinds, executeGenerationTool } from "@/server/services/open-platform/generation"

const objectSchema = z.looseObject({
  type: z.literal("object"),
  properties: z.record(z.string(), z.json()),
  required: z.array(z.string()).optional(),
})

const tools = actionNames.map(name => {
  const action = mcpSharedActions[name]
  const description = name === "operations_get_receipt"
    ? action.description + " 生产收货看 receipt.phase，awaiting_site_review 尚未入库，received 已入库，refused 已拒绝，invalidated 已失效。改约按原发货单号核对 receipt.logisticsSnapshots 中的新批次、物流公司、运单和北京时间，uncertain 仅回查，禁止重发。"
    : action.description
  return { name, title: action.title, description,
    inputSchema: objectSchema.parse(z.toJSONSchema(action.input)),
    outputSchema: objectSchema.parse(z.toJSONSchema(outputSchema(name, "mcp"))),
    annotations: { readOnlyHint: action.method === "GET", destructiveHint: action.method === "POST",
      idempotentHint: name !== "inventory_refresh_production_logistics",
      openWorldHint: name === "inventory_refresh_production_logistics" || name === "inventory_get_stock" ||
        (name.startsWith("temu_") && name !== "temu_reconcile_shipment_inventory") } }
})

const business = businessNames.map(name => {
  const tool = businessTools[name]
  return { name, title: tool.title, description: tool.description,
    inputSchema: objectSchema.parse(z.toJSONSchema(tool.input, { io: "input" })),
    outputSchema: objectSchema.parse(z.toJSONSchema(z.object({ requestId: z.uuid(), data: tool.output }))),
    annotations: { readOnlyHint: tool.readOnly, destructiveHint: !tool.readOnly, idempotentHint: true,
      openWorldHint: name.startsWith("temu_") && name !== "temu_list_stockable_products" && name !== logisticsHistory } } as const
})

const mediaTools = generationToolNames.map(name => {
  const tool = generationTools[name]
  return { name, title: tool.title, description: tool.description, inputSchema: objectSchema.parse(z.toJSONSchema(tool.input, { io: "input" })),
    outputSchema: objectSchema.parse(z.toJSONSchema(z.object({ requestId: z.uuid(), data: tool.output }))),
    annotations: { readOnlyHint: tool.readOnly, destructiveHint: name.startsWith("generation_submit_"),
      idempotentHint: tool.readOnly || name.startsWith("generation_submit_"), openWorldHint: !tool.readOnly } }
})

function createServer(context: OpenRequest) {
  const server = new Server({ name: "starchart-open-platform", version: "1.0.0" }, { capabilities: { tools: {} } })
  server.setRequestHandler("tools/list", async () => {
    const kinds = await discoverGenerationKinds(context)
    return { tools: [...tools.filter(({ name }) => {
      const permission = mcpSharedActions[name].permission
      return !permission || context.actor.scopes.includes(permission)
    }), ...business.filter(t => context.actor.scopes.includes(businessTools[t.name].permission)), ...mediaTools.filter(tool => supportsGenerationTool(tool.name, kinds))] }
  })
  server.setRequestHandler("tools/call", async ({ params }) => {
    try {
      const name = params.name
      if (!isOpenAction(name) && !isGenerationTool(name) && !isBusinessTool(name)) throw new OpenApiError(404, "unknown_action", "没有此工具")
      const result = isGenerationTool(name) ? await executeGenerationTool(context, name, params.arguments ?? {})
        : isBusinessTool(name) ? await executeBusinessTool(context, name, params.arguments ?? {})
        : await executeOpenAction(context, name, params.arguments ?? {})
      return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] }
    } catch (err) {
      context.error = publicError(err)
      const payload = { requestId: context.requestId, error: { code: context.error.code, message: context.error.message } }
      return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }] }
    }
  })
  return server
}

const methods = new Set(["initialize", "notifications/initialized", "server/discover", "tools/list", "tools/call", "ping"])

export async function POST(req: Request) {
  return withOpenRequest(req, "mcp", "mcp.request", async (context) => {
    const origin = req.headers.get("origin")
    if (origin && origin !== new URL(env.NEXT_PUBLIC_APP_URL).origin) {
      throw new OpenApiError(403, "invalid_origin", "此来源无法访问 MCP 服务")
    }
    if (!isJsonContentType(req.headers.get("content-type") ?? "")) {
      throw new OpenApiError(415, "invalid_content_type", "MCP 请求需要 application/json")
    }
    const body = await readRequestBody(req, 65536)
    if (body.tooLarge) throw new OpenApiError(413, "request_too_large", "请求超过大小限制")
    let message
    try {
      message = JSON.parse(body.text)
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 })
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Expected one JSON-RPC message" } }, { status: 400 })
    }
    if (methods.has(message.method)) context.action = message.method
    // Each bounded request has its own audit record, including idempotent retries.
    const handler = createMcpHandler(() => createServer(context), { responseMode: "json", maxSubscriptions: 0 })
    const response = await handler.fetch(req, { parsedBody: message })
    if (!response.body || !response.ok) return response
    // Legacy SSE replies finish asynchronously. Inspect the finite SDK reply before writing its audit result.
    const text = await response.text()
    const sse = response.headers.get("content-type")?.startsWith("text/event-stream")
    const payload = sse ? text.split(/\r?\n/).findLast(line => line.startsWith("data:"))?.slice(5) : text
    if (payload && !context.error) {
      const reply = JSON.parse(payload)
      if (reply.error) {
        context.error = new OpenApiError(reply.error.code === -32603 ? 500 : 400, "protocol_error", "MCP 协议调用失败")
      }
    }
    return new Response(text, { status: response.status, headers: response.headers })
  })
}

export async function GET(req: Request) {
  return withOpenRequest(req, "mcp", "mcp.transport", async () => new Response(null, { status: 405, headers: { Allow: "POST" } }))
}
export const DELETE = GET
export const PUT = GET
export const PATCH = GET
