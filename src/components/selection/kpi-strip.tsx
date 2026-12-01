import type * as React from "react"

/** 指标概览的一行自适应卡片。 */
export interface KpiItem {
  key: string
  label: string
  value: React.ReactNode
}

export function KpiStrip({ items, className }: { items: KpiItem[]; className?: string }) {
  if (items.length === 0) return null
  return (
    <div
      className={className ?? "grid gap-3"}
      style={{ gridTemplateColumns: `repeat(auto-fit, minmax(132px, 1fr))` }}
    >
      {items.map((k) => (
        <div key={k.key} className="rounded-xl border bg-card px-3.5 py-2.5">
          <p className="truncate text-xs text-muted-foreground">{k.label}</p>
          <p className="mt-0.5 truncate text-lg leading-tight font-semibold tabular-nums">
            {k.value}
          </p>
        </div>
      ))}
    </div>
  )
}
