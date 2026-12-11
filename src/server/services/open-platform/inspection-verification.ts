import type { getTemuQualityInspectionDetailAction } from "@/server/actions/temu-fulfillment"

type Detail = Extract<Awaited<ReturnType<typeof getTemuQualityInspectionDetailAction>>, { ok: true }>["detail"]
type History = Detail["histories"][number]

function evidenceTime(row: History) {
  const ms = row.auditTime ?? row.qcEndTime
  if (ms != null && ms > 0) return ms
  if (!row.finishTime) return null
  const value = row.finishTime.trim().replace(" ", "T")
  const date = Date.parse(/^\d{4}-\d\d-\d\dT[\d:.]+$/.test(value) ? value + "+08:00" : value)
  return Number.isFinite(date) ? date : null
}

function conclusion(result: number | null, source: string, level: string | null, reason: string, evidenceAt: number | null = null) {
  return { status: result === 2 ? "failed" : result === 1 ? "passed" : "pending_verification",
    label: result === 2 ? "不合格" : result === 1 ? "合格" : "待核实", source, level, reason, evidenceAt }
}

export function verifyInspection(row: { skuQcResult: number | null; qcBillId: number | null }, detail: Detail | null) {
  if (row.skuQcResult === 1 || row.skuQcResult === 2) return conclusion(row.skuQcResult, "list", "sku", "列表已返回规格结论")
  if (!row.qcBillId) return conclusion(null, "none", null, "缺少质检子单号")
  if (!detail) return conclusion(null, "none", null, "详情查询未完成")
  const histories = detail.histories
  const known = histories.filter(h => h.qcResult === 1 || h.qcResult === 2)
  if (!known.length) return conclusion(null, "detail", "bill", "详情仍无明确结论")
  const times = known.map(evidenceTime)
  const latest = Math.max(0, ...times.filter((v): v is number => v !== null))
  if (histories.some(h => (h.qcType === 3 || h.detailQcType === 3) && h.qcResult !== 1 && h.qcResult !== 2 &&
    (evidenceTime(h) === null || evidenceTime(h)! >= latest))) return conclusion(null, "detail", "bill", "存在未明确结论的更正记录")
  const values = new Set(known.map(h => h.qcResult))
  const candidates = values.size === 1 ? known : known.filter((_, i) => times[i] === latest)
  if (values.size > 1 && (times.includes(null) || new Set(candidates.map(h => h.qcResult)).size !== 1)) {
    return conclusion(null, "detail", "bill", "历史结论冲突，更正先后无法确认")
  }
  const record = candidates.find(h => evidenceTime(h) === latest) ?? candidates[0]!
  return conclusion(record.qcResult, "detail", "bill",
    record.qcType === 3 || record.detailQcType === 3 ? "依据最新更正记录的整单结论" : "依据质检详情的整单结论", evidenceTime(record))
}
