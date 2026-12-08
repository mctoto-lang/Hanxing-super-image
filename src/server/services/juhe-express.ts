import { z } from "zod"
import type { LogisticsTrace, PhoneVerification, Waybill } from "@/lib/logistics"

const responseSchema = z.object({
  error_code: z.number(),
  result: z.unknown().optional(),
})
const traceSchema = z.object({
  com: z.string().nullish(),
  no: z.string().nullish(),
  status_detail: z.string().nullish(),
  list: z.array(z.object({ datetime: z.string(), remark: z.string() })).nullish(),
})

const statusLabels: Record<string, string> = {
  PENDING: "待查询", NO_RECORD: "暂无物流信息", ERROR: "查询异常", IN_TRANSIT: "运输中",
  DELIVERING: "派送中", SIGNED: "已签收", REJECTED: "拒签", PROBLEM: "疑难件",
  INVALID: "无效件", TIMEOUT: "超时件", FAILED: "派送失败", SEND_BACK: "退回", TAKING: "已揽件",
}
const errors: Record<number, string> = {
  204301: "快递公司编号有误，请核对承运商",
  204302: "快递单号有误，请核对单号",
  204303: "聚合查询失败，请稍后手动刷新",
  204304: "暂无物流信息，可在揽收后手动刷新",
  204305: "手机尾号错误，请核对寄件人或收件人手机尾四位",
  10003: "本企业的聚合 Key 已过期，请联系超管",
  10012: "本企业的聚合查询额度已用尽，请联系超管",
  10013: "本企业的聚合测试额度已用尽，请联系超管",
}

export async function queryJuheExpress(key: string, waybill: Waybill, phone?: PhoneVerification) {
  const body = new URLSearchParams({ key, com: waybill.carrier, no: waybill.trackingNo })
  if (phone) body.set(phone.kind === "sender" ? "senderPhone" : "receiverPhone", phone.tail)
  try {
    const res = await fetch("https://v.juhe.cn/exp/index", {
      method: "POST", body, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12_000),
    })
    if (!res.ok) return { ok: false as const, error: "物流服务暂时不可用，请稍后手动刷新" }
    const { error_code, result } = responseSchema.parse(await res.json())
    if (error_code !== 0) {
      const error = errors[error_code] ?? (error_code >= 10000 && error_code < 10100
        ? "企业物流服务调用失败，请联系超管检查聚合配置"
        : "聚合查询失败，请稍后手动刷新")
      return { ok: false as const, error, phoneRequired: error_code === 204305 }
    }
    const data = traceSchema.parse(result)
    if ((data.no && data.no !== waybill.trackingNo) || (data.com && data.com.toLowerCase() !== waybill.carrier)) {
      return { ok: false as const, error: "服务返回的运单与当前运单不符，请稍后手动刷新" }
    }
    const events = (data.list ?? []).filter(e => e.datetime && e.remark)
      .map(e => ({ time: e.datetime, description: e.remark }))
      .sort((a, b) => b.time.localeCompare(a.time))
    const detail = data.status_detail ?? ""
    const status = Object.hasOwn(statusLabels, detail) ? statusLabels[detail] : null
    if (!events.length && (!status || ["PENDING", "NO_RECORD", "ERROR"].includes(detail))) {
      return { ok: false as const, error: errors[204304] }
    }
    const trace: LogisticsTrace = { status, events }
    return { ok: true as const, trace }
  } catch {
    return { ok: false as const, error: "物流服务未正常响应，请稍后手动刷新" }
  }
}
