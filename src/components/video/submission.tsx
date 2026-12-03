"use client"

import { useRef, useState } from "react"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { quoteVideoAction, submitVideoAction, submitVideoConversationAction } from "@/server/actions/video"
import type { VideoDraft } from "@/server/services/video-tasks"

type QuoteItem = Extract<Awaited<ReturnType<typeof quoteVideoAction>>, { ok: true }>["data"][number]
type Receipt = { batchId: string; conversationId: string | null }
type Quote = { id: string; rows: VideoDraft[]; items: QuoteItem[]; conversation: string | null | undefined; count: number }

export function useVideoSubmission(onComplete: (receipt: Receipt, rows: VideoDraft[]) => void) {
  const [quote, setQuote] = useState<Quote | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const lock = useRef(false)
  async function request(rows: VideoDraft[], conversation?: string | null, count = 1) {
    if (lock.current || quote || !rows.length) return
    lock.current = true
    setBusy(true)
    setError("")
    try {
      const result = await quoteVideoAction(rows)
      if (!result.ok) { toast.error(result.error); return }
      setQuote({ id: crypto.randomUUID(), rows, items: result.data, conversation,
        count: conversation === undefined ? rows.length : count })
    } catch { toast.error("获取报价失败，请重试") }
    finally { lock.current = false; setBusy(false) }
  }
  async function confirm() {
    if (lock.current || !quote) return
    lock.current = true
    setBusy(true)
    setError("")
    try {
      const { rows, items, id, conversation, count } = quote
      let receipt: Receipt
      if (conversation === undefined) {
        const result = await submitVideoAction(rows, id, items.map((i) => i.credits), items.map((i) => i.revision))
        if (!result.ok) throw new Error(result.error)
        receipt = { batchId: result.data, conversationId: null }
      } else {
        const result = await submitVideoConversationAction(rows[0], conversation, id, items[0]!.credits, items[0]!.revision, count)
        if (!result.ok) throw new Error(result.error)
        receipt = result.data
      }
      setQuote(null)
      toast.success(count === 1 ? "视频已加入生成队列" : count + " 条视频已加入队列")
      onComplete(receipt, rows)
    } catch (e) {
      const message = e instanceof Error ? e.message : "请求未能确认，请再次确认同一报价"
      if (/报价|模型配置已更新/.test(message)) { setQuote(null); toast.error(message) }
      else setError(message)
    } finally { lock.current = false; setBusy(false) }
  }
  const total = !quote ? 0 : quote.conversation === undefined
    ? quote.items.reduce((sum, item) => sum + item.credits, 0)
    : quote.items[0]!.credits * quote.count
  const dialog = <Dialog open={!!quote} onOpenChange={(open) => { if (!open && !lock.current) setQuote(null) }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader><DialogTitle>确认视频生成报价</DialogTitle>
        <DialogDescription>确认后为 {quote?.count ?? 1} 条视频预扣 {total} 积分，完成后按实际交付结算。</DialogDescription></DialogHeader>
      <div className="max-h-64 space-y-3 overflow-y-auto">{quote?.items.map((item, i) => <div key={i} className="rounded-lg bg-muted/50 p-3">
        <p className="truncate text-sm font-medium">{quote.rows[i]?.prompt}</p>
        <p className="mt-1 text-xs text-muted-foreground">单条 · 参考 {item.inputSeconds} 秒 × {item.rate.input} + 输出 {item.seconds} 秒 × {item.rate.output} = {item.credits} 积分</p>
      </div>)}</div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setQuote(null)}>返回编辑</Button>
        <Button disabled={busy} onClick={() => void confirm()}>{busy ? "正在提交…" : "确认生成 · " + total + " 积分"}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
  return { request, busy, dialog }
}
