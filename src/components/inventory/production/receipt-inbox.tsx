"use client"

import { useEffect, useState, useTransition } from "react"
import { ClipboardCheck, RefreshCw } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { decideProductionReview, listProductionReviews } from "@/server/actions/production-review"
import { MOVEMENT_TYPE_LABELS } from "../labels"

type Pending = Awaited<ReturnType<typeof listProductionReviews>>
type Review = Extract<Awaited<ReturnType<typeof decideProductionReview>>, { kind: "review" }>
const time = (date: Date) => new Date(date).toLocaleString("zh-CN", { hour12: false })

export function ReceiptInbox({ initiallyOpen, onPosted }: { initiallyOpen?: boolean; onPosted: () => void }) {
  const [open, setOpen] = useState(!!initiallyOpen)
  const [page, setRows] = useState<Pending | null>(null)
  const rows = page?.items
  const [detail, setDetail] = useState<Review | null>(null)
  const [reason, setReason] = useState("")
  const [issue, setIssue] = useState("")
  const [pending, start] = useTransition()

  useEffect(() => {
    if (!open) return
    let ignore = false
    listProductionReviews().then(result => { if (!ignore) setRows(result) })
      .catch(() => { if (!ignore) setIssue("待办加载失败，请刷新重试") })
    return () => { ignore = true }
  }, [open])

  function refresh() {
    setDetail(null)
    setReason("")
    setIssue("")
    start(async () => {
      try { setRows(await listProductionReviews()) }
      catch { setIssue("待办加载失败，请刷新重试") }
    })
  }

  function decide(applicationId: string, decision: "inspect" | "accept" | "refuse") {
    setIssue("")
    start(async () => {
      try {
        const result = await decideProductionReview({ applicationId, decision,
          expected: decision === "accept" ? detail?.snapshot : undefined, reason: decision === "refuse" ? reason : undefined })
        if (result.kind === "error") {
          setDetail(null)
          setReason("")
          setIssue(result.message)
        } else if (result.kind === "review") {
          setDetail(result)
        } else {
          toast.success(result.kind === "received" ? "已按生产单入库" : "已拒绝收货申请")
          if (result.kind === "received") onPosted()
          refresh()
        }
      } catch { setIssue("未能获取处理结果，请刷新列表核对") }
    })
  }

  return <>
    <Button variant="outline" size="sm" className="h-8" onClick={() => setOpen(true)}>
      <ClipboardCheck className="size-3.5" />待确认入库
    </Button>
    <Dialog open={open} onOpenChange={next => {
      if (pending) return
      setOpen(next)
      setDetail(null)
      setRows(null)
      setReason("")
      setIssue("")
    }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{detail ? "核对生产收货" : "待确认入库"}</DialogTitle>
          <DialogDescription>仅显示你有权处理的 MCP 申请。同一批货已做普通入库时，请先核对流水，避免重复入库。</DialogDescription>
        </DialogHeader>
        {issue && <p role="alert" className="text-sm text-destructive">{issue}</p>}
        {detail ? <>
          <div className="space-y-1 break-all text-sm">
            <p className="font-medium">{detail.row.productCode} · {detail.warehouse ?? "主仓不可用"} · {rows?.find(r => r.id === detail.row.id)?.connection}</p>
            <p className="text-xs text-muted-foreground">生产单 {detail.row.orderId}</p>
            <p className="text-xs text-muted-foreground">申请号 {detail.row.id}</p>
            <p>{detail.row.reason} {detail.row.boxQty && "（" + detail.row.boxQty + " 箱）"}</p>
          </div>
          <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/60 p-3 text-sm sm:grid-cols-4">
            {[["当前余额", detail.snapshot.stock], ["申请入库", "+" + detail.row.qty],
              ["预计余额", detail.blocked ? "—" : detail.snapshot.stock + detail.row.qty],
              ["待收件数", detail.snapshot.remaining]].map(([label, value]) =>
              <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 break-all text-lg font-semibold tabular-nums">{value}</dd></div>)}
          </dl>
          {detail.blocked ? <p role="alert" className="text-sm text-destructive">{detail.blocked}</p>
            : detail.refreshed && <p role="alert" className="rounded-md bg-amber-500/10 p-2 text-sm text-amber-800 dark:text-amber-200">
              数据有变化，已刷新。申请时余额 {detail.row.initialStock} 件，待收 {detail.row.initialRemaining} 件，请重新核对。
            </p>}
          <section className="space-y-2 text-xs">
            <h3 className="font-medium">本货号近期流水</h3>
            {!detail.recent.length && <p className="text-muted-foreground">暂无流水</p>}
            {detail.recent.map(m => <div className="flex items-start gap-3 border-t pt-2" key={m.id}>
              <span className="text-muted-foreground">{time(m.date)}</span>
              <span className="flex-1 break-all">{MOVEMENT_TYPE_LABELS[m.type] ?? m.type} {m.reason}
                {m.refId === detail.row.orderId && "（本单）"}</span>
              <strong className="tabular-nums">{m.change > 0 && "+"}{m.change}</strong>
            </div>)}
          </section>
          <Input placeholder="拒绝原因（可选）" aria-label="拒绝原因" maxLength={255} value={reason} disabled={pending} onChange={e => setReason(e.target.value)} />
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={pending} onClick={refresh}>返回列表</Button>
            <Button variant="ghost" size="sm" className="ml-auto text-destructive" disabled={pending} onClick={() => decide(detail.row.id, "refuse")}>拒绝</Button>
            <Button size="sm" disabled={pending || !!detail.blocked} onClick={() => decide(detail.row.id, "accept")}>
              {detail.refreshed ? "重新核对后确认" : "确认入库"} {detail.row.qty} 件
            </Button>
          </div>
        </> : <>
          <div className="flex items-center justify-between text-sm">
            <span aria-live="polite">{page ? page.total + " 条待办" : issue ? "请重试" : "加载中…"}</span>
            <Button variant="ghost" size="sm" disabled={pending || (!rows && !issue)} onClick={refresh}><RefreshCw />刷新</Button>
          </div>
          {rows?.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">暂无待确认的生产收货申请</p>}
          <div className="divide-y">{rows?.map(row =>
            <button type="button" key={row.id} disabled={pending} onClick={() => decide(row.id, "inspect")}
              className="flex w-full items-center gap-3 rounded-md px-2 py-3 text-left text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring">
              <span className="min-w-0 flex-1 break-all">
                <strong>{row.code} · +{row.qty} 件</strong> · {row.connection}
                <span className="mt-1 block text-xs text-muted-foreground">{time(row.createdAt)} · {row.orderId}</span>
              </span>
              <span className="text-primary">核对</span>
            </button>)}</div>
          {page?.next && <Button variant="outline" disabled={pending} onClick={() => start(async () => {
            setIssue("")
            try {
              const more = await listProductionReviews(page.next!)
              setRows({ ...more, items: [...page.items, ...more.items] })
            } catch { setIssue("加载下一页失败，请重试") }
          })}>加载更多</Button>}
        </>}
      </DialogContent>
    </Dialog>
  </>
}
