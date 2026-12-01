import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { db } from "@/db/client"
import {
  enterprises,
  permissionGroups,
  users,
  selectionMonitors,
  selectionTasks,
  selectionReviews,
  selectionObjects,
  selectionAnalysisJobs,
  selectionAiSummaries,
  selectionBookmarks,
  selectionResults,
} from "@/db/schema"
import {
  addSelectionMonitorByUrlAction,
  runSelectionMonitorNowAction,
  removeSelectionMonitorAction,
  listSelectionMonitorsAction,
} from "@/server/actions/selection-monitor"
import {
  collectSelectionObjectAction,
  retrySelectionAnalysisAction,
  getReviewEvidenceAction,
  getReviewWorkspaceAction,
  getMonitorWorkspaceDetailAction,
  getSelectionPlatformDigestsAction,
  exportReviewReportAction,
} from "@/server/actions/selection-workspace"
import {
  enqueueSelectionAnalysis,
  runSelectionAnalysisOnce,
  recoverSelectionAnalyses,
} from "@/server/services/selection-analysis"
import {
  getSelectionTaskOverviewAction,
  getSelectionTasksAction,
  listSelectionBookmarksAction,
  removeSelectionBookmarkAction,
  setSelectionBookmarkVisibilityAction,
} from "@/server/actions/selection"
import { runDueMonitorsOnce } from "@/server/services/selection-monitor-service"
import { ingestSelectionReviews } from "@/server/services/selection-service"
import {
  encryptSelectionToken,
  resetSelectionTokenCache,
  saveSelectionProvider,
} from "@/lib/selection/provider-config"

const session = vi.hoisted(() => ({ id: "", failAI: false }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => ({ user: { id: session.id } }) }))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))
vi.mock("@/server/services/ai-json", () => ({
  callAiJson: async ({ userText }: { userText: string }) => {
    if (session.failAI) throw new Error("AI unavailable")
    const payload = JSON.parse(userText) as { reviews: { reviewId: string }[] }
    return {
      data: {
        headline: "样本报告",
        classifications: payload.reviews.map((r) => ({
          reviewId: r.reviewId,
          sentiment: "negative",
          question: true,
        })),
        themes: [
          {
            title: "需要改进",
            kind: "pain",
            reviewIds: [...payload.reviews.map((r) => r.reviewId), "invented"],
          },
        ],
      },
    }
  },
}))
let enterpriseId: string,
  otherEnterpriseId: string,
  creatorId: string,
  memberId: string,
  outsiderId: string
beforeAll(async () => {
  const [enterprise, other] = await db
    .insert(enterprises)
    .values([
      { name: "Workspace test", slug: `ws-${randomUUID()}`, enabledModules: ["selection"] },
      { name: "Other tenant", slug: `ws-${randomUUID()}`, enabledModules: ["selection"] },
    ])
    .returning()
  enterpriseId = enterprise!.id
  otherEnterpriseId = other!.id
  for (const ent of [enterpriseId, otherEnterpriseId]) {
    const [group] = await db
      .insert(permissionGroups)
      .values({
        enterpriseId: ent,
        name: "selection",
        allowedPages: ["selection"],
        maxConcurrent: 100,
      })
      .returning()
    const [user] = await db
      .insert(users)
      .values({
        enterpriseId: ent,
        groupId: group!.id,
        username: `ws_${randomUUID().slice(0, 8)}`,
        passwordHash: "test",
        enterpriseRole: "member",
        creditsBalance: 5000,
      })
      .returning()
    if (ent === enterpriseId) {
      creatorId = user!.id
      const [member] = await db
        .insert(users)
        .values({
          enterpriseId: ent,
          groupId: group!.id,
          username: `ws_${randomUUID().slice(0, 8)}`,
          passwordHash: "test",
          enterpriseRole: "member",
          creditsBalance: 5000,
        })
        .returning()
      memberId = member!.id
    } else outsiderId = user!.id
    await saveSelectionProvider(ent, {
      name: "Fake probe-free credential",
      tokenEncrypted: encryptSelectionToken("test-token-never-run"),
      enabled: true,
    })
  }
  resetSelectionTokenCache()
  session.id = creatorId
})
afterAll(async () => {
  for (const id of [enterpriseId, otherEnterpriseId])
    if (id) {
      await db.delete(enterprises).where(eq(enterprises.id, id))
    }
})

describe("manual monitoring and payer ownership", () => {
  it("saving is free, repeat saves retain schedule/creator, manual runs charge the operator", async () => {
    session.id = creatorId
    const added = await addSelectionMonitorByUrlAction({
      url: "https://www.amazon.com/dp/B000000001",
      trackReviews: false,
      changeThreshold: 15,
    })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    let [monitor] = await db
      .select()
      .from(selectionMonitors)
      .where(eq(selectionMonitors.id, added.monitorId))
    expect(monitor).toMatchObject({ scheduleMode: "manual", changeThreshold: 15 })
    expect(
      await db.select().from(selectionTasks).where(eq(selectionTasks.monitorId, added.monitorId)),
    ).toHaveLength(0)
    expect((await runDueMonitorsOnce({ force: true, enterpriseId })).ran).toBe(0)
    session.id = memberId
    await addSelectionMonitorByUrlAction({
      url: "https://www.amazon.com/dp/B000000001?tag=track",
      scheduleMode: "interval",
      intervalHours: 6,
    })
    ;[monitor] = await db
      .select()
      .from(selectionMonitors)
      .where(eq(selectionMonitors.id, added.monitorId))
    expect(monitor).toMatchObject({ userId: creatorId, scheduleMode: "manual", intervalHours: 24 })
    expect((await runSelectionMonitorNowAction(added.monitorId)).ok).toBe(true)
    const [task] = await db
      .select()
      .from(selectionTasks)
      .where(eq(selectionTasks.monitorId, added.monitorId))
    expect(task).toMatchObject({
      userId: memberId,
      trigger: "manual",
      taskType: "monitor",
      actorOptions: { memoryMB: 1024 },
    })
    const [creator] = await db.select().from(users).where(eq(users.id, creatorId))
    const [member] = await db.select().from(users).where(eq(users.id, memberId))
    expect(creator!.creditsBalance).toBe(5000)
    expect(member!.creditsBalance).toBe(4998)
  })
})

describe("personal and enterprise bookmarks", () => {
  it("shares only chosen rows, checks the owner, and removes them from the feed on revoke or delete", async () => {
    session.id = creatorId
    const [task] = await db.insert(selectionTasks).values({
      enterpriseId,
      userId: creatorId,
      platform: "amazon",
      taskType: "discover",
      actorId: "test",
      searchParams: {},
      maxResults: 2,
      estimatedCredits: 0,
      status: "completed",
    }).returning()
    const [first, second] = await db.insert(selectionResults).values([
      { enterpriseId, taskId: task!.id, platform: "amazon", dedupeKey: "bookmark-1", title: "Travel pouch", rawData: {} },
      { enterpriseId, taskId: task!.id, platform: "amazon", dedupeKey: "bookmark-2", title: "Storage case", rawData: {} },
    ]).returning()
    await db.update(users).set({ name: "选品测试发布者" }).where(eq(users.id, creatorId))
    const [bookmark, other] = await db.insert(selectionBookmarks).values([
      { userId: creatorId, resultId: first!.id, notes: "PRIVATE", customTags: ["secret"], collectionName: "Internal" },
      { userId: creatorId, resultId: second!.id },
    ]).returning()
    const id = bookmark!.id
    expect(bookmark!.sharedAt).toBeNull()
    expect(await listSelectionBookmarksAction()).toMatchObject({ ok: true, total: 2 })

    session.id = memberId
    expect(await listSelectionBookmarksAction()).toMatchObject({ ok: true, items: [] })
    expect(await listSelectionBookmarksAction({ shared: true })).toMatchObject({ ok: true, items: [] })
    expect(await setSelectionBookmarkVisibilityAction({ id, shared: true })).toMatchObject({ ok: false })

    session.id = creatorId
    const published = await setSelectionBookmarkVisibilityAction({ id, shared: true })
    expect(published).toMatchObject({ ok: true, sharedAt: expect.any(Date) })
    expect(await setSelectionBookmarkVisibilityAction({ id, shared: true })).toEqual(published)

    session.id = memberId
    const feed = await listSelectionBookmarksAction({ shared: true, platform: "amazon", q: "pouch" })
    expect(feed).toMatchObject({
      ok: true, total: 1, items: [{ id, publisherName: "选品测试发布者", result: { id: first!.id } }],
    })
    if (!feed.ok) throw new Error(feed.error)
    expect(feed.items[0]).not.toHaveProperty("notes")
    expect(feed.items[0]).not.toHaveProperty("customTags")
    expect(feed.items[0]).not.toHaveProperty("collectionName")
    expect(await listSelectionBookmarksAction({ shared: true, q: "PRIVATE" })).toMatchObject({ ok: true, total: 0 })
    expect(await setSelectionBookmarkVisibilityAction({ id, shared: false })).toMatchObject({ ok: false })
    expect(await removeSelectionBookmarkAction(id)).toMatchObject({ ok: false })

    session.id = outsiderId
    expect(await listSelectionBookmarksAction({ shared: true })).toMatchObject({ ok: true, items: [] })
    expect(await setSelectionBookmarkVisibilityAction({ id, shared: false })).toMatchObject({ ok: false })

    session.id = creatorId
    expect(await setSelectionBookmarkVisibilityAction({ id, shared: false })).toMatchObject({ ok: true, sharedAt: null })
    session.id = memberId
    expect(await listSelectionBookmarksAction({ shared: true })).toMatchObject({ ok: true, items: [] })

    session.id = creatorId
    await setSelectionBookmarkVisibilityAction({ id, shared: true })
    await setSelectionBookmarkVisibilityAction({ id: other!.id, shared: true })
    session.id = memberId
    expect(await listSelectionBookmarksAction({ shared: true, pageSize: 1 })).toMatchObject({
      ok: true, total: 2, items: [{ id: other!.id }],
    })
    session.id = creatorId
    expect(await removeSelectionBookmarkAction(id)).toMatchObject({ ok: true })
    expect(await listSelectionBookmarksAction({ shared: true })).toMatchObject({ ok: true, total: 1 })
    expect(await db.select({ id: selectionResults.id }).from(selectionResults).where(eq(selectionResults.id, first!.id)))
      .toEqual([{ id: first!.id }])
  })
})

describe("durable analysis and evidence", () => {
  it("dedupes across runs, retries only AI, and isolates evidence", async () => {
    session.id = creatorId
    const collected = await collectSelectionObjectAction({
      url: "https://www.amazon.com/dp/B000000003",
      maxReviews: 3,
    })
    expect(collected.ok).toBe(true)
    if (!collected.ok) return
    const task = {
      id: collected.taskId,
      enterpriseId,
      platform: "amazon",
      taskType: "review" as const,
      targetUrl: "https://www.amazon.com/dp/B000000003",
    }
    await ingestSelectionReviews(task, [
      { id: "r1", text: "long body ".repeat(300), rating: 1 },
      { id: "r2", text: "second review", rating: 2 },
    ])
    const [again] = await db
      .insert(selectionTasks)
      .values({
        enterpriseId,
        userId: creatorId,
        platform: "amazon",
        taskType: "review",
        actorId: "test",
        searchParams: {},
        maxResults: 3,
        estimatedCredits: 0,
      })
      .returning()
    await ingestSelectionReviews({ ...task, id: again!.id }, [
      { id: "r1", text: "long body ".repeat(300), rating: 1 },
    ])
    const objectId = collected.objectId
    const job = await enqueueSelectionAnalysis({ enterpriseId, objectId, userId: creatorId })
    session.failAI = true
    await runSelectionAnalysisOnce(enterpriseId)
    let [saved] = await db
      .select()
      .from(selectionAnalysisJobs)
      .where(eq(selectionAnalysisJobs.id, job!.id))
    expect(saved).toMatchObject({ status: "failed", dedupedCount: 2, acquiredCount: 3 })
    const tasksBefore = await db
      .select()
      .from(selectionTasks)
      .where(eq(selectionTasks.enterpriseId, enterpriseId))
    await retrySelectionAnalysisAction(job!.id)
    session.failAI = false
    await runSelectionAnalysisOnce(enterpriseId)
    ;[saved] = await db
      .select()
      .from(selectionAnalysisJobs)
      .where(eq(selectionAnalysisJobs.id, job!.id))
    expect(saved).toMatchObject({ status: "ready", analyzedCount: 2 })
    expect(saved!.report!.themes[0]).toMatchObject({ count: 2, percent: 100 })
    expect(saved!.report!.warnings).toEqual([])
    const workspace = await getReviewWorkspaceAction({ objectId })
    expect(workspace.objects.find(item => item.id === objectId)).toMatchObject({ analysisStatus: "ready", analyzedCount: 2 })
    expect(workspace.sample).toEqual({ acquired: 3, unique: 2 })
    expect(workspace.ratings?.count).toBe(2)
    expect(
      await db.select().from(selectionTasks).where(eq(selectionTasks.enterpriseId, enterpriseId)),
    ).toHaveLength(tasksBefore.length)
    const evidence = await getReviewEvidenceAction({
      objectId,
      reportId: job!.id,
      themeId: saved!.report!.themes[0]!.id,
    })
    expect(evidence.total).toBe(2)
    session.id = outsiderId
    await expect(getReviewEvidenceAction({ objectId, reportId: job!.id })).rejects.toThrow()
    expect(
      await db
        .select()
        .from(selectionReviews)
        .where(
          and(
            eq(selectionReviews.enterpriseId, enterpriseId),
            eq(selectionReviews.taskId, collected.taskId),
          ),
        ),
    ).toHaveLength(2)
    expect(
      await db
        .select()
        .from(selectionObjects)
        .where(
          and(eq(selectionObjects.enterpriseId, enterpriseId), eq(selectionObjects.id, objectId)),
        ),
    ).toHaveLength(1)
  })
})

describe("analysis worker recovery", () => {
  it("catches settled reviews once and reclaims an expired analysis lease", async () => {
    session.id = creatorId
    const collected = await collectSelectionObjectAction({
      url: "https://www.amazon.com/dp/B000000004",
      maxReviews: 2,
    })
    expect(collected.ok).toBe(true)
    if (!collected.ok) return
    await ingestSelectionReviews(
      {
        id: collected.taskId,
        enterpriseId,
        platform: "amazon",
        taskType: "review",
        targetUrl: "https://www.amazon.com/dp/B000000004",
      },
      [{ id: "recover-1", text: "真实评论正文", rating: 4 }],
    )
    await db
      .update(selectionTasks)
      .set({ status: "completed", fetchedCount: 1 })
      .where(eq(selectionTasks.id, collected.taskId))
    await recoverSelectionAnalyses(enterpriseId)
    await recoverSelectionAnalyses(enterpriseId)
    const jobs = await db
      .select()
      .from(selectionAnalysisJobs)
      .where(eq(selectionAnalysisJobs.sourceTaskId, collected.taskId))
    expect(jobs).toHaveLength(1)
    await db
      .update(selectionAnalysisJobs)
      .set({
        status: "running",
        leaseToken: randomUUID(),
        startedAt: new Date(Date.now() - 11 * 60_000),
      })
      .where(eq(selectionAnalysisJobs.id, jobs[0]!.id))
    await runSelectionAnalysisOnce(enterpriseId)
    const [ready] = await db
      .select()
      .from(selectionAnalysisJobs)
      .where(eq(selectionAnalysisJobs.id, jobs[0]!.id))
    expect(ready).toMatchObject({ status: "ready", analyzedCount: 1, leaseToken: null })
  })
})

describe("cross-entry collection and historical reports", () => {
  it("prevents a monitor from duplicating an in-flight object review and preserves legacy reports on removal", async () => {
    session.id = creatorId
    const url = "https://www.amazon.com/dp/B000000005"
    const collected = await collectSelectionObjectAction({ url, maxReviews: 1 })
    expect(collected.ok).toBe(true)
    if (!collected.ok) return
    const added = await addSelectionMonitorByUrlAction({ url })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const [before] = await db.select().from(users).where(eq(users.id, creatorId))
    expect((await runSelectionMonitorNowAction(added.monitorId)).ok).toBe(false)
    const [after] = await db.select().from(users).where(eq(users.id, creatorId))
    expect(after!.creditsBalance).toBe(before!.creditsBalance)
    const listing = await listSelectionMonitorsAction()
    expect(listing.ok).toBe(true)
    if (listing.ok)
      expect(listing.items.find((item) => item.id === added.monitorId)?.history).toEqual([])
    const [legacy] = await db
      .insert(selectionAiSummaries)
      .values({
        enterpriseId,
        monitorId: added.monitorId,
        kind: "monitor",
        platform: "amazon",
        summary: { suggestion: "保留历史结论" },
      })
      .returning()
    expect((await removeSelectionMonitorAction(added.monitorId)).ok).toBe(true)
    expect(await ingestSelectionReviews({
      id: collected.taskId,
      enterpriseId,
      platform: "amazon",
      taskType: "review",
      monitorId: added.monitorId,
      targetUrl: url,
    }, [{ id: "returned-after-removal", body: "Late review stays readable" }])).toBe(1)
    expect(await db.select({ monitorId: selectionReviews.monitorId }).from(selectionReviews).where(eq(selectionReviews.taskId, collected.taskId)))
      .toEqual([{ monitorId: null }])
    const report = await getReviewWorkspaceAction({ objectId: collected.objectId })
    expect(report.legacy.find((item) => item.id === legacy!.id)).toMatchObject({
      monitorId: null,
      targetUrl: url,
      kind: "legacy-monitor",
    })
    expect(report.tasks.some((task) => task.id === collected.taskId)).toBe(true)
  })
})

describe("workspace page queries", () => {
  it("keeps task counters consistent with filters and serves detail/export queries in tenant scope", async () => {
    session.id = creatorId
    const overview = await getSelectionTaskOverviewAction()
    for (const status of ["active", "attention", "completed", "all"] as const) {
      const tasks = await getSelectionTasksAction({ status })
      expect(tasks.ok).toBe(true)
      if (tasks.ok) expect(overview.counts[status]).toBe(tasks.total)
    }
    const listing = await listSelectionMonitorsAction()
    if (!listing.ok) throw new Error("Monitor list failed")
    const detail = await getMonitorWorkspaceDetailAction({ id: listing.items[0]!.id })
    expect(detail.monitor.enterpriseId).toBe(enterpriseId)
    expect(detail.points).toEqual([])
    const digests = await getSelectionPlatformDigestsAction({ platform: "tiktok" })
    expect(digests.total).toBe(0)
    const [ready] = await db
      .select()
      .from(selectionAnalysisJobs)
      .where(
        and(
          eq(selectionAnalysisJobs.enterpriseId, enterpriseId),
          eq(selectionAnalysisJobs.status, "ready"),
        ),
      )
    const workbook = await exportReviewReportAction(ready!.id)
    expect(Buffer.from(workbook.base64, "base64").subarray(0, 2).toString()).toBe("PK")
    session.id = outsiderId
    await expect(exportReviewReportAction(ready!.id)).rejects.toThrow("尚无可导出的报告")
    await expect(getMonitorWorkspaceDetailAction({ id: listing.items[0]!.id })).rejects.toThrow(
      "监控不存在",
    )
    expect((await getSelectionTaskOverviewAction()).counts.all).toBe(0)
  })
})
