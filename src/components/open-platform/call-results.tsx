"use client"

import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import { useState } from "react"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { isOpenAction, openActions } from "@/lib/open-platform/catalog"
import { businessTools, isBusinessTool } from "@/lib/open-platform/mcp-business"
import { logisticsChoice, logisticsSnapshots } from "@/lib/open-platform/shipment-logistics"
import { generationTools, isGenerationTool } from "@/lib/open-platform/generation-catalog"
import { cn } from "@/lib/utils"
import type { listOpenCalls } from "@/server/actions/open-platform"

type Call = Awaited<ReturnType<typeof listOpenCalls>>["rows"][number]

function statusLabel(status: number) {
  if (status === 202) return "已登记"
  if (status < 400) return "成功"
  return [401, 403, 429].includes(status) ? "拒绝" : "失败"
}

const operationLabels = { pending: "处理中", succeeded: "已受理", rejected: "已拒绝", uncertain: "待核实" }

function actionTitle(name: string) {
  if (isOpenAction(name)) return openActions[name].title
  if (isBusinessTool(name)) return businessTools[name].title
  if (isGenerationTool(name)) return generationTools[name].title
  return name === "tools/list" ? "获取工具列表" : name
}

function receiptPhase(phase: unknown) {
  return phase === "awaiting_site_review" ? "待站内确认" : phase === "received" ? "已入库"
    : phase === "refused" ? "已拒绝" : phase === "invalidated" ? "已失效" : null
}

function logisticsDetails({ operationReceipt: receipt, operationState }: Call) {
  if (!receipt || typeof receipt.previousBatchSn !== "string") return []
  const selected = logisticsChoice.safeParse(receipt.selected)
  if (!selected.success) return []
  const { expressCompanyName, pickupAt, minFee, maxFee } = selected.data
  const snapshots = logisticsSnapshots.safeParse(receipt.logisticsSnapshots)
  const verified = operationState === "succeeded" && snapshots.success ? snapshots.data : []
  const waybills = new Set(verified.map(row => row.expressDeliverySn))
  const current = waybills.size === 1 ? verified[0]!.expressDeliverySn :
    verified.map(row => row.deliveryOrderSn + " → " + row.expressDeliverySn).join("、")
  const fee = minFee !== null && maxFee !== null ? (minFee === maxFee ? minFee : minFee + "～" + maxFee) + " 元"
    : minFee !== null ? "仅有下限 " + minFee + " 元" : maxFee !== null ? "仅有上限 " + maxFee + " 元" : "未知"
  const time = (value: unknown) => typeof value === "string" ? value.replace("T", " ").replace("+08:00", "") : "未提供"
  return [
    ["原批次", receipt.previousBatchSn],
    ["原运单", String(receipt.previousWaybill ?? "未提供")],
    ["改约后运单", current || (operationState === "rejected" ? "改约被拒" : "尚未核实")],
    [current ? "物流公司" : "申请承运商", String(receipt.previousCompany ?? "未提供") + " → " + expressCompanyName],
    [current ? "取货时间" : "申请取货时间", time(receipt.previousPickupAt) + " → " + time(pickupAt) + "（北京）"],
    ["预估运费", fee + (receipt.acceptIncompleteFee ? "（已接受报价不完整）" : "")],
    ["比价依据", receipt.weightKg + " kg" + (receipt.defaultWeight ? "（估算）" : "") + " · " +
      receipt.volumeM3 + " m³" + (receipt.defaultVolume ? "（估算）" : "")],
    ...(Array.isArray(receipt.deliveryOrderSns) ? [["发货单", receipt.deliveryOrderSns.join("、")]] : []),
    ...(typeof receipt.expressBatchSn === "string" ? [["回查批次", receipt.expressBatchSn]] : []),
  ]
}

function HttpResult({ status }: { status: number }) {
  const label = statusLabel(status)
  const styles = {
    已登记: "bg-muted text-foreground",
    成功: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
    拒绝: "bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-200",
    失败: "bg-destructive/10 text-destructive",
  }
  return <span className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-1 text-xs tabular-nums", styles[label])}>{status} {label}</span>
}

export function CallResults({ rows, filtered }: { rows: Call[]; filtered: boolean }) {
  const [id, setId] = useState<string>()
  const [showDetail, setShowDetail] = useState(false)
  const active = rows.find(r => r.requestId === id) ?? rows[0]
  if (!active) return <p className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">{filtered ? "没有符合条件的调用记录。" : "暂无调用记录。"}</p>
  const phase = active.operationReceipt?.phase
  const reviewLabel = receiptPhase(phase)
  const entries = [
    ["请求编号", active.requestId], ["连接", active.name], ["业务动作", active.action],
    ...(active.operationId ? [["业务操作号", active.operationId]] : []),
    ...(active.operationState ? [["业务进度", reviewLabel ?? (active.operationState === "succeeded" && !active.storeId ? "成功" : operationLabels[active.operationState])]] : []),
    ...(active.storeId ? [["店铺", active.storeName ?? active.storeId]] : []),
    ["调用方式", active.transport.toUpperCase()],
    ...(active.operationReceipt?.previousBatchSn ? logisticsDetails(active) : [["目标", active.target ?? "—"]]),
    ...(active.errorCode ? [["错误码", active.errorCode]] : []),
    ["北京时间", active.createdAt.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })],
  ]
  return <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1.55fr)_minmax(16rem,1fr)]">
    <div className={cn("min-w-0 overflow-hidden rounded-lg border", showDetail && "hidden lg:block")}><table className="w-full table-fixed text-left text-sm">
      <thead className="bg-muted/60 text-xs text-muted-foreground"><tr>{["时间（北京）", "动作与连接", "调用结果"].map(h => <th scope="col" className="px-3 py-3 font-medium" key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.requestId} onClick={() => { setId(row.requestId); setShowDetail(true) }}
        className={cn("cursor-pointer border-t hover:bg-muted/40", row.requestId === active.requestId && "bg-muted/65")}>
        <td className="px-3 py-2"><button type="button" className="min-h-11 rounded text-left text-sm tabular-nums hover:underline" aria-label={"查看请求 " + row.requestId + " · " + actionTitle(row.action)} aria-pressed={row.requestId === active.requestId}>
          {row.createdAt.toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}<span className="block text-xs text-muted-foreground">{row.createdAt.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" })}</span></button></td>
        <td className="break-all px-2 py-2">{actionTitle(row.action)}
          <span className="mt-0.5 block truncate text-xs text-muted-foreground" title={row.name}>{row.name}</span></td>
        <td className="px-2 py-2"><HttpResult status={row.status} />
          {receiptPhase(row.operationReceipt?.phase) && <span className="mt-1 block text-xs font-medium">{receiptPhase(row.operationReceipt?.phase)}</span>}
        </td>
      </tr>)}</tbody>
    </table></div>
    <aside aria-label="请求详情" className={cn("min-w-0 space-y-4 rounded-lg border bg-card p-4 sm:p-5", !showDetail && "hidden lg:block")}>
      <Button size="sm" variant="ghost" className="lg:hidden" onClick={() => setShowDetail(false)}><ArrowLeft />返回调用列表</Button>
      <h3 className="font-semibold">请求详情</h3>
      <dl className="space-y-3 text-sm"><div className="grid grid-cols-[4.75rem_minmax(0,1fr)] items-center gap-2">
        <dt className="text-muted-foreground">调用结果</dt><dd><HttpResult status={active.status} /></dd>
      </div>{entries.map(([label, value]) => <div key={label} className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-2">
        <dt className="text-muted-foreground">{label}</dt><dd className="select-text break-all">{value}</dd>
      </div>)}</dl>
      {active.operationError && <p className="text-sm text-muted-foreground">{active.operationError.message}</p>}
      {phase === "awaiting_site_review" && <a className="inline-flex text-sm text-primary underline underline-offset-4"
        href="/inventory/production?review=1">前往生产规划核对入库</a>}
      {active.operationReceipt && <details className="border-t pt-3 text-sm">
        <DisclosureSummary className="font-medium">查看业务回执</DisclosureSummary>
        <pre className="mt-2 max-h-56 overflow-y-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
          {JSON.stringify(active.operationReceipt, null, 2)}
        </pre>
      </details>}
    </aside>
  </div>
}
