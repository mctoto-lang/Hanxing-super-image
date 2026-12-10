"use client"

import { TruncateTooltip } from "@/components/ui/truncate-tooltip"
import { TooltipHint } from "@/components/ui/tooltip"
import { useRef, useState, useSyncExternalStore } from "react"
import { ChevronDown, Check, Cpu, Pin, PinOff, Search } from "lucide-react"
import { toast } from "sonner"
import { ModelBadge } from "@/components/model-badge"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn, toImageSrc } from "@/lib/utils"

export type ModelPickerOption = {
  id: string
  name: string
  displayName: string
  description?: string | null
  badgeText?: string | null
  badgeColor?: string | null
  iconUrl?: string | null
}

const pinsChanged = "model-picker-pins-changed"
const emptyPins = "[]"

function subscribeToPins(callback: () => void) {
  window.addEventListener("storage", callback)
  window.addEventListener(pinsChanged, callback)
  return () => {
    window.removeEventListener("storage", callback)
    window.removeEventListener(pinsChanged, callback)
  }
}

function readPins(key?: string) {
  try {
    return key ? localStorage.getItem(key) ?? emptyPins : emptyPins
  } catch {
    return emptyPins
  }
}

function parsePins(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []
  } catch {
    return []
  }
}

export function ModelPickerPopover({
  models,
  value,
  onChange,
  pinScope,
  label = "选择模型",
  disabled = false,
}: {
  models: ModelPickerOption[]
  value: string
  onChange: (id: string) => void
  pinScope?: string
  label?: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const searchInput = useRef<HTMLInputElement>(null)
  const key = pinScope ? "model-picker:pins:" + pinScope : undefined
  const rawPins = useSyncExternalStore(subscribeToPins, () => readPins(key), () => emptyPins)
  const pinned = new Set(parsePins(rawPins))
  const selected = models.find((model) => model.id === value)
  const term = search.trim().toLowerCase()
  const matches = models.filter((model) => [model.displayName, model.name, model.description, model.badgeText]
    .some((text) => text?.toLowerCase().includes(term)))
  const fixed = matches.filter((model) => pinned.has(model.id))
  const groups = [
    { label: "已固定", models: fixed },
    { label: fixed.length ? "其他模型" : "可用模型", models: matches.filter((model) => !pinned.has(model.id)) },
  ]

  function changeOpen(next: boolean) {
    setOpen(next)
    if (!next) setSearch("")
  }

  function togglePin(id: string) {
    if (!key) return
    try {
      const previous = parsePins(readPins(key))
      const next = previous.includes(id) ? previous.filter((pin) => pin !== id) : [...previous, id]
      localStorage.setItem(key, JSON.stringify(next))
      window.dispatchEvent(new Event(pinsChanged))
    } catch {
      toast.error("无法保存固定模型")
    }
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        type="button"
        disabled={disabled}
        aria-label={selected ? label + "，当前 " + (selected.displayName || selected.name) : label}
        className="flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
      >
        {selected ? (
          <>
            {selected.iconUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={toImageSrc(selected.iconUrl)} alt="" className="size-4 shrink-0 rounded object-contain" />
            ) : (
              <Cpu className="size-3.5 shrink-0" />
            )}
            <span className="max-w-32 truncate">{selected.displayName || selected.name}</span>
            {selected.badgeText?.trim() && <ModelBadge text={selected.badgeText.trim()} color={selected.badgeColor} />}
          </>
        ) : (
          <span>{label}</span>
        )}
        <ChevronDown className="size-3.5 shrink-0" />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" initialFocus={searchInput} aria-label={label}
        className="max-h-[min(30rem,70dvh)] w-[25rem] max-w-[calc(100vw_-_1.5rem)] gap-0 rounded-2xl p-1.5">
        <div className="mx-2 flex shrink-0 items-center gap-2 border-b px-1 py-2 text-muted-foreground">
          <Search aria-hidden className="size-4 shrink-0" />
          <input ref={searchInput} type="search" placeholder="搜索模型" aria-label="搜索模型" value={search}
            onChange={(event) => setSearch(event.target.value)} className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground" />
        </div>
        {matches.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground" role="status">
            {models.length ? "未找到匹配的模型" : "暂无可用模型"}
          </p>
        ) : (
          <div className="min-h-0 overflow-y-auto overscroll-contain pb-1">
            {groups.filter((group) => group.models.length).map((group) => (
              <div key={group.label} role="group" aria-label={group.label} className="space-y-0.5">
                <div className="px-3 pb-1 pt-3 text-xs text-muted-foreground">{group.label}</div>
                {group.models.map((model) => {
                  const active = model.id === value
                  const isPinned = pinned.has(model.id)
                  const name = model.displayName || model.name
                  const pinLabel = (isPinned ? "取消固定 " : "固定 ") + name
                  const badge = model.badgeText?.trim()
                  const description = model.description?.trim()
                  return (
                    <div key={model.id} className={cn(
                      "group relative flex items-center rounded-xl transition-colors",
                      active ? "bg-accent" : "hover:bg-accent/60 focus-within:bg-accent/60",
                    )}>
                      <button type="button" aria-pressed={active} disabled={disabled} onClick={() => {
                        onChange(model.id)
                        changeOpen(false)
                      }} className={cn(
                        "flex min-h-14 w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                        key ? "pr-20" : "pr-10",
                      )}>
                        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                          {model.iconUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={toImageSrc(model.iconUrl)} alt="" className="size-9 rounded-lg object-contain" />
                          ) : <Cpu aria-hidden className="size-4" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <TruncateTooltip as="span" focusable={false} text={name} className="truncate text-sm font-medium" />
                            {badge && <ModelBadge text={badge} color={model.badgeColor} />}
                          </span>
                          {description && <TruncateTooltip as="span" focusable={false} text={description} className="block truncate text-xs text-muted-foreground" />}
                        </span>
                      </button>
                      <span className="pointer-events-none absolute right-2.5 flex items-center gap-1.5">
                        {key && <TooltipHint text={pinLabel} disabledTarget={!!disabled} wrapperClassName="pointer-events-auto">
                          <button type="button" aria-label={pinLabel} aria-pressed={isPinned}
                            disabled={disabled} onClick={() => togglePin(model.id)}
                            className={cn(
                              "pointer-events-auto grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-background/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                              isPinned ? "text-primary" : "[@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                            )}>
                            {isPinned ? <PinOff aria-hidden className="size-4" /> : <Pin aria-hidden className="size-4" />}
                          </button>
                        </TooltipHint>}
                        <span className="grid size-5 place-items-center">
                          {active && <Check aria-hidden className="size-4" />}
                        </span>
                      </span>
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
