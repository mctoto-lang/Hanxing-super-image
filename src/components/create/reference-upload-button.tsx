"use client"

import { AtSign } from "lucide-react"
import { MorphingInfinity } from "@/components/ui/morphing-infinity"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export function ReferenceUploadButton({ label, tooltip = label, disabled, uploading, onClick }: {
  label: string
  tooltip?: string
  disabled?: boolean
  uploading?: boolean
  onClick: () => void
}) {
  return <TooltipProvider>
    <Tooltip>
      <TooltipTrigger render={
        <button type="button" aria-label={label} aria-disabled={disabled} onClick={disabled ? undefined : onClick}
          className={cn(
            "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
            disabled && "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted-foreground",
          )} />
      }>
        {uploading ? <MorphingInfinity className="size-4" /> : <AtSign aria-hidden className="size-4" />}
      </TooltipTrigger>
      <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
  </TooltipProvider>
}
