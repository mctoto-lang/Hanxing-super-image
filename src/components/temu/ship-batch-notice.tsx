"use client"

import { useTransition } from "react"
import { reviewUncertain } from "./ship-reservation-prep"
import { Button } from "@/components/ui/button"
import type { ShipFocus, ShipTarget } from "@/lib/temu/auto-shipment"
import type { ShipStoreOption } from "./ship-store-picker"

const labels = { accepted: "已受理", failed: "明确失败", skipped: "已跳过", uncertain: "待核实" }

export function ShipBatchNotice({ batch, shops, visible, retry, update, exit }: {
  batch: ShipFocus
  shops: ShipStoreOption[]
  visible: number
  retry: (rows: ShipTarget[]) => void
  update: (batch: ShipFocus) => void
  exit: () => void
}) {
  const [checking, startChecking] = useTransition()
  const results = batch.results ?? []
  const retryable = results.filter(r => r.confirmed && (r.state === "failed" || r.state === "skipped"))
  const success = results.filter(r => r.state === "accepted")
  const uncertain = results.filter(r => r.state === "uncertain")
  const details = results.filter(r => r.state !== "accepted" || r.reason)
  return (
    <div className="space-y-2 rounded-md border border-primary/20 bg-primary/5 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{results.length ? `本批 ${results.length} 单 · 已受理 ${success.length} · 跳过 ${results.filter(r => r.state === "skipped").length} · 失败 ${results.filter(r => r.state === "failed").length} · 待核实 ${uncertain.length}` :
          `本次创建 ${batch.targets.length} 单 · 已勾选核实为待装箱的单据，可调整后预约`}</strong>
        {visible < batch.targets.length && <span>当前状态已显示 {visible} 单，其他单据请刷新核对</span>}
        <div className="ml-auto flex flex-wrap gap-2">
          {!!uncertain.length && <Button variant="outline" size="sm" disabled={checking} onClick={() => startChecking(async () => {
            const reviewed = await reviewUncertain(results)
            const accepted = reviewed.filter(row => row.state === "accepted")
            update({ ...batch, results: reviewed, status: accepted.length ? "shipping" : "pending",
              targets: accepted.length ? accepted : reviewed })
          })}>{checking ? "核对中…" : "核对待核实单"}</Button>}
          {!!retryable.length && <Button variant="outline" size="sm" disabled={checking} onClick={() => retry(retryable)}>仅重试异常单（{retryable.length}）</Button>}
          <Button variant="ghost" size="sm" disabled={checking} onClick={exit}>退出本批</Button>
        </div>
      </div>
      {!!batch.creationIssues?.length && <details>
        <summary className="cursor-pointer">另有 {batch.creationIssues.length} 张备货单未确认创建</summary>
        {batch.creationIssues.map(row => <p key={row.sn}>{row.sn} · {row.msg}</p>)}
      </details>}
      {!!details.length && <details open>
        <summary className="cursor-pointer">查看明细 · 结果待核实的单据请先核对平台状态</summary>
        <div className="max-h-32 overflow-auto">
          {details.map(row => <div key={row.deliveryOrderSn} className="flex flex-wrap items-center gap-2 py-1">
            <span className="font-medium">{labels[row.state]}</span>
            <span>{shops.find(s => s.id === row.storeId)?.name}</span>
            <span className="font-mono">{row.deliveryOrderSn}</span>
            <span>{row.reason}</span>
            {retryable.includes(row) && <Button variant="link" size="sm" className="h-6" disabled={checking} onClick={() => retry([row])}>单独重试</Button>}
          </div>)}
        </div>
      </details>}
    </div>
  )
}
