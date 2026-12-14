import { ChevronDown, CircleAlert } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { receiptRequestScope } from "@/lib/open-platform/mcp-business"
import { grantCellKey, type DraftGrant } from "./grant-draft"

export function GrantChangeBar({ entries, pending, issue, notice, onSave, onDiscard }: {
  entries: DraftGrant[]
  pending: boolean
  issue: string
  notice: string
  onSave: () => void
  onDiscard: () => void
}) {
  const added = entries.filter(entry => entry.change.granted).length
  return <footer aria-label="授权变更" className="rounded-xl border bg-card p-3 text-card-foreground sm:p-4">
    <div className="flex flex-wrap items-start gap-x-5 gap-y-3">
      {entries.length ? <details className="group min-w-0 flex-[1_1_18rem]">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-md px-1 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-medium">待保存变更</span>
            <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-semibold text-foreground tabular-nums">{entries.length} 项</span>
            <span className="text-xs text-muted-foreground">新增 {added} 项 · 移除 {entries.length - added} 项</span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <span className="group-open:hidden">展开清单</span><span className="hidden group-open:inline">收起清单</span>
            <ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" />
          </span>
        </summary>
        <ul aria-label="全部待保存的授权变更" className="mt-1 max-h-72 divide-y overflow-y-auto border-t">
          {entries.map(({ change, connectionName, scopeLabel, actionLabel }) => <li key={grantCellKey(change.connectionId, change)}
            className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 px-1 py-2.5 text-sm sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)]">
            <span className={cn("row-span-2 self-start rounded px-2 py-0.5 text-xs font-medium sm:row-span-1 sm:self-center", change.granted
              ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
              : "bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-200")}>{change.granted ? "＋ 新增" : "− 移除"}</span>
            <span className="min-w-0 break-words"><strong className="block font-medium">{connectionName}</strong><span className="text-xs text-muted-foreground">{scopeLabel}</span></span>
            <span className="break-words">{actionLabel}</span>
          </li>)}
        </ul>
      </details> : <p role="status" className="flex min-h-10 flex-1 items-center text-sm text-muted-foreground">{notice || "暂无待保存变更"}</p>}
      <div className="ml-auto flex min-h-11 flex-wrap items-center gap-2">
        {entries.length > 0 && <Button variant="ghost" disabled={pending} onClick={onDiscard}>放弃变更</Button>}
        <Button disabled={pending || !entries.length} onClick={onSave} className="min-h-10 sm:min-h-8">
          {pending ? "正在保存…" : "保存授权"}
        </Button>
      </div>
    </div>
    {entries.some(({ change }) => change.kind === "stock" && change.scope === receiptRequestScope && !change.granted) &&
      <p role="status" className="mt-2 text-xs text-amber-800 dark:text-amber-300">
        收回申请生产收货权限后，该连接的待确认申请将失效。再次授权不会恢复旧申请。
      </p>}
    {issue && <p role="alert" className="mt-3 flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive"><CircleAlert className="mt-0.5 size-4 shrink-0" />{issue}</p>}
  </footer>
}
