import { randomUUID } from "node:crypto"
import { and, eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { db } from "@/db/client"
import { creditTransactions, enterprises, users, videoBatches, videoConversations, videoModels, videoTasks } from "@/db/schema"
import { requireEnterpriseContext } from "@/lib/auth/session"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { getVideoInputMetadata } from "@/lib/video/media"
import { createVideoBatch, createVideoSubmission } from "@/server/services/video-tasks"
import { deleteVideoConversation, deleteVideoConversationBatchAction, listVideoConversationGroupsAction, listVideoWorksAction, pinVideoConversation, quoteVideoAction, renameVideoConversation, setVideoFavoriteAction, submitVideoConversationAction, updateVideoPublishCopyAction } from "@/server/actions/video"

const session = vi.hoisted(() => ({ id: "" }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => ({ user: { id: session.id } }) }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))
vi.mock("@/lib/video/media", () => ({
  getVideoInputMetadata: vi.fn(async () => ({ contentType: "image/jpeg", size: 123 })),
}))
const tenant = randomUUID(), otherTenant = randomUUID(), member = randomUUID(), colleague = randomUUID(), foreign = randomUUID(), model = randomUUID()
const creator = randomUUID()
const draft = { modelId: model, scenario: "create", prompt: "牌盒开箱", publishCopy: "A closer look.", brief: { preset: "商品使用演示", template: "商品展示", product: "牌盒", sellingPoints: "纸面纹理" },
  requestedResolution: "720p", requestedSeconds: 5, aspectRatio: "16:9", input: {} }

beforeAll(async () => {
  await db.insert(enterprises).values([tenant, otherTenant].map((id) => ({ id, name: "视频会话测试", slug: "cv-" + id, videoMaxConcurrent: 0 })))
  await db.insert(users).values([member, colleague, foreign, creator].map((id) => ({
    id, enterpriseId: id === foreign ? otherTenant : tenant, username: "cv-" + id, passwordHash: "fixture", creditsBalance: 60,
  })))
  await db.insert(videoModels).values({ id: model, enterpriseId: tenant, name: "wan-3.0", displayName: "测试视频模型", protocol: "grsai",
    apiEndpoint: "https://fixture.invalid", apiKeyEncrypted: "fixture", isActive: true, capabilities: getVideoCapabilities("grsai", "wan-3.0")!,
    prices: { "720p": { input: 1, output: 2 } } })
})
afterAll(async () => {
  await db.delete(videoTasks).where(eq(videoTasks.enterpriseId, tenant))
  await db.delete(users).where(inArray(users.id, [member, colleague, foreign, creator]))
  await db.delete(enterprises).where(inArray(enterprises.id, [tenant, otherTenant]))
})

describe("视频私有会话", () => {
  it("并发首次提交原子建会话和扣费，原条重新生成只增加一条任务，旧批次可独立查看", async () => {
    session.id = member
    const ctx = await requireEnterpriseContext()
    const request = randomUUID()
    const receipts = await Promise.all(Array.from({ length: 4 }, () => createVideoSubmission(ctx, [draft], request, [10], undefined, null)))
    expect(new Set(receipts.map((r) => r.batchId)).size).toBe(1)
    const id = receipts[0]!.conversationId!
    expect(id).toBeTruthy()
    expect(receipts.every((r) => r.conversationId === id)).toBe(true)
    expect(await db.select().from(videoConversations).where(eq(videoConversations.userId, member))).toHaveLength(1)
    await createVideoSubmission(ctx, [draft], randomUUID(), [10], undefined, id)
    const history = await listVideoWorksAction({ conversationId: id })
    if (!history.ok) throw new Error(history.error)
    expect(history.data).toHaveLength(2)
    expect(history.data[0]).toMatchObject({ conversationId: id, publishCopy: draft.publishCopy, brief: draft.brief, prompt: draft.prompt })
    const older = await listVideoWorksAction({ conversationId: id, before: { id: history.data[0]!.id, createdAt: history.data[0]!.createdAt } })
    expect(older.ok && older.data.map((r) => r.id)).toEqual([history.data[1]!.id])
    const debits = await db.select().from(creditTransactions).where(and(eq(creditTransactions.userId, member), eq(creditTransactions.type, "video_deduct")))
    expect(debits.map((t) => t.amount)).toEqual([-10, -10])

    const taskId = history.data[0]!.id
    for (const person of [colleague, foreign]) {
      session.id = person
      expect(await listVideoWorksAction({ conversationId: id })).toMatchObject({ ok: true, data: [] })
      expect(await updateVideoPublishCopyAction(taskId, "Other")).toMatchObject({ ok: false })
      expect(await renameVideoConversation({ id, title: "Other" })).toMatchObject({ ok: false })
      expect(await pinVideoConversation(id)).toMatchObject({ ok: false })
      expect(await deleteVideoConversation(id)).toMatchObject({ ok: false })
    }
    session.id = colleague
    await expect(createVideoSubmission(await requireEnterpriseContext(), [draft], randomUUID(), [10], undefined, id)).rejects.toThrow("会话")
    session.id = member
    expect(await updateVideoPublishCopyAction(taskId, "Edited caption")).toMatchObject({ ok: true })
    expect(await renameVideoConversation({ id, title: "产品镜头" })).toMatchObject({ ok: true })
    expect(await pinVideoConversation(id)).toMatchObject({ ok: true, pinned: true })
    expect(await deleteVideoConversation(id)).toMatchObject({ ok: true })
    expect(await listVideoWorksAction({ conversationId: id })).toMatchObject({ ok: true, data: [] })
    const old = await listVideoWorksAction({ taskId })
    expect(old.ok && old.data[0]).toMatchObject({ id: taskId, conversationId: null, publishCopy: "Edited caption" })
    const batchId = await createVideoBatch(ctx, [{ ...draft, scenario: "batch" }], randomUUID(), [10])
    const batch = await listVideoWorksAction({ batchId })
    expect(batch.ok && batch.data[0]).toMatchObject({ batchId, conversationId: null, scenario: "batch" })
  })

  it("报价过期或余额不足时，不留下空会话或批次", async () => {
    session.id = colleague
    const ctx = await requireEnterpriseContext()
    const id = randomUUID()
    await expect(createVideoSubmission(ctx, [draft], id, [8], undefined, null)).rejects.toThrow("报价")
    await db.update(users).set({ creditsBalance: 0 }).where(eq(users.id, colleague))
    await expect(createVideoSubmission(ctx, [draft], id, [10], undefined, null)).rejects.toThrow("配额不足")
    expect(await db.select().from(videoBatches).where(eq(videoBatches.userId, colleague))).toHaveLength(0)
    expect(await db.select().from(videoConversations).where(eq(videoConversations.userId, colleague))).toHaveLength(0)
  })

  it("整批终态后才允许本人移除记录及收藏，重复删除不影响其他批次或积分", async () => {
    session.id = member
    const ctx = await requireEnterpriseContext()
    const free = { ...draft, requestedSeconds: 2 }
    const { conversationId, batchId } = await createVideoSubmission(ctx, Array(4).fill(free), randomUUID(), [4, 4, 4, 4], undefined, null)
    const id = conversationId!
    const other = await createVideoSubmission(ctx, [free], randomUUID(), [4], undefined, id)
    const rows = await db.select().from(videoTasks).where(eq(videoTasks.batchId, batchId))
    const [a, b, c, d] = rows.map(row => row.id)
    await db.update(videoTasks).set({ status: "completed", resultUrl: "/a.mp4", actualCredits: 4 }).where(eq(videoTasks.id, a!))
    await db.update(videoTasks).set({ status: "failed" }).where(eq(videoTasks.id, c!))
    await db.update(videoTasks).set({ status: "cancelled" }).where(eq(videoTasks.id, d!))
    expect(await setVideoFavoriteAction(a!, true)).toMatchObject({ ok: true })
    for (const status of ["queued", "submitting", "processing", "transferring", "uncertain"] as const) {
      await db.update(videoTasks).set({ status }).where(eq(videoTasks.id, b!))
      expect(await deleteVideoConversationBatchAction(id, batchId)).toMatchObject({ ok: false, error: expect.stringContaining("整批") })
      expect(await listVideoWorksAction({ batchId, favoritesOnly: true })).toMatchObject({ ok: true, data: [{ id: a }] })
    }
    await db.update(videoTasks).set({ status: "completed", resultUrl: "/b.mp4", actualCredits: 4 }).where(eq(videoTasks.id, b!))
    for (const person of [colleague, foreign]) {
      session.id = person
      expect(await deleteVideoConversationBatchAction(id, batchId)).toMatchObject({ ok: false })
    }
    session.id = member
    expect(await deleteVideoConversationBatchAction(randomUUID(), batchId)).toMatchObject({ ok: false })
    const ledger = () => db.select().from(creditTransactions).where(eq(creditTransactions.userId, member)).orderBy(creditTransactions.id)
    const before = await ledger()
    const deleted = await Promise.all([deleteVideoConversationBatchAction(id, batchId), deleteVideoConversationBatchAction(id, batchId)])
    expect(deleted.every(result => result.ok)).toBe(true)
    expect(await listVideoConversationGroupsAction(id)).toMatchObject({ ok: true, data: { groups: [{ id: other.batchId }] } })
    for (const filter of [{}, { favoritesOnly: true }, { completedOnly: true }])
      expect(await listVideoWorksAction({ batchId, ...filter })).toMatchObject({ ok: true, data: [] })
    expect(await setVideoFavoriteAction(a!, true)).toMatchObject({ ok: false })
    const hidden = await db.select().from(videoTasks).where(eq(videoTasks.batchId, batchId))
    expect(hidden).toHaveLength(4)
    expect(hidden.every(row => !!row.deletedAt && row.favoritedAt == null)).toBe(true)
    expect(await ledger()).toEqual(before)
  })

  it("一次报价创建同一会话的四条任务，重复提交幂等，余额不足时整组回滚", async () => {
    session.id = creator
    const images = Array.from({ length: 10 }, (_, index) => `ref-${index}.jpg`)
    const withImages = { ...draft, input: { images } }
    const quote = await quoteVideoAction([withImages])
    if (!quote.ok) throw new Error(quote.error)
    const { credits, revision } = quote.data[0]!
    const request = randomUUID()
    expect(await submitVideoConversationAction(draft, null, randomUUID(), credits, revision, 5))
      .toMatchObject({ ok: false, error: "每次最多生成 4 个视频" })
    vi.mocked(getVideoInputMetadata).mockClear()
    const result = await submitVideoConversationAction(withImages, null, request, credits, revision, 4)
    if (!result.ok) throw new Error(result.error)
    expect(vi.mocked(getVideoInputMetadata).mock.calls.map(([url]) => url)).toEqual(images)
    const { batchId, conversationId } = result.data
    expect(conversationId).toBeTruthy()
    expect(await submitVideoConversationAction(withImages, null, request, credits, revision, 4)).toEqual(result)
    expect(getVideoInputMetadata).toHaveBeenCalledTimes(images.length)

    const history = await listVideoWorksAction({ conversationId })
    if (!history.ok) throw new Error(history.error)
    expect(history.data).toHaveLength(4)
    expect(new Set(history.data.map((task) => task.id)).size).toBe(4)
    for (const task of history.data) {
      expect(task).toMatchObject({ batchId, conversationId, estimatedCredits: credits, prompt: draft.prompt, requestedSeconds: 5, input: { images } })
    }

    const single = await submitVideoConversationAction(draft, conversationId, randomUUID(), credits, revision)
    if (!single.ok) throw new Error(single.error)
    expect(await db.select().from(videoTasks).where(eq(videoTasks.batchId, single.data.batchId))).toHaveLength(1)
    expect(await submitVideoConversationAction(draft, null, randomUUID(), credits, revision, 4))
      .toMatchObject({ ok: false, error: expect.stringContaining("配额不足") })
    const [balance] = await db.select({ credits: users.creditsBalance }).from(users).where(eq(users.id, creator))
    expect(balance?.credits).toBe(60 - 5 * credits)
    const debits = await db.select().from(creditTransactions).where(and(
      eq(creditTransactions.userId, creator), eq(creditTransactions.type, "video_deduct"),
    ))
    expect(debits.map((row) => row.amount)).toEqual(Array(5).fill(-credits))
    expect(await db.select().from(videoBatches).where(eq(videoBatches.userId, creator))).toHaveLength(2)
    expect(await db.select().from(videoConversations).where(eq(videoConversations.userId, creator))).toHaveLength(1)
  })

  it("相同时间与提示词按提交整组翻页，作品和收藏只返回本人的成片", async () => {
    session.id = creator
    const conversationId = randomUUID()
    const prompt = "作品验收-" + conversationId
    const createdAt = new Date()
    await db.insert(videoConversations).values({ id: conversationId, userId: creator, enterpriseId: tenant, title: prompt })
    const batches = Array.from({ length: 11 }, () => ({
      id: randomUUID(), conversationId, userId: creator, enterpriseId: tenant, createdAt, clientRequestId: randomUUID(),
    })).sort((a, b) => b.id.localeCompare(a.id))
    await db.insert(videoBatches).values(batches)
    const tasks = batches.flatMap((batch, i) => Array.from({ length: i === 9 ? 4 : 1 }, (_, j) => ({
      ...draft, scenario: "create" as const, prompt, createdAt, id: randomUUID(), userId: creator, enterpriseId: tenant,
      modelName: "测试视频模型", batchId: batch.id, estimatedCredits: 10, priceSnapshot: { "720p": { input: 1, output: 2 } },
      status: i === 9 && j < 3 ? "completed" as const : "failed" as const,
      resultUrl: i === 9 && j < 2 ? "/test/" + j + ".mp4" : null,
    })))
    await db.insert(videoTasks).values(tasks)
    const first = await listVideoConversationGroupsAction(conversationId)
    if (!first.ok) throw new Error(first.error)
    const edge = first.data.groups.at(-1)!
    expect(first.data.more).toBe(true)
    expect(first.data.groups).toHaveLength(10)
    expect(edge.rows).toHaveLength(4)
    const second = await listVideoConversationGroupsAction(conversationId, { id: edge.id, createdAt: edge.createdAt })
    expect(second).toMatchObject({ ok: true, data: { more: false, groups: [{ id: batches[10]!.id }] } })
    const delivered = await listVideoWorksAction({ completedOnly: true, query: prompt })
    if (!delivered.ok) throw new Error(delivered.error)
    expect(delivered.data).toHaveLength(2)
    const id = delivered.data[0]!.id
    const saved = await setVideoFavoriteAction(id, true)
    expect(saved.ok).toBe(true)
    expect(await setVideoFavoriteAction(id, true)).toEqual(saved)
    expect(await listVideoWorksAction({ favoritesOnly: true, query: prompt })).toMatchObject({ ok: true, data: [{ id }] })
    expect(await setVideoFavoriteAction(tasks[0]!.id, true)).toMatchObject({ ok: false })
    for (const other of [colleague, foreign]) {
      session.id = other
      expect(await setVideoFavoriteAction(id, false)).toMatchObject({ ok: false })
      expect(await listVideoConversationGroupsAction(conversationId)).toMatchObject({ ok: true, data: { groups: [] } })
      expect(await listVideoWorksAction({ completedOnly: true, query: prompt })).toMatchObject({ ok: true, data: [] })
    }
    session.id = creator
    expect((await setVideoFavoriteAction(id, false)).ok).toBe(true)
    expect(await listVideoWorksAction({ favoritesOnly: true, query: prompt })).toMatchObject({ ok: true, data: [] })
  })
})
