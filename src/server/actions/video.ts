"use server"

import { and, asc, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm"
import { z } from "zod"
import { revalidatePath } from "next/cache"
import { db } from "@/db/client"
import { videoBatches, videoConversations, videoStatusEnum, videoTasks } from "@/db/schema"
import { requireEnterpriseContext } from "@/lib/auth/session"
import { referenceSeconds } from "@/lib/video/billing"
import { MAX_VIDEO_CREATION_COUNT, terminalVideoStatuses } from "@/lib/video/model-types"
import {
  createVideoBatch,
  createVideoSubmission,
  ownedVideoConversation,
  finishVideoTask,
  prepareVideoRows,
  requireVideoAccess,
} from "@/server/services/video-tasks"

async function action<T>(fn: () => Promise<T>) {
  try {
    return { ok: true as const, data: await fn() }
  } catch (e) {
    const error = e instanceof z.ZodError ? e.issues[0]?.message : e instanceof Error ? e.message : ""
    return {
      ok: false as const,
      error:
        error && !/query:|select |insert |update |postgres/i.test(error)
          ? error.slice(0, 220)
          : "操作未完成，请稍后重试",
    }
  }
}

export async function quoteVideoAction(rows: unknown) {
  return action(async () => {
    const prepared = await prepareVideoRows(await requireEnterpriseContext(), rows)
    return prepared.map((r) => ({
      inputSeconds: referenceSeconds(r.input),
      seconds: r.requestedSeconds,
      rate: r.priceSnapshot[r.requestedResolution]!,
      credits: r.estimatedCredits,
      revision: r.revision,
    }))
  })
}

export async function submitVideoAction(
  rows: unknown,
  clientRequestId: string,
  expected: number[],
  revisions: string[],
) {
  return action(async () =>
    createVideoBatch(
      await requireEnterpriseContext(),
      rows,
      clientRequestId,
      z.array(z.number().int().nonnegative()).max(100).parse(expected),
      z.array(z.string().length(64)).min(1).max(100).parse(revisions),
    ),
  )
}

export async function submitVideoConversationAction(
  draft: unknown, conversationId: string | null, requestId: string, credits: number, revision: string, count = 1,
) {
  return action(async () => {
    const ctx = await requireEnterpriseContext()
    const quantity = z.number().int().min(1, "至少生成 1 个视频")
      .max(MAX_VIDEO_CREATION_COUNT, "每次最多生成 4 个视频").parse(count)
    const unitCredits = z.number().int().nonnegative().parse(credits)
    const modelRevision = z.string().length(64).parse(revision)
    return createVideoSubmission(ctx, [draft], requestId, [unitCredits], [modelRevision],
      z.uuid().nullable().parse(conversationId), quantity)
  })
}

async function conversationScope(id: string) {
  const ctx = await requireEnterpriseContext()
  return ownedVideoConversation(requireVideoAccess(ctx), ctx.user.id, z.uuid().parse(id))
}

export async function renameVideoConversation({ id, title }: { id: string; title: string }) {
  return action(async () => {
    const updated = await db.update(videoConversations).set({ title: z.string().trim().min(1).max(60).parse(title) })
      .where(await conversationScope(id)).returning({ id: videoConversations.id })
    if (!updated.length) throw new Error("视频会话不存在")
  })
}

export async function pinVideoConversation(id: string) {
  const result = await action(async () => {
    const [updated] = await db.update(videoConversations)
      .set({ pinnedAt: sql`case when ${videoConversations.pinnedAt} is null then now() else null end` })
      .where(await conversationScope(id)).returning({ pinnedAt: videoConversations.pinnedAt })
    if (!updated) throw new Error("视频会话不存在")
    return Boolean(updated.pinnedAt)
  })
  return result.ok ? { ok: true as const, pinned: result.data } : result
}

export async function deleteVideoConversation(id: string) {
  return action(async () => {
    const updated = await db.update(videoConversations).set({ deletedAt: new Date() })
      .where(await conversationScope(id)).returning({ id: videoConversations.id })
    if (!updated.length) throw new Error("视频会话不存在")
  })
}

export async function updateVideoPublishCopyAction(id: string, copy: string) {
  return action(async () => {
    const ctx = await requireEnterpriseContext()
    const updated = await db.update(videoTasks).set({ publishCopy: z.string().max(4000).parse(copy) })
      .where(and(eq(videoTasks.id, z.uuid().parse(id)), eq(videoTasks.userId, ctx.user.id),
        eq(videoTasks.enterpriseId, requireVideoAccess(ctx)), isNull(videoTasks.deletedAt))).returning({ id: videoTasks.id })
    if (!updated.length) throw new Error("视频作品不存在")
  })
}

export async function cancelVideoAction(id: string) {
  return action(async () => {
    const ctx = await requireEnterpriseContext()
    const scope = requireVideoAccess(ctx)
    await db.transaction(async (tx) => {
      const [task] = await tx
        .select()
        .from(videoTasks)
        .where(
          and(
            eq(videoTasks.id, z.uuid().parse(id)),
            eq(videoTasks.enterpriseId, scope),
            eq(videoTasks.userId, ctx.user.id),
          ),
        )
        .for("update")
      if (!task || task.status !== "queued") throw new Error("仅可取消本人仍在排队的任务")
      await finishVideoTask(tx, task, "cancelled", 0)
    })
    return true
  })
}

const day = z.iso.date().optional()
const cursor = z.object({ createdAt: z.coerce.date(), id: z.uuid() })
const deliveredVideo = and(eq(videoTasks.status, "completed"), isNotNull(videoTasks.resultUrl), ne(videoTasks.resultUrl, ""))

function ownedTasks(enterpriseId: string, userId: string) {
  return and(eq(videoTasks.enterpriseId, enterpriseId), eq(videoTasks.userId, userId), isNull(videoTasks.deletedAt))
}

export async function deleteVideoConversationBatchAction(conversationId: string, batchId: string) {
  return action(async () => {
    const ctx = await requireEnterpriseContext()
    const enterpriseId = requireVideoAccess(ctx)
    const userId = ctx.user.id
    const id = z.uuid().parse(batchId)
    const conversation = ownedVideoConversation(enterpriseId, userId, z.uuid().parse(conversationId))
    await db.transaction(async tx => {
      const [batch] = await tx.select({ id: videoBatches.id }).from(videoBatches)
        .innerJoin(videoConversations, eq(videoBatches.conversationId, videoConversations.id))
        .where(and(conversation, eq(videoBatches.id, id), eq(videoBatches.enterpriseId, enterpriseId), eq(videoBatches.userId, userId)))
        .for("update", { of: videoBatches })
      if (!batch) throw new Error("未找到该会话的批次")
      const scope = and(eq(videoTasks.batchId, id), eq(videoTasks.enterpriseId, enterpriseId), eq(videoTasks.userId, userId))
      const tasks = await tx.select({ status: videoTasks.status }).from(videoTasks).where(scope)
        .orderBy(asc(videoTasks.id)).for("update")
      if (tasks.some(task => !terminalVideoStatuses.has(task.status))) throw new Error("请等整批视频结束后再删除")
      await tx.update(videoTasks).set({ deletedAt: new Date(), favoritedAt: null }).where(and(scope, isNull(videoTasks.deletedAt)))
    })
    revalidatePath("/video/create")
    revalidatePath("/video/works")
  })
}

export async function setVideoFavoriteAction(id: string, favorite: boolean) {
  return action(async () => {
    const ctx = await requireEnterpriseContext()
    const [updated] = await db.update(videoTasks)
      .set({ favoritedAt: z.boolean().parse(favorite) ? sql`coalesce(${videoTasks.favoritedAt}, now())` : null })
      .where(and(ownedTasks(requireVideoAccess(ctx), ctx.user.id), deliveredVideo, eq(videoTasks.id, z.uuid().parse(id))))
      .returning({ favoritedAt: videoTasks.favoritedAt })
    if (!updated) throw new Error("视频作品不存在")
    return updated
  })
}

const historyFilter = z.object({
  status: z.enum(videoStatusEnum.enumValues).optional(),
  scenario: z.enum(["create", "replicate", "commerce", "batch"]).optional(),
  query: z.string().trim().max(200).optional(),
  modelId: z.uuid().optional(),
  batchId: z.uuid().optional(),
  taskId: z.uuid().optional(),
  taskIds: z.array(z.uuid()).min(1).max(20).optional(),
  conversationId: z.uuid().optional(),
  before: cursor.optional(),
  completedOnly: z.boolean().optional(),
  favoritesOnly: z.boolean().optional(),
  from: day,
  to: day,
  page: z.number().int().min(1).max(100000).default(1),
})
function selectWorks() {
  return db
    .select({
      id: videoTasks.id,
      batchId: videoTasks.batchId,
      batchCreatedAt: videoBatches.createdAt,
      conversationId: sql<string | null>`case when ${videoConversations.deletedAt} is null then ${videoBatches.conversationId} end`,
      brief: videoTasks.brief,
      publishCopy: videoTasks.publishCopy,
      status: videoTasks.status,
      scenario: videoTasks.scenario,
      prompt: videoTasks.prompt,
      modelId: videoTasks.modelId,
      modelName: videoTasks.modelName,
      input: videoTasks.input,
      aspectRatio: videoTasks.aspectRatio,
      requestedResolution: videoTasks.requestedResolution,
      requestedSeconds: videoTasks.requestedSeconds,
      estimatedCredits: videoTasks.estimatedCredits,
      actualCredits: videoTasks.actualCredits,
      actualResolution: videoTasks.actualResolution,
      actualSeconds: videoTasks.actualSeconds,
      priceSnapshot: videoTasks.priceSnapshot,
      resultUrl: videoTasks.resultUrl,
      favoritedAt: videoTasks.favoritedAt,
      error: videoTasks.error,
      progress: videoTasks.progress,
      createdAt: videoTasks.createdAt,
      startedAt: videoTasks.startedAt,
      completedAt: videoTasks.completedAt,
    })
    .from(videoTasks)
    .innerJoin(videoBatches, eq(videoTasks.batchId, videoBatches.id))
    .leftJoin(videoConversations, eq(videoBatches.conversationId, videoConversations.id))
}

export async function listVideoWorksAction(raw: unknown = {}) {
  return action(async () => {
    const ctx = await requireEnterpriseContext()
    const scope = requireVideoAccess(ctx)
    const f = historyFilter.parse(raw)
    // JavaScript cursors carry millisecond timestamps. Use the ID for ties.
    const orderTime = sql`date_trunc('milliseconds', ${videoTasks.createdAt})`
    return selectWorks()
      .where(
        and(
          ownedTasks(scope, ctx.user.id),
          f.completedOnly || f.favoritesOnly ? deliveredVideo : undefined,
          f.favoritesOnly ? isNotNull(videoTasks.favoritedAt) : undefined,
          f.before ? or(lt(orderTime, f.before.createdAt.toISOString()),
            and(eq(orderTime, f.before.createdAt.toISOString()), lt(videoTasks.id, f.before.id))) : undefined,
          f.taskId ? eq(videoTasks.id, f.taskId) : undefined,
          f.taskIds ? inArray(videoTasks.id, f.taskIds) : undefined,
          f.conversationId ? ownedVideoConversation(scope, ctx.user.id, f.conversationId) : undefined,
          f.batchId ? eq(videoTasks.batchId, f.batchId) : undefined,
          f.modelId ? eq(videoTasks.modelId, f.modelId) : undefined,
          f.status ? eq(videoTasks.status, f.status) : undefined,
          f.scenario ? eq(videoTasks.scenario, f.scenario) : undefined,
          f.query ? or(...[videoTasks.prompt, videoTasks.modelName, sql`coalesce(${videoTasks.brief}->>'product', '')`]
            .map(field => sql`strpos(lower(${field}), lower(${f.query})) > 0`)) : undefined,
          f.from ? gte(videoTasks.createdAt, new Date(f.from + "T00:00:00+08:00")) : undefined,
          f.to
            ? lt(videoTasks.createdAt, new Date(new Date(f.to + "T00:00:00+08:00").getTime() + 86400000))
            : undefined,
        ),
      )
      .orderBy(desc(orderTime), desc(videoTasks.id))
      .limit(21)
      .offset((f.page - 1) * 20)
  })
}

/** Page by submission, so the last batch on a page is always complete. */
export async function listVideoConversationGroupsAction(conversationId: string, before?: { id: string; createdAt: Date }) {
  return action(async () => {
    const ctx = await requireEnterpriseContext()
    const enterpriseId = requireVideoAccess(ctx)
    const owner = ownedTasks(enterpriseId, ctx.user.id)
    const conversation = ownedVideoConversation(enterpriseId, ctx.user.id, z.uuid().parse(conversationId))
    const boundary = cursor.optional().parse(before)
    const time = sql`date_trunc('milliseconds', ${videoBatches.createdAt})`
    const limit = 10
    const batches = db.select({ id: videoBatches.id }).from(videoBatches)
      .innerJoin(videoConversations, eq(videoBatches.conversationId, videoConversations.id))
      .where(and(conversation, eq(videoBatches.enterpriseId, enterpriseId), eq(videoBatches.userId, ctx.user.id),
        exists(db.select({ id: videoTasks.id }).from(videoTasks).where(and(owner, eq(videoTasks.batchId, videoBatches.id)))),
        boundary ? or(lt(time, boundary.createdAt.toISOString()), and(eq(time, boundary.createdAt.toISOString()), lt(videoBatches.id, boundary.id))) : undefined))
      .orderBy(desc(time), desc(videoBatches.id)).limit(limit + 1)
    const rows = await selectWorks().where(and(owner, inArray(videoTasks.batchId, batches)))
      .orderBy(desc(time), desc(videoBatches.id), asc(videoTasks.createdAt), asc(videoTasks.id))
    const groups: { id: string; createdAt: Date; rows: typeof rows }[] = []
    for (const row of rows) {
      const last = groups.at(-1)
      if (last?.id === row.batchId) last.rows.push(row)
      else groups.push({ id: row.batchId, createdAt: row.batchCreatedAt, rows: [row] })
    }
    return { groups: groups.slice(0, limit), more: groups.length > limit }
  })
}
