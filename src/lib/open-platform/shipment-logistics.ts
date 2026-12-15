import { z } from "zod"
import { openOperationResult } from "./operation-receipts"

export const previewLogistics = "temu_preview_shipment_logistics"
export const changeLogistics = "temu_change_shipment_logistics"
export const logisticsHistory = "temu_list_shipment_logistics_history"
export const logisticsScope = "temu.shipments.change_logistics"
export const waybillSuffix = z.string().trim().regex(/^[0-9A-Za-z]{4,5}$/, "请输入运单号最后 4 或 5 位数字或字母")
  .describe("仅 MCP 支持。运单最后 4 或 5 位数字或字母，字符串保留前导零，忽略字母大小写，不能与完整运单号同时传入")
const common = { group: "TEMU 履约", tab: "temu_ship", permission: logisticsScope } as const
const storeId = z.uuid().describe("同一连接已获发货单查询和修改预约物流授权的单一操作店铺")
const sn = z.string().trim().min(1).max(64).regex(/^[^,，\s]+$/)
const carrier = z.object({ expressCompanyId: z.int().positive(), expressCompanyName: z.string().min(1).max(120) })
const beijingTime = z.iso.datetime({ offset: true }).refine(value => value.endsWith("+08:00"), "仅支持北京时间")
const localTime = beijingTime.refine(value => Date.parse(value) % 60000 === 0,
  "请选择北京时间，精确到分钟").describe("北京时间，如 2026-12-15T18:00:00+08:00")
export const logisticsSlot = z.object({ bjDate: z.iso.date(), bjStartTime: z.iso.time({ precision: -1 }), bjEndTime: z.iso.time({ precision: -1 }) })
const price = z.object({
  minFee: z.string().nullable().describe("预估商家承担运费下限（元），null 表示未知"),
  maxFee: z.string().nullable().describe("预估商家承担运费上限（元），null 表示未知"),
  feeIncomplete: z.boolean().describe("缺少完整报价，需用户明确接受"),
})
export const logisticsChoice = carrier.extend({ ...price.shape, pickupAt: localTime })
export const logisticsBatch = z.object({
  expressBatchSn: sn, deliveryOrderSns: z.array(sn).min(1), packageCount: z.int().positive(),
  current: carrier.extend({ pickupAt: beijingTime.nullable() }),
  weightKg: z.int().positive(), volumeM3: z.number().positive(),
  defaultWeight: z.boolean().describe("true 表示重量按默认 1 kg 估算"),
  defaultVolume: z.boolean().describe("true 表示体积按默认 0.01 m³ 估算"),
})
export const logisticsPreviewInput = z.strictObject({
  storeId, expressDeliverySn: sn.describe("完整物流单号"),
  expressBatchSn: sn.optional().describe("运单命中多个批次时，由用户明确选定的批次号"),
  expressCompanyId: z.int().positive().optional().describe("未指定时仅尝试沿用原公司，更换需用户选择"),
  pickupAt: localTime.optional().describe("北京时间 ISO 8601，带 +08:00，精确到分钟，省略尝试保留原预约"),
})
export const logisticsChangeInput = z.strictObject({
  storeId, operationId: z.uuid().describe("同一提交的重试须使用原操作号和参数"),
  previewId: z.uuid().describe("10 分钟内有效的整批改约预览编号"),
  confirmed: z.literal(true).describe("已向当前用户展示整批新旧信息、报价及默认估算项并取得明确确认"),
  acceptIncompleteFee: z.literal(true).optional().describe("仅用户明确接受费用未知或部分报价后传 true"),
})
export const logisticsSnapshots = z.array(z.object({
  deliveryOrderSn: sn.describe("原发货单号"), expressBatchSn: sn.describe("回查批次号"),
  expressDeliverySn: sn.describe("回查运单号"), expressCompanyId: z.int().positive().describe("回查承运商编号"),
  expressCompany: z.string().describe("回查承运商"), pickupAt: beijingTime.nullable().describe("回查询得的预约时间，按北京时间"),
  capturedAt: beijingTime.describe("回查时间，按北京时间"),
})).describe("MCP 改约按原发货单号回查的物流信息，须核对整批结果和业务状态")

// Additional fields belong to the MCP change receipt only. The shared REST schema stays unchanged.
export const changeResult = openOperationResult.extend({
  receipt: openOperationResult.shape.receipt.unwrap().extend({
    previousBatchSn: sn.describe("原发货批次号"),
    previousWaybill: sn.describe("原物流单号"),
    previousCompany: z.string().describe("原物流公司"),
    previousPickupAt: beijingTime.nullable().describe("原预约时间"),
    selected: logisticsChoice.describe("用户确认的承运商、取货时间与报价"),
    logisticsSnapshots,
  }).partial().nullable(),
})
const historyInput = z.strictObject({
  storeId: z.uuid().describe("已获物流改约历史查询授权的单一操作店铺"),
  deliveryOrderSn: sn.optional().describe("完整发货单号"),
  expressDeliverySn: sn.optional().describe("完整原运单或改约后核实的运单号"),
  expressDeliverySnSuffix: waybillSuffix.optional(),
  page: z.int().min(1).max(100000).optional().describe("页码，从 1 开始，每页 20 条"),
}).refine(q => [q.deliveryOrderSn, q.expressDeliverySn, q.expressDeliverySnSuffix].filter(Boolean).length === 1,
  "发货单号、完整运单号和运单尾号须且只能选择一项")
const historyEntry = z.object({
  recordId: z.uuid().describe("改约记录编号，同批共用，结合发货单号定位单条记录"),
  deliveryOrderSn: sn.describe("用于串联多次改约的发货单号"),
  createdAt: z.iso.datetime().describe("本次改约登记时间，UTC"),
  state: openOperationResult.shape.state,
  previousBatchSn: sn.describe("原批次号"), previousWaybill: sn.describe("原运单号"),
  previousCompany: z.string().describe("原承运商"), previousPickupAt: beijingTime.nullable().describe("原预约取货时间，按北京时间"),
  requestedCompany: z.string().nullable().describe("申请的承运商"), requestedPickupAt: beijingTime.nullable().describe("申请的取货时间，按北京时间"),
  currentBatchSn: sn.nullable().describe("该次改约核实后的批次号"),
  currentWaybill: sn.nullable().describe("该次改约核实后的运单号，未核实为空，可能与原单号相同"),
  currentCompany: z.string().nullable().describe("该次核实的承运商"), currentPickupAt: beijingTime.nullable().describe("该次核实的取货时间，按北京时间"),
  capturedAt: beijingTime.nullable().describe("该次改约核实时间，后续仍可能改约"),
})
export const logisticsTools = {
  [logisticsHistory]: {
    group: "TEMU 履约", tab: "temu_ship", permission: "temu.shipments.logistics_history.read", readOnly: true,
    title: "查询物流改约历史",
    description: "按发货单号、原运单、改约后运单或尾号查同企业同店铺各 MCP 连接的改约记录。按匹配发货单返回历次变更，最新登记在前。只读，未核实的目标时间不代表已生效。",
    input: historyInput,
    output: z.object({ storeId: z.uuid().describe("操作店铺 ID"), items: z.array(historyEntry).describe("每张发货单每次改约一条"),
      nextPage: z.int().nullable().describe("下一页，末页为空") }),
  },
  [previewLogistics]: {
    ...common, readOnly: true, title: "预览预约物流变更",
    description: "按运单核对整批发货单、可约时段和费用。原公司不可约或多批次时，先让用户选择再重新预览。只有 ready 可提交。",
    input: logisticsPreviewInput,
    output: z.object({
      storeId, expressDeliverySn: sn, status: z.enum(["choose_batch", "choose_option", "ready"]),
      batchCandidates: z.array(sn), batch: logisticsBatch.nullable(),
      options: z.array(carrier.extend({ ...price.shape, slots: z.array(logisticsSlot), availableAtTarget: z.boolean() })),
      selected: logisticsChoice.nullable(), previewId: z.uuid().nullable(), expiresAt: beijingTime.nullable(),
    }),
  },
  [changeLogistics]: {
    ...common, readOnly: false, title: "修改预约物流",
    description: "对预览中全部发货单改约。先列出店铺、批次、全部单号、箱数、新旧公司和北京时间、费用及估算项，经用户明确确认再提交。按操作号回查，勿重复发货。",
    input: logisticsChangeInput, output: changeResult,
  },
} as const
export type LogisticsTool = keyof typeof logisticsTools
export type PreviewInput = z.infer<typeof logisticsPreviewInput>
export type PreviewResult = z.infer<typeof logisticsTools[typeof previewLogistics]["output"]>
export type ChangeInput = z.infer<typeof logisticsChangeInput>
