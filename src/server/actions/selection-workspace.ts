"use server"

import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm"
import { z } from "zod"
import ExcelJS from "exceljs"
import { db } from "@/db/client"
import {
  selectionObjects,
  selectionAnalysisJobs,
  selectionReviews,
  selectionMonitors,
  selectionTasks,
  selectionAiSummaries,
} from "@/db/schema"
import { requireEnterpriseContext } from "@/lib/auth/session"
import { THEME_LABELS } from "@/lib/selection/workspace-types"
import { isCalendarDate } from "@/lib/selection/pool-url"
import { resolveMonitorTarget } from "@/lib/selection/monitor-target"
import { enqueueSelectionAnalysis, loadObjectReviews } from "@/server/services/selection-analysis"
import { ensureSelectionObject, objectFromResult } from "@/server/services/selection-objects"
import { createObjectCollection } from "@/server/services/selection-collection"
import { monitorChangeEvents } from "@/lib/selection/monitor-events"

async function context() {
  const ctx = await requireEnterpriseContext()
  if (!ctx.canAccess("selection")) throw new Error("无选品工具权限")
  return { ...ctx, enterpriseId: ctx.user.enterpriseId! }
}

export async function getSelectionTaskDetailAction(id: string) {
  const ctx = await context()
  z.string().uuid().parse(id)
  const [task] = await db
    .select()
    .from(selectionTasks)
    .where(and(eq(selectionTasks.id, id), eq(selectionTasks.enterpriseId, ctx.enterpriseId)))
  if (!task) throw new Error("任务不存在")
  const jobs = await db
    .select()
    .from(selectionAnalysisJobs)
    .where(
      and(
        eq(selectionAnalysisJobs.enterpriseId, ctx.enterpriseId),
        eq(selectionAnalysisJobs.sourceTaskId, task.id),
      ),
    )
  const [counts] = await db.execute<{ results: number; reviews: number }>(sql`select
    (select count(*)::int from selection_result where enterprise_id = ${ctx.enterpriseId} and task_id = ${task.id}) as results,
    (select count(*)::int from selection_review where enterprise_id = ${ctx.enterpriseId} and task_id = ${task.id}) as reviews`)
  return { task, jobs, counts: counts! }
}

export async function getSelectionAnalysisQueueAction() {
  const ctx = await context()
  return db
    .select({
      job: selectionAnalysisJobs,
      title: selectionObjects.title,
      platform: selectionObjects.platform,
    })
    .from(selectionAnalysisJobs)
    .innerJoin(selectionObjects, eq(selectionObjects.id, selectionAnalysisJobs.objectId))
    .where(
      and(
        eq(selectionAnalysisJobs.enterpriseId, ctx.enterpriseId),
        sql`(${selectionAnalysisJobs.sourceTaskId} is null or ${selectionAnalysisJobs.status} in ('queued','running','failed','partial'))`,
      ),
    )
    .orderBy(desc(selectionAnalysisJobs.createdAt))
    .limit(30)
}

export async function getMonitorWorkspaceDetailAction(input: unknown) {
  const ctx = await context()
  const q = z
    .object({
      id: z.string().uuid(),
      days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
    })
    .parse(input)
  const [monitor] = await db
    .select()
    .from(selectionMonitors)
    .where(
      and(eq(selectionMonitors.id, q.id), eq(selectionMonitors.enterpriseId, ctx.enterpriseId)),
    )
  if (!monitor) throw new Error("监控不存在")
  const object = await ensureSelectionObject({
    enterpriseId: ctx.enterpriseId,
    platform: monitor.platform,
    url: monitor.targetUrl,
    title: monitor.title,
    imageUrl: monitor.imageUrl,
  })
  const rows = await db.execute<{
    date: string
    price: string | null
    rating: string | null
    salesCount: number | null
    reviewCount: number | null
    likesCount: number | null
    commentsCount: number | null
    viewsCount: number | null
    sharesCount: number | null
    rank: number | null
    currency: string | null
    stock: boolean | null
  }>(sql`
    select r.scraped_at as date, r.price, r.rating, r.sales_count as "salesCount", r.review_count as "reviewCount",
    r.likes_count as "likesCount", r.comments_count as "commentsCount", r.views_count as "viewsCount", r.shares_count as "sharesCount", r.rank, r.currency,
    case when r.raw_data->>'inStock' = 'true' then true when r.raw_data->>'inStock' = 'false' then false else null end as stock
    from selection_result r join selection_task t on r.task_id = t.id
    where t.enterprise_id = ${ctx.enterpriseId} and t.monitor_id = ${monitor.id} and t.task_type = 'monitor'
      and r.scraped_at >= now() - ${q.days} * interval '1 day'
    order by r.scraped_at asc limit 1000`)
  const tasks = await db
    .select()
    .from(selectionTasks)
    .where(
      and(
        eq(selectionTasks.enterpriseId, ctx.enterpriseId),
        eq(selectionTasks.monitorId, monitor.id),
      ),
    )
    .orderBy(desc(selectionTasks.createdAt))
    .limit(30)
  const events = [
    ...monitorChangeEvents(rows, monitor.changeThreshold),
    ...tasks
      .filter((t) => t.status === "failed")
      .map((t) => ({
        date: t.completedAt?.toISOString() ?? t.createdAt.toISOString(),
        kind: "failure",
        text: t.errorMessage ?? "采集失败",
      })),
  ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
  // A changed currency starts a new price series; no fabricated currency conversion.
  const points = rows.map((r) => ({
    ...r,
    price: r.currency && r.currency === monitor.lastCurrency ? r.price : null,
  }))
  return { monitor, objectId: object.id, points, tasks, events }
}
const uuid = z.string().uuid()
const pageSchema = z.number().int().min(1).max(100000).default(1)
const scopeSchema = z.object({
  maxReviews: z.number().int().min(1).max(500).default(200),
  dateFrom: z.string().refine(isCalendarDate).optional(),
  dateTo: z.string().refine(isCalendarDate).optional(),
  rating: z.number().int().min(1).max(5).optional(),
})
export async function collectSelectionObjectAction(input: unknown) {
  const ctx = await context()
  const q = z
    .object({
      url: z.string().max(2000).optional(),
      objectId: uuid.optional(),
      resultId: uuid.optional(),
      maxReviews: z.number().int().min(1).max(500).default(200),
    })
    .safeParse(input)
  if (!q.success) return { ok: false as const, error: "请输入有效链接及评论数量" }
  let object
  if (q.data.objectId)
    [object] = await db
      .select()
      .from(selectionObjects)
      .where(
        and(
          eq(selectionObjects.id, q.data.objectId),
          eq(selectionObjects.enterpriseId, ctx.enterpriseId),
        ),
      )
  else if (q.data.resultId) object = await objectFromResult(ctx.enterpriseId, q.data.resultId)
  else {
    const resolved = resolveMonitorTarget(q.data.url ?? "")
    if (!resolved.ok) return { ok: false as const, error: resolved.error }
    object = await ensureSelectionObject({
      enterpriseId: ctx.enterpriseId,
      platform: resolved.target.platform,
      url: resolved.target.url,
      externalId: resolved.target.externalId,
      country: resolved.target.country,
    })
  }
  if (!object) return { ok: false as const, error: "对象不存在" }
  return createObjectCollection({
    enterpriseId: ctx.enterpriseId,
    userId: ctx.user.id,
    platform: object.platform,
    url: object.canonicalUrl,
    externalId: object.externalId,
    title: object.title,
    country: object.country,
    maxReviews: q.data.maxReviews,
  })
}

export async function getReviewWorkspaceAction(input: unknown = {}) {
  const ctx = await context()
  const q = z
    .object({
      objectId: uuid.optional(),
      monitorId: uuid.optional(),
      targetUrl: z.string().optional(),
      platform: z.string().optional(),
      q: z.string().max(120).default(""),
      page: pageSchema,
      reportId: uuid.optional(),
    })
    .parse(input)
  if (q.monitorId) {
    const [m] = await db
      .select()
      .from(selectionMonitors)
      .where(
        and(
          eq(selectionMonitors.id, q.monitorId),
          eq(selectionMonitors.enterpriseId, ctx.enterpriseId),
        ),
      )
    if (m)
      q.objectId = (
        await ensureSelectionObject({
          enterpriseId: ctx.enterpriseId,
          platform: m.platform,
          url: m.targetUrl,
          title: m.title,
          imageUrl: m.imageUrl,
        })
      ).id
  }
  if (q.targetUrl) {
    const r = resolveMonitorTarget(q.targetUrl)
    if (r.ok)
      q.objectId = (
        await ensureSelectionObject({
          enterpriseId: ctx.enterpriseId,
          platform: r.target.platform,
          url: r.target.url,
        })
      ).id
  }
  const conditions: SQL[] = [eq(selectionObjects.enterpriseId, ctx.enterpriseId)]
  if (q.platform) conditions.push(eq(selectionObjects.platform, q.platform))
  if (q.q)
    conditions.push(
      sql`(${selectionObjects.title} ilike ${"%" + q.q + "%"} or ${selectionObjects.canonicalUrl} ilike ${"%" + q.q + "%"})`,
    )
  const [objects, [{ total }]] = await Promise.all([
    db
      .select({
        id: selectionObjects.id,
        enterpriseId: selectionObjects.enterpriseId,
        platform: selectionObjects.platform,
        canonicalUrl: selectionObjects.canonicalUrl,
        title: selectionObjects.title,
        imageUrl: selectionObjects.imageUrl,
        updatedAt: selectionObjects.updatedAt,
        analysisStatus: sql<
          string | null
        >`(select j.status from selection_analysis_job j where j.object_id = selection_object.id order by j.created_at desc, j.id desc limit 1)`,
        analyzedCount: sql<number>`coalesce((select j.analyzed_count from selection_analysis_job j where j.object_id = selection_object.id order by j.created_at desc, j.id desc limit 1),0)`,
      })
      .from(selectionObjects)
      .where(and(...conditions))
      .orderBy(desc(selectionObjects.updatedAt))
      .limit(30)
      .offset((q.page - 1) * 30),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(selectionObjects)
      .where(and(...conditions)),
  ])
  const id = q.objectId ?? objects[0]?.id
  const [object] = id
    ? await db
        .select()
        .from(selectionObjects)
        .where(
          and(eq(selectionObjects.id, id), eq(selectionObjects.enterpriseId, ctx.enterpriseId)),
        )
    : []
  if (!object)
    return {
      objects,
      total,
      page: q.page,
      object: null,
      jobs: [],
      report: null,
      legacy: [],
      tasks: [],
      sample: null,
      ratings: null,
    }
  const [jobs, legacy, tasks, sample] = await Promise.all([
    db
      .select()
      .from(selectionAnalysisJobs)
      .where(
        and(
          eq(selectionAnalysisJobs.enterpriseId, ctx.enterpriseId),
          eq(selectionAnalysisJobs.objectId, object.id),
        ),
      )
      .orderBy(desc(selectionAnalysisJobs.createdAt))
      .limit(30),
    db
      .select()
      .from(selectionAiSummaries)
      .where(
        and(
          eq(selectionAiSummaries.enterpriseId, ctx.enterpriseId),
          sql`(${selectionAiSummaries.targetUrl} = ${object.canonicalUrl} or ${selectionAiSummaries.monitorId} in (select id from selection_monitor where enterprise_id = ${ctx.enterpriseId} and target_url = ${object.canonicalUrl}))`,
        ),
      )
      .limit(5),
    db
      .select()
      .from(selectionTasks)
      .where(
        and(
          eq(selectionTasks.enterpriseId, ctx.enterpriseId),
          eq(selectionTasks.platform, object.platform),
          sql`${selectionTasks.searchParams}->>'targetUrl' = ${object.canonicalUrl}`,
        ),
      )
      .orderBy(desc(selectionTasks.createdAt))
      .limit(20),
    loadObjectReviews(ctx.enterpriseId, object.id, { maxReviews: 500 }),
  ])
  const report = jobs.find((j) => j.id === q.reportId) ?? jobs[0] ?? null
  const analyzedIds = report?.report?.classifications.map((c) => c.reviewId) ?? []
  const rated = analyzedIds.length
    ? await db
        .select({ rating: selectionReviews.rating })
        .from(selectionReviews)
        .where(
          and(
            eq(selectionReviews.enterpriseId, ctx.enterpriseId),
            inArray(selectionReviews.id, analyzedIds),
          ),
        )
    : []
  const numbers = rated.map((r) => Number(r.rating)).filter((r) => r >= 1 && r <= 5)
  const ratings = {
    count: numbers.length,
    average: numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : null,
    counts: [1, 2, 3, 4, 5].map((n) => numbers.filter((r) => Math.round(r) === n).length),
  }
  return {
    objects,
    total,
    page: q.page,
    object,
    jobs,
    report,
    legacy,
    tasks,
    ratings,
    sample: { acquired: sample.acquiredCount, unique: sample.dedupedCount },
  }
}

export async function analyzeSelectionObjectAction(input: unknown) {
  const ctx = await context()
  const q = z.object({ objectId: uuid, scope: scopeSchema }).parse(input)
  if (q.scope.dateFrom && q.scope.dateTo && q.scope.dateFrom > q.scope.dateTo)
    throw new Error("开始日期不能晚于结束日期")
  const job = await enqueueSelectionAnalysis({
    enterpriseId: ctx.enterpriseId,
    userId: ctx.user.id,
    objectId: q.objectId,
    scope: q.scope,
  })
  return { id: job?.id }
}

export async function retrySelectionAnalysisAction(id: string) {
  const ctx = await context()
  uuid.parse(id)
  const updated = await db
    .update(selectionAnalysisJobs)
    .set({ status: "queued", error: null, leaseToken: null })
    .where(
      and(
        eq(selectionAnalysisJobs.id, id),
        eq(selectionAnalysisJobs.enterpriseId, ctx.enterpriseId),
        inArray(selectionAnalysisJobs.status, ["failed", "partial"]),
      ),
    )
    .returning({ id: selectionAnalysisJobs.id })
  if (!updated.length) throw new Error("报告不存在或当前不可重试")
}

export async function getReviewEvidenceAction(input: unknown) {
  const ctx = await context()
  const q = z
    .object({
      objectId: uuid,
      reportId: uuid.optional(),
      themeId: z.string().optional(),
      sentiment: z.enum(["positive", "neutral", "negative"]).optional(),
      q: z.string().max(120).default(""),
      page: pageSchema,
    })
    .parse(input)
  let ids: string[] | undefined
  if (q.reportId) {
    const [job] = await db
      .select()
      .from(selectionAnalysisJobs)
      .where(
        and(
          eq(selectionAnalysisJobs.id, q.reportId),
          eq(selectionAnalysisJobs.enterpriseId, ctx.enterpriseId),
          eq(selectionAnalysisJobs.objectId, q.objectId),
        ),
      )
    if (!job) throw new Error("报告不存在")
    ids = q.themeId
      ? (job.report?.themes.find((t) => t.id === q.themeId)?.reviewIds ?? [])
      : job.reviewIds.length
        ? job.reviewIds
        : (await loadObjectReviews(ctx.enterpriseId, q.objectId, job.scope)).reviews.map(
            (r) => r.id,
          )
    if (q.sentiment) {
      const matched = new Set(
        job.report?.classifications
          .filter((r) => r.sentiment === q.sentiment)
          .map((r) => r.reviewId),
      )
      ids = ids.filter((id) => matched.has(id))
    }
  }
  let reviews = ids?.length
    ? await db
        .select()
        .from(selectionReviews)
        .where(
          and(
            eq(selectionReviews.enterpriseId, ctx.enterpriseId),
            inArray(selectionReviews.id, ids),
          ),
        )
        .orderBy(desc(selectionReviews.publishedAt))
    : ids
      ? []
      : (await loadObjectReviews(ctx.enterpriseId, q.objectId, { maxReviews: 500 })).reviews
  if (q.q)
    reviews = reviews.filter((r) =>
      r.content?.toLocaleLowerCase().includes(q.q.toLocaleLowerCase()),
    )
  return { total: reviews.length, items: reviews.slice((q.page - 1) * 25, q.page * 25) }
}

export async function exportReviewReportAction(id: string) {
  const ctx = await context()
  uuid.parse(id)
  const [job] = await db
    .select()
    .from(selectionAnalysisJobs)
    .where(
      and(
        eq(selectionAnalysisJobs.id, id),
        eq(selectionAnalysisJobs.enterpriseId, ctx.enterpriseId),
      ),
    )
  if (!job?.report) throw new Error("尚无可导出的报告")
  const [object] = await db
    .select()
    .from(selectionObjects)
    .where(
      and(
        eq(selectionObjects.id, job.objectId),
        eq(selectionObjects.enterpriseId, ctx.enterpriseId),
      ),
    )
  const reviews = job.reviewIds.length
    ? await db
        .select()
        .from(selectionReviews)
        .where(
          and(
            eq(selectionReviews.enterpriseId, ctx.enterpriseId),
            inArray(selectionReviews.id, job.reviewIds),
          ),
        )
    : []
  const book = new ExcelJS.Workbook()
  const report = book.addWorksheet("报告")
  report.addRows([
    ["对象", object?.title],
    ["来源", object?.canonicalUrl],
    ["报告版本", job.id],
    ["报告时间", job.createdAt.toISOString()],
    ["范围", JSON.stringify(job.scope)],
    ["历史采集记录", job.acquiredCount],
    ["去重评论", job.dedupedCount],
    ["分析样本", job.analyzedCount],
    ["状态", job.status],
    ["概要", job.report.headline],
  ])
  const themes = book.addWorksheet("主题与机会")
  themes.addRow(["主题ID", "类型", "主题", "说明", "建议", "频次", "占分析样本%", "证据ID"])
  for (const t of job.report.themes)
    themes.addRow([
      t.id,
      THEME_LABELS[t.kind],
      t.title,
      t.explanation,
      t.suggestion,
      t.count,
      t.percent,
      t.reviewIds.join(","),
    ])
  const evidence = book.addWorksheet("原文证据")
  evidence.addRow(["评论ID", "作者", "原文", "星级", "点赞", "发布时间", "采集时间", "来源"])
  for (const r of reviews)
    evidence.addRow([
      r.id,
      r.authorName,
      r.content,
      r.rating,
      r.likesCount,
      r.publishedAt,
      r.scrapedAt,
      r.targetUrl,
    ])
  for (const sheet of book.worksheets) {
    sheet.getRow(1).font = { bold: true }
    sheet.columns.forEach((c) => (c.width = 28))
  }
  return {
    filename: `评论洞察-${id.slice(0, 8)}.xlsx`,
    base64: Buffer.from(await book.xlsx.writeBuffer()).toString("base64"),
  }
}

/** Platform digests remain separate from single-target, evidence-backed reports. */
export async function getSelectionPlatformDigestsAction(input: unknown) {
  const ctx = await context()
  const q = z.object({ platform: z.string().min(1).max(32), page: pageSchema }).parse(input)
  const where = and(
    eq(selectionAiSummaries.enterpriseId, ctx.enterpriseId),
    eq(selectionAiSummaries.kind, "digest"),
    eq(selectionAiSummaries.platform, q.platform),
  )
  const [items, [count]] = await Promise.all([
    db
      .select()
      .from(selectionAiSummaries)
      .where(where)
      .orderBy(desc(selectionAiSummaries.day))
      .limit(10)
      .offset((q.page - 1) * 10),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(selectionAiSummaries)
      .where(where),
  ])
  return { items, total: count!.total }
}
