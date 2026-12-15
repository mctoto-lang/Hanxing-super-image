"use client"

import { generationKinds, generationLabels } from "@/lib/open-platform/generation-catalog"
import { changeLogistics, logisticsHistory } from "@/lib/open-platform/shipment-logistics"
import { Table, TableBody, TableHeader, TableRow } from "@/components/ui/table"
import { Checkbox } from "@/components/ui/checkbox"
import { useRouter } from "next/navigation"
import { useState, useTransition } from "react"
import { TriangleAlert } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { adviceScope, businessTools, inboundNotice, inboundWarning, isBusinessTool, mcpInventoryTools, receiptRequestScope } from "@/lib/open-platform/mcp-business"
import type { permissionSummary } from "@/server/services/open-platform/permission-summary"
import { managedInventoryScopes } from "@/lib/open-platform/catalog"
import { temuActions, managedTemuActions, type TemuAction } from "@/lib/open-platform/temu-catalog"
import { updateOpenGrantMatrix, type listOpenConnections, type listOpenTemuAppOptions } from "@/server/actions/open-platform"
import { GrantChangeBar } from "./grant-change-bar"
import { grantCellKey, stageGrant, type DraftGrant, type GrantTarget } from "./grant-draft"
import { useGrantNavigation } from "./workspace-navigation"

type Connection = Awaited<ReturnType<typeof listOpenConnections>>[number]
type AppOptions = Awaited<ReturnType<typeof listOpenTemuAppOptions>>
type PermissionTarget = Exclude<GrantTarget, { kind: "temu" }>
type PermissionAction = { id: string; label: string; canAdd: boolean; target: PermissionTarget }
type PermissionGroup = { label: string; actions: PermissionAction[] }
type PermissionScope = { id: string; label: string; description?: string; groups: PermissionGroup[] }

const temuGroups = [...new Set(managedTemuActions.map(action => temuActions[action].group))]

function permissionScopes(connection: Connection, options: AppOptions, canGrantStock: boolean): PermissionScope[] {
  const scopes: PermissionScope[] = []
  if (canGrantStock || connection.scopes.length > 0) {
    for (const category of ["stock", "production"]) {
      scopes.push({
        id: category,
        label: category === "production" ? "生产管理" : "主仓库存",
        groups: [{ label: "", actions: managedInventoryScopes.filter(({ value }) =>
          (value.startsWith("inventory.production.") || value === "inventory.factories.read") === (category === "production")
        ).map(({ value, label }) => ({
          id: value, label, canAdd: canGrantStock, target: { kind: "stock", scope: value },
        })) }],
      })
    }
  }

  if (options.generation.length || connection.generationKinds.length) {
    scopes.push({ id: "generation", label: "成员生成权限", description: "任务、成品与积分归绑定成员。可在连接详情绑定成员。",
      groups: [{ label: "", actions: generationKinds.map(media => ({ id: media, label: generationLabels[media],
        canAdd: options.generation.includes(media), target: { kind: "generation", media } })) }] })
  }
  const savedByApp = new Map<string | null, Set<TemuAction>>()
  for (const grant of [...connection.appGrants, ...connection.legacyAppGrants]) {
    const actions = savedByApp.get(grant.appId) ?? new Set<TemuAction>()
    actions.add(grant.action)
    savedByApp.set(grant.appId, actions)
  }
  const unlinked = { id: null, name: "未关联应用的旧授权", enabled: false, storeCount: 0 }
  for (const app of [...options.apps, unlinked]) {
    const saved = savedByApp.get(app.id)
    const groups = temuGroups.flatMap((group): PermissionGroup[] => {
      const actions = managedTemuActions.filter(action => temuActions[action].group === group).flatMap((action): PermissionAction[] => {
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

function hasGrant(connection: Connection, target: PermissionTarget) {
  if (target.kind === "generation") return connection.generationKinds.includes(target.media)
  if (target.kind === "stock") return connection.scopes.includes(target.scope)
  return connection.appGrants.some(grant => grant.appId === target.appId && grant.action === target.action)
}

type Summary = Awaited<ReturnType<typeof permissionSummary>>

function diagnose(action: PermissionAction, connection: Connection, summary: Summary, configured: boolean, options: AppOptions) {
  const t = action.target
  if (!configured) return "未授权"
  if (connection.revokedAt) return "连接已撤销"
  if (connection.disabledAt) return "连接已停用"
  if (t.kind === "generation") {
    if (!connection.generationUserId) return "未绑定生成成员"
    return summary.kinds.includes(t.media) ? "可见" : "成员无可用模型或权限"
  }
  if (t.kind === "stock") {
    if (!summary.modules.includes("inventory")) return "未开通库存管理"
    if (t.scope === adviceScope && !connection.scopes.includes("inventory.read")) return "缺少查询库存权限"
    return summary.scopes.includes(t.scope) ? "可见" : "未生效"
  }
  if (!summary.modules.includes("temu") || !summary.modules.includes(temuActions[t.action].tab)) return "企业未开通对应模块"
  if (t.action === "temu_reconcile_shipment_inventory" && !summary.scopes.includes("inventory.outbound")) return "缺少主仓出库权限"
  const app = options.apps.find(a => a.id === t.appId)
  const legacy = connection.legacyAppGrants.some(g => g.appId === t.appId && g.action === t.action)
  const inherited = connection.appGrants.some(g => g.appId === t.appId && g.action === t.action)
  const liveLegacy = legacy && connection.activeLegacy.includes((t.appId ?? "") + "/" + t.action)
  if (!liveLegacy && inherited && !app?.enabled) return "应用已停用"
  if (!liveLegacy && (!inherited || !app?.storeCount)) return "无启用店铺"
  if (t.action === changeLogistics && !summary.logisticsApps.includes(t.appId)) return "缺少同店发货单查询权限"
  return summary.visible.some(name => name === t.action) ? "可见" : "无有效店铺"
}

function confirmation(action: PermissionAction) {
  if (action.id === receiptRequestScope) return "站内确认"
  const tool = Object.values(mcpInventoryTools).find(t => t.permission === action.id)
  if (tool) return tool.readOnly ? "只读" : "对话确认"
  if (isBusinessTool(action.id)) return businessTools[action.id].readOnly ? "只读" : "对话确认"
  if (action.target.kind === "temu-app") {
    const entry = temuActions[action.target.action]
    return "method" in entry && entry.method === "POST" ? "写入" : "只读"
  }
  if (action.id === "inventory.production.read") return "含物流刷新"
  return action.id === "inventory.read" ? "只读" : "写入"
}

function ConfirmationLabel({ action }: { action: PermissionAction }) {
  const text = confirmation(action)
  return <span className={cn("inline-block rounded px-1.5 py-1 text-xs font-normal",
    text === "站内确认" ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
      : text === "对话确认" ? "bg-violet-500/10 text-violet-700 dark:text-violet-300"
      : text === "只读" ? "bg-blue-500/10 text-blue-700 dark:text-blue-300" : "bg-muted text-muted-foreground",
  )}>{text}</span>
}

export function ConnectionPermissions({ connection, options, canGrantStock, summary }: {
  summary: Summary
  connection: Connection
  options: AppOptions
  canGrantStock: boolean
}) {
  const router = useRouter()
  const [scopeId, setScopeId] = useState("")
  const [draft, setDraft] = useState<Record<string, DraftGrant>>({})
  const [issue, setIssue] = useState("")
  const [notice, setNotice] = useState("")
  const [pending, start] = useTransition()

  const scopes = permissionScopes(connection, options, canGrantStock)
  const scope = scopes.find(row => row.id === scopeId) ?? scopes[0]
  const entries = Object.values(draft)
  const { destination, setDestination } = useGrantNavigation(entries.length > 0, pending)

  function stage(scope: PermissionScope, action: PermissionAction, granted: boolean, saved: boolean | "legacy") {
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

  const actions = scope?.groups.flatMap(g => g.actions) ?? []
  const granted = actions.filter(({ target }) => hasGrant(connection, target)
    || (target.kind === "temu-app" && connection.legacyAppGrants.some(g => g.action === target.action && g.appId === target.appId))).length
  const preview = new Set(connection.scopes)
  for (const { change } of entries) {
    if (change.kind !== "stock") continue
    if (change.granted) preview.add(change.scope)
    else preview.delete(change.scope)
  }
  return <section className="min-w-0 space-y-4" aria-labelledby="permission-heading">
    <header className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
      <h2 id="permission-heading" className={scope ? "sr-only" : "text-lg font-semibold"}>连接授权</h2>
      {scope && <div className="flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor="permission-scope" className="hidden text-sm text-muted-foreground sm:inline">授权范围</label>
        <Select items={scopes.map(({ id, label }) => ({ value: id, label }))} value={scope.id} onValueChange={value => setScopeId(value ?? "")}>
          <SelectTrigger id="permission-scope" aria-label="授权范围" className="min-w-0 max-w-full sm:max-w-64">
            <SelectValue className="min-w-0 truncate" />
          </SelectTrigger>
          <SelectContent>
            {scopes.some(option => option.id === "stock") && <SelectItem value="stock">主仓库存</SelectItem>}
            {scopes.some(option => option.id === "production") && <SelectItem value="production">生产管理</SelectItem>}
            {scopes.some(option => option.id === "generation") && <SelectItem value="generation">成员生成权限</SelectItem>}
            <SelectGroup>
              <SelectLabel>TEMU 自研应用</SelectLabel>
              {scopes.filter(option => !["stock", "production", "generation", "legacy"].includes(option.id)).map(option =>
                <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}
              {!scopes.some(option => !["stock", "production", "generation", "legacy"].includes(option.id)) &&
                <SelectItem value="no-app" disabled>暂无可管理的自研应用</SelectItem>}
            </SelectGroup>
            {scopes.some(option => option.id === "legacy") && <SelectItem value="legacy">未关联应用的旧授权</SelectItem>}
          </SelectContent>
        </Select>
      </div>}
      {scope && <span className="text-xs tabular-nums text-muted-foreground">已授权 {granted} / {actions.length} 项</span>}
      <details className="col-span-full min-w-0 rounded-lg bg-muted/40 px-3 py-2 text-xs">
        <summary className="cursor-pointer font-medium">权限诊断 · 查看当前可用工具清单</summary>
        <p className="mt-2 leading-5 text-muted-foreground">按已保存的授权、企业模块、店铺和成员权限计算，未检测客户端在线状态。保存后请在客户端重新获取工具列表。</p>
        <div className="mt-2 flex flex-wrap gap-1.5">{summary.visible.map(name =>
          <code key={name} className="max-w-full break-all rounded border bg-card px-1.5 py-1">{name}</code>)}</div>
      </details>
    </header>

    {!connection.revokedAt && inboundWarning([...preview]) && <div role="status" className="flex items-start gap-2 rounded-lg bg-amber-500/10 p-3 text-xs leading-5 text-amber-800 dark:text-amber-200">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" /><div className="break-words"><p className="font-medium">注意重复入库 · {connection.name}</p>{inboundNotice}</div>
    </div>}

    {!scope ? <p className="rounded-lg border bg-muted/25 p-4 text-sm text-muted-foreground">当前账号没有可管理的主仓或 TEMU 自研应用授权。</p>
      : <>
        {scope.id === "production" && <p className="text-xs leading-5 text-muted-foreground">申请收货不会直接增加库存。指定确认人在生产规划的「待确认入库」中处理。</p>}
        {scope.id === "stock" && <p className="text-xs leading-5 text-muted-foreground">补货建议需同时授权查询库存，按企业汇总自有仓、在产量及非演示店铺的 TEMU 净库存和日销。</p>}
        {scope.description && <p className="text-sm text-muted-foreground">{scope.description}</p>}
        <div className="min-w-0 overflow-hidden rounded-xl border">
          <Table aria-label={scope.label + "授权"} className="w-full table-fixed border-separate border-spacing-0 text-sm">
            <TableHeader className="bg-muted/50 text-xs text-muted-foreground">
              <TableRow>
                <th scope="col" className="w-[42%] border-r bg-muted px-3 py-3 text-left font-semibold sm:w-[28%] sm:px-4">动作</th>
                <th scope="col" className="hidden px-1 py-3 text-center font-medium sm:table-cell">确认方式</th>
                <th scope="col" className="px-1 py-3 text-center font-medium">生效情况</th>
                <th scope="col" className="w-20 px-1 py-3 text-center font-medium">授权</th>
              </TableRow>
            </TableHeader>
            {scope.groups.map(group => <TableBody key={group.label}>
              {group.label && <TableRow className="bg-muted/50">
                <th scope="rowgroup" colSpan={3} className="border-t px-3 py-2 text-left text-xs font-semibold text-muted-foreground sm:px-4">{group.label}</th>
                <td aria-hidden="true" className="hidden border-t sm:table-cell" />
              </TableRow>}
              {group.actions.map(action => {
                const target = action.target
                const key = grantCellKey(connection.id, target)
                const saved = hasGrant(connection, target)
                const legacy = target.kind === "temu-app" && !saved ? connection.legacyAppGrants.find(grant =>
                  grant.appId === target.appId && grant.action === target.action) : undefined
                const edit = draft[key]?.change
                const disabled = pending || !!connection.revokedAt || (target.kind === "generation" && !connection.generationUserId)
                const checked = edit?.granted ?? saved
                const label = connection.name + " · " + action.label
                const reason = diagnose(action, connection, summary, saved || !!legacy, options)
                return <TableRow key={action.id}>
                  <th scope="row" className="border-t border-r px-3 py-3 text-left font-medium [overflow-wrap:anywhere] sm:px-4">
                    {action.label}
                    {action.id === changeLogistics && <span className="mt-1 block text-xs font-normal text-muted-foreground">含比价和整批提交，需同店查询发货单</span>}
                    {action.id === logisticsHistory && <span className="mt-1 block text-xs font-normal text-muted-foreground">可查本企业同店其他连接的改约及新旧运单，仅限只读</span>}
                    <span className="mt-1 block sm:hidden"><ConfirmationLabel action={action} /></span>
                  </th>
                  <td className="hidden border-t px-1 text-center sm:table-cell"><ConfirmationLabel action={action} /></td>
                  <td className="border-t px-1 text-center text-xs"><span className={cn("inline-block rounded px-1.5 py-1",
                    reason === "可见" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : saved || legacy ? "bg-amber-500/10 text-amber-700 dark:text-amber-300" : "text-muted-foreground")}>{reason}</span></td>
                  <td className={cn("border-t p-0 text-center", edit && (edit.granted ? "bg-emerald-50 dark:bg-emerald-950/40" : "bg-amber-50 dark:bg-amber-950/35"))}>
                    <div className="flex min-h-11 flex-wrap items-center justify-center gap-x-1.5 px-1 py-1 text-xs">
                      {!legacy && <label className="inline-flex min-h-8 min-w-8 items-center justify-center">
                        <Checkbox aria-label={label} checked={checked} disabled={disabled || (!saved && !action.canAdd)}
                          onCheckedChange={value => stage(scope, action, value, saved)} />
                      </label>}
                      {edit && <span className={cn("font-medium", edit.granted ? "text-emerald-800 dark:text-emerald-300" : "text-amber-900 dark:text-amber-200")}>{edit.granted ? "新增" : "移除"}</span>}
                      {legacy && (edit ? <Button variant="ghost" size="xs" disabled={disabled} onClick={() => undo(key)} aria-label={"撤销修改 · " + label}>撤销</Button>
                        : <>
                          <span className="basis-full text-muted-foreground">旧授权 · {legacy.storeCount} 家</span>
                          {!connection.revokedAt && <>
                            {action.canAdd && <Button variant="ghost" size="xs" disabled={disabled} aria-label={"授予应用 · " + label}
                              onClick={() => stage(scope, action, true, "legacy")}>授予应用</Button>}
                            <Button variant="ghost" size="xs" disabled={disabled} aria-label={"收回旧授权 · " + label}
                              onClick={() => stage(scope, action, false, "legacy")}>收回</Button>
                          </>}
                        </>)}
                      {!edit && !legacy && !connection.revokedAt && !action.canAdd && <span className="text-muted-foreground">{saved ? "仅可收回" : "不可新增"}</span>}
                    </div>
                  </td>
                </TableRow>
              })}
            </TableBody>)}
          </Table>
        </div>
      </>}

    {(entries.length > 0 || notice || issue) && <GrantChangeBar entries={entries} pending={pending} issue={issue} notice={notice} onSave={save} onDiscard={discard} />}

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

  </section>
}
