import { and, desc, eq, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { chatMessages, enterprises, generationTasks, selectionTasks, users, videoTasks } from "@/db/schema"

/** 近三十个上海自然日（含今天），与企业消耗占比的默认时间范围一致。 */
export function usageLast30Days() {
  // Keep the correlated id qualified even in Drizzle's single-table projection.
  const enterpriseId = sql`${enterprises}.${sql.identifier(enterprises.id.name)}`
  const from = sql`((current_timestamp at time zone 'Asia/Shanghai')::date - 29) at time zone 'Asia/Shanghai'`
  return sql<number>`(
    coalesce((select sum(${generationTasks.creditsCharged}) from ${generationTasks} where ${generationTasks.enterpriseId}=${enterpriseId} and ${generationTasks.createdAt} >= ${from}),0)
    + coalesce((select sum(${chatMessages.costCenticredits}) from ${chatMessages} where ${chatMessages.enterpriseId}=${enterpriseId} and ${chatMessages.createdAt} >= ${from}),0) / 100.0
    + coalesce((select sum(${selectionTasks.actualCredits}) from ${selectionTasks} where ${selectionTasks.enterpriseId}=${enterpriseId} and ${selectionTasks.createdAt} >= ${from}),0)
    + coalesce((select sum(${videoTasks.actualCredits}) from ${videoTasks} where ${videoTasks.enterpriseId}=${enterpriseId} and ${videoTasks.createdAt} >= ${from}),0)
  )`.mapWith(Number)
}

export async function getEnterpriseOperations(enterpriseId: string) {
  const [row] = await db.select({
    balance: enterprises.creditsBalance,
    memberBalance: sql<number>`(select coalesce(sum(${users.creditsBalance}),0) from ${users} where ${users.enterpriseId}=${enterpriseId})`.mapWith(Number),
    usage: usageLast30Days(),
  }).from(enterprises).where(eq(enterprises.id, enterpriseId))
  const states = await db.select({ status: videoTasks.status, count: sql<number>`count(*)::int` })
    .from(videoTasks).where(eq(videoTasks.enterpriseId, enterpriseId)).groupBy(videoTasks.status)
  const count = (statuses: string[]) => states.reduce((n, row) => n + (statuses.includes(row.status) ? row.count : 0), 0)
  return {
    balance: row?.balance ?? 0, memberBalance: row?.memberBalance ?? 0, usage: row?.usage ?? 0,
    running: count(["queued", "submitting", "processing", "transferring"]),
    uncertain: count(["uncertain"]), failed: count(["failed"]), completed: count(["completed"]),
  }
}

export const VIDEO_STATUS_LABELS = {
  queued: "排队", submitting: "提交中", processing: "生成中", transferring: "转存中",
  uncertain: "待核对", completed: "已完成", failed: "失败", cancelled: "已取消",
}

export async function listEnterpriseVideoActivity(enterpriseId: string, page: number, userId?: string) {
  const where = and(eq(videoTasks.enterpriseId, enterpriseId), userId ? eq(videoTasks.userId, userId) : undefined)
  // 运营界面使用列白名单；第三方原始错误、提示词、素材和成片均不进入客户端响应。
  const [items, [{ total }]] = await Promise.all([
    db.select({
      id: videoTasks.id, username: users.username, model: videoTasks.modelName, status: videoTasks.status,
      requestedSeconds: videoTasks.requestedSeconds, actualSeconds: videoTasks.actualSeconds,
      requestedResolution: videoTasks.requestedResolution, actualResolution: videoTasks.actualResolution,
      estimated: videoTasks.estimatedCredits, actual: videoTasks.actualCredits, createdAt: videoTasks.createdAt,
      errorCategory: sql<string | null>`case
        when ${videoTasks.error} is null then null
        when ${videoTasks.error} ~* 'timeout|超时|network|网络' then '连接或响应超时'
        when ${videoTasks.error} ~* 'resolution|duration|时长|分辨率' then '输出规格异常'
        when ${videoTasks.error} ~* 'transfer|storage|转存|存储' then '成片转存异常'
        when ${videoTasks.error} ~* 'auth|密钥|鉴权' then '模型鉴权失败'
        else '服务处理异常' end`,
    }).from(videoTasks).leftJoin(users, and(eq(users.id, videoTasks.userId), eq(users.enterpriseId, enterpriseId)))
      .where(where).orderBy(desc(videoTasks.createdAt), desc(videoTasks.id)).limit(20).offset((page - 1) * 20),
    db.select({ total: sql<number>`count(*)::int` }).from(videoTasks).where(where),
  ])
  return { items, total }
}
