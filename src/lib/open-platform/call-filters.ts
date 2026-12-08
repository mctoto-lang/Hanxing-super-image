import { z } from "zod"

const fields = ["connectionId", "result", "from", "to", "storeId", "action", "requestId", "operationId"] as const
export type CallFilterField = (typeof fields)[number]
export type CallFilterValues = Partial<Record<CallFilterField, string>>

const uuid = z.uuid()
const date = z.iso.date()
const idLabels = { connectionId: "连接编号", storeId: "店铺编号", requestId: "请求编号", operationId: "业务操作号" } as const

export function validateCallFilters(values: CallFilterValues) {
  const errors: CallFilterValues = {}
  for (const field of ["connectionId", "storeId", "requestId", "operationId"] as const) {
    if (values[field] && !uuid.safeParse(values[field]).success) errors[field] = idLabels[field] + "须为有效的 UUID。"
  }
  if (values.result && !["ok", "denied", "failed"].includes(values.result)) errors.result = "调用结果无效，请重新选择。"
  if (values.action && values.action.length > 80) errors.action = "动作最多可输入 80 个字符。"
  for (const field of ["from", "to"] as const) {
    const value = values[field]
    if (value && (!date.safeParse(value).success || value.startsWith("0000"))) {
      errors[field] = (field === "from" ? "开始" : "结束") + "日期无效，请选择有效日期。"
    }
  }
  if (values.from && values.to && !errors.from && !errors.to && values.from > values.to) errors.to = "结束日期不能早于开始日期。"
  return errors
}

export function readCallFilters(query: URLSearchParams) {
  const values: CallFilterValues = {}
  for (const field of fields) {
    const value = query.get(field)
    if (value) values[field] = value
  }
  const errors = validateCallFilters(values)
  const valid = Object.keys(errors).length === 0
  const input = valid ? {
    ...values,
    from: values.from && new Date(values.from + "T00:00:00+08:00").toISOString(),
    to: values.to && new Date(new Date(values.to + "T00:00:00+08:00").getTime() + 86400000).toISOString(),
  } : null
  return { values, errors, input, key: JSON.stringify(values) }
}
