"use client"

import * as React from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export interface ShipStoreOption { id: string; name: string; appId: string | null; appName: string; isShippingMain: boolean }

export function ShipStorePicker({ shops, ids, operator, multi, onChange, onOperator }: {
  shops: ShipStoreOption[]; ids: string[]; operator?: string; multi: boolean
  onChange: (ids: string[]) => void; onOperator: (id: string) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState<string[]>([])
  const options = multi ? shops.filter(s => ids.includes(s.id)) : shops
  const current = shops.find(s => s.id === operator)
  const groups = new Map(shops.map(s => [s.appId, s.appName]))
  return <div className="flex flex-wrap items-center gap-2 text-xs">
    {multi && <Popover open={open} onOpenChange={v => { if (v) setDraft(ids); setOpen(v) }}>
      <PopoverTrigger render={<Button variant="outline" size="sm" />}>查看店铺（{ids.length}）</PopoverTrigger>
      <PopoverContent align="start" className="w-72">
        <div className="max-h-72 space-y-2 overflow-y-auto">
          {[...groups].map(([appId, name]) => <div key={appId ?? "demo"}>
            <div className="px-1 text-xs text-muted-foreground">{name}</div>
            {shops.filter(s => s.appId === appId).map(s => <label key={s.id} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-muted">
              <Checkbox checked={draft.includes(s.id)}
                onCheckedChange={v => setDraft(old => v ? [...old, s.id] : old.filter(id => id !== s.id))} />
              {s.name}{s.isShippingMain && <Badge variant="secondary">主店</Badge>}
            </label>)}
          </div>)}
        </div>
        <div className="flex justify-between border-t pt-2">
          <Button variant="ghost" size="sm" onClick={() => setDraft([])}>清空</Button>
          <Button size="sm" onClick={() => { onChange(shops.filter(s => draft.includes(s.id)).map(s => s.id)); setOpen(false) }}>应用</Button>
        </div>
      </PopoverContent>
    </Popover>}
    {!!options.length && <>
      <span>{multi ? "操作店铺" : "店铺"}</span>
      <Select items={options.map(s => ({ value: s.id, label: s.name }))} value={operator ?? null}
        onValueChange={v => { if (v) onOperator(v) }}>
        <SelectTrigger aria-label="发货操作店铺" className="h-8 w-48 text-xs"><SelectValue /></SelectTrigger>
        <SelectContent>{options.map(s => <SelectItem key={s.id} value={s.id}>
          {s.name} · {s.appName} {s.isShippingMain && <Badge variant="secondary">主店</Badge>}
        </SelectItem>)}</SelectContent>
      </Select>
      {current?.isShippingMain && <Badge variant="secondary">发货主店铺</Badge>}
    </>}
  </div>
}
