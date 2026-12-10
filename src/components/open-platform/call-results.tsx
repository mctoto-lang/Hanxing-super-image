"use client"

import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import { useState } from "react"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { listOpenCalls } from "@/server/actions/open-platform"

type Call = Awaited<ReturnType<typeof listOpenCalls>>["rows"][number]

function statusLabel(status: number) {
  if (status === 202) return "已登记"
  if (status < 400) return "成功"
  return [401, 403, 429].includes(status) ? "拒绝" : "失败"
}

const operationLabels = { pending: "处理中", succeeded: "已受理", rejected: "已拒绝", uncertain: "待核实" }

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
  const entries = [
    ["请求编号", active.requestId], ["连接", active.name], ["业务动作", active.action],
    ...(active.operationId ? [["业务操作号", active.operationId]] : []),
    ...(active.operationState ? [["业务进度", active.operationState === "succeeded" && !active.storeId ? "成功" : operationLabels[active.operationState]]] : []),
    ...(active.storeId ? [["店铺", active.storeName ?? active.storeId]] : []),
    ["调用方式", active.transport.toUpperCase()], ["目标", active.target ?? "—"],
    ...(active.errorCode ? [["错误码", active.errorCode]] : []),
    ["北京时间", active.createdAt.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })],
  ]
  return <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1.55fr)_minmax(16rem,1fr)]">
    <div className={cn("min-w-0 overflow-hidden rounded-lg border", showDetail && "hidden lg:block")}><table className="w-full table-fixed text-left text-sm">
      <thead className="bg-muted/60 text-xs text-muted-foreground"><tr>{["时间（北京）", "连接", "HTTP 结果"].map(h => <th scope="col" className="px-3 py-3 font-medium" key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.map(row => <tr key={row.requestId} onClick={() => { setId(row.requestId); setShowDetail(true) }}
        className={cn("cursor-pointer border-t hover:bg-muted/40", row.requestId === active.requestId && "bg-muted/65")}>
        <td className="px-3 py-2"><button type="button" className="min-h-11 rounded text-left text-sm tabular-nums hover:underline" aria-label={"查看请求 " + row.requestId} aria-pressed={row.requestId === active.requestId}>
          {row.createdAt.toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}<span className="block text-xs text-muted-foreground">{row.createdAt.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" })}</span></button></td>
        <td className="break-all px-3 py-2">{row.name}</td><td className="px-2 py-2"><HttpResult status={row.status} /></td>
      </tr>)}</tbody>
    </table></div>
    <aside aria-label="请求详情" className={cn("min-w-0 space-y-4 rounded-lg border bg-card p-4 sm:p-5", !showDetail && "hidden lg:block")}>
      <Button size="sm" variant="ghost" className="lg:hidden" onClick={() => setShowDetail(false)}><ArrowLeft />返回调用列表</Button>
      <h3 className="font-semibold">请求详情</h3>
      <dl className="space-y-3 text-sm"><div className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2">
        <dt className="text-muted-foreground">HTTP 结果</dt><dd><HttpResult status={active.status} /></dd>
      </div>{entries.map(([label, value]) => <div key={label} className="grid grid-cols-[4rem_minmax(0,1fr)] gap-2">
        <dt className="text-muted-foreground">{label}</dt><dd className="select-text break-all">{value}</dd>
      </div>)}</dl>
      {active.operationError && <p className="text-sm text-muted-foreground">{active.operationError.message}</p>}
      {active.operationReceipt && <details className="border-t pt-3 text-sm">
        <DisclosureSummary className="font-medium">查看业务回执</DisclosureSummary>
        <pre className="mt-2 max-h-56 overflow-y-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
          {JSON.stringify(active.operationReceipt, null, 2)}
        </pre>
      </details>}
    </aside>
  </div>
}
