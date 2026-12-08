"use client"

import * as React from "react"
import { Package, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { courierNames, type OrderLogistics, type WaybillChange } from "@/lib/logistics"
import { getProductionLogisticsAction } from "@/server/actions/inventory-production"
import { SearchPicker } from "../search-picker"

// 品牌图标来自快递100快递公司名录，本地文件按聚合的快递公司编号命名。
const courierOptions = [
  ...Object.entries(courierNames).map(([id, label]) => ({ id, label, imageUrl: `/couriers/${id}.png` })),
  { id: "other", label: "其他快递公司", fallbackIcon: <Package className="size-4" /> },
]
const emptyDraft = { company: "", customCode: "", trackingNo: "" }

export function WaybillFields({ orderId, disabled, showAddButton, onChange }: {
  orderId: string
  disabled: boolean
  showAddButton?: boolean
  onChange: (change: WaybillChange | undefined) => void
}) {
  const id = React.useId()
  const [logistics, setLogistics] = React.useState<OrderLogistics | null>(null)
  const [loadError, setLoadError] = React.useState(false)
  const [adding, setAdding] = React.useState(false)
  const [draft, setDraft] = React.useState(emptyDraft)

  React.useEffect(() => {
    let active = true
    void getProductionLogisticsAction(orderId).then(result => {
      if (!active) return
      if (!result.ok) { setLoadError(true); return }
      const bill = result.logistics.waybill
      if (bill) {
        const custom = !Object.hasOwn(courierNames, bill.carrier)
        setDraft({ company: custom ? "other" : bill.carrier, customCode: custom ? bill.carrier : "", trackingNo: bill.trackingNo })
      }
      setLogistics(result.logistics)
    }).catch(() => { if (active) setLoadError(true) })
    return () => { active = false }
  }, [orderId])

  if (!logistics) return <p className="text-xs text-muted-foreground">
    {loadError ? "物流资料读取失败，请重新打开弹窗。" : "正在读取物流设置…"}
  </p>
  if (!logistics.enabled) return null
  const saved = logistics.waybill

  function update(patch: Partial<typeof draft>) {
    const next = { ...draft, ...patch }
    setDraft(next)
    const carrier = (next.company === "other" ? next.customCode : next.company).trim().toLowerCase()
    const trackingNo = next.trackingNo.trim()
    if (!trackingNo) {
      onChange(saved ? { version: saved.version, waybill: null } : undefined)
    } else if (carrier === saved?.carrier && trackingNo === saved.trackingNo) {
      onChange(undefined)
    } else {
      onChange({ version: saved?.version ?? null, waybill: { carrier, trackingNo } })
    }
  }

  return (
    <fieldset className="grid gap-3 border-t pt-2" disabled={disabled}>
      <legend className="pr-2 text-sm font-medium">工厂成品运单（选填）</legend>
      {showAddButton && !saved && !adding ? (
        <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => setAdding(true)}>
          <Plus />添加快递单号
        </Button>
      ) : <>
        <div className="grid gap-1.5">
          <Label htmlFor={id + "-courier"}>快递公司</Label>
          <SearchPicker
            id={id + "-courier"}
            selected={courierOptions.find(c => c.id === draft.company) ?? null}
            options={courierOptions}
            onSelect={courier => update({ company: courier.id })}
            placeholder="选择快递公司"
            searchPlaceholder="搜索快递公司或编号"
            emptyText="未找到匹配的快递公司"
            autoFocus={adding}
            disabled={disabled}
          />
          {draft.company === "other" && <Input aria-label="聚合快递公司编号" placeholder="聚合快递公司编号" value={draft.customCode}
            onChange={e => update({ customCode: e.target.value })} maxLength={40} />}
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={id + "-tracking"}>快递单号</Label>
          <Input id={id + "-tracking"} value={draft.trackingNo} maxLength={80} onChange={e => update({ trackingNo: e.target.value })} />
          {saved && !draft.trackingNo.trim() && <p className="text-xs text-muted-foreground">保存后将移除此单号和已查询的轨迹。</p>}
        </div>
      </>}
    </fieldset>
  )
}
