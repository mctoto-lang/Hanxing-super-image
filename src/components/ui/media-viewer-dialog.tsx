"use client"

import * as React from "react"
import { ChevronLeft, ChevronRight, X } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

/** 循环序号（-1 → 末张，n → 首张） */
function wrapIndex(i: number, n: number): number {
  return ((i % n) + n) % n
}

export function MediaViewerDialog({
  open, onOpenChange, count, index, onIndexChange, title, description, kind, children, initialFocus, finalFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  count: number
  index: number
  onIndexChange?: (index: number) => void
  title: string
  description: string
  kind: "image" | "video"
  children: React.ReactNode
  initialFocus?: React.RefObject<HTMLElement | null>
  finalFocus?: HTMLElement | null
}) {
  React.useEffect(() => {
    if (!open || count < 2 || !onIndexChange) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
        (event.target instanceof HTMLElement && event.target.closest("video, input, textarea"))) return
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
      event.preventDefault()
      onIndexChange?.(wrapIndex(index + (event.key === "ArrowLeft" ? -1 : 1), count))
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [open, count, index, onIndexChange])
  const previous = kind === "image" ? "上一张" : "上一个视频"
  const next = kind === "image" ? "下一张" : "下一个视频"
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} showOverlay={false} initialFocus={initialFocus}
        finalFocus={finalFocus ? () => finalFocus : undefined}
        className={cn("inset-0 flex h-full max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col rounded-none p-0 ring-0 duration-200 sm:max-w-none",
          kind === "video" ? "bg-neutral-950/95" : "bg-neutral-500/40")}>
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{description}</DialogDescription>
        <TooltipProvider>
          {children}
        {/* 左上角计数（多图时） */}
        {count > 1 && (
          <div className="absolute left-4 top-4 z-10 rounded-full bg-black/50 px-2.5 py-1 text-xs tabular-nums text-white/90 backdrop-blur">
            {index + 1} / {count}
          </div>
        )}

        {/* 关闭：右上角 X（Esc / 点击空白区域 / Tooltip 提示） */}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="absolute right-4 top-4 z-10 flex size-9 items-center justify-center rounded-full bg-black/50 text-white backdrop-blur transition-colors hover:bg-black/70"
              />
            }
          >
            <X className="size-5" />
            <span className="sr-only">关闭</span>
          </TooltipTrigger>
          <TooltipContent side="left">关闭</TooltipContent>
        </Tooltip>

        {/* 左右箭头：循环切换（仅多图时显示） */}
        {count > 1 && (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={previous}
                    onClick={() =>
                      onIndexChange?.(wrapIndex(index - 1, count))
                    }
                    className="absolute left-4 top-1/2 z-10 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white backdrop-blur transition-colors hover:bg-black/70"
                  />
                }
              >
                <ChevronLeft className="size-5" />
              </TooltipTrigger>
              <TooltipContent side="right">{previous}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={next}
                    onClick={() =>
                      onIndexChange?.(wrapIndex(index + 1, count))
                    }
                    className="absolute right-4 top-1/2 z-10 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white backdrop-blur transition-colors hover:bg-black/70"
                  />
                }
              >
                <ChevronRight className="size-5" />
              </TooltipTrigger>
              <TooltipContent side="left">{next}</TooltipContent>
            </Tooltip>
          </>
        )}
        </TooltipProvider>
      </DialogContent>
    </Dialog>
  )
}
