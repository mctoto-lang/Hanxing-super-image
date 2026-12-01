import { requireEnterpriseAdmin } from "@/lib/auth/session"
import { listTransactionsAction } from "@/server/actions/credits"
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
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
import { formatDateTime } from "@/lib/datetime"
import { AdminListFilters } from "@/components/admin/admin-list-filters"
import { VideoBillDetails } from "@/components/admin/video-bill-details"
import Link from "next/link"
import { notFound } from "next/navigation"
import { z } from "zod"
import { findUsageMembers } from "@/server/services/member-stats-service"
import {
  CREDIT_MODULE_OPTIONS,
  MODULE_LABELS,
  filterQuery,
} from "@/lib/admin/table-filters"

export const dynamic = "force-dynamic"

const TYPE_LABELS: Record<string, string> = {
  recharge: "充值",
  consumption: "消费",
  refund: "退款",
  adjustment: "调整",
  allocation: "分配下发",
  allocation_deduct: "个人消费",
  allocation_refund: "个人退还",
  plan_grant: "套餐发放",
  selection_deduct: "选品预扣",
  selection_refund: "选品退还",
  video_deduct: "视频预扣",
  video_refund: "视频退还",
}

const TYPE_VARIANTS: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  recharge: "default",
  consumption: "secondary",
  refund: "outline",
  adjustment: "outline",
  allocation: "secondary",
  allocation_deduct: "secondary",
  allocation_refund: "outline",
  plan_grant: "default",
}

/** 模块列：source（生图任务）→ 中文；备注前缀识别 AI 对话；其余显示 — */
function moduleLabelOf(t: { source: string | null; remark: string | null }): string {
  if (t.source) return MODULE_LABELS[t.source] ?? t.source
  if (t.remark?.startsWith("AI 对话")) return "AI 对话"
  return "—"
}

export default async function AdminCreditsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireEnterpriseAdmin()
  const sp = await searchParams
  const page = parsePageParam(sp)
  const q = parseQueryParam(sp, "q")
  const moduleFilter = parseQueryParam(sp, "module")
  const from = parseQueryParam(sp, "from")
  const to = parseQueryParam(sp, "to")
  const userId = parseQueryParam(sp, "userId")
  if (userId && !z.uuid().safeParse(userId).success) notFound()
  const selectedMember = userId && ctx.enterprise
    ? (await findUsageMembers(ctx.enterprise.id, { id: userId }))[0] : undefined
  if (userId && !selectedMember) notFound()
  const { items: transactions, total, netConsumption, pageSize: actionPageSize } =
    await listTransactionsAction({
      page,
      pageSize: 20,
      q,
      userId,
      module: moduleFilter,
      from,
      to,
    })


  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard label="企业积分池余额">
          {ctx.enterprise?.creditsBalance.toLocaleString("zh-CN")}
        </StatCard>
        <StatCard label="我的个人配额">
          {ctx.user.creditsBalance.toLocaleString("zh-CN")}
        </StatCard>
        <StatCard label="筛选范围净扣款（已减退款）">
          {netConsumption.toLocaleString("zh-CN")}
        </StatCard>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">流水记录</CardTitle>
          {selectedMember && <Link className="text-sm underline" href="/admin/credits">{selectedMember.username} · 查看全部成员</Link>}
          <CardAction>
            <AdminListFilters
              basePath="/admin/credits"
              q={q}
              module={moduleFilter}
              from={from}
              to={to}
              moduleOptions={CREDIT_MODULE_OPTIONS}
            />
          </CardAction>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>用户</TableHead>
                <TableHead>模块</TableHead>
                <TableHead>明细</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>积分消耗</TableHead>
                <TableHead>时间</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {transactions.map((t) => (
                <TableRow key={t.id}>
                  <TableCell className="font-medium">
                    {t.userName ?? "—"}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {moduleLabelOf(t)}
                  </TableCell>
                  <TableCell className="max-w-[280px] whitespace-normal text-sm text-muted-foreground">
                    <p className="line-clamp-2">{t.remark ?? "—"}</p>
                    {t.videoBill && <VideoBillDetails bill={t.videoBill} />}
                  </TableCell>
                  <TableCell>
                    <Badge variant={TYPE_VARIANTS[t.type] ?? "outline"}>
                      {TYPE_LABELS[t.type] ?? t.type}
                    </Badge>
                  </TableCell>
                  <TableCell
                    className={`font-medium tabular-nums ${
                      t.amount > 0 ? "text-emerald-500" : "text-destructive"
                    }`}
                  >
                    {t.amount > 0 ? "+" : ""}
                    {t.amount.toLocaleString("zh-CN")}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {formatDateTime(t.createdAt)}
                  </TableCell>
                </TableRow>
              ))}
              {transactions.length === 0 ? (
                <TableEmpty
                  colSpan={6}
                  noun="流水记录"
                  filtered={!!(q || moduleFilter || from || to)}
                />
              ) : null}
            </TableBody>
          </Table>
        </CardContent>
        <TablePagination
          page={page}
          pageSize={actionPageSize}
          total={total}
          basePath="/admin/credits"
          query={filterQuery({ q, module: moduleFilter, from, to, userId })}
        />
      </Card>
    </div>
  )
}
