import { z } from "zod"
import { reconciliationEntry, reconciliationOutcome, reconciliationShortages } from "./shipment-reconciliation"

export const stockReceiptSchema = z.object({
  operationId: z.uuid().describe("客户端生成的操作 UUID，用于回查同一笔库存操作"),
  productCode: z.string().describe("本次变动的库存货号"), warehouseId: z.uuid().describe("发生变动的主仓 ID"),
  before: z.number().int().describe("变动前主仓余额，件"), after: z.number().int().describe("变动后主仓余额，件"),
  change: z.number().int().describe("主仓净变动件数，正数增加，负数减少"),
  movementId: z.uuid().nullable().describe("库存流水 ID，盘点无差异时为 null"),
})

// Receipts vary by action and phase. Keep additional JSON fields from older records readable.
const receipt = z.looseObject({
  ...stockReceiptSchema.shape,
  outcome: reconciliationOutcome, shortages: reconciliationShortages,
  items: z.array(z.union([stockReceiptSchema, reconciliationEntry])).describe("批量库存的逐行回执，或发货补扣的逐单结果与对应流水"),
  phase: z.string().describe("TEMU 处理阶段。queued 排队，submitting 提交中，accepted 已受理，rejected 拒绝，uncertain 或 awaiting_confirmation 待核实"),
  upstreamRequestId: z.string().nullable().describe("平台请求编号，可供核对。未返回为 null"),
  upstreamCode: z.number().nullable().describe("平台错误码，未取得时为 null"),
  followUpRequired: z.boolean().describe("是否需要在工作台进一步核实单据或库存"),
  productSkcId: z.number().describe("备货申报的 SKC 编号"), skuIds: z.array(z.string()).describe("本次申报的 SKU 编号"),
  quantity: z.number().describe("为每个 SKU 申报的备货件数"), purchaseOrderSn: z.string().nullable().describe("平台返回的备货单号，未取得时为 null"),
  subPurchaseOrderSn: z.string().describe("来源备货子单号"), subPurchaseOrderSns: z.array(z.string()).describe("本次操作涉及的备货子单号"),
  joined: z.array(z.string()).describe("成功加入发货台的备货子单号"), rejectedSns: z.array(z.string()).describe("加入发货台被拒的备货子单号"),
  deliveryOrderSns: z.array(z.string()).describe("本次创建或确认的发货单号"),
  expressBatchSn: z.string().nullable().describe("发货批次号，未取得时为 null"),
  shipmentSnapshots: z.array(z.object({
    deliveryOrderSn: z.string().describe("对应的发货单号"), status: z.number().nullable().describe("已同步的发货状态码，名称可查 temu_list_shipments"),
    confirmed: z.boolean().describe("发货同步记录是否已确认发货"), capturedAt: z.string().describe("发货快照采集时间，ISO 8601 UTC"),
    inventoryReconcileState: z.string().nullable().describe("主仓扣减核对状态，submitted 已提交，pending 待核对，null 表示无待处理标记"),
  })).describe("回查创建或确认发货的操作时，可关联的已同步发货快照"),
  templateId: z.uuid().describe("发品模板 ID"), productId: z.union([z.string(), z.number()]).nullable().describe("发布或更新的 SPU 编号，未取得时为 null"),
  imageCount: z.number().describe("提交的商品图片张数"), mediaStatus: z.string().describe("素材提交状态，submitted 表示已提交"),
  vid: z.string().describe("TEMU 素材视频 ID"), slot: z.string().describe("视频位置，carousel 为轮播，detail 为详情"),
}).partial()

export const openOperationResult = z.object({
  operationId: z.uuid().describe("客户端为本笔业务生成的 UUID，用于查询处理结果"),
  action: z.string().describe("回执所属的库存或 TEMU 动作名"), storeId: z.uuid().optional().describe("TEMU 业务所属的授权店铺，库存操作省略"),
  state: z.enum(["pending", "succeeded", "rejected", "uncertain"]).describe("依次表示已登记待处理、已成功、明确拒绝、待核实"),
  receipt: receipt.nullable().describe("按动作及处理阶段返回已取得的业务字段，暂未产生回执时为 null"),
  error: z.object({ status: z.number().int().describe("业务错误的 HTTP 状态码"), code: z.string().describe("程序可判断的错误码"),
    message: z.string().describe("错误原因说明") }).nullable().describe("错误信息，未记录错误时为 null"),
})
