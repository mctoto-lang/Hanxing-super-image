"use client"

import { useState } from "react"
import Form from "next/form"
import Link from "next/link"
import { format, isValid, parseISO } from "date-fns"
import { ChevronDown } from "lucide-react"
import { DateRangePicker } from "@/components/shared/date-range-picker"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SuggestionInput } from "@/components/ui/suggestion-input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { validateCallFilters, type CallFilterField, type CallFilterValues } from "@/lib/open-platform/call-filters"
import { cn } from "@/lib/utils"

type Option = { value: string; label: string }
type NamedOption = { id: string; name: string }
const advancedFields = ["storeId", "action", "requestId", "operationId"] as const
const results: Option[] = [
  { value: "", label: "全部结果" }, { value: "ok", label: "成功（含已登记）" },
  { value: "denied", label: "拒绝" }, { value: "failed", label: "失败" },
]

function pickerDate(raw?: string) {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined
  const date = parseISO(raw)
  return isValid(date) ? date : undefined
}

function CallFilterSelect({ name, label, value, items, error, onChange }: {
  name: CallFilterField; label: string; value?: string; items: Option[]; error?: string; onChange: (value: string) => void
}) {
  const options = value && !items.some(item => item.value === value) ? [...items, { value, label: "未知选项 · " + value }] : items
  return <Select name={name} items={options} value={value ?? ""} onValueChange={next => onChange(next ?? "")}>
    <SelectTrigger id={"filter-" + name} aria-label={label} aria-invalid={Boolean(error)}
      aria-describedby={error ? "error-" + name : undefined} className="w-full min-w-0">
      <SelectValue className="min-w-0 truncate" />
    </SelectTrigger>
    <SelectContent>{options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
  </Select>
}

export function CallFilters({ basePath, origin, values, errors: appliedErrors, connections, stores, actions }: {
  basePath: string; origin: Record<string, string>; values: CallFilterValues; errors: CallFilterValues; connections: NamedOption[]; stores: NamedOption[]; actions: string[]
}) {
  const [draft, setDraft] = useState(values)
  const [expanded, setExpanded] = useState(() => advancedFields.some(field => Boolean(values[field])))
  const advancedCount = advancedFields.filter(field => draft[field]).length
  const hasApplied = Object.values(values).some(Boolean)
  const errors = Object.keys(appliedErrors).length ? validateCallFilters(draft) : {}
  const from = pickerDate(draft.from)
  const to = pickerDate(draft.to)
  function edit(field: CallFilterField, value: string) {
    setDraft(current => ({ ...current, [field]: value }))
  }
  function fieldError(field: CallFilterField) {
    const message = errors[field]
    if (!message) return null
    return <p id={"error-" + field} role="alert" className="mt-1 text-xs text-destructive">
      {message} <button type="button" className="rounded underline underline-offset-2" onClick={() => edit(field, "")}>清除此项</button>
    </p>
  }
  function selectField(name: CallFilterField, label: string, items: Option[]) {
    return <div className="min-w-0 space-y-1.5">
      <label htmlFor={"filter-" + name} className="text-xs font-medium text-muted-foreground">{label}</label>
      <CallFilterSelect name={name} label={label + "筛选"} value={draft[name]} items={items} error={errors[name]} onChange={value => edit(name, value)} />
      {fieldError(name)}
    </div>
  }
  const optionList = (all: string, options: NamedOption[]) => [{ value: "", label: all }, ...options.map(({ id, name }) => ({ value: id, label: name }))]
  return <Form action={basePath} scroll={false} aria-label="调用记录筛选" className="min-w-0 space-y-4 rounded-xl border bg-card p-3 sm:p-4">
    <input type="hidden" name="tab" value="calls" />
    {Object.entries(origin).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
    <div className="grid min-w-0 items-start gap-x-3 gap-y-3 sm:grid-cols-2 xl:grid-cols-[minmax(8rem,1fr)_minmax(8rem,1fr)_minmax(10rem,1.2fr)_auto]">
      {selectField("connectionId", "连接", optionList("全部连接", connections))}
      {selectField("result", "结果", results)}
      <fieldset className="min-w-0 space-y-1.5" aria-describedby={([ "from", "to" ] as const).filter(field => errors[field]).map(field => "error-" + field).join(" ") || undefined}>
        <legend className="mb-1.5 text-xs font-medium text-muted-foreground">调用日期（北京）</legend>
        <DateRangePicker value={from || to ? { from, to } : undefined}
          onChange={next => setDraft(current => ({ ...current, from: next?.from ? format(next.from, "yyyy-MM-dd") : "", to: next?.to ? format(next.to, "yyyy-MM-dd") : "" }))}
          placeholder="全部日期" className="w-full justify-start" clearable resetOnSelect allowOpenEnded />
        <input type="hidden" name="from" value={draft.from ?? ""} /><input type="hidden" name="to" value={draft.to ?? ""} />
        {fieldError("from")}{fieldError("to")}
      </fieldset>
      <div className="flex min-w-0 flex-wrap items-center gap-1 self-start sm:pt-6">
        <Button type="submit">筛选</Button>
        <Button type="button" variant="ghost" aria-expanded={expanded} aria-controls="advanced-call-filters" onClick={() => setExpanded(!expanded)}>
          更多筛选{advancedCount > 0 && <span className="text-xs tabular-nums">{advancedCount}</span>}
          <ChevronDown className={cn("size-3.5", expanded && "rotate-180")} />
        </Button>
        {hasApplied ? <Link href={basePath + "?" + new URLSearchParams({ tab: "calls", ...origin, ...(values.connectionId && !appliedErrors.connectionId ? { connectionId: values.connectionId } : {}) })} scroll={false} className={buttonVariants({ variant: "ghost", size: "sm", className: "text-muted-foreground" })}>清除筛选</Link>
          : <Button type="button" variant="ghost" size="sm" disabled={!Object.values(draft).some(Boolean)} onClick={() => setDraft({})}>清除筛选</Button>}
      </div>
    </div>
    <div id="advanced-call-filters" className={cn("grid min-w-0 gap-3 border-t pt-3 sm:grid-cols-2 xl:grid-cols-4", !expanded && "hidden")}>
      {selectField("storeId", "店铺", optionList("全部店铺", stores))}
      <div className="min-w-0 space-y-1.5">
        <label htmlFor="filter-action" className="text-xs font-medium text-muted-foreground">动作</label>
        <SuggestionInput id="filter-action" name="action" items={actions} value={draft.action ?? ""} onValueChange={value => edit("action", value)}
          placeholder="输入或选择动作" maxLength={80} aria-invalid={Boolean(errors.action)} aria-describedby={errors.action ? "error-action" : undefined} />
        {fieldError("action")}
      </div>
      {([["requestId", "请求编号"], ["operationId", "业务操作号"]] as const).map(([name, label]) =>
        <div key={name} className="min-w-0 space-y-1.5">
          <label htmlFor={"filter-" + name} className="text-xs font-medium text-muted-foreground">{label}</label>
          <Input id={"filter-" + name} name={name} placeholder="输入 UUID"
            aria-invalid={Boolean(errors[name])} aria-describedby={errors[name] ? "error-" + name : undefined}
            value={draft[name] ?? ""} onChange={event => edit(name, event.target.value)} />
          {fieldError(name)}
        </div>)}
    </div>
  </Form>
}
