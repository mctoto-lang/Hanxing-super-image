"use client"

import { useEffect, useState } from "react"
import { format, isSameYear } from "date-fns"
import { CalendarIcon } from "lucide-react"
import { zhCN } from "react-day-picker/locale"
import { type DateRange } from "react-day-picker"

import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { cn } from "@/lib/utils"

/**
 * 日期范围选择按钮（Popover + Calendar range 官方配方，中文日历）。
 * 全站复用（商品生成历史 / 选品工具筛选栏）；value/onChange 受控。
 */
export function DateRangePicker({
  value,
  onChange,
  size = "default",
  className,
  placeholder = "日期范围",
  resetOnSelect = false,
  allowOpenEnded = false,
  clearable = false,
  required = false,
}: {
  value: DateRange | undefined
  onChange: (range: DateRange | undefined) => void
  /** 触发按钮尺寸（工具栏场景用 sm） */
  size?: "default" | "sm"
  /** 触发按钮追加类（如 h-8 与同行按钮对齐） */
  className?: string
  placeholder?: string
  /** 透传 react-day-picker resetOnSelect：true=已有完整范围时点击任意天重开选区
   *  （两步模型，先点起始日再点结束日）；默认 false=在现有范围上延长/截短。
   *  有截断上限的场景（如退货 SKU 明细 31 天满窗）不开会锁死窗口挪不动 */
  resetOnSelect?: boolean
  /** 筛选允许单边日期时，在日历内提供分别清除两个端点的操作。 */
  allowOpenEnded?: boolean
  /** 允许移除整个日期筛选。 */
  clearable?: boolean
  /** 必填范围重复选中同一天时保留日期。 */
  required?: boolean
}) {
  // 受控 + 关闭时整体卸载内容：避免退场动画结束后 Portal 残留悬浮日历
  const [open, setOpen] = useState(false)
  // 渲染期不直接 new Date()（SSR 与客户端时钟差异可能引发 hydration 不一致）；
  // 首帧统一不带年份，挂载后按当前年份校正一次
  const [now, setNow] = useState<Date | null>(null)
  useEffect(() => {
    setNow(new Date())
  }, [])
  const dayLabel = (d: Date) =>
    format(d, !now || isSameYear(d, now) ? "MM/dd" : "yyyy/MM/dd")
  const hasValue = Boolean(value?.from || value?.to)
  const label = value?.from
    ? value.to
      ? `${dayLabel(value.from)} - ${dayLabel(value.to)}`
      : `${dayLabel(value.from)} 起`
    : value?.to ? `截至 ${dayLabel(value.to)}` : placeholder

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size={size}
            className={cn("gap-1.5 font-normal", hasValue && "text-primary", className)}
          />
        }
      >
        <CalendarIcon className="size-4" />
        {label}
      </PopoverTrigger>
      {open && (
        <PopoverContent align="end" className="w-auto">
          <Calendar
            mode="range"
            required={required}
            selected={value}
            onSelect={(range: DateRange | undefined, day: Date) => {
              if (allowOpenEnded && value?.to && !value.from) {
                // DayPicker starts a new range when only the end date is set.
                const end = value.to
                onChange(day <= end ? { from: day, to: end } : { from: end, to: day })
              } else {
                onChange(range)
              }
            }}
            defaultMonth={value?.from ?? value?.to}
            numberOfMonths={1}
            locale={zhCN}
            autoFocus
            resetOnSelect={resetOnSelect}
          />
          {!required && (allowOpenEnded || clearable) && (
            <div className="grid grid-cols-2 gap-1 border-t pt-2">
              {allowOpenEnded && (
                <>
                  <Button type="button" variant="ghost" size="xs" disabled={!value?.from}
                    onClick={() => onChange(value?.to ? { from: undefined, to: value.to } : undefined)}>
                    清除开始日期
                  </Button>
                  <Button type="button" variant="ghost" size="xs" disabled={!value?.to}
                    onClick={() => onChange(value?.from ? { from: value.from } : undefined)}>
                    清除结束日期
                  </Button>
                </>
              )}
              {clearable && (
                <Button type="button" variant="ghost" size="xs" disabled={!hasValue} className="col-span-2 justify-self-end"
                  onClick={() => {
                    onChange(undefined)
                    setOpen(false)
                  }}>
                  清除日期
                </Button>
              )}
            </div>
          )}
        </PopoverContent>
      )}
    </Popover>
  )
}
