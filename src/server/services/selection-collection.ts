import { and, desc, eq, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { selectionTasks } from "@/db/schema"
import { buildActorInput } from "@/lib/selection/input-builders"
import {
  estimateCredits,
  isSelectionPlatform,
  SELECTION_PLATFORM_CONFIGS,
} from "@/lib/selection/platforms"
import { resolveSelectionToken } from "@/lib/selection/provider-config"
import { deductUserCredits, CreditsInsufficientError } from "./credits-service"
import { ensureSelectionObject } from "./selection-objects"

/** The caller supplies authenticated tenant/payer; no client-selected payer is accepted. */
export async function createObjectCollection(input: {
  enterpriseId: string
  userId: string
  platform: string
  url: string
  externalId?: string | null
  title?: string | null
  country?: string | null
  maxReviews?: number
  taskType?: "review" | "monitor"
  monitorId?: string | null
}) {
  if (!isSelectionPlatform(input.platform)) return { ok: false as const, error: "不支持的平台" }
  const type = input.taskType ?? "review"
  const config = SELECTION_PLATFORM_CONFIGS[input.platform]
  const mon = config.monitor
  if (!(type === "review" ? mon?.reviewActorId : mon?.metricsActorId))
    return { ok: false as const, error: `该平台暂不支持${type === "review" ? "评论" : "指标"}抓取` }
  const object = await ensureSelectionObject(input)
  const maxResults =
    type === "monitor" ? 1 : Math.min(input.maxReviews ?? 200, mon!.reviewMaxPerTask)
  const estimatedCredits = estimateCredits(input.platform, type, maxResults)
  const cred = await resolveSelectionToken({ enterpriseId: input.enterpriseId })
  if (!cred) return { ok: false as const, error: "请联系管理员配置 Apify 抓取凭证" }
  const params = {
    targetUrl: object.canonicalUrl,
    externalId: input.externalId ?? "",
    targetTitle: input.title ?? "",
    country: input.country ?? "",
    reviewMax: maxResults,
    reviewSort: "recent",
    objectId: object.id,
  }
  let built
  try {
    built = buildActorInput({ platform: input.platform, taskType: type, params, maxResults })
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : "目标参数无效" }
  }
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${input.enterpriseId + ":object:" + object.canonicalUrl}))`,
      )
      const [recent] = await tx
        .select()
        .from(selectionTasks)
        .where(
          and(
            eq(selectionTasks.enterpriseId, input.enterpriseId),
            eq(selectionTasks.platform, input.platform),
            eq(selectionTasks.taskType, type),
            sql`${selectionTasks.searchParams}->>'targetUrl' = ${object.canonicalUrl}`,
            sql`(${selectionTasks.status}::text in ('queued','processing') or (${selectionTasks.status}::text = 'completed' and ${selectionTasks.createdAt} > now() - interval '1 hour'))`,
          ),
        )
        .orderBy(
          sql`case when ${selectionTasks.status}::text in ('queued','processing') then 0 else 1 end`,
          desc(selectionTasks.createdAt),
        )
        .limit(1)
      if (recent && ["queued", "processing"].includes(recent.status))
        return { ok: false as const, error: "该对象已有同类任务在执行或排队，请稍候" }
      if (recent?.status === "completed" && recent.createdAt.getTime() > Date.now() - 3600_000)
        return { ok: false as const, error: "该对象一小时内已更新，可直接查看数据或重新分析" }
      const [task] = await tx
        .insert(selectionTasks)
        .values({
          enterpriseId: input.enterpriseId,
          userId: input.userId,
          platform: input.platform,
          taskType: type,
          actorId: built.actorId,
          actorInput: built.runInput,
          actorOptions: { timeoutSecs: built.timeoutSecs, memoryMB: built.memoryMB },
          adapterVersion: "workspace-v1",
          searchParams: params,
          keyword: (input.title || object.canonicalUrl).slice(0, 255),
          country: input.country,
          providerId: cred.providerId,
          maxResults,
          estimatedCredits,
          monitorId: input.monitorId,
          trigger: "manual",
        })
        .returning()
      await deductUserCredits({
        enterpriseId: input.enterpriseId,
        userId: input.userId,
        amount: estimatedCredits,
        taskId: task!.id,
        type: "selection_deduct",
        remark: `${type === "review" ? "评论" : "指标"}抓取：${config.label} × ${maxResults}`,
        tx,
      })
      return {
        ok: true as const,
        taskId: task!.id,
        objectId: object.id,
        maxReviews: maxResults,
        estimatedCredits,
      }
    })
  } catch (err) {
    if (err instanceof CreditsInsufficientError)
      return { ok: false as const, error: `个人积分不足：本次需要 ${estimatedCredits} 积分` }
    throw err
  }
}
