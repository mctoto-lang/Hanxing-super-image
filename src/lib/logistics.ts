import { z } from "zod"

/** 按生产单下拉菜单的展示顺序排列，键为聚合快递查询的 com 编号。 */
export const courierNames: Record<string, string> = {
  sf: "顺丰速运",
  jd: "京东快递",
  ems: "邮政速递",
  zto: "中通快递",
  yd: "韵达速递",
  sto: "申通快递",
  db: "德邦快递",
  jtsd: "极兔速递",
  yt: "圆通速递",
  kye: "跨越速运",
}

export function needsPhoneTail(carrier: string) {
  return ["sf", "zto", "kye"].includes(carrier)
}

export const waybillSchema = z.object({
  carrier: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "请填写有效的快递公司编号"),
  trackingNo: z.string().trim().min(1, "请填写快递单号").max(80, "快递单号过长").regex(/^\S+$/, "快递单号不能包含空格"),
})

export const waybillChangeSchema = z.object({
  version: z.uuid().nullable(),
  waybill: waybillSchema.nullable(),
})

export const phoneVerificationSchema = z.object({
  kind: z.enum(["sender", "receiver"]),
  tail: z.string().regex(/^\d{4}$/, "请输入手机尾四位"),
})

export const logisticsSettingSchema = z.object({
  apiKey: z.string().trim().max(512, "API Key 过长"),
  enabled: z.boolean(),
})

export type Waybill = z.infer<typeof waybillSchema>
export type WaybillChange = z.infer<typeof waybillChangeSchema>
export type PhoneVerification = z.infer<typeof phoneVerificationSchema>
export type LogisticsTrace = {
  status: string | null
  events: { time: string; description: string }[]
}

export type WaybillView = Waybill & {
  version: string
  hasPhone: boolean
  trace: LogisticsTrace | null
  checkedAt: string | null
  lastError: string | null
}

export type OrderLogistics = { enabled: boolean; waybill: WaybillView | null }
