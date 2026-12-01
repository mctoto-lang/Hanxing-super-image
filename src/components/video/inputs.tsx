"use client"

import { useEffect, useState } from "react"
import Image from "next/image"
import { Button } from "@/components/ui/button"
import { toast } from "sonner"
import { ImagePlus } from "lucide-react"
import { findVideoSourcesAction, selectVideoSourceAction } from "@/server/actions/video-sources"
import { fieldClass, sourcesLabel, type Source } from "./common"

export function SourcePicker({
  sources,
  select,
  onBusy,
}: {
  sources: Source[]
  onBusy: (busy:boolean)=>void
  select: (name: string, url: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [source, setSource] = useState<Source>(sources[0] ?? "asset")
  const [search, setSearch] = useState("")
  const [items, setItems] = useState<Awaited<ReturnType<typeof findVideoSourcesAction>>>([])
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    let active = true
    const timer = setTimeout(() => {
      void findVideoSourcesAction(source, search)
        .then((rows) => {
          if (active) setItems(rows)
        })
        .catch(() => {
          if (active) toast.error("读取素材失败")
        })
    }, 200)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [source, search, open])
  if (!sources.length) return null
  return (
    <div className="space-y-2">
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(!open)}>
        <ImagePlus className="size-4" />
        {open ? "收起素材" : "从已有素材选择"}
      </Button>
      {open && (
        <div className="space-y-2 rounded-lg border p-3">
          <div className="grid grid-cols-[8rem_1fr] gap-2">
            <select
              className={fieldClass}
              aria-label="素材来源"
              value={source}
              onChange={(e) => {
                setItems([])
                setSource(e.target.value as Source)
              }}
            >
              {sources.map((s) => (
                <option key={s} value={s}>
                  {sourcesLabel[s]}
                </option>
              ))}
            </select>
            <input
              className={fieldClass}
              aria-label="搜索素材"
              placeholder="搜索名称或货号"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="grid max-h-52 gap-1 overflow-auto sm:grid-cols-2">
            {items.map((r) => (
              <button
                type="button"
                key={r.id + ":" + r.index}
                disabled={busy}
                className="flex items-center gap-2 rounded-md p-1.5 text-left hover:bg-muted"
                onClick={async () => {
                  setBusy(true)
                  onBusy(true)
                  try {
                    const v = await selectVideoSourceAction(source, r.id, r.index)
                    select(source === "asset" ? "" : v.name, v.url)
                    setOpen(false)
                  } catch {
                    toast.error("导入素材失败，请重新选择或上传")
                  } finally {
                    setBusy(false)
                    onBusy(false)
                  }
                }}
              >
                {r.image && (
                  <Image unoptimized width={40} height={40} src={r.image} alt="" className="size-10 rounded object-cover" />
                )}
                <span className="min-w-0">
                  <span className="block truncate text-xs">{r.name}</span>
                  <span className="text-xs text-muted-foreground">{r.detail}</span>
                </span>
              </button>
            ))}
            {!items.length && <span className="p-2 text-sm text-muted-foreground">没有匹配素材</span>}
          </div>
        </div>
      )}
    </div>
  )
}
