import { getCurrentEnterpriseScope, requireEnterpriseAdmin } from "@/lib/auth/session"
import { findUsageMembers, getMemberUsageStats, getUsageBreakdown } from "@/server/services/member-stats-service"
import { notFound } from "next/navigation"
import { z } from "zod"
import { MemberStatsPanel } from "@/components/admin/member-stats-panel"

export const dynamic = "force-dynamic"

/**
 * 企业管理 · 数据看板：成员 / 积分消耗统计面板
 * （KPI、近 30 天趋势、模块占比、成员排行）。
 */
export default async function AdminStatsPage({ searchParams }: {
  searchParams: Promise<{ userId?: string }>
}) {
  const { enterpriseId } = getCurrentEnterpriseScope(await requireEnterpriseAdmin())
  const { userId } = await searchParams
  if (userId && !z.uuid().safeParse(userId).success) notFound()
  const [stats, member] = await Promise.all([
    getMemberUsageStats(enterpriseId),
    userId ? findUsageMembers(enterpriseId, { id: userId }).then((m) => m[0]) : undefined,
  ])
  if (userId && !member) notFound()
  const filtered = member ? await getUsageBreakdown(enterpriseId, stats.trend.at(-30)!.day, stats.trend.at(-1)!.day, member.id) : undefined
  return <MemberStatsPanel key={userId ?? "all"} data={stats} initialMember={member} initialBreakdown={filtered} />
}
