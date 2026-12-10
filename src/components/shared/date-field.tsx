"use client"

import { useState, type ComponentProps } from "react"
import { format, isValid, parseISO } from "date-fns"
import { CalendarIcon } from "lucide-react"
import { zhCN } from "react-day-picker/locale"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SelectField } from "@/components/ui/select"
import { cn } from "@/lib/utils"

function clockItems(count: number, unit: string) {
  return Array.from({ length: count }, (_, index) => {
    const value = String(index).padStart(2, "0")
    return { value, label: value + unit }
  })
}

const hours = clockItems(24, " 时")
const minutes = clockItems(60, " 分")

export function DateField({
  value, defaultValue = "", onValueChange, name, withTime = false, clearable = true, className, ...buttonProps
}: Omit<ComponentProps<typeof Button>, "value" | "defaultValue" | "onChange"> & {
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  withTime?: boolean
  clearable?: boolean
}) {
  const [draft, setDraft] = useState(defaultValue)
  const [open, setOpen] = useState(false)
  const current = value ?? draft
  const [day, time = "00:00"] = current.split("T")
  const parsed = day && /^\d{4,}-\d{2}-\d{2}$/.test(day) ? parseISO(day) : undefined
  const selected = parsed && isValid(parsed) ? parsed : undefined
  const [hour = "00", minute = "00"] = time.split(":")

  function change(next: string) {
    if (value === undefined) setDraft(next)
    onValueChange?.(next)
  }

  return (
    <>
      {name && <input type="hidden" name={name} value={selected ? current : ""} disabled={buttonProps.disabled} />}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={
          <Button type="button" variant="outline" className={cn("w-full justify-start gap-1.5 font-normal", className)} {...buttonProps} />
        }>
          <CalendarIcon className="size-4" />
          {selected ? format(selected, "yyyy/MM/dd") + (withTime ? " " + time : "") : withTime ? "选择日期和时间" : "选择日期"}
        </PopoverTrigger>
        {open && (
          <PopoverContent align="start" className="w-auto">
            <Calendar mode="single" locale={zhCN} autoFocus defaultMonth={selected} selected={selected}
              onSelect={date => {
                if (date) change(format(date, "yyyy-MM-dd") + (withTime ? "T" + time : ""))
                if (!withTime) setOpen(false)
              }} />
            {withTime && selected && (
              <div className="flex gap-2 border-t pt-2">
                <SelectField label="小时" items={hours} value={hour} onValueChange={next => change(day + "T" + next + ":" + minute)} />
                <SelectField label="分钟" items={minutes} value={minute} onValueChange={next => change(day + "T" + hour + ":" + next)} />
              </div>
            )}
            {(withTime || (clearable && selected)) && (
              <div className="flex justify-end gap-1">
                {clearable && selected && <Button type="button" size="xs" variant="ghost" onClick={() => { change(""); setOpen(false) }}>清除</Button>}
                {withTime && <Button type="button" size="xs" variant="outline" onClick={() => setOpen(false)}>完成</Button>}
              </div>
            )}
          </PopoverContent>
        )}
      </Popover>
    </>
  )
}
