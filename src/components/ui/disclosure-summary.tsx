import type { ComponentProps } from "react"
import { ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"

export function DisclosureSummary({ children, className, ...props }: ComponentProps<"summary">) {
  return (
    <summary {...props} className={cn(
      "flex cursor-pointer list-none items-center gap-1.5 rounded-sm focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden",
      className,
    )}>
      <ChevronRight aria-hidden className="size-3.5 shrink-0 transition-transform motion-reduce:transition-none [details[open]>summary>&]:rotate-90" />
      <span>{children}</span>
    </summary>
  )
}
