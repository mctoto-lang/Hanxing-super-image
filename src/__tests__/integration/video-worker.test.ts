import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { db } from "@/db/client"
import {
  enterprises,
  users,
  videoTasks,
  videoModels,
  videoBatches,
  creditTransactions,
} from "@/db/schema"
import { encrypt } from "@/lib/crypto"
import { runVideoQueue } from "@/lib/queue/video-processor"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { VideoProviderError } from "@/lib/video/providers"
import { deductUserCredits } from "@/server/services/credits-service"
import type { VideoProtocol } from "@/lib/video/model-types"

const adapters = vi.hoisted(() => ({ submit: vi.fn(), poll: vi.fn(), transfer: vi.fn() }))
vi.mock("@/lib/video/providers", async (original) => ({
  ...(await original<typeof import("@/lib/video/providers")>()),
  submitVideo: adapters.submit,
  pollVideo: adapters.poll,
}))
vi.mock("@/lib/video/media", () => ({
  storeGeneratedVideo: adapters.transfer,
  getVideoInputUrl: vi.fn(),
  getVideoInputMetadata: vi.fn(),
}))

let enterprise: string, user: string, batch: string
const models = new Map<VideoProtocol, string>()
const loops: Promise<void>[] = []
let running = false
const prices = { "1080p": { input: 2, output: 5 }, "720p": { input: 1, output: 3 } }
beforeAll(async () => {
  const [tenant] = await db
    .insert(enterprises)
    .values({ name: "视频队列测试", slug: randomUUID(), videoMaxConcurrent: 1 })
    .returning()
  enterprise = tenant!.id
  const [person] = await db
    .insert(users)
    .values({
      username: "v_" + randomUUID(),
      passwordHash: "test-only",
      enterpriseId: enterprise,
      creditsBalance: 200,
    })
    .returning()
  user = person!.id
  const [group] = await db
    .insert(videoBatches)
    .values({ userId: user, enterpriseId: enterprise, clientRequestId: randomUUID() })
    .returning()
  batch = group!.id
  for (const protocol of ["grsai", "jimeng"] as const) {
    const name = protocol === "grsai" ? "wan-3.0" : "jimeng-video-3.0-fast"
    const [row] = await db
      .insert(videoModels)
      .values({
        enterpriseId: enterprise,
        protocol,
        name,
        displayName: name,
        apiEndpoint: "https://example.invalid",
        apiKeyEncrypted: encrypt("fixture"),
        prices,
        capabilities: getVideoCapabilities(protocol, name)!,
        isActive: true,
      })
      .returning()
    models.set(protocol, row!.id)
  }
})
afterEach(async () => {
  running = false
  await Promise.all(loops.splice(0))
  vi.clearAllMocks()
})
afterAll(async () => {
  if (enterprise) {
    await db.delete(videoTasks).where(eq(videoTasks.enterpriseId, enterprise))
    await db.delete(users).where(eq(users.enterpriseId, enterprise))
    await db.delete(enterprises).where(eq(enterprises.id, enterprise))
  }
})

async function queued(protocol: VideoProtocol) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(videoTasks)
      .values({
        enterpriseId: enterprise,
        userId: user,
        batchId: batch,
        modelId: models.get(protocol)!,
        modelName: protocol,
        scenario: "create",
        prompt: "test",
        requestedSeconds: 8,
        requestedResolution: "1080p",
        aspectRatio: "16:9",
        input: {},
        priceSnapshot: prices,
        estimatedCredits: 40,
      })
      .returning()
    await deductUserCredits({
      tx,
      enterpriseId: enterprise,
      userId: user,
      taskId: row!.id,
      amount: 40,
      type: "video_deduct",
    })
    return row!.id
  })
}
async function awaitStatus(id: string, status: string) {
  return vi.waitFor(
    async () => {
      const [record] = await db.select().from(videoTasks).where(eq(videoTasks.id, id))
      expect(record?.status).toBe(status)
      return record!
    },
    { timeout: 8000, interval: 35 },
  )
}
function start() {
  running = true
  loops.push(
    runVideoQueue(() => running, 20, enterprise),
    runVideoQueue(() => running, 22, enterprise),
  )
}
describe("视频 worker 租约、并发与结算", () => {
  it("双消费者提交一次 Grsai，按持久化任务 ID 恢复查询，成片降档时仅退一次", async () => {
    adapters.submit.mockResolvedValue({ kind: "remote", id: "remote-task" })
    adapters.poll.mockResolvedValue({ status: "succeeded", url: "https://example.invalid/result.mp4" })
    adapters.transfer.mockResolvedValue({
      mediaUrl: "/private/result",
      durationSeconds: 6,
      width: 1280,
      height: 720,
    })
    const id = await queued("grsai")
    start()
    await awaitStatus(id, "processing")
    running = false
    await Promise.all(loops.splice(0))
    await db.update(videoTasks).set({ nextPollAt: new Date() }).where(eq(videoTasks.id, id))
    start()
    await awaitStatus(id, "completed")
    expect(adapters.submit).toHaveBeenCalledTimes(1)
    expect(adapters.poll).toHaveBeenCalledWith(expect.anything(), "remote-task")
    const [row] = await db.select().from(videoTasks).where(eq(videoTasks.id, id))
    expect(row).toMatchObject({
      resultUrl: "/private/result",
      actualCredits: 18,
      actualResolution: "720p",
    })
    const events = await db.select().from(creditTransactions).where(eq(creditTransactions.taskId, id))
    expect(events.map((e) => e.amount).sort((a, b) => a - b)).toEqual([-40, 22])
  })
  it("即梦断线只投一次，第 119 分钟仍等待，第 121 分钟只退一次预扣", async () => {
    adapters.submit.mockRejectedValue(new VideoProviderError("连接中断", true))
    const id = await queued("jimeng")
    start()
    const pending = await awaitStatus(id, "uncertain")
    expect(pending.error).toContain("2 小时")
    running = false
    await Promise.all(loops.splice(0))
    await db.update(videoTasks)
      .set({ startedAt: new Date(Date.now() - 119 * 60_000), nextPollAt: new Date() })
      .where(eq(videoTasks.id, id))
    start()
    await vi.waitFor(async () => {
      const [row] = await db.select().from(videoTasks).where(eq(videoTasks.id, id))
      expect(row?.status).toBe("uncertain")
      expect(row?.error).toContain("自动退回预扣积分")
      expect(row?.nextPollAt?.getTime()).toBeGreaterThan(Date.now() + 30_000)
    })
    const beforeDeadline = await db.select().from(creditTransactions).where(eq(creditTransactions.taskId, id))
    expect(beforeDeadline.map((r) => r.amount)).toEqual([-40])
    await db
      .update(videoTasks)
      .set({ startedAt: new Date(Date.now() - 121 * 60_000), nextPollAt: new Date() })
      .where(eq(videoTasks.id, id))
    await awaitStatus(id, "failed")
    expect(adapters.submit).toHaveBeenCalledTimes(1)
    const refunds = await db
      .select()
      .from(creditTransactions)
      .where(and(eq(creditTransactions.taskId, id), eq(creditTransactions.type, "video_refund")))
    expect(refunds.map((r) => r.amount)).toEqual([40])
  })
  it("即梦同步返回成片，中转结果转存后结算", async () => {
    adapters.submit.mockResolvedValue({ kind: "ready", url: "https://example.invalid/clip.mp4" })
    adapters.transfer.mockResolvedValue({
      mediaUrl: "/private/jm",
      width: 1920,
      height: 1080,
      durationSeconds: 7.99,
    })
    const id = await queued("jimeng")
    start()
    await awaitStatus(id, "completed")
    expect(adapters.poll).not.toHaveBeenCalled()
    const [row] = await db.select().from(videoTasks).where(eq(videoTasks.id, id))
    expect(row).toMatchObject({ resultUrl: "/private/jm", actualCredits: 40 })
  })
})
