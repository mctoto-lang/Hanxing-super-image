"use client"

import { Checkbox } from "@/components/ui/checkbox"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useState, useTransition } from "react"
import { Columns3 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { inventoryScopeOptions, platformPaths } from "@/lib/open-platform/catalog"
import { temuActions, temuActionNames, type TemuAction } from "@/lib/open-platform/temu-catalog"
import { updateOpenGrantMatrix, type listOpenConnections, type listOpenTemuAppOptions } from "@/server/actions/open-platform"
import { CreateOpenConnection } from "./connections"
import { GrantChangeBar } from "./grant-change-bar"
import { grantCellKey, stageGrant, type DraftGrant, type GrantTarget } from "./grant-draft"
import { useGrantNavigation } from "./workspace-navigation"

type Connection = Awaited<ReturnType<typeof listOpenConnections>>[number]
type AppOptions = Awaited<ReturnType<typeof listOpenTemuAppOptions>>
type MatrixTarget = Exclude<GrantTarget, { kind: "temu" }>
type MatrixAction = { id: string; label: string; canAdd: boolean; target: MatrixTarget }
type MatrixGroup = { label: string; actions: MatrixAction[] }
type MatrixScope = { id: string; label: string; description?: string; groups: MatrixGroup[] }

import { generationKinds, generationLabels } from "@/lib/open-platform/generation-catalog"

const comparisonSize = 3
const temuGroups = [...new Set(temuActionNames.map(action => temuActions[action].group))]

function matrixScopes(connections: Connection[], options: AppOptions, canGrantStock: boolean): MatrixScope[] {
  const scopes: MatrixScope[] = []
  if (canGrantStock || connections.some(connection => connection.scopes.length > 0)) {
    scopes.push({
      id: "stock",
      label: "主仓库存",
      groups: [{ label: "", actions: inventoryScopeOptions.map(({ value, label }) => ({
        id: value, label, canAdd: canGrantStock, target: { kind: "stock", scope: value },
      })) }],
    })
  }

  if (options.generation.length || connections.some(row => row.generationKinds.length)) {
    scopes.push({ id: "generation", label: "成员生成权限", description: "任务、成品与积分归绑定成员。可在连接详情绑定成员。",
      groups: [{ label: "", actions: generationKinds.map(media => ({ id: media, label: generationLabels[media],
        canAdd: options.generation.includes(media), target: { kind: "generation", media } })) }] })
  }
  const savedByApp = new Map<string | null, Set<TemuAction>>()
  for (const connection of connections) {
    for (const grant of [...connection.appGrants, ...connection.legacyAppGrants]) {
      const actions = savedByApp.get(grant.appId) ?? new Set<TemuAction>()
      actions.add(grant.action)
      savedByApp.set(grant.appId, actions)
    }
  }
  const unlinked = { id: null, name: "未关联应用的旧授权", enabled: false, storeCount: 0 }
  for (const app of [...options.apps, unlinked]) {
    const saved = savedByApp.get(app.id)
    const groups = temuGroups.flatMap((group): MatrixGroup[] => {
      const actions = temuActionNames.filter(action => temuActions[action].group === group).flatMap((action): MatrixAction[] => {
        const canAdd = app.enabled && options.actions.includes(action)
        return canAdd || saved?.has(action) ? [{
          id: action, label: temuActions[action].title,
          canAdd, target: { kind: "temu-app", appId: app.id, action },
        }] : []
      })
      return actions.length ? [{ label: group.replace("TEMU ", ""), actions }] : []
    })
    if (!groups.length) continue
    scopes.push({
      id: app.id ?? "legacy",
      label: app.name + (app.id && !app.enabled ? "（已停用）" : ""),
      description: !app.id ? "可批量收回未关联自研应用的历史店铺授权。"
        : app.enabled ? `当前绑定 ${app.storeCount} 家启用店铺。后续绑定并启用的店铺也会继承应用授权。`
          : "此应用已停用，可收回现有授权。",
      groups,
    })
  }
  return scopes
}

function hasGrant(connection: Connection, target: MatrixTarget) {
  if (target.kind === "generation") return connection.generationKinds.includes(target.media)
  if (target.kind === "stock") return connection.scopes.includes(target.scope)
  return connection.appGrants.some(grant => grant.appId === target.appId && grant.action === target.action)
}

export function PermissionMatrix({ connections, options, canGrantStock, focusedId }: {
  connections: Connection[]
  options: AppOptions
  canGrantStock: boolean
  focusedId?: string
}) {
  const router = useRouter()
  const [scopeId, setScopeId] = useState("")
  const [pickedIds, setPickedIds] = useState<string[] | null>(null)
  const [picking, setPicking] = useState(false)
  const [search, setSearch] = useState("")
  const [draft, setDraft] = useState<Record<string, DraftGrant>>({})
  const [issue, setIssue] = useState("")
  const [notice, setNotice] = useState("")
  const [pending, start] = useTransition()

  const scopes = matrixScopes(connections, options, canGrantStock)
  const scope = scopes.find(row => row.id === scopeId) ?? scopes[0]
  const byId = new Map(connections.map(connection => [connection.id, connection]))
  const focused = focusedId ? byId.get(focusedId) : undefined
  const ordered = [...connections.filter(connection => !connection.revokedAt), ...connections.filter(connection => connection.revokedAt)]
  const defaults = (focused ? [focused, ...ordered.filter(connection => connection.id !== focused.id)] : ordered).slice(0, comparisonSize)
  const picked = pickedIds?.flatMap(id => {
    const connection = byId.get(id)
    return connection ? [connection] : []
  })
  const columns = picked?.length ? picked : defaults
  const entries = Object.values(draft)
  const { onNavigate, destination, setDestination } = useGrantNavigation(entries.length > 0, pending)
  const searchTerm = search.trim().toLocaleLowerCase()
  const matchingConnections = ordered.filter(connection => connection.name.toLocaleLowerCase().includes(searchTerm))

  function stage(connection: Connection, scope: MatrixScope, action: MatrixAction, granted: boolean, saved: boolean | "legacy") {
    setIssue("")
    setNotice("")
    setDraft(current => stageGrant(current, {
      change: { ...action.target, connectionId: connection.id, granted },
      connectionName: connection.name, scopeLabel: scope.label, actionLabel: action.label,
    }, saved))
  }

  function undo(key: string) {
    setIssue("")
    setDraft(current => {
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  function discard() {
    setDraft({})
    setIssue("")
    setNotice("")
  }

  function save() {
    setIssue("")
    setNotice("")
    start(async () => {
      try {
        const result = await updateOpenGrantMatrix(entries.map(entry => entry.change))
        if (!result.ok) { setIssue(result.error); return }
        start(() => {
          router.refresh()
          setDraft({})
          setNotice(`已保存 ${entries.length} 项授权变更。`)
        })
      } catch {
        setIssue("未能确认保存结果。草稿已保留，请核对后重试。")
      }
    })
  }

  return <section className="space-y-4" aria-labelledby="matrix-heading">
    <header className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
      <h2 id="matrix-heading" className={scope && columns.length ? "sr-only" : "text-lg font-semibold"}>连接授权</h2>
      {scope && columns.length > 0 && <div className="flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor="matrix-scope" className="hidden text-sm text-muted-foreground sm:inline">授权范围</label>
        <Select items={scopes.map(({ id, label }) => ({ value: id, label }))} value={scope.id} onValueChange={value => setScopeId(value ?? "")}>
          <SelectTrigger id="matrix-scope" aria-label="授权范围" className="min-w-0 max-w-full sm:max-w-64">
            <SelectValue className="min-w-0 truncate" />
          </SelectTrigger>
          <SelectContent>
            {scopes.some(option => option.id === "stock") && <SelectItem value="stock">主仓库存</SelectItem>}
            {scopes.some(option => option.id === "generation") && <SelectItem value="generation">成员生成权限</SelectItem>}
            <SelectGroup>
              <SelectLabel>TEMU 自研应用</SelectLabel>
              {scopes.filter(option => option.id !== "stock" && option.id !== "legacy").map(option =>
                <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}
              {!scopes.some(option => option.id !== "stock" && option.id !== "legacy") &&
                <SelectItem value="no-app" disabled>暂无可管理的自研应用</SelectItem>}
            </SelectGroup>
            {scopes.some(option => option.id === "legacy") && <SelectItem value="legacy">未关联应用的旧授权</SelectItem>}
          </SelectContent>
        </Select>
        {connections.length > 1 && <Button variant="outline" onClick={() => { setSearch(""); setPicking(true) }}>
          <Columns3 />对比连接<span className="text-xs text-muted-foreground">{columns.length}/{comparisonSize}</span>
        </Button>}
      </div>}
      <CreateOpenConnection key="create-connection" canGrantStock={canGrantStock} options={options} empty={!columns.length} />
    </header>

    {columns.length > 0 && (!scope ? <p className="rounded-lg border bg-muted/25 p-4 text-sm text-muted-foreground">当前账号没有可管理的主仓或 TEMU 自研应用授权。</p>
      : <>
        {scope.description && <p className="text-sm text-muted-foreground">{scope.description}</p>}
        <div className="min-w-0 overflow-x-auto rounded-xl border">
          <table aria-label={scope.label + "授权"} className="w-full table-fixed border-separate border-spacing-0 text-sm" style={{ minWidth: `${8 + 7.5 * columns.length}rem` }}>
            <thead className="bg-muted/50 text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="sticky left-0 z-10 w-32 border-r bg-muted px-3 py-3 text-left font-semibold sm:w-[28%] sm:px-4">动作</th>
                {columns.map(connection => <th scope="col" key={connection.id} className={cn(
                  "px-1.5 py-3 text-center font-semibold [overflow-wrap:anywhere] sm:px-3",
                  connection.id === focusedId && "bg-accent text-foreground",
                )}>
                  <Link className="underline-offset-4 hover:underline focus-visible:underline" href={platformPaths.admin + "?tab=connections&connectionId=" + connection.id}
                    onNavigate={event => onNavigate(platformPaths.admin + "?tab=connections&connectionId=" + connection.id, event)}>{connection.name}</Link>
                  {(connection.revokedAt || connection.disabledAt) && <span className="mt-1 block font-normal">{connection.revokedAt ? "已撤销" : "已停用"}</span>}
                </th>)}
              </tr>
            </thead>
            {scope.groups.map(group => <tbody key={group.label}>
              {group.label && <tr><th scope="rowgroup" colSpan={1 + columns.length} className="border-t bg-muted/50 px-3 py-2 text-left text-xs font-semibold text-muted-foreground sm:px-4">{group.label}</th></tr>}
              {group.actions.map(action => <tr key={action.id} className="hover:bg-muted/30">
                <th scope="row" className="sticky left-0 z-[1] border-t border-r bg-card px-3 py-3 text-left font-medium [overflow-wrap:anywhere] sm:px-4">{action.label}</th>
                {columns.map(connection => {
                  const target = action.target
                  const key = grantCellKey(connection.id, target)
                  const saved = hasGrant(connection, target)
                  const legacy = target.kind === "temu-app" && !saved ? connection.legacyAppGrants.find(grant =>
                    grant.appId === target.appId && grant.action === target.action) : undefined
                  const edit = draft[key]?.change
                  const disabled = pending || !!connection.revokedAt || (target.kind === "generation" && !connection.generationUserId)
                  const checked = edit?.granted ?? saved
                  const label = connection.name + " · " + action.label
                  return <td key={connection.id} className={cn("border-t p-0 text-center", edit && (edit.granted ? "bg-emerald-50 dark:bg-emerald-950/40" : "bg-amber-50 dark:bg-amber-950/35"))}>
                    <div className="flex min-h-11 flex-wrap items-center justify-center gap-x-1.5 px-1 py-1 text-xs">
                      {!legacy && <label className="inline-flex min-h-8 min-w-8 items-center justify-center">
                        <Checkbox aria-label={label} checked={checked} disabled={disabled || (!saved && !action.canAdd)}
                          onCheckedChange={value => stage(connection, scope, action, value, saved)} />
                      </label>}
                      {edit && <span className={cn("font-medium", edit.granted ? "text-emerald-800 dark:text-emerald-300" : "text-amber-900 dark:text-amber-200")}>{edit.granted ? "新增" : "移除"}</span>}
                      {legacy && (edit ? <Button variant="ghost" size="xs" disabled={disabled} onClick={() => undo(key)} aria-label={"撤销修改 · " + label}>撤销</Button>
                        : <>
                          <span className="basis-full text-muted-foreground">旧授权 · {legacy.storeCount} 家</span>
                          {!connection.revokedAt && <>
                            {action.canAdd && <Button variant="ghost" size="xs" disabled={disabled} aria-label={"授予应用 · " + label}
                              onClick={() => stage(connection, scope, action, true, "legacy")}>授予应用</Button>}
                            <Button variant="ghost" size="xs" disabled={disabled} aria-label={"收回旧授权 · " + label}
                              onClick={() => stage(connection, scope, action, false, "legacy")}>收回</Button>
                          </>}
                        </>)}
                      {!edit && !legacy && !connection.revokedAt && !action.canAdd && <span className="text-muted-foreground">{saved ? "仅可收回" : "不可新增"}</span>}
                    </div>
                  </td>
                })}
              </tr>)}
            </tbody>)}
          </table>
        </div>
      </>)}

    {(columns.length > 0 || entries.length > 0) && <GrantChangeBar entries={entries} pending={pending} issue={issue} notice={notice} onSave={save} onDiscard={discard} />}

    <Dialog open={destination !== null} onOpenChange={open => { if (!open) setDestination(null) }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>离开授权管理？</DialogTitle>
          <DialogDescription>还有 {entries.length} 项授权变更未保存。</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={() => setDestination(null)}>继续编辑</Button>
          <Button variant="destructive" onClick={() => {
            if (!destination) return
            discard()
            setDestination(null)
            router.push(destination)
          }}>放弃并离开</Button>
        </div>
      </DialogContent>
    </Dialog>

    <Dialog open={picking} onOpenChange={setPicking}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>选择对比连接</DialogTitle>
          <DialogDescription>矩阵同时展示最多 {comparisonSize} 把密钥，可选择其他连接继续调整。</DialogDescription>
        </DialogHeader>
        <Input type="search" aria-label="搜索连接" placeholder="搜索连接名称" value={search} onChange={event => setSearch(event.target.value)} />
        <div className="max-h-72 space-y-1 overflow-y-auto">
          {matchingConnections.length === 0 && <p className="py-2 text-sm text-muted-foreground">没有匹配的连接。</p>}
          {matchingConnections.map(connection => {
            const selected = columns.some(column => column.id === connection.id)
            return <label key={connection.id} className="flex min-h-10 items-center gap-2 rounded-md px-2 text-sm hover:bg-muted">
              <Checkbox checked={selected}
                disabled={selected ? columns.length === 1 : columns.length === comparisonSize}
                onCheckedChange={checked => setPickedIds(checked
                  ? [...columns.map(column => column.id), connection.id]
                  : columns.filter(column => column.id !== connection.id).map(column => column.id))} />
              <span className="min-w-0 flex-1 break-all">{connection.name}</span>
              {(connection.revokedAt || connection.disabledAt) && <span className="shrink-0 text-xs text-muted-foreground">{connection.revokedAt ? "已撤销" : "已停用"}</span>}
            </label>
          })}
        </div>
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground">已选 {columns.length} / {comparisonSize}</p>
          <Button onClick={() => setPicking(false)}>完成</Button>
        </div>
      </DialogContent>
    </Dialog>
  </section>
}
