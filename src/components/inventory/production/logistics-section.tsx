"use client"

import * as React from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { courierNames, needsPhoneTail, type OrderLogistics, type PhoneVerification } from "@/lib/logistics"
import { formatDateTime } from "@/lib/datetime"
import { getProductionLogisticsAction, queryProductionLogisticsAction } from "@/server/actions/inventory-production"

const phoneKinds = [{ value: "receiver", label: "收件人" }, { value: "sender", label: "寄件人" }]

export function LogisticsSection({ orderId, initial }: { orderId: string; initial: OrderLogistics }) {
  const [logistics, setLogistics] = React.useState(initial)
  const [kind, setKind] = React.useState<PhoneVerification["kind"]>("receiver")
  const [tail, setTail] = React.useState("")
  const [editPhone, setEditPhone] = React.useState(false)
  const [message, setMessage] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const busy = React.useRef(false)
  const bill = logistics.waybill
  if (!logistics.enabled) return null
  const showPhone = bill && (editPhone || (!bill.hasPhone && (needsPhoneTail(bill.carrier) || bill.lastError?.includes("手机尾号"))))

  async function query() {
    if (!bill || busy.current) return
    if (showPhone && !/^\d{4}$/.test(tail)) { setMessage("请输入四位手机尾号"); return }
    busy.current = true
    setPending(true)
    setMessage("")
    try {
      const formData = new FormData()
      formData.set("orderId", orderId)
      formData.set("version", bill.version)
      if (showPhone) {
        formData.set("kind", kind)
        formData.set("tail", tail)
      }
      const result = await queryProductionLogisticsAction(formData)
      if (!result.ok) {
        setMessage(result.error)
        if ("phoneRequired" in result && result.phoneRequired) setEditPhone(true)
      } else {
        setTail("")
        setEditPhone(false)
      }
      const latest = await getProductionLogisticsAction(orderId)
      if (latest.ok) {
        if (latest.logistics.waybill?.version !== bill.version) {
          setTail("")
          setEditPhone(false)
        }
        setLogistics(latest.logistics)
      } else {
        setLogistics({ enabled: false, waybill: null })
      }
    } catch {
      setMessage("物流资料读取失败，请重新打开详情")
    } finally {
      busy.current = false
      setPending(false)
    }
  }

  return <section className="space-y-3" aria-label="成品物流">
    <div className="flex items-center justify-between gap-2">
      <h4 className="text-sm font-medium">成品物流</h4>
      {bill && <Button type="button" variant="outline" size="sm" disabled={pending} onClick={query}>
        {pending ? "查询中…" : bill.checkedAt ? "刷新" : "查询物流"}
      </Button>}
    </div>
    {!bill ? <p className="text-xs text-muted-foreground">尚未登记成品运单</p> : <>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-md bg-muted/40 px-3 py-2 text-sm">
        <span>{Object.hasOwn(courierNames, bill.carrier) ? courierNames[bill.carrier] : bill.carrier}</span>
        <span className="break-all font-mono">{bill.trackingNo}</span>
        {bill.trace?.status && <span className="text-xs text-muted-foreground">{bill.trace.status}</span>}
      </div>
      {showPhone ? <div className="space-y-1.5">
        <Label htmlFor="shipment-phone-tail">查询验证 · 手机尾四位</Label>
        <div className="flex gap-2">
          <Select items={phoneKinds} value={kind} onValueChange={value => setKind(value === "sender" ? "sender" : "receiver")}>
            <SelectTrigger aria-label="手机号归属"><SelectValue /></SelectTrigger>
            <SelectContent>{phoneKinds.map(p => <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>)}</SelectContent>
          </Select>
          <Input id="shipment-phone-tail" value={tail} inputMode="numeric" autoComplete="off" maxLength={4}
            className="w-28" onChange={e => setTail(e.target.value)} />
        </div>
      </div> : bill.hasPhone && <Button type="button" variant="link" size="sm" onClick={() => setEditPhone(true)}>更换验证尾号</Button>}
      {(message || bill.lastError) && <p role="status" className="text-xs text-destructive">{message || bill.lastError}</p>}
      {bill.checkedAt && <p className="text-xs text-muted-foreground">上次成功查询 {formatDateTime(bill.checkedAt)}</p>}
      {bill.trace && <ol className="space-y-3 border-l pl-4">
        {bill.trace.events.map((event, i) => <li key={`${event.time}-${i}`} className="space-y-0.5">
          <p className="text-xs tabular-nums text-muted-foreground">{event.time}</p>
          <p className="break-words text-sm">{event.description}</p>
        </li>)}
      </ol>}
    </>}
  </section>
}
