"use client"

import * as React from "react"
import { CalendarIcon } from "lucide-react"
import { zhCN } from "react-day-picker/locale"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

import { defaultPickup, pickupMs, validPickup, type PickupSlot } from "@/lib/temu/pickup-windows"
export { defaultPickup, parsePickupSlots, type PickupSlot } from "@/lib/temu/pickup-windows"

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
const cnDate = (d: Date) =>
  `${d.getMonth() + 1}月${d.getDate()}日 周${["日", "一", "二", "三", "四", "五", "六"][d.getDay()]}`

/**
 * 预约取货时间选择（装箱发货抽屉 / 自动预约发货弹窗共用）：
 * 日历仅可选槽位日期、时/分约束在当日可约窗口内；onChange 回传 epoch 毫秒
 * （日期+时+分未选全 = null = 不预约）。换物流公司时用 key 重置内部状态；
 * autoEarliest=true 时槽位到达按 18 点规则自动预选（<17 点→今日 18:00，≥17 点→次日 18:00；
 * 目标不可约回落最早可约时段）。
 */
export function PickupTimePicker({
  slots,
  disabled,
  autoEarliest,
  onChange,
}: {
  slots: PickupSlot[]
  disabled?: boolean
  /** 自动预选（18 点规则：<17 点→今日 18:00，≥17 点→次日 18:00；不可约时回落最早可约时段） */
  autoEarliest?: boolean
  onChange: (ms: number | null) => void
}) {
  const [pickDate, setPickDate] = React.useState<Date | null>(null)
  const [pickHour, setPickHour] = React.useState("")
  const [pickMin, setPickMin] = React.useState("")
  const [calOpen, setCalOpen] = React.useState(false)

  const slotDates = React.useMemo(() => new Set(slots.map((s) => s.bjDate)), [slots])
  const windows = pickDate ? slots.filter(s => s.bjDate === ymd(pickDate)) : []
  const pad = (n: number) => String(n).padStart(2, "0")
  const hourOptions = Array.from({ length: 24 }, (_, h) => pad(h))
    .filter(hour => windows.some(s => s.start.slice(0, 2) <= hour && hour <= s.end.slice(0, 2)))
  const minuteOptions = Array.from({ length: 60 }, (_, m) => pad(m))
    .filter(min => windows.some(s => s.start <= pickHour + ":" + min && pickHour + ":" + min <= s.end))
  const selected = pickDate && pickHour && pickMin ? pickupMs(ymd(pickDate), pickHour + ":" + pickMin) : null
  const timeMs = validPickup(slots, selected) ? selected : null

  // 槽位到达（或变化）时按 18 点规则自动预选（目标不可约回落最早可约；全部过期则不预选=不预约）
  React.useEffect(() => {
    if (!autoEarliest || slots.length === 0) return
    const p = defaultPickup(slots, Date.now())
    if (!p) return
    setPickDate(p.date)
    setPickHour(p.hour)
    setPickMin(p.min)
  }, [autoEarliest, slots])

  React.useEffect(() => {
    onChange(timeMs)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeMs])

  return (
    <div className="space-y-1.5">
      <Popover open={calOpen} onOpenChange={setCalOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className="h-8 w-full justify-start text-xs font-normal"
              disabled={disabled}
            />
          }
        >
          <CalendarIcon className="size-3.5" />
          {pickDate ? cnDate(pickDate) : disabled ? "先选物流公司" : "选择日期"}
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0">
          <Calendar
            locale={zhCN}
            mode="single"
            selected={pickDate ?? undefined}
            onSelect={(d) => {
              setPickDate(d ?? null)
              setPickHour("")
              setPickMin("")
              setCalOpen(false)
            }}
            disabled={(d) => !slotDates.has(ymd(d))}
          />
        </PopoverContent>
      </Popover>
      <div className="grid grid-cols-2 gap-2">
        <Select
          items={hourOptions.map((h) => ({ value: h, label: `${h} 时` }))}
          value={pickHour}
          onValueChange={(v) => {
            if (v && v !== pickHour) { setPickHour(v); setPickMin("") }
          }}
          disabled={disabled || !pickDate}
        >
          <SelectTrigger className="h-8 w-full text-xs">
            <SelectValue placeholder="时" />
          </SelectTrigger>
          <SelectContent>
            {hourOptions.map((h) => (
              <SelectItem key={h} value={h}>
                {h} 时
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          items={minuteOptions.map((m) => ({ value: m, label: `${m} 分` }))}
          value={pickMin}
          onValueChange={(v) => {
            if (v) setPickMin(v)
          }}
          disabled={disabled || !pickDate || !pickHour}
        >
          <SelectTrigger className="h-8 w-full text-xs">
            <SelectValue placeholder="分" />
          </SelectTrigger>
          <SelectContent>
            {minuteOptions.map((m) => (
              <SelectItem key={m} value={m}>
                {m} 分
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}
