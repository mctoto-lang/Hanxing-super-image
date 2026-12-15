import { and, asc, eq, ilike, or } from "drizzle-orm"
import { db } from "@/db/client"
import { inventoryFactories as factories, inventoryProducts as products } from "@/db/schema"
import { businessTools, isMcpTemu, mcpInventoryTools as tools, type BusinessTool, type ProductionWrite } from "@/lib/open-platform/mcp-business"
import { productionFactoryShipSchema, productionOrderCreateSchema, productionSendMaterialsSchema } from "@/server/schemas/inventory"
import { createOrder, registerShipment, sendMaterials } from "../production-operations"
import { advicePage } from "../replenishment-advice"
import { OpenApiError, type OpenRequest } from "./access"
import { runLocalOperation } from "./local-operation"
import { lockProductionAccess, requestProductionReceipt } from "./production-review"
import { executeTemuQuery } from "./temu-queries"
import { changeLogistics, logisticsHistory, previewLogistics } from "@/lib/open-platform/shipment-logistics"
import { previewShipmentLogistics } from "./shipment-logistics"
import { readLogisticsHistory } from "./shipment-queries"
import { queueTemuOperation } from "./temu-operations"

async function writeProduction(context: OpenRequest, action: ProductionWrite, raw: unknown) {
  const { actor } = context
  const { enterpriseId } = actor
  const input = tools[action].input.parse(raw)
  const { operationId } = input
  context.target = "orderId" in input ? input.orderId : input.productCode
  return runLocalOperation(context, action, input, async tx => {
    if (action === "inventory_create_production_order") {
      const q = tools[action].input.parse(input)
      const [product] = await tx.select({ id: products.id }).from(products)
        .where(and(eq(products.enterpriseId, enterpriseId), eq(products.productCode, q.productCode))).for("share")
      if (!product) throw new OpenApiError(404, "not_found", "本企业未找到该货号")
      const result = await createOrder(tx, enterpriseId, null, productionOrderCreateSchema.parse({ ...q, productId: product.id }))
      if (!result.ok) throw new OpenApiError(409, "order_rejected", result.error)
      return { operationId, orderId: result.order.id, expectedDate: result.order.expectedDate, status: result.order.status }
    }
    if (action === "inventory_send_production_materials") {
      const q = productionSendMaterialsSchema.parse(input)
      const result = await sendMaterials(tx, enterpriseId, q)
      if (!result.ok) throw new OpenApiError(409, "order_rejected", result.error)
      return { operationId, orderId: q.orderId, status: "producing" }
    }
    if (action === "inventory_register_factory_shipment") {
      const q = productionFactoryShipSchema.parse(input)
      const result = await registerShipment(tx, enterpriseId, q)
      if (!result.ok) throw new OpenApiError(409, "order_rejected", result.error)
      return { operationId, orderId: q.orderId, status: "factory_shipped", shipDate: q.shipDate, boxQty: q.boxQty ?? null }
    }
    return requestProductionReceipt(tx, actor, tools[action].input.parse(input))
  }, () => action === "inventory_request_production_receipt" ? "pending" : "succeeded", undefined,
  async tx => { await lockProductionAccess(tx, actor, tools[action].permission) })
}

async function dispatch(context: OpenRequest, action: BusinessTool, raw: unknown) {
  const { enterpriseId } = context.actor
  if (action === logisticsHistory) return readLogisticsHistory(context, raw)
  if (action === previewLogistics) return previewShipmentLogistics(context, raw)
  if (action === changeLogistics) return queueTemuOperation(context, action, raw)
  if (isMcpTemu(action)) return executeTemuQuery(context, action, raw)
  if (action === "inventory_list_factories") {
    const { search, page = 1, limit = 50 } = tools[action].input.parse(raw)
    const like = "%" + search + "%"
    const rows = await db.select({ factoryId: factories.id, name: factories.name, code: factories.code })
      .from(factories).where(and(eq(factories.enterpriseId, enterpriseId), eq(factories.enabled, true),
        search ? or(ilike(factories.name, like), ilike(factories.code, like)) : undefined))
      .orderBy(asc(factories.code), asc(factories.id)).limit(limit + 1).offset((page - 1) * limit)
    return { items: rows.slice(0, limit), nextPage: rows.length > limit ? page + 1 : null }
  }
  if (action === "inventory_get_replenishment_advice") {
    const { productCode, bufferDays = 7, page = 1, limit = 50 } = tools[action].input.parse(raw)
    return advicePage(enterpriseId, bufferDays, productCode, page, limit)
  }
  return writeProduction(context, action, raw)
}

export async function executeBusinessTool(context: OpenRequest, action: BusinessTool, raw: unknown) {
  context.action = action
  const tool = businessTools[action]
  if (context.transport !== "mcp" || !context.actor.scopes.includes(tool.permission)) {
    throw new OpenApiError(403, "permission_denied", "连接未获该工具权限")
  }
  const result = tool.output.safeParse(await dispatch(context, action, raw))
  if (!result.success) throw new OpenApiError(502, "invalid_source_result", "业务结果格式异常，请按操作号核对")
  if ("phase" in result.data && result.data.phase === "awaiting_site_review") context.status = 202
  return { requestId: context.requestId, data: result.data }
}
