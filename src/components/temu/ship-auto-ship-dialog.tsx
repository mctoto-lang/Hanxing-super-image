"use client"

import * as React from "react"
import { toast } from "sonner"
import { TriangleAlert, Zap } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DashRing } from "@/components/ui/dash-ring"
import { Switch } from "@/components/ui/switch"
import { Progress } from "@/components/ui/progress"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { getLogisticsConfigAction, type TemuLogisticsPrefItem } from "@/server/actions/temu-ship"
import { sendReservationAction } from "@/server/actions/temu-reservation"
import { parsePickupSlots, validPickup } from "@/lib/temu/pickup-windows"
import type { ShipOutcome, ShipTarget } from "@/lib/temu/auto-shipment"
import { prepareReservation, reviewUncertain, type ReservationPlan } from "./ship-reservation-prep"
import { LogisticsPrefEditor } from "./ship-logistics-pref-editor"
import { AutoShipGroupCard } from "./ship-auto-ship-group-card"
import { projectStock } from "./ship-auto-ship-plan"
import { DEFAULT_RUNTIME, type GroupRuntime, type RowState } from "./ship-auto-ship-shared"
import { shipStoreLabel, type ShipStoreOption } from "./ship-store-picker"

function issueFor(rt: GroupRuntime) {
  if (rt.error) return rt.error
  if (!rt.option || !rt.quoteId) return "没有符合偏好的物流公司"
  if (!validPickup(parsePickupSlots(rt.option.channelScheduleTimeList), rt.pickTimeMs)) return "请选择有效的取货时段"
  return null
}

export function AutoShipDialog({ targets, shops, onClose, onDone }: {
  targets: ShipTarget[]
  shops: ShipStoreOption[]
  onClose: () => void
  onDone: (results: ShipOutcome[]) => void
}) {
  const [plan, setPlan] = React.useState<ReservationPlan | null>(null)
  const [progress, setProgress] = React.useState("正在读取物流偏好")
  const [error, setError] = React.useState("")
  const [invLinked, setInvLinked] = React.useState(true)
  const [version, setVersion] = React.useState(0)
  const [overrides, setOverrides] = React.useState<Record<string, number>>({})
  const [runtime, setRuntime] = React.useState<Record<string, GroupRuntime>>({})
  const [priority, setPriority] = React.useState<TemuLogisticsPrefItem[]>([])
  const [blacklist, setBlacklist] = React.useState<TemuLogisticsPrefItem[]>([])
  const [prefDirty, setPrefDirty] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const [active, setActive] = React.useState("")
  const [processed, setProcessed] = React.useState(0)
  const [rowState, setRowState] = React.useState<Record<string, RowState>>({})
  const [stopping, setStopping] = React.useState(false)
  const stopped = React.useRef(false)
  const sending = React.useRef(false)
  const locked = React.useRef(new Set<string>())
  const saveRef = React.useRef<(() => void) | null>(null)
  const savePrefs = React.useCallback(() => saveRef.current?.(), [])
  const registerSave = React.useCallback((save: (() => void) | null) => { saveRef.current = save }, [])
  const onRuntime = React.useCallback((key: string, patch: Partial<GroupRuntime>) => {
    setRuntime(prev => ({ ...prev, [key]: { ...(prev[key] ?? DEFAULT_RUNTIME), ...patch } }))
  }, [])
  const excludeUnprinted = React.useCallback((key: string, sns: string[]) => {
    setPlan(prev => {
      const current = prev?.groups.find(g => g.key === key)
      if (!prev || !current) return prev
      const removed = current.rows.filter(r => sns.includes(r.deliveryOrderSn))
      if (!removed.length) return prev
      const rows = current.rows.filter(r => !sns.includes(r.deliveryOrderSn))
      const groups = prev.groups.flatMap(g => g !== current ? [g] : rows.length ? [{ ...g, rows }] : [])
      const skipped = removed.map(r => ({ storeId: r.storeId, deliveryOrderSn: r.deliveryOrderSn,
        confirmed: true, state: "skipped" as const, reason: "平台尚未确认打包标签，请稍后重查" }))
      return { ...prev, groups, issues: [...prev.issues, ...skipped] }
    })
  }, [])
  const addPriority = React.useCallback((item: TemuLogisticsPrefItem) => {
    setPriority(prev => prev.some(p => p.expressCompanyId === item.expressCompanyId) ? prev : [...prev, item])
    setBlacklist(prev => prev.filter(p => p.expressCompanyId !== item.expressCompanyId))
    setPrefDirty(true)
  }, [])

  React.useEffect(() => {
    let cancelled = false
    stopped.current = false
    async function prepare() {
      // 严格模式首次挂载或切页时，取消后续有副作用的请求。
      const config = await getLogisticsConfigAction()
      if (cancelled) return
      if (!config.ok) throw new Error("物流偏好读取失败，请重试")
      setPriority(config.priority)
      setBlacklist(config.blacklist)
      const result = await prepareReservation(targets, invLinked, locked.current,
        msg => { if (!cancelled) setProgress(msg) }, () => cancelled)
      if (!cancelled) setPlan(result)
    }
    void prepare().catch(err => {
      if (!cancelled) setError(err instanceof Error ? err.message : "读取发货单失败，请重试")
    })
    return () => { cancelled = true; stopped.current = true }
  }, [targets, invLinked, version])

  function reload(linked: boolean) {
    setPlan(null)
    setError("")
    setRuntime({})
    setOverrides({})
    setPrefDirty(false)
    setInvLinked(linked)
    setVersion(n => n + 1)
  }

  const groups = plan?.groups ?? []
  const issues = [...(plan?.issues ?? [])]
  const eligible: typeof groups = []
  const waiting = !plan || groups.some(g => runtime[g.key]?.loading !== false)
  for (const group of groups) {
    const rt = runtime[group.key]
    if (!rt || rt.loading) continue
    const reason = issueFor(rt)
    if (!reason) eligible.push(group)
    else for (const row of group.rows) {
      issues.push({ storeId: group.store, deliveryOrderSn: row.deliveryOrderSn, confirmed: true, state: "skipped", reason })
    }
  }
  const count = eligible.reduce((sum, g) => sum + g.rows.length, 0)
  const needsStore = !waiting && !count && issues.length > 0 && !issues.some(row => row.confirmed)
  // 优先级决定哪几单可发。按最终提交的组序展示扣减前后余额，跳过的单据不占用预览库存。
  const displayStock = !plan || waiting ? plan?.stock : projectStock(
    eligible.flatMap(g => g.rows.filter(row => !row.isDemo)), plan.inv,
  )
  function storeName(id: string) {
    return shipStoreLabel(shops.find(s => s.id === id))
  }

  async function run() {
    if (waiting || sending.current || !eligible.length) return
    sending.current = true
    setRunning(true)
    const results = [...issues]
    for (const group of eligible) {
      const rt = runtime[group.key]!
      const companyId = rt.option?.expressCompanyId
      const issue = issueFor(rt)
      let pendingSync: string[] = []
      const outcomes = new Map<string, ShipOutcome>()
      let state: ShipOutcome["state"] = "skipped"
      let reason = stopped.current ? "已中止，未提交" : issue ?? "请重新比价"
      if (!stopped.current && !issue && companyId && rt.pickTimeMs != null && rt.quoteId) {
        setActive(group.key)
        try {
          const r = await sendReservationAction({ store: group.store, companyId, optionIndex: rt.option?.optionIndex,
            pickup: rt.pickTimeMs, quoteId: rt.quoteId, skipInventory: !invLinked })
          state = r.ok ? "accepted" : "uncertain" in r && r.uncertain ? "uncertain" : "failed"
          reason = r.ok ? r.warning ?? "" : r.error
          if (r.ok) pendingSync = r.pendingSyncSns ?? []
          else if ("outcomes" in r && r.outcomes) for (const row of r.outcomes) outcomes.set(row.deliveryOrderSn, row)
        } catch {
          state = "uncertain"
          reason = "未收到提交回执，请先核对平台状态"
        }
      }
      const updates: Record<string, RowState> = {}
      for (const row of group.rows) {
        const message = pendingSync.includes(row.deliveryOrderSn) ? "本地状态待同步，请勿重发。" + reason : reason
        const result = outcomes.get(row.deliveryOrderSn) ??
          { storeId: group.store, deliveryOrderSn: row.deliveryOrderSn, confirmed: true, state, reason: message }
        results.push(result)
        updates[row.deliveryOrderSn] = { status: result.state === "accepted" ? "done" : result.state === "failed" ? "failed" : "skipped",
          error: result.reason }
      }
      setProcessed(n => n + group.rows.length)
      setRowState(prev => ({ ...prev, ...updates }))
    }
    const reviewed = await reviewUncertain(results)
    const ok = reviewed.filter(r => r.state === "accepted").length
    toast.info(`TEMU 已受理 ${ok} 单，另有 ${results.length - ok} 单需处理`)
    onDone(reviewed)
  }

  return (
    <Dialog open onOpenChange={(v, details) => {
      if (!v && sending.current) details.cancel()
      else if (!v) onClose()
    }}>
      <DialogContent className="flex max-h-[90vh] flex-col overflow-y-hidden sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>自动预约发货 · {targets.length} 单</DialogTitle>
          <DialogDescription>
            自动生成打包标签后件数锁定。按店铺、发货地址和收货仓分别预约，确认后发货不可撤销。
          </DialogDescription>
        </DialogHeader>
        {!plan && !error && <p className="flex items-center gap-2 text-sm"><DashRing className="size-4" />{progress}</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {running && <div className="flex items-center gap-3 text-xs">
          <Progress className="flex-1" aria-label="自动发货进度" value={Math.round(100 * processed / Math.max(1, count))} />
          已处理 {processed} / {count} 单
        </div>}
        {plan && <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {!running && <section className="grid gap-3 rounded-lg border p-3 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
            <div className="flex items-start justify-between gap-3 rounded-lg bg-muted/50 p-3">
              <div className="space-y-1 text-xs">
                <p className="font-medium">库存联动</p>
                <p className="text-muted-foreground">{invLinked ? "优先发货的链接先分配，同级按建单时间。发货成功后扣库存。" : "已关闭库存校验和扣减，请手动核对库存。"}</p>
              </div>
              <Switch checked={invLinked} onCheckedChange={reload} aria-label="库存联动开关" disabled={prefDirty} />
            </div>
            <LogisticsPrefEditor priority={priority} blacklist={blacklist} dirty={prefDirty} failed={false}
              onChange={n => { setPriority(n.priority); setBlacklist(n.blacklist) }}
              onDirtyChange={setPrefDirty} onSaved={n => { setPriority(n.priority); setBlacklist(n.blacklist) }}
              registerSave={registerSave} />
          </section>}
          {issues.length > 0 && <section className="space-y-1 rounded-md border border-amber-400/40 bg-amber-500/5 p-3 text-xs">
            <p className="flex items-center gap-2 font-medium"><TriangleAlert className="size-4" />本次不提交 {issues.length} 单</p>
            <div className="max-h-36 overflow-auto">
              {issues.map(row => <p key={row.deliveryOrderSn} className="break-all py-0.5">
                {row.confirmed ? storeName(row.storeId) : "操作店铺待核实"} · {row.deliveryOrderSn} · {row.reason}
              </p>)}
            </div>
          </section>}
          {groups.map(g => {
            const choices = plan.addresses.get(g.store) ?? []
            const address = overrides[g.key] ?? g.addressId
            return <section key={g.key} className="space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <strong>{storeName(g.store)}</strong>
                <Select items={choices.map(a => ({ value: String(a.id), label: a.label }))}
                  value={String(address)} disabled={running} onValueChange={v => {
                    if (!v || Number(v) === address) return
                    onRuntime(g.key, DEFAULT_RUNTIME)
                    setOverrides(old => ({ ...old, [g.key]: Number(v) }))
                  }}>
                  <SelectTrigger className="h-8 w-48 text-xs" aria-label="发货仓库"><SelectValue /></SelectTrigger>
                  <SelectContent>{choices.map(a => <SelectItem key={a.id} value={String(a.id)}>{a.label}（{a.fullText}）</SelectItem>)}</SelectContent>
                </Select>
                <span className="text-muted-foreground">{choices.find(a => a.id === address)?.fullText}</span>
              </div>
              <AutoShipGroupCard store={g.store} group={g} matchToken={String(address)} addressId={address}
                configLoaded priority={priority} blacklist={blacklist} prefDirty={prefDirty} prefFailed={false}
                invLinked={invLinked} invRef={plan.inv} stock={displayStock ?? plan.stock} pkgInfo={plan.pkgInfo}
                rowStatus={rowState} active={active === g.key}
                phase={running ? "running" : "confirm"} onRuntime={onRuntime} onExclude={excludeUnprinted} onAddPriority={addPriority}
                onSavePrefs={savePrefs} />
            </section>
          })}
        </div>}
        <DialogFooter className="items-center gap-2">
          {running ? <Button variant="outline" disabled={stopping} onClick={() => {
            stopped.current = true
            setStopping(true)
          }}>{stopping ? "当前批结束后停止" : "中止"}</Button> : <>
            <span className="mr-auto text-xs text-muted-foreground">
              {plan && (waiting ? "正在预估和比价…" : `可提交 ${count} 单 · 不提交 ${issues.length} 单`)}
            </span>
            <Button variant="outline" size="sm" onClick={onClose}>关闭</Button>
            {(error || (!waiting && !needsStore && issues.length > 0)) && <Button variant="outline" size="sm"
              disabled={prefDirty} onClick={() => reload(invLinked)}>重新核对</Button>}
            {!waiting && !count && issues.length > 0 && <Button size="sm" onClick={needsStore ? onClose : () => onDone(issues)}>
              {needsStore ? "返回选择操作店铺" : "查看未提交单据"}
            </Button>}
            <Button size="sm" disabled={waiting || !count} onClick={() => void run()}>
              <Zap className="size-3.5" /> 确认发货（{count} 单）
            </Button>
          </>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
