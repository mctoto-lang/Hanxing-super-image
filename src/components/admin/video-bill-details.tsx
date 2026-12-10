import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import type { VideoLedgerBill } from "@/server/services/video-ledger"

export function VideoBillDetails({ bill }: { bill: VideoLedgerBill }) {
  const settled = ["completed", "failed", "cancelled"].includes(bill.status)
  const generatedSeconds = bill.status === "completed" && bill.actualRate && bill.actualSeconds != null
    ? Math.min(bill.requestedSeconds, Math.max(0, Math.round(bill.actualSeconds))) : 0
  const rateText = (rate: VideoLedgerBill["requestedRate"]) => rate
    ? `参考 ${rate.input} / 生成 ${rate.output} 积分/秒` : "该档位未定价"
  const rows = [
    ["任务编号", bill.taskId],
    ["模型", bill.modelName],
    ["参考视频计价长度", `${bill.referenceSeconds} 秒`],
    ["请求生成", `${bill.requestedSeconds} 秒 · ${bill.requestedResolution}`],
    ["预扣单价", rateText(bill.requestedRate)],
    ["实际生成", bill.actualSeconds == null ? "—" : `${bill.actualSeconds} 秒 · ${bill.actualResolution ?? "规格待核对"}`],
    ["结算生成秒数", settled ? `${generatedSeconds} 秒` : "待结算"],
    ["结算单价", bill.status === "completed" ? rateText(bill.actualRate) : (settled ? "—" : "待结算")],
    ["预扣", `${bill.estimatedCredits} 积分`],
    ["已退回", `${bill.refundedCredits} 积分`],
    ["实收", settled ? `${bill.actualCredits} 积分` : "待结算"],
  ]
  return <details className="mt-1 text-xs">
    <DisclosureSummary className="font-medium text-foreground underline underline-offset-2">视频计费明细</DisclosureSummary>
    <dl className="mt-2 grid min-w-48 gap-1.5 rounded-md border bg-muted/30 p-2">
      {rows.map(([key, value]) => <div className="space-y-0.5" key={key}>
        <dt className="text-muted-foreground">{key}</dt>
        <dd className="break-all text-foreground">{value}</dd>
      </div>)}
    </dl>
  </details>
}
