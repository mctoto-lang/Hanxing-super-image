"use client"

import { useSearchParams } from "next/navigation"
import { Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { directoryHref, directoryModules, readDirectoryFilters, searchDirectory, type DirectoryEntry, type DirectoryFilters } from "@/lib/open-platform/docs-directory"

const pageSize = 6

export function HttpMethodLabel({ method }: { method: DirectoryEntry["method"] }) {
  return <span className={cn("inline-flex shrink-0 rounded px-1.5 py-0.5 font-mono text-xs font-semibold",
    method === "POST"
      ? "bg-muted text-foreground"
      : "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200")}>{method}</span>
}

export function ToolDirectory({ entries, version, docsPath }: { entries: DirectoryEntry[]; version: string; docsPath: string }) {
  const params = useSearchParams()
  const filters = readDirectoryFilters(params)
  const matches = searchDirectory(entries, filters)
  const pageCount = Math.max(1, Math.ceil(matches.length / pageSize))
  const page = Math.min(filters.page, pageCount)
  const offset = (page - 1) * pageSize
  const visible = matches.slice(offset, offset + pageSize)

  function update(change: Partial<DirectoryFilters>) {
    window.history.replaceState(null, "", directoryHref(docsPath, { ...filters, ...change }, undefined, window.location.hash === "#reference"))
  }

  return <section className="space-y-4" aria-labelledby="directory-heading">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 id="directory-heading" className="text-2xl font-semibold tracking-tight">工具目录</h2>
      <span className="text-xs text-muted-foreground">接口版本 {version}</span>
    </div>
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2.5 sm:gap-3">
      <label className="relative min-w-0">
        <Search aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-3 my-auto size-4 text-muted-foreground"/>
        <span className="sr-only">搜索工具</span>
        <Input type="search" maxLength={160} className="h-10 w-full pl-9" value={filters.q}
          placeholder="搜索工具名、动作或路径" onChange={event => update({ q: event.target.value, page: 1 })} />
      </label>
      <select aria-label="工具模块" className="h-10 min-w-0 rounded-lg border bg-background px-2 text-sm sm:w-44 sm:px-3"
        value={filters.module} onChange={event => update({ module: directoryModules.find(option => option.id === event.target.value)?.id ?? "all", page: 1 })}>
        {directoryModules.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
    </div>

    {visible.length > 0 ? <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {visible.map(entry => <a key={entry.name} href={directoryHref(docsPath, { ...filters, page }, entry.name)}
          className="group min-w-0 space-y-2 rounded-lg border bg-card p-3.5 transition-colors hover:border-ring hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <HttpMethodLabel method={entry.method} />
            <span className="text-xs text-muted-foreground">{entry.group}</span>
          </div>
          <h3 className="text-sm leading-6 font-semibold underline-offset-4 group-hover:underline">{entry.title}</h3>
          <code className="block font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{entry.name}</code>
        </a>)}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="status" className="text-sm text-muted-foreground tabular-nums">{offset + 1}–{offset + visible.length} / {matches.length} 项</span>
        {pageCount > 1 && <div className="flex gap-2">
          <Button variant="outline" size="lg" onClick={() => update({ page: page - 1 })} disabled={page === 1}>上一页</Button>
          <Button variant="outline" size="lg" onClick={() => update({ page: page + 1 })} disabled={page === pageCount}>下一页</Button>
        </div>}
      </div>
    </> : <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/25 p-4">
      <p role="status" className="text-sm text-muted-foreground">没有找到匹配的工具。</p>
      <Button variant="outline" onClick={() => update({ q: "", module: "all", page: 1 })}>清除筛选</Button>
    </div>}
  </section>
}
