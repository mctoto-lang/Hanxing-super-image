"use client"

import Link from "next/link"
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { ArrowLeft, ArrowUpRight, Copy, KeyRound, Plus, Terminal } from "lucide-react"
import { toast } from "sonner"
import { Button, buttonVariants } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { inventoryScopeOptions, platformPaths, stdioClientConfig } from "@/lib/open-platform/catalog"
import { createOpenConnection, revokeOpenConnection, type listOpenConnections, type listOpenTemuAppOptions } from "@/server/actions/open-platform"
import { temuActions, type TemuAppGrant } from "@/lib/open-platform/temu-catalog"

type Connection = Awaited<ReturnType<typeof listOpenConnections>>[number]
type AppOptions = Awaited<ReturnType<typeof listOpenTemuAppOptions>>

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    toast.success("已复制")
  } catch {
    toast.error("请选中文本后手动复制")
  }
}

function ConnectionConfig({ endpoint }: { endpoint: string }) {
  return <div className="min-w-0 space-y-4 text-sm">
    <div><h3 className="mb-1 font-medium">远程 MCP</h3><code className="block select-all rounded bg-muted p-2 break-all">{endpoint}</code></div>
    <p>将企业密钥填入客户端的 Bearer 凭证设置。</p>
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" onClick={() => copyText(endpoint)}><Copy />复制完整地址</Button>
      <Button variant="outline" onClick={() => copyText(stdioClientConfig(endpoint))}><Copy />复制 stdio 配置</Button>
    </div>
    <a className="underline" href={platformPaths.connector} download>下载本地 stdio 连接器</a>
  </div>
}

export function CreateOpenConnection({ canGrantStock, options, empty }: { canGrantStock: boolean; options: AppOptions; empty: boolean }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("")
  const [scopes, setScopes] = useState<string[]>([])
  const [grants, setGrants] = useState<TemuAppGrant[]>([])
  const [selectedApp, setSelectedApp] = useState("")
  const [secret, setSecret] = useState("")
  const [endpoint, setEndpoint] = useState("")
  const [issue, setIssue] = useState("")
  const [pending, start] = useTransition()
  const apps = options.apps.filter(app => app.enabled)
  const appId = apps.some(app => app.id === selectedApp) ? selectedApp : apps[0]?.id

  function show() {
    setName("")
    setScopes([])
    setGrants([])
    setSelectedApp("")
    setSecret("")
    setEndpoint("")
    setIssue("")
    setOpen(true)
  }

  function close() {
    setSecret("")
    setEndpoint("")
    setOpen(false)
  }

  function create() {
    setIssue("")
    start(async () => {
      try {
        const result = await createOpenConnection({ name, scopes, appGrants: grants })
        if (!result.ok) { setIssue(result.error); return }
        setSecret(result.key)
        router.refresh()
      } catch {
        setIssue("签发失败，请刷新后核对连接。")
      }
    })
  }

  return <>
    {empty ? <div className="col-span-full flex flex-col items-center gap-3 rounded-xl border border-dashed bg-muted/20 px-5 py-10 text-center">
      <KeyRound className="size-6 text-muted-foreground" aria-hidden="true" />
      <h3 className="font-medium">尚未签发企业密钥</h3>
      <p className="text-sm text-muted-foreground">签发密钥时可选择主仓或 TEMU 自研应用的权限。</p>
      <Button onClick={show}><Plus />创建首个连接</Button>
    </div> : <Button type="button" variant="outline" size="sm" onClick={show} className="min-h-10 sm:min-h-8"><Plus />创建连接</Button>}
    <Dialog open={open} onOpenChange={next => { if (!next && !pending && !secret) close() }}>
      <DialogContent showCloseButton={!pending && !secret} className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{endpoint ? "接入配置" : secret ? "保存企业密钥" : "创建连接"}</DialogTitle>
          <DialogDescription>{endpoint ? name : secret ? "密钥仅展示这一次。请先保存到客户端的凭证设置。" : "为连接命名，并选择允许执行的动作。也可在授权管理中调整。"}</DialogDescription>
        </DialogHeader>
        {endpoint ? <ConnectionConfig endpoint={endpoint} /> : secret ? <div role="status" className="space-y-4">
          <code className="block select-all rounded-lg border bg-muted p-3 text-sm break-all">{secret}</code>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => copyText(secret)}><Copy />复制密钥</Button>
            <Button onClick={() => { setSecret(""); setEndpoint(new URL(platformPaths.mcp, window.location.origin).href) }}>已保存，查看接入配置</Button>
            <Button variant="ghost" onClick={close}>已保存，关闭</Button>
          </div>
        </div> : <form className="space-y-4" onSubmit={event => { event.preventDefault(); create() }}>
          <label className="grid gap-1.5 text-sm font-medium">连接名称
            <Input value={name} onChange={event => setName(event.target.value)} maxLength={80} required placeholder="例如，仓储助手" />
          </label>
          {canGrantStock && <fieldset className="space-y-2 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">企业主仓 · 整仓授权</legend>
            {inventoryScopeOptions.map(option => <label key={option.value} className="flex min-h-8 items-center gap-2 text-sm">
              <input type="checkbox" checked={scopes.includes(option.value)} className="size-4 accent-primary"
                onChange={event => {
                  const checked = event.target.checked
                  setScopes(previous => checked ? [...previous, option.value] : previous.filter(scope => scope !== option.value))
                }} />
              {option.label}
            </label>)}
          </fieldset>}
          {appId && options.actions.length > 0 && <fieldset className="space-y-2 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">TEMU 应用授权</legend>
            <div className="grid gap-1 text-sm">
              <span id="connection-app-label">自研应用</span>
              <Select items={apps.map(({ id, name }) => ({ value: id, label: name }))} value={appId} onValueChange={value => setSelectedApp(value ?? "")}>
                <SelectTrigger aria-labelledby="connection-app-label" className="w-full min-w-0"><SelectValue className="truncate" /></SelectTrigger>
                <SelectContent>
                  {apps.map(app => <SelectItem key={app.id} value={app.id}>{app.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <p className="text-xs text-muted-foreground">勾选的动作适用于该应用下现有及以后启用的店铺。</p>
            <div className="grid gap-1 sm:grid-cols-2">{options.actions.map(action => {
              const checked = grants.some(grant => grant.appId === appId && grant.action === action)
              return <label key={action} className="flex min-h-8 items-center gap-2 text-sm">
                <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={checked}
                  onChange={event => {
                    const granted = event.target.checked
                    setGrants(current => granted ? [...current, { appId, action }]
                      : current.filter(grant => grant.appId !== appId || grant.action !== action))
                  }} />
                {temuActions[action].title}
              </label>
            })}</div>
          </fieldset>}
          <Button type="submit" disabled={pending || !name.trim()}>{pending ? "正在签发…" : "签发密钥"}</Button>
        </form>}
        {issue && <p role="alert" className="text-sm text-destructive">{issue}</p>}
      </DialogContent>
    </Dialog>
  </>
}

function permissionLabel(row: Connection) {
  const names = inventoryScopeOptions.filter(option => row.scopes.includes(option.value)).map(option => option.label)
  const apps = new Set(row.appGrants.map(grant => grant.appId)).size
  return [names.length ? "主仓 · " + names.join("、") : "", apps ? `TEMU · ${apps} 个应用` : "", row.legacyAppGrants.length ? "含旧店铺授权" : ""]
    .filter(Boolean).join(" · ") || "仅查看连接授权"
}

export function Connections({ rows, options, canGrantStock, focusedId }: { rows: Connection[]; options: AppOptions; canGrantStock: boolean; focusedId?: string }) {
  const router = useRouter()
  const [selectedId, setSelectedId] = useState(focusedId)
  const selected = rows.find(row => row.id === selectedId) ?? rows[0]
  const [showDetail, setShowDetail] = useState(() => rows.some(row => row.id === focusedId))
  const [panel, setPanel] = useState<"config" | "revoke" | null>(null)
  const [endpoint, setEndpoint] = useState("")
  const [issue, setIssue] = useState("")
  const [pending, start] = useTransition()
  const temuPermissions = selected ? [...options.apps, { id: null, name: "未关联应用的旧授权", enabled: true }].flatMap(app => {
    const actions = selected.appGrants.filter(grant => grant.appId === app.id).map(grant => temuActions[grant.action].title)
    const legacy = selected.legacyAppGrants.filter(grant => grant.appId === app.id)
      .map(grant => `${temuActions[grant.action].title}（${grant.storeCount} 家）`)
    return actions.length || legacy.length ? [{ ...app, actions, legacy }] : []
  }) : []

  function revoke() {
    if (!selected) return
    setIssue("")
    start(async () => {
      try {
        const result = await revokeOpenConnection(selected.id)
        if (!result.ok) { setIssue(result.error); return }
        setPanel(null)
        router.refresh()
      } catch {
        setIssue("撤销失败，请刷新后核对连接。")
      }
    })
  }

  return <section className="space-y-4" aria-labelledby="connection-heading">
    <header className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
      <h2 id="connection-heading" className="text-lg font-semibold">企业连接</h2>
      <CreateOpenConnection canGrantStock={canGrantStock} options={options} empty={!selected} />
    </header>
    {selected && <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1.55fr)_minmax(16rem,1fr)]">
      <div className={cn("min-w-0 overflow-hidden rounded-lg border", showDetail && "hidden lg:block")}>
        <table className="w-full table-fixed text-left text-sm">
          <thead className="bg-muted/60 text-xs text-muted-foreground"><tr>
            <th scope="col" className="w-[38%] px-3 py-3 font-medium">连接</th>
            <th scope="col" className="px-2 py-3 font-medium">授权范围</th>
            <th scope="col" className="w-16 py-3 font-medium sm:w-20">状态</th>
          </tr></thead>
          <tbody>{rows.map(row => <tr key={row.id} className={cn("border-t", row.id === selected.id && "bg-muted/60")}>
            <td className="px-3 py-3"><button type="button" aria-pressed={row.id === selected.id} onClick={() => { setSelectedId(row.id); setShowDetail(true) }}
              className="break-all text-left font-medium underline-offset-4 hover:underline">{row.name}</button></td>
            <td className="px-2 py-3 text-xs text-muted-foreground">{permissionLabel(row)}</td>
            <td className="py-3 text-xs"><span className={cn("rounded px-1.5 py-1", row.revokedAt ? "bg-muted text-muted-foreground" : "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200")}>
              {row.revokedAt ? "已撤销" : "有效"}
            </span></td>
          </tr>)}</tbody>
        </table>
      </div>
      <aside aria-label="连接详情" className={cn("min-w-0 space-y-4 rounded-lg border bg-card p-4 sm:p-5", !showDetail && "hidden lg:block")}>
        <Button size="sm" variant="ghost" className="lg:hidden" onClick={() => setShowDetail(false)}><ArrowLeft />返回连接列表</Button>
        <h3 className="break-all text-lg font-semibold">{selected.name}</h3>
        <dl className="grid grid-cols-[4rem_minmax(0,1fr)] gap-x-2 gap-y-3 text-sm">
          <dt className="text-muted-foreground">授权范围</dt><dd>{permissionLabel(selected)}</dd>
          <dt className="text-muted-foreground">签发日期</dt><dd>{new Date(selected.createdAt).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" })}</dd>
          {selected.revokedAt && <><dt className="text-muted-foreground">撤销日期</dt><dd>{new Date(selected.revokedAt).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" })}</dd></>}
        </dl>
        {temuPermissions.length > 0 && <details className="text-sm">
          <summary className="cursor-pointer font-medium">TEMU 应用授权</summary>
          <dl className="mt-2 space-y-2">{temuPermissions.map(app => <div key={app.id ?? "legacy"}>
            <dt className="font-medium">{app.name}{app.enabled ? "" : "（已停用）"}</dt>
            {app.actions.length > 0 && <dd className="text-xs leading-5 text-muted-foreground">{app.actions.join("、")}</dd>}
            {app.legacy.length > 0 && <dd className="text-xs leading-5 text-muted-foreground">{app.id ? "旧店铺授权 · " : ""}{app.legacy.join("、")}</dd>}
          </div>)}</dl>
        </details>}
        <div className="flex flex-wrap items-center gap-2">
          {!selected.revokedAt && <Button size="sm" variant="outline" onClick={() => {
            setEndpoint(new URL(platformPaths.mcp, window.location.origin).href)
            setPanel("config")
          }}><Terminal />接入配置</Button>}
          {!selected.revokedAt && <Link href={platformPaths.admin + "?connectionId=" + selected.id} className={buttonVariants({ variant: "outline", size: "sm" })}>调整权限</Link>}
          <Link href={platformPaths.admin + "?tab=calls&connectionId=" + selected.id} className="inline-flex items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
            查看调用记录<ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </div>
        {!selected.revokedAt && <div className="border-t pt-3">
          <Button size="sm" variant="ghost" className="text-destructive" onClick={() => { setIssue(""); setPanel("revoke") }}>撤销密钥</Button>
        </div>}
      </aside>
    </div>}
    <Dialog open={panel !== null} onOpenChange={open => { if (!open && !pending) setPanel(null) }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{panel === "revoke" ? "撤销密钥" : "接入配置"}</DialogTitle>
          <DialogDescription>{selected?.name}</DialogDescription>
        </DialogHeader>
        {panel === "config" ? <ConnectionConfig endpoint={endpoint} /> : <>
          <p className="text-sm">撤销后，「{selected?.name}」的后续请求将立即被拒绝。历史调用记录可继续查询。</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={pending} onClick={() => setPanel(null)}>取消</Button>
            <Button variant="destructive" disabled={pending} onClick={revoke}>{pending ? "正在撤销…" : "确认撤销"}</Button>
          </div>
        </>}
        {issue && <p role="alert" className="text-sm text-destructive">{issue}</p>}
      </DialogContent>
    </Dialog>
  </section>
}
