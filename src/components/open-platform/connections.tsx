"use client"

import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import { Checkbox } from "@/components/ui/checkbox"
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
import { generationLabels, type GenerationKind } from "@/lib/open-platform/generation-catalog"
import { inventoryScopeOptions, platformPaths, stdioClientConfig } from "@/lib/open-platform/catalog"
import {
  bindOpenGenerationMember, createOpenConnection, deleteOpenConnection, revealOpenConnectionKey, rotateOpenConnectionKey,
  setOpenConnectionEnabled, type listOpenConnections, type listOpenTemuAppOptions,
} from "@/server/actions/open-platform"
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

function MemberWorksAccess({ member }: { member?: AppOptions["members"][number] }) {
  if (!member) return null
  return <p className="text-xs text-muted-foreground">
    {member.assets ? "可查看资产管理" : "无资产管理权限"} · {member.video ? "可查看我的作品" : "无视频作品权限"}
  </p>
}

function MemberSelect({ options, value, onChange }: { options: AppOptions; value: string; onChange: (id: string) => void }) {
  const members = options.members.map(m => ({ value: m.id, label: m.name ? m.name + "（" + m.username + "）" : m.username }))
  return <div className="space-y-1"><Select items={members} value={value || null} onValueChange={id => onChange(id ?? "")}>
    <SelectTrigger aria-label="生成归属成员" className="w-full"><SelectValue placeholder="选择归属成员" /></SelectTrigger>
    <SelectContent>{members.map(m => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}</SelectContent>
  </Select><MemberWorksAccess member={options.members.find(m => m.id === value)} /></div>
}

function BindMember({ id, options }: { id: string; options: AppOptions }) {
  const [member, setMember] = useState("")
  const [pending, start] = useTransition()
  const router = useRouter()
  return <div className="grid gap-2"><MemberSelect options={options} value={member} onChange={setMember} />
    <Button size="sm" variant="outline" disabled={!member || pending} onClick={() => start(async () => {
      try {
        const result = await bindOpenGenerationMember(id, member)
        if (result.ok) { toast.success("成员已固定绑定，请在授权管理中选择生成权限"); router.refresh() }
        else toast.error(result.error)
      } catch { toast.error("绑定失败，请刷新后核对") }
    })}>固定绑定成员</Button></div>
}

export function CreateOpenConnection({ canGrantStock, options, empty }: { canGrantStock: boolean; options: AppOptions; empty: boolean }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("")
  const [memberId, setMemberId] = useState("")
  const [kinds, setKinds] = useState<GenerationKind[]>([])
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
    setMemberId("")
    setKinds([])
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
    if (secret || endpoint) router.refresh()
  }

  function create() {
    setIssue("")
    start(async () => {
      try {
        const result = await createOpenConnection({ name, scopes, appGrants: grants, generationKinds: kinds, generationUserId: memberId || undefined })
        if (!result.ok) { setIssue(result.error); return }
        setSecret(result.key)
      } catch {
        setIssue("签发失败，请刷新后核对连接。")
      }
    })
  }

  return <>
    {empty ? <div className="col-span-full flex flex-col items-center gap-3 rounded-xl border border-dashed bg-muted/20 px-5 py-10 text-center">
      <KeyRound className="size-6 text-muted-foreground" aria-hidden="true" />
      <h3 className="font-medium">尚未签发企业密钥</h3>
      <p className="text-sm text-muted-foreground">签发密钥时可配置成员生成、主仓或 TEMU 自研应用权限。</p>
      <Button onClick={show}><Plus />创建首个连接</Button>
    </div> : <Button type="button" variant="outline" size="sm" onClick={show} className="min-h-10 sm:min-h-8"><Plus />创建连接</Button>}
    <Dialog open={open} onOpenChange={next => { if (!next && !pending) close() }}>
      <DialogContent showCloseButton={!pending} className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{endpoint ? "接入配置" : secret ? "保存企业密钥" : "创建连接"}</DialogTitle>
          <DialogDescription>{endpoint ? name : secret ? "请在客户端的凭证设置中使用此密钥。也可在连接详情中再次查看。" : "为连接命名，并选择允许执行的动作。也可在授权管理中调整。"}</DialogDescription>
        </DialogHeader>
        {endpoint ? <ConnectionConfig endpoint={endpoint} /> : secret ? <div role="status" className="space-y-4">
          <code className="block select-all rounded-lg border bg-muted p-3 text-sm break-all">{secret}</code>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => copyText(secret)}><Copy />复制密钥</Button>
            <Button onClick={() => { setSecret(""); setEndpoint(new URL(platformPaths.mcp, window.location.origin).href) }}>查看接入配置</Button>
            <Button variant="ghost" onClick={close}>关闭</Button>
          </div>
        </div> : <form className="space-y-4" onSubmit={event => { event.preventDefault(); create() }}>
          <label className="grid gap-1.5 text-sm font-medium">连接名称
            <Input value={name} onChange={event => setName(event.target.value)} maxLength={80} required placeholder="例如，仓储助手" />
          </label>
          {options.generation.length > 0 && <fieldset className="space-y-2 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">成员生成权限</legend>
            <MemberSelect options={options} value={memberId} onChange={setMemberId} />
            <p className="text-xs text-muted-foreground">成品和扣退积分归该成员。人员交接时请新建连接。</p>
            {options.generation.map(kind => <label key={kind} className="flex min-h-8 items-center gap-2 text-sm">
              <Checkbox disabled={!memberId} checked={kinds.includes(kind)} onCheckedChange={checked => setKinds(prev => checked ? [...prev, kind] : prev.filter(k => k !== kind))} />{generationLabels[kind]}</label>)}
          </fieldset>}
          {canGrantStock && <fieldset className="space-y-2 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">企业主仓 · 整仓授权</legend>
            {inventoryScopeOptions.map(option => <label key={option.value} className="flex min-h-8 items-center gap-2 text-sm">
              <Checkbox checked={scopes.includes(option.value)}
                onCheckedChange={checked => {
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
                <Checkbox checked={checked}
                  onCheckedChange={granted => {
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
  return [...row.generationKinds.map(k => generationLabels[k as GenerationKind]), names.length ? "主仓 · " + names.join("、") : "", apps ? `TEMU · ${apps} 个应用` : "", row.legacyAppGrants.length ? "含旧店铺授权" : ""]
    .filter(Boolean).join(" · ") || "仅查看连接授权"
}

const keyChanges = {
  rotate: {
    label: "更新密钥",
    description: "更新成功后旧密钥立即失效。请在客户端换用新密钥。",
    submit: rotateOpenConnectionKey,
  },
  enable: {
    label: "启用密钥",
    description: "启用后，客户端可使用当前密钥调用此连接。",
    submit: (id: string) => setOpenConnectionEnabled(id, true),
  },
  disable: {
    label: "停用密钥",
    description: "停用将阻止新调用。重新启用后可继续使用当前密钥。",
    submit: (id: string) => setOpenConnectionEnabled(id, false),
  },
  remove: {
    label: "删除连接",
    description: "删除后密钥立即失效，连接会从管理列表移除。历史调用和操作回执仍可查询。",
    submit: deleteOpenConnection,
  },
}

type ConnectionPanel = "config" | "reveal" | "rotated" | keyof typeof keyChanges
type KeyResult = { ok: true; key?: string } | { ok: false; error: string }

function ConnectionActions({ connection, onDeleted }: { connection: Connection; onDeleted: () => void }) {
  const router = useRouter()
  const [panel, setPanel] = useState<ConnectionPanel | null>(null)
  const [secret, setSecret] = useState("")
  const [endpoint, setEndpoint] = useState("")
  const [issue, setIssue] = useState("")
  const [pending, start] = useTransition()
  const viewingKey = panel === "reveal" || panel === "rotated"
  const change = panel && panel !== "config" && panel !== "reveal" && panel !== "rotated" ? keyChanges[panel] : null

  function show(next: ConnectionPanel | null) {
    setIssue("")
    setSecret("")
    setPanel(next)
    if (!next && panel === "rotated") router.refresh()
  }

  function submit(request: () => Promise<KeyResult>, failure: string, onSuccess?: () => void) {
    setIssue("")
    start(async () => {
      try {
        const result = await request()
        if (!result.ok) { setIssue(result.error); return }
        if (result.key) {
          setSecret(result.key)
          setPanel(panel === "rotate" ? "rotated" : "reveal")
        } else {
          show(null)
          onSuccess?.()
        }
      } catch {
        setIssue(failure)
      }
    })
  }

  return <>
    <div className="flex flex-wrap items-center gap-2">
      {!connection.revokedAt && <>
        <Button size="sm" variant="outline" onClick={() => {
          setEndpoint(new URL(platformPaths.mcp, window.location.origin).href)
          show("config")
        }}><Terminal />接入配置</Button>
        <Link href={platformPaths.admin + "?connectionId=" + connection.id} className={buttonVariants({ variant: "outline", size: "sm" })}>调整权限</Link>
      </>}
      <Link href={platformPaths.admin + "?tab=calls&connectionId=" + connection.id} className="inline-flex items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
        查看调用记录<ArrowUpRight className="size-3.5" aria-hidden="true" />
      </Link>
    </div>
    <div className="space-y-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        {!connection.revokedAt && <>
          <Button size="sm" variant="outline" disabled={!connection.canManageKey || !connection.canRevealKey} onClick={() => {
            show("reveal")
            submit(() => revealOpenConnectionKey(connection.id), "无法查看密钥，请稍后重试。")
          }}><KeyRound />查看密钥</Button>
          <Button size="sm" variant="outline" disabled={!connection.canManageKey} onClick={() => show("rotate")}>更新密钥</Button>
          <Button size="sm" variant="outline" disabled={!!connection.disabledAt && !connection.canManageKey}
            onClick={() => show(connection.disabledAt ? "enable" : "disable")}>
            {connection.disabledAt ? "启用密钥" : "停用密钥"}
          </Button>
        </>}
        <Button size="sm" variant="ghost" className="text-destructive" onClick={() => show("remove")}>删除连接</Button>
      </div>
      {!connection.revokedAt && (!connection.canManageKey
        ? <p className="text-xs text-muted-foreground">查看、更新和启用密钥需要具备该连接的全部业务权限。</p>
        : !connection.canRevealKey && <p className="text-xs text-muted-foreground">原密钥更新后即可重复查看。</p>)}
    </div>
    <Dialog open={panel !== null} onOpenChange={open => { if (!open && !pending) show(null) }}>
      <DialogContent showCloseButton={!pending} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{change?.label ?? (panel === "config" ? "接入配置" : "企业密钥")}</DialogTitle>
          <DialogDescription>{connection.name}</DialogDescription>
        </DialogHeader>
        {panel === "config" && <ConnectionConfig endpoint={endpoint} />}
        {viewingKey && (secret ? <>
          <code className="block select-all rounded-lg border bg-muted p-3 text-sm break-all">{secret}</code>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => show(null)}>关闭</Button>
            <Button onClick={() => copyText(secret)}><Copy />复制密钥</Button>
          </div>
        </> : pending && <p role="status" className="text-sm text-muted-foreground">正在读取密钥…</p>)}
        {change && <>
          <p className="text-sm">{change.description}</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={pending} onClick={() => show(null)}>取消</Button>
            <Button variant={panel === "remove" ? "destructive" : "default"} disabled={pending}
              onClick={() => submit(() => change.submit(connection.id), change.label + "失败，请刷新后重试。", () => {
                if (panel === "remove") onDeleted()
                router.refresh()
              })}>
              {pending ? "处理中…" : "确认" + change.label}
            </Button>
          </div>
        </>}
        {issue && <p role="alert" className="text-sm text-destructive">{issue}</p>}
      </DialogContent>
    </Dialog>
  </>
}

export function Connections({ rows, options, canGrantStock, focusedId }: { rows: Connection[]; options: AppOptions; canGrantStock: boolean; focusedId?: string }) {
  const [selectedId, setSelectedId] = useState(focusedId)
  const selected = rows.find(row => row.id === selectedId) ?? rows[0]
  const [showDetail, setShowDetail] = useState(() => rows.some(row => row.id === focusedId))
  const temuPermissions = selected ? [...options.apps, { id: null, name: "未关联应用的旧授权", enabled: true }].flatMap(app => {
    const actions = selected.appGrants.filter(grant => grant.appId === app.id).map(grant => temuActions[grant.action].title)
    const legacy = selected.legacyAppGrants.filter(grant => grant.appId === app.id)
      .map(grant => `${temuActions[grant.action].title}（${grant.storeCount} 家）`)
    return actions.length || legacy.length ? [{ ...app, actions, legacy }] : []
  }) : []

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
            <td className="py-3 text-xs"><span className={cn("rounded px-1.5 py-1", row.revokedAt || row.disabledAt ? "bg-muted text-muted-foreground" : "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200")}>
              {row.revokedAt ? "已撤销" : row.disabledAt ? "已停用" : "有效"}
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
        {selected.generationUserId ? <div><p className="text-sm">生成归属成员 · {selected.generationMemberName ?? "已停用或移除的成员"}</p>
          <MemberWorksAccess member={options.members.find(m => m.id === selected.generationUserId)} /></div>
          : !selected.revokedAt && options.generation.length > 0 && <BindMember key={selected.id} id={selected.id} options={options} />}
        {temuPermissions.length > 0 && <details className="text-sm">
          <DisclosureSummary className="font-medium">TEMU 应用授权</DisclosureSummary>
          <dl className="mt-2 space-y-2">{temuPermissions.map(app => <div key={app.id ?? "legacy"}>
            <dt className="font-medium">{app.name}{app.enabled ? "" : "（已停用）"}</dt>
            {app.actions.length > 0 && <dd className="text-xs leading-5 text-muted-foreground">{app.actions.join("、")}</dd>}
            {app.legacy.length > 0 && <dd className="text-xs leading-5 text-muted-foreground">{app.id ? "旧店铺授权 · " : ""}{app.legacy.join("、")}</dd>}
          </div>)}</dl>
        </details>}
        <ConnectionActions key={selected.id} connection={selected} onDeleted={() => {
          setSelectedId(undefined)
          setShowDetail(false)
        }} />
      </aside>
    </div>}
  </section>
}
