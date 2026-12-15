import { z } from "zod"
import { barcodeResults, barcodeStores, inventoryActions, inventoryStockRow, movement, productionReadScope } from "./inventory-catalog"
import { mcpListShipments, sharedTemuActions } from "./temu-catalog"
import { changeResult } from "./shipment-logistics"
import { businessScopes } from "./mcp-business"
import { openOperationResult, stockReceiptSchema } from "./operation-receipts"
export { stockReceiptSchema } from "./operation-receipts"

export const platformPaths = {
  admin: "/open-platform/mcp",
  docs: "/open/docs",
  agent: "/open/docs/agent.md",
  schema: "/open/docs/openapi.json",
  connector: "/open/docs/mcp-stdio.mts",
  rest: "/api/open/v1",
  mcp: "/api/open/mcp",
} as const

export function stdioClientConfig(endpoint: string) {
  return JSON.stringify({
    mcpServers: {
      starchart: {
        command: "node",
        args: ["C:/Agent/mcp-stdio.mts"],
        env: { STARCHART_MCP_URL: endpoint, STARCHART_API_KEY: "<ENTERPRISE_KEY>" },
      },
    },
  }, null, 2)
}

export const stockReadScope = "inventory.read"
export const inventoryScopeOptions = [
  { value: stockReadScope, label: "查询库存" },
  { value: productionReadScope, label: "查询生产单" },
  { value: "inventory.inbound", label: "登记入库" },
  { value: "inventory.outbound", label: "登记出库" },
  { value: "inventory.stocktake", label: "盘点过账" },
] as const
export const managedInventoryScopes = [...inventoryScopeOptions, ...businessScopes] as const
export const receiptScope = "operations.read"
export const connectionLimit = 120
const productCode = z.string().trim().min(1).max(32).describe("本企业已建档的货号，按原值匹配")
const warehouse = z.object({ id: z.uuid().describe("本企业主仓 ID"), name: z.string().describe("主仓名称") }).describe("当前连接获准访问的主仓")
const scope = z.object({
  name: z.string().describe("当前开放平台连接的名称"),
  permissions: z.array(z.string()).describe("连接级有效权限代码，具体店铺还需核对 stores[].actions"),
  warehouse: warehouse.nullable().describe("获准操作的主仓，无可用主仓时为 null"),
  stores: z.array(z.object({ id: z.uuid().describe("查询时传入的 storeId"), name: z.string().describe("授权店铺显示名"),
    actions: z.array(z.string()).describe("此连接在该店获准调用的工具名") })).describe("当前连接可访问的 TEMU 店铺"),
})
const stockPage = z.object({ warehouse, items: z.array(inventoryStockRow).describe("按货号升序排列的库存档案和参考图"),
  nextCursor: z.string().nullable().describe("传给下次查询的 cursor，null 表示枚举完毕。翻页保持其余条件一致") })
const quantity = z.number().int().min(1).max(2147483647).describe("变动件数，正整数")
const operationId = z.uuid().describe("客户端生成的 UUID。同一笔操作的所有重试均使用原编号和原参数")
const changeFields = { operationId, productCode, reason: z.string().trim().min(1).max(255).describe("本次库存变动的原因") }

export const openActions = {
  access_get_scope: {
    method: "GET",
    group: "连接授权",
    title: "查看连接授权",
    description: "查看当前连接的有效权限。获授主仓库存查询或出入库、盘点时返回本企业主仓。生产单权限独立。",
    path: "/access",
    permission: null,
    input: z.strictObject({}),
    output: scope,
  },
  inventory_get_stock: {
    method: "GET",
    group: "主仓库存",
    title: "查询货号库存",
    description: "按原货号读取完整企业库存、状态原因和最近 20 笔流水。传 storeIds 时查询所选授权店铺各 SKU 的 TEMU 商品码。",
    path: "/inventory/stock",
    permission: stockReadScope,
    input: z.strictObject({ productCode, storeIds: barcodeStores }),
    output: z.object({ warehouse, item: inventoryStockRow.describe("当前企业货号库存、生产与条码资料"), recentMovements: z.array(movement).describe("最近 20 条库存数量流水"), temuBarcodes: barcodeResults }),
  },
  inventory_list_stock: {
    method: "GET",
    group: "主仓库存",
    title: "浏览主仓库存",
    description: "按货号分页浏览本企业主仓的库存。使用上一页的 nextCursor 读取下一页。",
    path: "/inventory/stocks",
    permission: stockReadScope,
    input: z.strictObject({
      cursor: productCode.optional().describe("上一页返回的 nextCursor"),
      limit: z.number().int().min(1).max(100).optional().describe("每页数量，默认 50，最多 100"),
      search: z.string().trim().min(1).max(128).optional().describe("可选线索，按货号或款名包含的文本筛选"),
      image: z.literal("present").optional().describe("只返回可生成参考图地址的货号。只给实拍时沿 nextCursor 取图比对，本页为空也应检查下一页"),
    }),
    output: stockPage,
  },
  inventory_inbound: {
    method: "POST", group: "主仓库存", title: "登记主仓入库", path: "/inventory/inbound", permission: "inventory.inbound",
    description: "增加指定货号的主仓库存并记录流水。重复提交相同操作编号和参数会返回原回执。",
    input: z.strictObject({ ...changeFields, quantity }), output: stockReceiptSchema,
  },
  inventory_outbound: {
    method: "POST", group: "主仓库存", title: "登记主仓出库", path: "/inventory/outbound", permission: "inventory.outbound",
    description: "扣减指定货号的主仓库存并记录流水。余额不足时拒绝出库。",
    input: z.strictObject({ ...changeFields, quantity }), output: stockReceiptSchema,
  },
  inventory_stocktake: {
    method: "POST", group: "主仓库存", title: "主仓盘点过账", path: "/inventory/stocktake", permission: "inventory.stocktake",
    description: "将主仓数量调至实盘件数。库存已偏离预期时拒绝过账。实盘与账面一致时回执中的变动量为 0。",
    input: z.strictObject({ ...changeFields, expectedQuantity: z.int32().describe("先前读取的账面余额"),
      countedQuantity: z.int32().nonnegative().describe("本次实际盘点件数") }), output: stockReceiptSchema,
  },
  operations_get_receipt: {
    method: "GET", group: "操作回执", title: "查询操作回执", path: "/operations/receipt", permission: receiptScope,
    description: "回查本连接发起的库存或 TEMU 写入。TEMU 回执须保有原店铺和动作授权。结果未确认时先查回执。",
    input: z.strictObject({ operationId }), output: openOperationResult,
  },
  ...inventoryActions,
  ...sharedTemuActions,
} as const

export type OpenAction = keyof typeof openActions
export const actionNames = Object.keys(openActions) as OpenAction[]

// MCP exposes batch lookup and logistics receipts without changing the HTTP contract.
export const mcpSharedActions = {
  ...openActions,
  temu_list_shipments: mcpListShipments,
  operations_get_receipt: { ...openActions.operations_get_receipt, output: changeResult },
}

export function isOpenAction(name: string): name is OpenAction {
  return Object.hasOwn(openActions, name)
}

export function outputSchema(name: OpenAction, transport: "rest" | "mcp" = "rest") {
  const action = transport === "mcp" ? mcpSharedActions[name] : openActions[name]
  return z.object({ requestId: z.uuid().describe("本次请求的跟踪编号，可用于查询调用审计"),
    data: action.output.describe(action.title + "的业务结果") })
}
