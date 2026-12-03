import { randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { db } from "@/db/client"
import { creditTransactions, enterprises, users, videoConversations, videoModels, videoTasks } from "@/db/schema"
import { requireEnterpriseContext } from "@/lib/auth/session"
import { encrypt } from "@/lib/crypto"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { buildVideoRequest } from "@/lib/video/providers"
import { replicateModes, replication, videoWorkflowPrompt } from "@/lib/video/workflows"
import { runVideoQueue } from "@/lib/queue/video-processor"
import { createVideoSubmission, prepareVideoRows, type VideoDraft } from "@/server/services/video-tasks"
import { listVideoWorksAction, quoteVideoAction, submitVideoAction } from "@/server/actions/video"

const session = vi.hoisted(() => ({ id: "" }))
const provider = vi.hoisted(() => ({ submit: vi.fn() }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => ({ user: { id: session.id } }) }))
vi.mock("@/lib/video/providers", async orig => ({ ...await orig<typeof import("@/lib/video/providers")>(), submitVideo: provider.submit }))
vi.mock("@/lib/video/media", () => ({
  getVideoInputMetadata: async (url: string) => url.endsWith("mp4") ? { contentType: "video/mp4", durationSeconds: 2.2 } : { contentType: "image/jpeg" },
  getVideoInputUrl: async (url: string) => url,
  storeGeneratedVideo: async () => ({ mediaUrl: "/fixture/clip.mp4", width: 1280, height: 720, durationSeconds: 4 }),
}))

const tenant = randomUUID(), user = randomUUID(), model = randomUUID()
beforeAll(async () => {
  await db.insert(enterprises).values({ id: tenant, name: "视频工作区集成测试", slug: "wv-" + tenant, videoMaxConcurrent: 1 })
  await db.insert(users).values({ id: user, enterpriseId: tenant, username: "wv-" + user, passwordHash: "test", creditsBalance: 200 })
  await db.insert(videoModels).values({ id: model, enterpriseId: tenant, protocol: "grsai", displayName: "测试模型", name: "wan-3.0",
    apiEndpoint: "https://fixture.invalid", apiKeyEncrypted: encrypt("fixture"), capabilities: getVideoCapabilities("grsai","wan-3.0")!,
    prices: { "720p": { input: 1, output: 2 } }, isActive: true })
  session.id = user
})
afterAll(async () => {
  await db.delete(videoTasks).where(eq(videoTasks.enterpriseId, tenant))
  await db.delete(users).where(eq(users.id, user))
  await db.delete(enterprises).where(eq(enterprises.id, tenant))
})

describe("视频工作区端到端任务流（隔离的上游和媒体适配器）", () => {
  it("三种来源分别报价和结算，仅普通生成进入对话，工具模式及素材传到模型，作品筛选与游标可叠加", async () => {
    const ctx = await requireEnterpriseContext()
    const base: VideoDraft = { scenario: "create", modelId: model, prompt: "开盒演示", requestedSeconds: 5, requestedResolution: "720p", aspectRatio: "9:16", input: {} }
    const replicate: VideoDraft = { ...base, scenario: "replicate", brief: { replicateMode: "motion", templateId: "motion-02" },
      input: { videos: [{ url: "reference.mp4", seconds: 100 }], images: ["role.jpg"] } }
    const ad: VideoDraft = { ...base, scenario: "commerce", input: { images: ["item.jpg", "role.jpg"] },
      brief: { marketingTool: "ad", styleId: "unbox", product: "纸牌", productImage: "item.jpg", characterImage: "role.jpg" } }
    const prepared = await prepareVideoRows(ctx, [base, replicate, ad])
    expect(prepared.map(row => row.estimatedCredits)).toEqual([10,13,10])
    const receipts = []
    for (const row of prepared) receipts.push(await createVideoSubmission(ctx, [row], randomUUID(), [row.estimatedCredits], [row.revision], null))
    expect(receipts.map(row => !!row.conversationId)).toEqual([true, false, false])
    expect(await db.select().from(videoConversations).where(eq(videoConversations.userId,user))).toHaveLength(1)
    provider.submit.mockResolvedValue({ kind: "ready", url: "https://fixture.invalid/result.mp4" })
    let running = true
    const worker = runVideoQueue(() => running, 20, tenant)
    try {
      await vi.waitFor(async () => {
        const rows = await db.select().from(videoTasks).where(eq(videoTasks.enterpriseId,tenant))
        expect(rows.every(row => row.status === "completed")).toBe(true)
        expect(rows.map(row => row.actualCredits).sort((a,b) => a-b)).toEqual([8,8,11])
      }, { timeout: 16000 })
    } finally { running = false; await worker }
    expect(provider.submit.mock.calls.some(([,p]) => p.prompt.includes("模仿源视频的动作") && p.videos[0].url === "reference.mp4")).toBe(true)
    expect(provider.submit.mock.calls.some(([,p]) => p.prompt.includes("参考图 2 用作角色") && p.prompt.includes("跟随双手拆盒"))).toBe(true)
    const ledger = await db.select().from(creditTransactions).where(eq(creditTransactions.userId,user))
    expect(ledger.reduce((n,r) => n + r.amount,0)).toBe(-27)
    const filtered = await listVideoWorksAction({ scenario: "commerce", status: "completed", query: "纸牌", modelId: model })
    expect(filtered.ok && filtered.data).toMatchObject([{ brief: { styleId: "unbox" }, actualCredits: 8, conversationId: null }])
    const all = await listVideoWorksAction({ query: "开盒" })
    if (!all.ok) throw new Error(all.error)
    const first = all.data[0]!
    const updated = await listVideoWorksAction({ taskIds: [first.id, randomUUID()] })
    expect(updated.ok && updated.data.map(row => row.id)).toEqual([first.id])
    const next = await listVideoWorksAction({ query: "开盒", before: { id: first.id, createdAt: first.createdAt } })
    expect(next.ok && next.data.map(row => row.id)).toEqual(all.data.slice(1).map(row => row.id))
    await expect(prepareVideoRows(ctx, [{ ...ad, brief: { ...ad.brief, productImage: "outside.jpg" } }])).rejects.toThrow("不在本次素材")
  }, 25000)

  it("H3 的三种复刻能力可用纯文字或自带图片报价提交并生成对应的模型请求", async () => {
    const h3 = randomUUID()
    await db.insert(videoModels).values({ id: h3, enterpriseId: tenant, protocol: "grsai", displayName: "MiniMax H3", name: "minimax-h3",
      apiEndpoint: "https://fixture.invalid", apiKeyEncrypted: encrypt("fixture"), isActive: true,
      capabilities: getVideoCapabilities("grsai", "minimax-h3")!, prices: { "768p": { input: 1, output: 2 } } })
    for (const [index, mode] of [...replicateModes, "motion" as const].entries()) {
      const images = index === 3 ? ["role.jpg"] : []
      const prompt = replication[mode].prompt
      const draft: VideoDraft = { scenario: "replicate", modelId: h3, prompt, brief: { replicateMode: mode }, input: { images },
        aspectRatio: "9:16", requestedSeconds: 5, requestedResolution: "768p" }
      const quote = await quoteVideoAction([draft])
      if (!quote.ok) throw new Error(quote.error)
      const [item] = quote.data
      expect(item).toMatchObject({ inputSeconds: 0, credits: 10 })
      const receipt = await submitVideoAction([draft], randomUUID(), [10], [item!.revision])
      if (!receipt.ok) throw new Error(receipt.error)
      const [row] = await db.select().from(videoTasks).where(eq(videoTasks.batchId, receipt.data))
      expect(row).toMatchObject({ input: { videos: [], images }, prompt, brief: { replicateMode: mode } })
      const body = buildVideoRequest({ protocol: "grsai", apiEndpoint: "https://fixture.invalid", apiKey: "test", name: "minimax-h3" }, {
        ...row!.input, prompt: videoWorkflowPrompt(row!.prompt, row!.brief, row!.input),
        ratio: row!.aspectRatio, resolution: row!.requestedResolution, duration: row!.requestedSeconds })
      expect(body).not.toHaveProperty("videos")
      if (images.length) {
        expect(body).toHaveProperty("images", images)
        expect(body.prompt).toContain("图片")
      } else {
        expect(body.prompt).toBe(prompt)
        expect(body).not.toHaveProperty("images")
      }
    }
  })
})
