"use client"

import { useEffect, useRef, useState } from "react"
import { Copy } from "lucide-react"
import { toast } from "sonner"
import { copyText } from "@/lib/utils"

export function ResultPrompt({ prompt }: { prompt: string }) {
  const root = useRef<HTMLDivElement>(null)
  const label = useRef<HTMLParagraphElement>(null)
  const [truncated, setTruncated] = useState(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const el = label.current
    if (!el) return
    const measure = () => setTruncated(el.scrollHeight > el.clientHeight + 1)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [prompt])

  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener("pointerdown", dismiss)
    return () => document.removeEventListener("pointerdown", dismiss)
  }, [open])

  return <div ref={root} className="relative min-w-0" onMouseLeave={() => setOpen(false)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    onKeyDown={event => {
      if (event.key === "Escape" && open) {
        label.current?.focus({ preventScroll: true })
        setOpen(false)
      }
    }}>
    <p ref={label} tabIndex={truncated ? 0 : undefined}
      onMouseEnter={() => setOpen(truncated)} onFocus={() => setOpen(truncated)} onClick={() => setOpen(truncated)}
      className="line-clamp-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">{prompt}</p>
    {open && truncated && <div className="absolute -left-3 -top-2.5 -right-3 z-30 rounded-lg bg-neutral-800/95 px-3 py-2.5 text-white shadow-lg duration-150 animate-in fade-in">
      <div tabIndex={0} aria-label="完整提示词" className="max-h-[min(18rem,45dvh)] overflow-y-auto overscroll-contain [scrollbar-width:none]">
        <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{prompt}</p>
      </div>
      <button type="button" onClick={async () => {
        if (await copyText(prompt)) { setOpen(false); toast.success("已复制到剪贴板") }
        else toast.error("复制失败，请手动选择复制")
      }} className="mt-2 inline-flex items-center gap-1 rounded-md bg-white/10 px-2 py-1 text-xs font-medium transition-colors hover:bg-white/20">
        <Copy className="size-3.5" />复制提示词
      </button>
    </div>}
  </div>
}
