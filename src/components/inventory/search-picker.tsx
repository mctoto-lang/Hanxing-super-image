"use client"

import * as React from "react"
import { ChevronsUpDown } from "lucide-react"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

interface PickerOption {
  id: string
  label: string
  description?: string
  detail?: string
  imageUrl?: string | null
  fallbackIcon?: React.ReactNode
}

function Thumbnail({ option, compact = false }: { option: PickerOption; compact?: boolean }) {
  const size = compact ? "size-6" : "size-8"
  if (option.imageUrl) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={option.imageUrl} alt="" className={cn(size, "shrink-0 rounded object-cover")} />
  }
  if (compact && !option.fallbackIcon) return null
  return (
    <span aria-hidden="true" className={cn(size, "flex shrink-0 items-center justify-center rounded bg-muted text-[10px] text-muted-foreground")}>
      {option.fallbackIcon ?? "无图"}
    </span>
  )
}

export function SearchPicker<T extends PickerOption>({
  selected, options, onSelect, placeholder, searchPlaceholder, emptyText,
  id, className, disabled, autoFocus,
}: {
  selected: T | null
  options: readonly T[] | ((query: string) => Promise<T[]>)
  onSelect: (option: T) => void
  placeholder: string
  searchPlaceholder: string
  emptyText: string
  id?: string
  className?: string
  disabled?: boolean
  autoFocus?: boolean
}) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const [result, setResult] = React.useState<{ query: string; rows: T[] } | null>(null)
  const popupId = React.useId()
  const remoteSearch = typeof options === "function"

  React.useEffect(() => {
    if (!open || typeof options !== "function") return
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const rows = await options(query)
        if (active) setResult({ query, rows })
      } catch {
        if (active) setResult({ query, rows: [] })
      }
    }, 200)
    return () => { active = false; window.clearTimeout(timer) }
  }, [open, options, query])

  const currentResult = result?.query === query ? result : null
  const rows = remoteSearch ? currentResult?.rows ?? [] : options
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        id={id}
        disabled={disabled}
        render={
          <button
            type="button"
            role="combobox"
            aria-expanded={open}
            aria-controls={popupId}
            autoFocus={autoFocus}
            className={cn(
              "flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30 dark:hover:bg-input/50",
              !selected && "text-muted-foreground",
              className,
            )}
          />
        }
      >
        {selected ? (
          <span className="flex min-w-0 items-center gap-2">
            <Thumbnail option={selected} compact />
            <span className="truncate">
              {selected.label}{selected.description && ` · ${selected.description}`}
            </span>
          </span>
        ) : <span className="truncate">{placeholder}</span>}
        <ChevronsUpDown className="size-3.5 shrink-0 opacity-50" />
      </PopoverTrigger>
      <PopoverContent id={popupId} align="start" className="w-[360px] max-w-[calc(100vw-2rem)] p-0">
        <Command label={searchPlaceholder} shouldFilter={!remoteSearch} className="max-h-(--available-height)">
          <CommandInput
            value={remoteSearch ? query : undefined}
            onValueChange={remoteSearch ? setQuery : undefined}
            placeholder={searchPlaceholder}
          />
          <CommandList>
            <CommandEmpty>{remoteSearch && !currentResult ? "正在搜索…" : emptyText}</CommandEmpty>
            <CommandGroup>
              {rows.map(option => (
                <CommandItem
                  key={option.id}
                  value={option.id}
                  keywords={[option.label, option.description ?? ""]}
                  onSelect={() => { onSelect(option); setOpen(false) }}
                >
                  <Thumbnail option={option} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-normal">{option.label}</span>
                    {option.description && <span className="block truncate text-xs text-muted-foreground">{option.description}</span>}
                  </span>
                  {option.detail && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{option.detail}</span>}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
