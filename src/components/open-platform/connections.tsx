"use client"

import { PageTabs } from "@/components/shared/page-tabs"
import { inboundWarning, inboundNotice, receiptRequestScope } from "@/lib/open-platform/mcp-business"
import { ReviewSettings, type ReceiptSettings } from "./receipt-settings"
import { useWorkspaceGuard, type PlatformTab } from "./workspace-navigation"
import type { permissionSummary } from "@/server/services/open-platform/permission-summary"
import { Checkbox } from "@/components/ui/checkbox"
import Form from "next/form"
import Link from "next/link"
import { connectionHref, connectionState, connectionStates } from "@/lib/open-platform/connection-list"
import { useSyncExternalStore, useState, useTransition, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { ArrowLeft, Cable, Copy, History, KeyRound, Plus, Search, ShieldCheck, Terminal } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { generationLabels, type GenerationKind } from "@/lib/open-platform/generation-catalog"
import { managedInventoryScopes, platformPaths, stdioClientConfig } from "@/lib/open-platform/catalog"
import {
  bindOpenGenerationMember, createOpenConnection, deleteOpenConnection, revealOpenConnectionKey, revokeOpenConnection, rotateOpenConnectionKey,
  setOpenConnectionEnabled, type listOpenConnections, type listOpenTemuAppOptions,
} from "@/server/actions/open-platform"
import { changeLogistics, logisticsHistory } from "@/lib/open-platform/shipment-logistics"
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
  return <div className="min-w-0 divide-y text-sm">
    <section className="grid min-w-0 gap-3 py-4 sm:grid-cols-[9rem_minmax(0,1fr)] sm:items-start">
      <h3 className="flex items-center gap-2 font-medium"><Cable className="size-4 text-violet-500" />远程 MCP</h3>
      <div className="min-w-0 space-y-2">
        <p className="text-muted-foreground">在客户端选择 Streamable HTTP，填写下方地址。将当前连接的密钥单独填入 Bearer 凭证设置。</p>
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/60 p-2 pl-3">
          <code className="min-w-0 flex-1 basis-52 select-all break-all text-xs">{endpoint}</code>
          <Button variant="outline" size="sm" onClick={() => copyText(endpoint)}><Copy />复制完整地址</Button>
        </div>
      </div>
    </section>
    <section className="grid min-w-0 gap-3 py-4 sm:grid-cols-[9rem_minmax(0,1fr)] sm:items-start">
      <h3 className="flex items-center gap-2 font-medium"><Terminal className="size-4 text-violet-500" />本地 stdio</h3>
      <div className="min-w-0 space-y-2">
        <p className="text-muted-foreground">下载连接器，使用 Node.js 22.18 或更高版本运行 .mts 文件。复制模板后将路径改为实际位置，并在客户端设置 STARCHART_API_KEY。</p>
        <pre className="whitespace-pre-wrap break-all rounded-lg bg-muted/60 p-3 text-xs">{stdioClientConfig(endpoint)}</pre>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" size="sm" onClick={() => copyText(stdioClientConfig(endpoint))}><Copy />复制 stdio 配置</Button>
          <a className="text-primary underline underline-offset-4" href={platformPaths.connector} download>下载本地连接器</a>
        </div>
      </div>
    </section>
    <p className="pt-4 text-xs leading-5 text-muted-foreground">保存配置后重连客户端，使用 tools/list 查看可用工具，再用 access_get_scope 核对连接与店铺授权。模板不含真实密钥。</p>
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
        if (result.ok) { toast.success("成员已固定绑定，请在工具权限中选择生成权限"); router.refresh() }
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
          <DialogDescription>{endpoint ? name : secret ? "请在客户端的凭证设置中使用此密钥。也可在连接详情中再次查看。" : "为连接命名，并选择允许执行的动作。创建后可在工具权限中调整。"}</DialogDescription>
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
            <legend className="px-1 text-sm font-medium">库存与生产管理</legend>
            {managedInventoryScopes.map(option => <label key={option.value} className="flex min-h-8 items-center gap-2 text-sm">
              <Checkbox checked={scopes.includes(option.value)}
                onCheckedChange={checked => {
                  setScopes(previous => checked ? [...previous, option.value] : previous.filter(scope => scope !== option.value))
                }} />
              {option.label}
              {option.value === "inventory.replenishment.read" && <span className="text-xs text-muted-foreground">需查询库存 · 企业多店汇总</span>}
            </label>)}
            {inboundWarning(scopes) && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{inboundNotice}</p>}
            {scopes.includes(receiptRequestScope) && <p className="text-xs text-muted-foreground">创建后请在连接详情指定收货确认人。</p>}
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
                <span>{temuActions[action].title}
                  {action === changeLogistics && <span className="block text-xs text-muted-foreground">含比价和整批提交，需同店查询发货单</span>}
                  {action === logisticsHistory && <span className="block text-xs text-muted-foreground">可查本企业同店其他连接的改约及新旧运单，仅限只读</span>}
                </span>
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
    description: "停用将阻止新调用并暂停收货审批。重新启用后可继续使用当前密钥。",
    submit: (id: string) => setOpenConnectionEnabled(id, false),
  },
  revoke: {
    label: "撤销密钥",
    description: "永久撤销此密钥，同时使待确认的生产收货申请失效。连接和历史调用仍会保留。若只想暂停，请选择停用密钥。",
    submit: revokeOpenConnection,
  },
  remove: {
    label: "删除连接",
    description: "删除后密钥和待确认的生产收货申请立即失效，连接会从管理列表移除。历史调用和操作回执仍可查询。",
    submit: deleteOpenConnection,
  },
}

type ConnectionPanel = "reveal" | "rotated" | keyof typeof keyChanges
type KeyResult = { ok: true; key?: string } | { ok: false; error: string }

function ConnectionActions({ connection, onDeleted }: { connection: Connection; onDeleted: () => void }) {
  const router = useRouter()
  const [panel, setPanel] = useState<ConnectionPanel | null>(null)
  const [secret, setSecret] = useState("")
  const [issue, setIssue] = useState("")
  const [pending, start] = useTransition()
  const viewingKey = panel === "reveal" || panel === "rotated"
  const change = panel && panel !== "reveal" && panel !== "rotated" ? keyChanges[panel] : null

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
          <Button size="sm" variant="ghost" className="text-destructive" onClick={() => show("revoke")}>撤销密钥</Button>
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
          <DialogTitle>{change?.label ?? "企业密钥"}</DialogTitle>
          <DialogDescription>{connection.name}</DialogDescription>
        </DialogHeader>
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
            <Button variant={panel === "remove" || panel === "revoke" ? "destructive" : "default"} disabled={pending}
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

const subscribe = () => () => {}
export function ConnectionFilters({ filters, history, children }: {
  filters: Record<string, string>; history: string; children: ReactNode
}) {
  const [q, setQ] = useState(filters.q ?? "")
  const [status, setStatus] = useState(filters.status ?? "")
  const router = useRouter()
  return <div className="flex flex-wrap items-end justify-between gap-3">
    <Form action={platformPaths.admin} aria-label="筛选企业连接" className="flex min-w-0 flex-1 basis-[31rem] flex-wrap items-end gap-2">
      <label className="grid min-w-0 flex-1 basis-44 gap-1.5 text-xs font-medium text-muted-foreground sm:max-w-72">连接名称
        <Input name="q" value={q} onChange={e => setQ(e.target.value)} placeholder="搜索连接名称" maxLength={80} className="text-foreground" />
      </label>
      <div className="grid min-w-0 basis-32 gap-1.5">
        <label htmlFor="connection-status" className="text-xs font-medium text-muted-foreground">连接状态</label>
        <Select name="status" items={connectionStates} value={status} onValueChange={v => setStatus(v ?? "")}>
          <SelectTrigger id="connection-status" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>{connectionStates.map(item =>
            <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <div className="flex items-center gap-1">
        <Button type="submit"><Search />查询</Button>
        <Button type="button" variant="ghost" onClick={() => { setQ(""); setStatus(""); router.push(platformPaths.admin) }}>重置</Button>
      </div>
    </Form>
    <div className="flex min-h-9 items-center gap-3">
      <Link href={history} className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><History className="size-4" />全部记录</Link>
      {children}
    </div>
  </div>
}

export function Connections({ selected, options, tab, children, summary, reviewers, back, origin }: {
  selected: Connection
  options: AppOptions
  tab: PlatformTab
  children: ReactNode
  summary: Awaited<ReturnType<typeof permissionSummary>> | null
  reviewers: ReceiptSettings | null
  back: string
  origin: Record<string, string>
}) {
  const router = useRouter()
  const guard = useWorkspaceGuard()
  const endpoint = useSyncExternalStore(subscribe, () => location.origin + platformPaths.mcp, () => platformPaths.mcp)
  const tabs = [
    { value: "permissions", label: "工具权限", icon: <ShieldCheck className="size-4" /> },
    { value: "connections", label: "接入配置", icon: <Terminal className="size-4" /> },
    { value: "calls", label: "调用记录", icon: <History className="size-4" /> },
  ].map(item => ({ ...item, href: connectionHref(origin, item.value, selected.id) }))
  return <section className="min-w-0 space-y-4" aria-label="连接详情">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Link href={back} onNavigate={e => guard(back, e)} className="inline-flex items-center gap-1 border-r pr-3 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" />返回连接列表
        </Link>
        <h2 className="break-all text-lg font-semibold">{selected.name}</h2>
        <span className={cn("rounded-md px-2 py-0.5 text-xs", selected.disabledAt || selected.revokedAt ? "bg-muted text-muted-foreground" : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300")}>
          {connectionState(selected).label}
        </span>
        {summary && <span className="text-xs text-muted-foreground">客户端可见 {summary.visible.length} 个工具</span>}
      </div>
      {reviewers && !selected.revokedAt && <ReviewSettings id={selected.id} name={selected.name} settings={reviewers} enabled={selected.scopes.includes(receiptRequestScope)} />}
    </header>
    <PageTabs tabs={tabs} value={tab} onNavigate={guard} />
    {tab === "connections" && <div className="min-w-0 space-y-4 rounded-xl border bg-card px-4 pb-4">
      {!selected.revokedAt && <ConnectionConfig endpoint={endpoint} />}
      <p className="pt-3 text-xs text-muted-foreground">签发于 {selected.createdAt.toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" })}</p>
      <ConnectionActions connection={selected} onDeleted={() => router.replace(back)} />
    </div>}
    {tab === "permissions" && (selected.generationUserId ? <details className="text-sm text-muted-foreground">
      <summary className="cursor-pointer">生成归属 · {selected.generationMemberName ?? "成员已移除"}</summary>
      <MemberWorksAccess member={options.members.find(m => m.id === selected.generationUserId)} /></details>
      : !selected.revokedAt && options.generation.length > 0 && <div className="max-w-sm"><BindMember id={selected.id} options={options} /></div>)}
    {children}
  </section>
}
