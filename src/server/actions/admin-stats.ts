"use server"

import {
  requireEnterpriseAdmin,
  requireSuperAdmin,
  getCurrentEnterpriseScope,
} from "@/lib/auth/session"
import {
  getMemberUsageStats,
  findUsageMembers,
  getUsageBreakdown,
  normalizeBreakdownRange,
  type MemberUsageStats,
  type UsageBreakdown,
} from "@/server/services/member-stats-service"
import { z } from "zod"

type BreakdownInput = { from: string; to: string; userId?: string }

async function scopedBreakdown(enterpriseId: string, input: BreakdownInput) {
  if (input.userId !== undefined) {
    if (!z.uuid().safeParse(input.userId).success ||
        !(await findUsageMembers(enterpriseId, { id: input.userId })).length) {
      throw new Error("找不到所选成员")
    }
  }
  const { from, to } = normalizeBreakdownRange(input.from, input.to)
  return getUsageBreakdown(enterpriseId, from, to, input.userId)
}

/** 成员管理数据面板聚合（企业管理员，企业范围） */
export async function getMemberUsageStatsAction(): Promise<MemberUsageStats> {
  const ctx = await requireEnterpriseAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  return getMemberUsageStats(enterpriseId)
}

/**
 * 数据看板明细（模块 / 模型 / 成员消耗），按日期范围聚合。
 * 日期为 YYYY-MM-DD（统计口径时区），服务端做格式与跨度收敛。
 */
export async function getUsageBreakdownAction(input: BreakdownInput): Promise<UsageBreakdown> {
  const ctx = await requireEnterpriseAdmin()
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  return scopedBreakdown(enterpriseId, input)
}

export async function getPlatformUsageBreakdownAction(enterpriseId: string, input: BreakdownInput) {
  await requireSuperAdmin()
  return scopedBreakdown(z.uuid().parse(enterpriseId), input)
}

export async function searchUsageMembersAction(q: string) {
  const ctx = await requireEnterpriseAdmin()
  return findUsageMembers(getCurrentEnterpriseScope(ctx).enterpriseId, { q })
}

export async function searchPlatformUsageMembersAction(enterpriseId: string, q: string) {
  await requireSuperAdmin()
  return findUsageMembers(z.uuid().parse(enterpriseId), { q })
}
