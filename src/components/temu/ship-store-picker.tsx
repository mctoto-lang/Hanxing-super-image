"use client"

import { TooltipHint } from "@/components/ui/tooltip"
import * as React from "react"
import { Check, ChevronDown } from "lucide-react"
import type { TemuAppBrief } from "@/server/actions/temu"
import { cn } from "@/lib/utils"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import styles from "./ship-store-picker.module.css"

export interface ShipStoreOption { id: string; name: string; appId: string | null; appName: string; isShippingMain: boolean }

export function shipStoreLabel(shop: ShipStoreOption | undefined) {
  return shop ? `${shop.appName} / ${shop.name}` : "店铺待核实"
}

const ALL_SUBJECTS = "__all__"

function OptionName({ name }: { name: string }) {
  return (
    <span className={styles.optionName}>
      <span className={styles.shortName}>{name}</span>
      <span aria-hidden="true" className={styles.fullName}>{name}</span>
    </span>
  )
}

export function ShipSubjectSelect({ apps, app, onChange }: {
  apps: Pick<TemuAppBrief, "id" | "name" | "storeCount">[]
  app?: string
  onChange: (app: string | null) => void
}) {
  const items = [
    { value: ALL_SUBJECTS, label: "全部主体" },
    ...apps.map(subject => ({ value: subject.id, label: `${subject.name}（${subject.storeCount}）` })),
  ]
  const selected = items.find(item => item.value === (app ?? ALL_SUBJECTS))
  return (
    <Select items={items} value={app ?? ALL_SUBJECTS} onValueChange={value => {
      if (value) onChange(value === ALL_SUBJECTS ? null : value)
    }}>
      <TooltipHint text={selected?.label}>
        <SelectTrigger aria-label="切换应用（主体）" className="w-44 min-w-0 gap-1 px-1.5 text-xs [&_svg]:size-3">
          <SelectValue className="min-w-0">
            <span className="min-w-0 truncate">{selected?.label}</span>
          </SelectValue>
        </SelectTrigger>
      </TooltipHint>
      <SelectContent className="w-56 max-w-[calc(100vw_-_1rem)]">
        {items.map(({ value, label }) => (
          <SelectItem key={value} value={value} label={label} className={styles.option}>
            <OptionName name={label} />
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function ShipStorePicker({ shops, ids, operator, multi = false, defaultMulti, allowAll, onSelect, onApply, onOperator }: {
  shops: ShipStoreOption[]
  ids: string[]
  operator?: string
  multi?: boolean
  defaultMulti?: boolean
  allowAll?: boolean
  onSelect: (id: string) => void
  onApply?: (ids: string[]) => void
  onOperator?: (id: string) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [view, setView] = React.useState<"single" | "multi" | "operator">("single")
  const [draft, setDraft] = React.useState<string[]>([])
  const current = shops.find(shop => shop.id === operator)
  const multipleSelected = ids.length > 1
  const triggerLabel = multipleSelected ? `已选 ${ids.length} 家` : current?.name ?? (allowAll ? "全部店铺" : multi ? "未选店铺" : "请选择店铺")
  const groups = new Map<string | null, ShipStoreOption[]>()
  for (const shop of shops) {
    if (view === "operator" && !ids.includes(shop.id)) continue
    const group = groups.get(shop.appId)
    if (group) group.push(shop)
    else groups.set(shop.appId, [shop])
  }
  const optionClass = cn(styles.option, "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-muted focus-within:bg-muted")

  function selectShop(id: string) {
    if (view === "operator") onOperator?.(id)
    else onSelect(id)
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={nextOpen => {
      if (nextOpen) {
        setDraft(ids)
        setView(multi && (defaultMulti || multipleSelected || !ids.length) ? "multi" : "single")
      }
      setOpen(nextOpen)
    }}>
      <TooltipHint text={multipleSelected ? `${triggerLabel} · 操作店铺 ${shipStoreLabel(current)}` : triggerLabel}>
        <PopoverTrigger
          aria-label={`选择店铺，${triggerLabel}`}
          render={<Button variant="outline" className="w-48 min-w-0 shrink justify-between gap-1 px-1.5 text-xs" disabled={!shops.length && !allowAll} />}
        >
          <span className="min-w-0 flex-1 truncate text-left">{triggerLabel}</span>
          {!multipleSelected && current?.isShippingMain && <Badge variant="secondary" className="hidden shrink-0 @sm:inline-flex" aria-label="发货主店铺">主店</Badge>}
          <ChevronDown className="size-3 text-muted-foreground" />
        </PopoverTrigger>
      </TooltipHint>
      <PopoverContent align="end" className="max-h-(--available-height) max-w-[calc(100vw_-_1rem)]">
        <PopoverTitle className="sr-only">选择店铺</PopoverTitle>
        {multi && (
          <div className="flex shrink-0 items-center gap-2 border-b pb-2">
            <Button size="sm" variant={view === "multi" ? "secondary" : "ghost"} aria-pressed={view === "multi"} onClick={() => {
              setDraft(ids)
              setView(view === "multi" ? "single" : "multi")
            }}>多选</Button>
            {multipleSelected && (
              <Button size="sm" variant={view === "operator" ? "secondary" : "ghost"} aria-pressed={view === "operator"}
                onClick={() => setView(view === "operator" ? "single" : "operator")}>操作店铺</Button>
            )}
          </div>
        )}
        <div className="min-h-0 max-h-72 space-y-2 overflow-y-auto">
          {allowAll && (
            <button type="button" className={optionClass} aria-pressed={!operator} onClick={() => selectShop("")}>
              <OptionName name="全部店铺" />
              {!operator && <Check aria-hidden="true" className="size-4 shrink-0" />}
            </button>
          )}
          {[...groups].map(([appId, group]) => (
            <div key={appId ?? "demo"}>
              <div className={cn(styles.option, "flex px-2 py-1 text-xs text-muted-foreground")}>
                <OptionName name={group[0]!.appName} />
              </div>
              {group.map(shop => {
                const badge = shop.isShippingMain && <Badge variant="secondary" className="shrink-0">主店</Badge>
                if (view === "multi") {
                  return (
                    <label key={shop.id} className={cn(optionClass, "cursor-pointer")}>
                      <Checkbox checked={draft.includes(shop.id)} onCheckedChange={checked => {
                        setDraft(previous => checked ? [...previous, shop.id] : previous.filter(id => id !== shop.id))
                      }} />
                      <OptionName name={shop.name} />
                      {badge}
                    </label>
                  )
                }
                const selected = shop.id === operator && (!multipleSelected || view === "operator")
                return (
                  <button key={shop.id} className={optionClass} type="button" aria-pressed={selected} onClick={() => selectShop(shop.id)}>
                    <OptionName name={shop.name} />
                    {badge}
                    <Check aria-hidden="true" className={cn("size-4 shrink-0", !selected && "invisible")} />
                  </button>
                )
              })}
            </div>
          ))}
        </div>
        {view === "multi" && (
          <div className="flex shrink-0 justify-between border-t pt-2">
            <Button variant="ghost" size="sm" onClick={() => setDraft(shops.map(shop => shop.id))}>全选</Button>
            <Button variant="ghost" size="sm" onClick={() => setDraft([])}>清空</Button>
            <Button size="sm" onClick={() => {
              onApply?.(shops.filter(shop => draft.includes(shop.id)).map(shop => shop.id))
              setOpen(false)
            }}>应用</Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
