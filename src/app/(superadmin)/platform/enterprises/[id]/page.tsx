import Link from "next/link"
import { notFound } from "next/navigation"
import { z } from "zod"
import { ArrowLeft, Building2 } from "lucide-react"
import { requireSuperAdmin } from "@/lib/auth/session"
import {
  getEnterpriseDetailAction,
  listEnterpriseMembersAction,
  listEnterpriseTransactionsAction,
  listEnterpriseGroupsAction,
} from "@/server/actions/platform"
import { listSubscriptionPlansAction } from "@/server/actions/platform-plans"
import { listPresetModelsAction } from "@/server/actions/platform-models"
import { listPresetChatModelsAction } from "@/server/actions/platform-chat-models"
import { listVideoModelsForAdmin } from "@/server/actions/video-models"
import { getEnterpriseOperations } from "@/server/services/enterprise-operations"
import { getMemberUsageStats, findUsageMembers, getUsageBreakdown } from "@/server/services/member-stats-service"
import { MemberStatsPanel } from "@/components/admin/member-stats-panel"
import { MemberFilters } from "@/components/admin/member-filters"
import { parseMemberFilters } from "@/lib/admin/member-filters"
import { VideoActivityTable } from "@/components/admin/video-activity-table"
import { VideoBillDetails } from "@/components/admin/video-bill-details"
import { CREDIT_MODULE_OPTIONS, MODULE_LABELS } from "@/lib/admin/table-filters"
import { creditTxTypeEnum } from "@/db/schema"
import { Input } from "@/components/ui/input"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  TablePagination,
  parsePageParam,
  parseQueryParam,
} from "@/components/shared/table-pagination"
import { TableEmpty } from "@/components/shared/table-empty"
import { StatCard } from "@/components/shared/stat-card"
import { PlanBadge } from "@/components/shared/plan-badge"
import { roleLabel } from "@/lib/auth/permissions"
import { formatDateTime, formatDate } from "@/lib/datetime"
import type { ModuleName } from "@/db/schema"
import { EnterpriseEditDialog } from "@/components/superadmin/enterprise-edit-dialog"
import { EnterpriseNavDialog } from "@/components/superadmin/enterprise-nav-dialog"
import { EnterpriseStatusDialog } from "@/components/superadmin/enterprise-status-dialog"
import { EnterpriseMemberCreateDialog } from "@/components/superadmin/enterprise-member-create-dialog"
import { RechargeDialog } from "@/components/superadmin/recharge-dialog"
import { PlanAssignDialog } from "@/components/superadmin/plan-assign-dialog"
import { EnterpriseConcurrencyDialog } from "@/components/superadmin/enterprise-concurrency-dialog"
import { ModulesDialog } from "@/components/superadmin/modules-dialog"
import { MockupConfigDialog } from "@/components/superadmin/mockup-config-dialog"
import { LogisticsConfigDialog } from "@/components/superadmin/logistics-config-dialog"
import { TemuAppManageDialog } from "@/components/superadmin/temu-app-manage-dialog"
import { SelectionProviderDialog } from "@/components/superadmin/selection-provider-dialog"
import { EnterpriseModelConfigDialog } from "@/components/superadmin/enterprise-model-config-dialog"

export const dynamic = "force-dynamic"

const TX_TYPE_LABELS: Record<string, string> = {
  recharge: "充值",
  consumption: "消费",
  refund: "退款",
  adjustment: "调整",
  allocation: "分配下发",
  allocation_deduct: "个人消费",
  allocation_refund: "个人退还",
  selection_deduct: "选品扣费",
  selection_refund: "选品退还",
  plan_grant: "套餐发放",
  video_deduct: "视频预扣",
  video_refund: "视频退还",
}

export default async function EnterpriseDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSuperAdmin()
  const { id } = await params
  const sp = await searchParams
  const page = parsePageParam(sp)
  const basePath = `/platform/enterprises/${id}`
  const tab = ["members", "usage", "config"].find((t) => t === sp.tab) ?? "overview"
  const view = ["ledger", "video"].find((v) => v === sp.view) ?? "stats"
  const filters = parseMemberFilters(sp)
  const from = parseQueryParam(sp, "from")
  const to = parseQueryParam(sp, "to")
  const moduleFilter = parseQueryParam(sp, "module")
  const type = creditTxTypeEnum.enumValues.find((k) => k === sp.type)
  const userId = parseQueryParam(sp, "userId")
  if (userId && !z.uuid().safeParse(userId).success) notFound()

  const detail = await getEnterpriseDetailAction(id)
  if (!detail) notFound()

  const [
    { items: members, total: memberTotal, pageSize: memberPageSize },
    { items: transactions, total: txTotal, netConsumption },
    { items: groups },
    { items: presetModels, total: presetTotal },
    { items: presetChatModels },
    { items: plans },
    presetVideoModels,
    ops,
    stats,
    selectedMember,
  ] = await Promise.all([
    tab === "members" ? listEnterpriseMembersAction({ enterpriseId: id, page, pageSize: 20, ...filters }) : { items: [], total: 0, pageSize: 20 },
    tab === "usage" && view === "ledger" ? listEnterpriseTransactionsAction({ enterpriseId: id, page, pageSize: 20, type, q: filters.q, module: moduleFilter, from, to, userId: userId || undefined }) : { items: [], total: 0, netConsumption: 0 },
    tab === "members" ? listEnterpriseGroupsAction(id) : { items: [] },
    tab === "config" ? listPresetModelsAction({ pageSize: 100 }) : { items: [], total: 0 },
    tab === "config" ? listPresetChatModelsAction({ pageSize: 100 }) : { items: [] },
    tab === "config" ? listSubscriptionPlansAction() : { items: [] },
    tab === "config" ? listVideoModelsForAdmin("platform") : [],
    tab === "overview" ? getEnterpriseOperations(id) : null,
    tab === "usage" && view === "stats" ? getMemberUsageStats(id) : null,
    userId ? findUsageMembers(id, { id: userId }).then((rows) => rows[0]) : undefined,
  ])
  if (userId && !selectedMember) notFound()
  const initialBreakdown = selectedMember && stats
    ? await getUsageBreakdown(id, stats.trend.at(-30)!.day, stats.trend.at(-1)!.day, selectedMember.id) : undefined

  const suspended = detail.status !== "active"
  const visible = (detail.visiblePresetModels as string[]) ?? []
  const visibleChat = (detail.visiblePresetChatModels as string[]) ?? []
  const visibleVideo = detail.visiblePresetVideoModels ?? []
  const allowedVideoNames = presetVideoModels
    .filter((m) => m.isActive && (!visibleVideo.length || visibleVideo.includes(m.id)))
    .map((m) => m.displayName || m.name)

  // 可分配套餐 = 启用中套餐 + 当前套餐（可能已停用，仅供续期）
  const assignablePlans = plans
    .filter((p) => p.isActive)
    .map((p) => ({
      id: p.id,
      name: p.name,
      iconKey: p.iconKey,
      color: p.color,
      creditsPerCycle: p.creditsPerCycle,
      cycleDays: p.cycleDays,
      maxMembers: p.maxMembers,
      isActive: p.isActive,
    }))
  const currentPlan =
    detail.planId && detail.planName
      ? {
          planId: detail.planId,
          planName: detail.planName,
          iconKey: detail.planIconKey ?? "medal",
          color: detail.planColor ?? "#8b5cf6",
          expiresAt: detail.planExpiresAt ?? "",
          isExpired: detail.planIsExpired,
        }
      : null
  if (
    detail.planId &&
    !assignablePlans.some((p) => p.id === detail.planId)
  ) {
    assignablePlans.push({
      id: detail.planId,
      name: detail.planName ?? "",
      iconKey: detail.planIconKey ?? "medal",
      color: detail.planColor ?? "#8b5cf6",
      creditsPerCycle: detail.planCreditsPerCycle ?? 0,
      cycleDays: detail.planCycleDays ?? 30,
      maxMembers: detail.planMaxMembers ?? null,
      isActive: false,
    })
  }

  return (
    <div className="space-y-4">
      {/* 顶部：返回 + 企业标识 + 生命周期操作 */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="icon"
            aria-label="返回企业列表"
            nativeButton={false}
            render={<Link href="/platform/enterprises" />}
          >
            <ArrowLeft className="size-4" />
          </Button>
          <Avatar className="size-10">
            <AvatarImage src={detail.logoUrl ?? undefined} alt={detail.name} />
            <AvatarFallback>
              <Building2 className="size-4 text-muted-foreground" />
            </AvatarFallback>
          </Avatar>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-bold">{detail.name}</h1>
              <Badge variant={suspended ? "destructive" : "default"}>
                {suspended ? "已停用" : "正常"}
              </Badge>
              {detail.isTest && (
                <Badge variant="outline" className="rounded-[4px] px-1 py-0 text-[10px] text-amber-600 dark:text-amber-400">
                  测试
                </Badge>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              slug：<span className="font-mono">{detail.slug}</span> · 创建于{" "}
              {formatDateTime(detail.createdAt)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <EnterpriseEditDialog
            enterpriseId={detail.id}
            enterpriseName={detail.name}
            slug={detail.slug}
            logoUrl={detail.logoUrl}
            size="default"
          />
          <EnterpriseNavDialog
            enterpriseId={detail.id}
            enterpriseName={detail.name}
            isTest={detail.isTest}
            navTitleOverrides={detail.navTitleOverrides ?? {}}
          />
          <EnterpriseStatusDialog
            enterpriseId={detail.id}
            enterpriseName={detail.name}
            status={detail.status}
            size="default"
          />
        </div>
      </div>

      <nav aria-label="企业详情" className="flex flex-wrap gap-1 border-b pb-2">
        {Object.entries({ overview: "概览", members: "成员", usage: "用量与流水", config: "配置" }).map(([key, label]) => (
          <Button key={key} variant={tab === key ? "secondary" : "ghost"} size="sm" nativeButton={false}
            render={<Link href={`${basePath}?tab=${key}`} aria-current={tab === key ? "page" : undefined} />}>{label}</Button>
        ))}
      </nav>
      {tab === "overview" && ops && <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="积分余额" variant="compact">
          {detail.creditsBalance.toLocaleString("zh-CN")}
        </StatCard>
        <StatCard label="订阅套餐" variant="compact">
          {detail.planId && detail.planName ? (
            <PlanBadge
              iconKey={detail.planIconKey}
              color={detail.planColor}
              name={detail.planName}
              isExpired={detail.planIsExpired}
              size="sm"
            />
          ) : (
            "免费版"
          )}
          {detail.planExpiresAt ? (
            <p className="mt-0.5 text-xs font-normal text-muted-foreground">
              到期 {formatDate(detail.planExpiresAt)}
            </p>
          ) : null}
        </StatCard>
        <StatCard label="成员 / 套餐席位" variant="compact">
          {detail.memberCount} / {detail.planMaxMembers ?? "不限"}
        </StatCard>
        <StatCard label="累计生图任务" variant="compact">
          {detail.taskCount}
        </StatCard>
        <StatCard label="并发（生图 / 对话 / 视频）" variant="compact">
          {detail.maxConcurrent} / {detail.chatMaxConcurrent} / {detail.videoMaxConcurrent}
        </StatCard>
        <StatCard label="成员剩余配额合计" variant="compact">{ops.memberBalance.toLocaleString("zh-CN")}</StatCard>
        <StatCard label="近 30 天净消费" variant="compact">{ops.usage.toLocaleString("zh-CN")}</StatCard>
        <StatCard label="累计视频任务" variant="compact"><Link className="underline" href={`${basePath}?tab=usage&view=video`}>{detail.videoCount}</Link>
          <div className="text-xs font-normal text-muted-foreground">进行中 {ops.running} · 待核对 {ops.uncertain} · 失败 {ops.failed}</div></StatCard>
      </div>}

      {/* 成员管理区 */}
      {tab === "members" && <Card>
        <CardHeader>
          <CardTitle className="text-base">成员（{memberTotal}）</CardTitle>
          <CardDescription>
            企业内全部账号；owner 由超管在此创建或指定
          </CardDescription>
          <CardAction>
            <EnterpriseMemberCreateDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
              groups={groups}
            />
          </CardAction>
        </CardHeader>
        <CardContent className="space-y-3">
          <MemberFilters path={basePath} tab="members" filters={filters} groups={groups} />
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>成员</TableHead>
                <TableHead>角色</TableHead>
                <TableHead>权限组</TableHead>
                <TableHead>个人配额</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>最近登录</TableHead>
                <TableHead>查看</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {members.length === 0 ? (
                <TableEmpty colSpan={7} noun="成员" filtered={Object.values(filters).some(Boolean)} />
              ) : null}
              {members.map((m) => {
                const initials = (m.name || m.username)
                  .slice(0, 1)
                  .toUpperCase()
                return (
                  <TableRow key={m.id}>
                    <TableCell>
                      <div className="flex items-center gap-2.5">
                        <Avatar className="size-8">
                          <AvatarImage
                            src={m.image ?? undefined}
                            alt={m.name ?? m.username}
                          />
                          <AvatarFallback className="text-xs">
                            {initials}
                          </AvatarFallback>
                        </Avatar>
                        <div className="min-w-0">
                          <div className="font-mono text-sm">{m.username}</div>
                          <div className="truncate text-xs text-muted-foreground">
                            {m.name}
                          </div>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          m.enterpriseRole === "owner"
                            ? "default"
                            : m.enterpriseRole === "admin"
                              ? "secondary"
                              : "outline"
                        }
                      >
                        {roleLabel(m.enterpriseRole)}
                      </Badge>
                    </TableCell>
                    <TableCell>{m.groupName ?? "—"}</TableCell>
                    <TableCell className="tabular-nums font-medium">
                      {m.creditsBalance.toLocaleString("zh-CN")}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={m.status === "active" ? "default" : "destructive"}
                      >
                        {m.status === "active" ? "正常" : "禁用"}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatDateTime(m.lastLoginAt)}
                    </TableCell>
                    <TableCell><div className="flex gap-2 text-xs underline">
                      <Link href={`${basePath}?tab=usage&userId=${m.id}`}>用量</Link>
                      <Link href={`${basePath}?tab=usage&view=ledger&userId=${m.id}`}>流水</Link>
                    </div></TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </CardContent>
        <TablePagination
          page={page}
          pageSize={memberPageSize}
          total={memberTotal}
          basePath={`/platform/enterprises/${detail.id}`}
          query={{ tab, ...filters }}
        />
      </Card>}

      {/* 积分流水区 */}
      {tab === "usage" && <nav className="flex flex-wrap items-center gap-1" aria-label="用量与流水视图">
        {Object.entries({ stats: "消耗分析", ledger: "积分流水", video: "视频任务与账单" }).map(([key, label]) => (
          <Button key={key} variant={view === key ? "secondary" : "outline"} size="sm" nativeButton={false}
            render={<Link href={`${basePath}?tab=usage&view=${key}${userId ? `&userId=${userId}` : ""}`} />}>{label}</Button>
        ))}
        {selectedMember && <Link className="text-sm underline" href={`${basePath}?tab=usage&view=${view}`}>{selectedMember.username} · 查看全企业</Link>}
      </nav>}
      {stats && <MemberStatsPanel key={userId || "all"} data={stats} platformEnterpriseId={id} initialMember={selectedMember} initialBreakdown={initialBreakdown} />}
      {tab === "usage" && view === "video" && <VideoActivityTable enterpriseId={id} page={page} basePath={basePath}
        query={{ tab, view, userId }} userId={userId || undefined} />}
      {tab === "usage" && view === "ledger" && <Card>
        <CardHeader>
          <CardTitle className="text-base">积分流水</CardTitle>
          <CardDescription>筛选范围共 {txTotal} 条，净扣款 {netConsumption.toLocaleString("zh-CN")} 积分（已减退款）</CardDescription>
          <CardAction>
            <RechargeDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
            />
          </CardAction>
        </CardHeader>
        <CardContent className="space-y-3">
          <form className="flex flex-wrap items-center gap-2" action={basePath}>
            <input type="hidden" name="tab" value="usage" /><input type="hidden" name="view" value="ledger" />
            {userId && <input type="hidden" name="userId" value={userId} />}
            <Input aria-label="成员关键词" className="w-40" name="q" defaultValue={filters.q} placeholder="成员昵称或账号" />
            <select aria-label="流水类型" name="type" defaultValue={type} className="h-8 rounded border bg-background px-2 text-sm">
              <option value="">全部类型</option>{Object.entries(TX_TYPE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <select aria-label="流水模块" name="module" defaultValue={moduleFilter} className="h-8 rounded border bg-background px-2 text-sm">
              <option value="">全部模块</option>{CREDIT_MODULE_OPTIONS.map((k) => <option key={k} value={k}>{MODULE_LABELS[k]}</option>)}
            </select>
            <Input aria-label="开始日期" className="w-auto" type="date" name="from" defaultValue={from} />
            <Input aria-label="结束日期" className="w-auto" type="date" name="to" defaultValue={to} />
            <Button variant="outline" type="submit">筛选</Button>
          </form>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>时间</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>变动</TableHead>
                <TableHead>变动后余额</TableHead>
                <TableHead>触发者</TableHead>
                <TableHead>备注</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {transactions.length === 0 ? (
                <TableEmpty colSpan={6} noun="流水" />
              ) : null}
              {transactions.map((t) => (
                <TableRow key={t.id}>
                  <TableCell className="text-xs text-muted-foreground">
                    {formatDateTime(t.createdAt)}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className="text-xs">
                      {TX_TYPE_LABELS[t.type] ?? t.type}
                    </Badge>
                  </TableCell>
                  <TableCell
                    className={`tabular-nums font-medium ${
                      t.amount >= 0 ? "text-emerald-600" : "text-destructive"
                    }`}
                  >
                    {t.amount >= 0 ? "+" : ""}
                    {t.amount.toLocaleString("zh-CN")}
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {t.balanceAfter.toLocaleString("zh-CN")}
                  </TableCell>
                  <TableCell className="text-sm">{t.userName ?? "—"}</TableCell>
                  <TableCell className="max-w-64 whitespace-normal text-xs text-muted-foreground">
                    <p className="line-clamp-2">{t.remark ?? "—"}</p>
                    {t.videoBill && <VideoBillDetails bill={t.videoBill} />}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
        <TablePagination page={page} pageSize={20} total={txTotal} basePath={basePath} query={{ tab, view, type, q: filters.q, from, to, module: moduleFilter, userId }} />
      </Card>}

      {/* 配置区：列表行原有 7 个弹窗全部集中于此 */}
      {tab === "config" && <Card>
        <CardHeader>
          <CardTitle className="text-base">企业配置</CardTitle>
          <CardDescription>
            套餐 / 充值 / 并发 / 模块开关 / 样机服务 / 物流查询 / TEMU 凭证 / 选品凭证 / 模型权限
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap gap-2">
            <PlanAssignDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
              current={currentPlan}
              plans={assignablePlans}
            />
            <RechargeDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
            />
            <EnterpriseConcurrencyDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
              maxConcurrent={detail.maxConcurrent}
              chatMaxConcurrent={detail.chatMaxConcurrent}
              videoMaxConcurrent={detail.videoMaxConcurrent}
            />
            <ModulesDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
              currentModules={detail.enabledModules as ModuleName[]}
            />
            <MockupConfigDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
            />
            <LogisticsConfigDialog enterpriseId={detail.id} enterpriseName={detail.name} />
            <TemuAppManageDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
            />
            <SelectionProviderDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
            />
            <EnterpriseModelConfigDialog
              enterpriseId={detail.id}
              enterpriseName={detail.name}
              allowCustomModels={detail.allowCustomModels}
              visiblePresetModels={visible}
              presetModels={presetModels}
              visiblePresetChatModels={visibleChat}
              presetChatModels={presetChatModels}
              visiblePresetVideoModels={detail.visiblePresetVideoModels ?? []}
              presetVideoModels={presetVideoModels.map((m) => ({ id: m.id, name: m.name, displayName: m.displayName || m.name }))}
            />
          </div>
          <dl className="mt-4 grid gap-3 rounded-lg border bg-muted/20 p-3 text-sm sm:grid-cols-2">
            <div><dt className="text-muted-foreground">视频生成模块</dt><dd>{detail.enabledModules.includes("video") ? "已开通" : "未开通"} · 并发 {detail.videoMaxConcurrent}</dd></div>
            <div><dt className="text-muted-foreground">企业自配置模型</dt><dd>{detail.allowCustomModels ? "允许" : "关闭"}</dd></div>
            <div><dt className="text-muted-foreground">预置生图模型可见范围</dt><dd>{visible.length > 0 ? `${visible.length}/${presetTotal}` : `全部 ${presetTotal}`}</dd></div>
            <div><dt className="text-muted-foreground">授权且启用的平台视频模型</dt><dd>{allowedVideoNames.join("、") || "暂无"}</dd></div>
          </dl>
        </CardContent>
      </Card>}
    </div>
  )
}
