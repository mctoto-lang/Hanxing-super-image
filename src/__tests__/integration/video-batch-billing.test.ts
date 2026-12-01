import { randomUUID } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { db } from "@/db/client"
import { creditTransactions, enterprises, users, videoBatches, videoModels, videoTasks } from "@/db/schema"
import { requireEnterpriseContext } from "@/lib/auth/session"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { createVideoBatch, finishVideoTask, prepareVideoRows } from "@/server/services/video-tasks"

const session = vi.hoisted(() => ({ id: "" }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => ({ user: { id: session.id } }) }))
vi.mock("@/lib/video/media", () => ({
  getVideoInputMetadata: async () => ({ contentType: "video/mp4", durationSeconds: 2.9 }),
}))

const tenant = randomUUID(), user = randomUUID(), model = randomUUID()
const draft = {
  modelId: model, scenario: "create", prompt: "测试画面", requestedSeconds: 5,
  requestedResolution: "720p", aspectRatio: "16:9", input: {},
}

beforeAll(async () => {
  // 测试租户暂停视频队列认领，避免开发 worker 抢走本套用例的任务。
  await db.insert(enterprises).values({ id: tenant, slug: "video-batch-" + tenant, name: "视频测试", videoMaxConcurrent: 0 })
  await db.insert(users).values({ id: user, enterpriseId: tenant, username: "video-" + user, passwordHash: "fixture", creditsBalance: 70 })
  await db.insert(videoModels).values({
    id: model, enterpriseId: tenant, name: "wan-3.0", displayName: "万相", protocol: "grsai",
    apiEndpoint: "https://fixture.example", apiKeyEncrypted: "test-only", isActive: true,
    capabilities: getVideoCapabilities("grsai", "wan-3.0")!, prices: { "720p": { input: 2, output: 3 } },
  })
  session.id = user
})

afterAll(async () => {
  await db.delete(videoTasks).where(eq(videoTasks.enterpriseId, tenant))
  await db.delete(users).where(eq(users.id, user))
  await db.delete(enterprises).where(eq(enterprises.id, tenant))
})

async function balance() {
  const [row] = await db.select({ value: users.creditsBalance }).from(users).where(eq(users.id, user))
  return row!.value
}

describe("视频批次与积分事务", () => {
  it("并发相同请求只建一个批次，每条任务只扣一次，终态退款只入账一次", async () => {
    const ctx = await requireEnterpriseContext()
    const key = randomUUID()
    const ids = await Promise.all(Array.from({ length: 5 }, () => createVideoBatch(ctx, [draft, draft], key, [15, 15])))
    expect(new Set(ids).size).toBe(1)
    const tasks = await db.select().from(videoTasks).where(eq(videoTasks.batchId, ids[0]!))
    expect(tasks).toHaveLength(2)
    expect(await balance()).toBe(40)
    const id = tasks[0]!.id
    await Promise.all(Array.from({ length: 3 }, () => db.transaction(async (tx) => {
      const [task] = await tx.select().from(videoTasks).where(eq(videoTasks.id, id)).for("update")
      await finishVideoTask(tx, task!, "completed", 9, { actualSeconds: 3 })
    })))
    const ledger = await db.select().from(creditTransactions).where(and(eq(creditTransactions.enterpriseId, tenant), eq(creditTransactions.taskId, id)))
    expect(ledger.map((t) => t.amount).sort((a, b) => a - b)).toEqual([-15, 6])
    expect(await balance()).toBe(46)
  })

  it("批次总额超出配额时退回先前行，过期报价拒绝提交", async () => {
    const ctx = await requireEnterpriseContext()
    const initial = await balance()
    const key = randomUUID()
    const rows = Array.from({ length: 6 }, () => draft)
    await expect(createVideoBatch(ctx, rows, key, rows.map(() => 15))).rejects.toThrow("个人配额不足")
    await expect(createVideoBatch(ctx, [draft], key, [12])).rejects.toThrow("报价")
    expect(await balance()).toBe(initial)
    const batches = await db.select().from(videoBatches).where(eq(videoBatches.clientRequestId, key))
    expect(batches).toHaveLength(0)
  })

  it("参考视频按服务端探测秒数向上取整，禁止无模块或跨租户模型提交", async () => {
    const ctx = await requireEnterpriseContext()
    const reference = { ...draft, scenario: "replicate", input: { videos: [{ url: "fixture", seconds: 0 }] } }
    const [prepared] = await prepareVideoRows(ctx, [reference])
    expect(prepared!.estimatedCredits).toBe(3 * 2 + 5 * 3)
    await expect(prepareVideoRows({ ...ctx, canAccess: () => false }, [draft])).rejects.toThrow("权限")
    const other = randomUUID()
    await expect(prepareVideoRows({ ...ctx, user: { ...ctx.user, enterpriseId: other }, enterprise: { ...ctx.enterprise!, id: other } }, [draft])).rejects.toThrow("本企业")
  })
})
