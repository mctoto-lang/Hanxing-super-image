import type { ComponentProps, ReactNode } from "react"

import { cn } from "@/lib/utils"
import { FlowHero } from "./flow-hero"

export function MarketingPageLayout({ icon, label, title, className, heroTone, children }: {
  icon: ReactNode
  label: string
  title: ReactNode
  className?: string
  heroTone?: ComponentProps<typeof FlowHero>["tone"]
  children: ReactNode
}) {
  return (
    <section className={cn("relative flex w-full flex-col overflow-hidden bg-neutral-950 font-sans text-white", className)}>
      <FlowHero tone={heroTone}>
        <header className="relative container mx-auto px-4 py-12 text-left">
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-sm font-medium text-white/80">
              {icon}
              <p>{label}</p>
            </div>
            <h1 className="text-4xl leading-snug font-semibold text-white">{title}</h1>
          </div>
        </header>
      </FlowHero>
      <div className="container mx-auto flex-1 justify-center border-x border-neutral-800 px-4">
        {children}
      </div>
    </section>
  )
}
