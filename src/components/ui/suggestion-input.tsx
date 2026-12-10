"use client"

import type { ComponentProps } from "react"
import { Autocomplete } from "@base-ui/react/autocomplete"
import { Input } from "@/components/ui/input"

type SuggestionInputProps = Omit<ComponentProps<typeof Input>, "value" | "defaultValue" | "onChange" | "list"> & {
  items: readonly string[]
  value: string
  onValueChange: (value: string) => void
}

export function SuggestionInput({ items, value, onValueChange, name, disabled, ...inputProps }: SuggestionInputProps) {
  return (
    <Autocomplete.Root items={items} value={value} onValueChange={onValueChange} name={name} disabled={disabled} openOnInputClick>
      <Autocomplete.Input render={<Input />} {...inputProps} />
      <Autocomplete.Portal>
        <Autocomplete.Positioner sideOffset={4} className="isolate z-50">
          <Autocomplete.Popup className="w-(--anchor-width) overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10">
            <Autocomplete.Empty>
              <p className="px-2.5 py-2 text-xs text-muted-foreground">无匹配建议，可使用输入的值</p>
            </Autocomplete.Empty>
            <Autocomplete.List className="max-h-[min(16rem,var(--available-height))] overflow-y-auto p-1 empty:hidden">
              {(item: string) => (
                <Autocomplete.Item key={item} value={item} className="cursor-default rounded-md px-2 py-1.5 text-sm break-all data-highlighted:bg-accent data-highlighted:text-accent-foreground">
                  {item}
                </Autocomplete.Item>
              )}
            </Autocomplete.List>
          </Autocomplete.Popup>
        </Autocomplete.Positioner>
      </Autocomplete.Portal>
    </Autocomplete.Root>
  )
}
