import { insertPaidImageTask, retryPaidImage, listMemberImageModels } from "@/server/services/image-submission"
import { publishImages } from "@/lib/queue/open-image-dispatch"
import { providerRequests } from "@/db/schema"
import { UPLOAD_ROOT } from "@/lib/storage/upload-root"
import { randomUUID } from "node:crypto"
import { readFile, rm } from "node:fs/promises"
import path from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { creditTransactions, enterprises, generationReferences, generationTasks, imageDeliveries, models, openOperations, users, videoModels, videoTasks } from "@/db/schema"
import { encrypt } from "@/lib/crypto"
import { env } from "@/lib/env"
import { redis } from "@/lib/redis"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { runVideoQueue } from "@/lib/queue/video-processor"
import { processOpenImage, scheduleOpenImages } from "@/lib/queue/open-image-worker"
import { enqueueOpenImageTask } from "@/lib/queue/open-image-dispatch"
import * as queue from "@/lib/queue/task-queue"
import { signedReference } from "@/server/services/open-platform/generation-references"
import { uploadVideoInput } from "@/lib/video/media"
import { GET as rawUpload } from "@/app/uploads/[...path]/route"
import { signMediaPath, signUploadToken } from "@/lib/storage/upload-token"
import * as external from "@/lib/upload/external-reference"
import { loadUserContext } from "@/lib/auth/user-context"
import { createVideoSubmission, finishVideoTask } from "@/server/services/video-tasks"
import { bindOpenGenerationMember, createOpenConnection, setOpenConnectionEnabled, updateOpenGrantMatrix } from "@/server/actions/open-platform"
import { listAssetsAction } from "@/server/actions/assets"
import { selectVideoSourceAction } from "@/server/actions/video-sources"
import { listVideoWorksAction } from "@/server/actions/video"
import { GET as mcpGet, POST as mcpPost } from "@/app/api/open/mcp/route"
import { PUT as upload } from "@/app/api/open/media/upload/[id]/route"
import { GET as reference } from "@/app/api/open/media/reference/[id]/route"
import { GET as imageResult } from "@/app/api/open/media/result/[id]/[index]/route"
import { GET as videoMedia } from "@/app/api/video/media/[...parts]/route"
import { POST as rest } from "@/app/api/open/v1/[...path]/route"

const session = vi.hoisted(() => ({ id: "" }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => session.id ? { user: { id: session.id } } : null }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+s8AAAAASUVORK5CYII=", "base64")
const endpoint = "https://relay.example.invalid"
const tenants: string[] = []
const keys: { id: string; key: string }[] = []
const uploads: string[] = []
function fixturePath(url: string) {
  if (!url.startsWith("/uploads/")) throw new Error("Expected a local upload")
  const file = path.resolve(UPLOAD_ROOT, url.slice("/uploads/".length))
  if (!file.startsWith(UPLOAD_ROOT + path.sep)) throw new Error("Unexpected upload path")
  return file
}
const clients: Client[] = []
const imageFiles: string[] = []
let admin: string, member: string, nextMember: string, foreign: string, imageModel: string, videoModel: string
let a: Client, b: Client, other: Client
const data = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  if (result.isError) throw new Error(JSON.stringify(result.content))
  return (result.structuredContent as { data: Record<string, unknown> }).data
}
function call(client: Client, name: string, args: Record<string, unknown>) { return client.callTool({ name, arguments: args }) }
async function balance() { return (await db.select({ value: users.creditsBalance }).from(users).where(eq(users.id, member)))[0]!.value }
const conn = async (owner: string, media: ("image" | "video")[] = ["image","video"]) => {
  const c = await createOpenConnection({ name: "生成测试", scopes: [], generationUserId: owner, generationKinds: media })
  if (!c.ok) throw new Error(c.error)
  keys.push(c)
  const client = new Client({ name: "media-integration", version: "1" })
  await client.connect(new StreamableHTTPClientTransport(new URL("/api/open/mcp", env.NEXT_PUBLIC_APP_URL), {
    requestInit: { headers: { Authorization: "Bearer " + c.key } },
    fetch: async (url, init) => { const r = new Request(url, init); return r.method === "POST" ? mcpPost(r) : mcpGet(r) },
  }))
  clients.push(client)
  return client
}
beforeAll(async () => {
  for (let i = 0; i < 2; i++) {
    const [e] = await db.insert(enterprises).values({ slug: randomUUID(), name: "MCP 生成验收", enabledModules: ["open_platform","create","assets","video"], maxConcurrent: 8 }).returning()
    tenants.push(e!.id)
  }
  async function user(ent: string, owner = false) {
    return (await db.insert(users).values({ enterpriseId: ent, username: "gen-" + randomUUID(), passwordHash: "test",
      enterpriseRole: owner ? "owner" : "member", creditsBalance: 100 }).returning())[0]!.id
  }
  admin = await user(tenants[0]!, true); member = await user(tenants[0]!); nextMember = await user(tenants[0]!); foreign = await user(tenants[1]!, true)
  const cfg = { enterpriseId: tenants[0]!, isActive: true, apiEndpoint: endpoint, apiKeyEncrypted: encrypt("fixture"), maxConcurrent: 8 }
  imageModel = (await db.insert(models).values({ ...cfg, name: "test-image", displayName: "测试图片", apiFormat: "grsai", costPerImage: 5,
    supportsImageCount: true, supportsReferenceImage: true, maxReferenceImages: 3 }).returning())[0]!.id
  // 并行测试中的平台模型不应改变本用例的可见集。
  await db.update(enterprises).set({ visiblePresetModels: [imageModel] }).where(eq(enterprises.id, tenants[0]!))
  videoModel = (await db.insert(videoModels).values({ ...cfg, protocol: "grsai", name: "wan-3.0", displayName: "测试视频",
    capabilities: getVideoCapabilities("grsai", "wan-3.0")!, prices: { "720p": { input: 0, output: 2 } } }).returning())[0]!.id
  session.id = admin
  a = await conn(member); b = await conn(nextMember)
  session.id = foreign; other = await conn(foreign)
  session.id = admin
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); session.id = admin })
afterAll(async () => {
  for (const c of clients) await c.close()
  for (const file of uploads) await rm(fixturePath(file), { force: true })
  for (const file of imageFiles) await rm(file, { force: true })
  for (const tenant of tenants) {
    const root = path.resolve(UPLOAD_ROOT, ".video-output")
    const dir = path.resolve(root, tenant)
    if (path.dirname(dir) === root) await rm(dir, { recursive: true, force: true })
    await db.delete(videoTasks).where(eq(videoTasks.enterpriseId, tenant))
    const tasks = await db.delete(generationTasks).where(eq(generationTasks.enterpriseId, tenant)).returning({ id: generationTasks.id })
    for (const {id} of tasks) {
      await redis.zrem("hanxing:queue:global", tenant + ":" + id)
      await redis.del("hanxing:ent:" + tenant + ":task:" + id)
    }
    await redis.del("hanxing:ent:" + tenant + ":queue:tasks")
    await db.delete(users).where(eq(users.enterpriseId, tenant))
    await db.delete(enterprises).where(eq(enterprises.id, tenant))
  }
  for (const key of keys) await redis.del("hanxing:open:" + key.id + ":rate")
})

const imageArgs = () => ({ modelId: imageModel, prompt: "生成商品图", imageSize: "1024x1024" })
const videoArgs = () => ({ modelId: videoModel, prompt: "测试成片", resolution: "720p", seconds: 10, aspectRatio: "16:9" })
const submitImage = (args: Record<string, unknown> = {}) => call(a, "generation_submit_image", { ...imageArgs(), operationId: randomUUID(), ...args })
async function videoInput(extras = {}) {
  const input = { ...videoArgs(), ...extras }
  const q = data(await call(a, "generation_quote", { request: { kind: "video", ...input } }))
  return { ...input, operationId: randomUUID(), expectedCredits: q.estimatedCredits, revision: q.revision }
}
async function makeReference() {
  const ticket = data(await call(a, "generation_prepare_upload", { filename: "ref.png", contentType: "image/png", byteSize: png.length }))
  const id = String(ticket.referenceId)
  expect(ticket.expiresAt).toBeNull()
  const pending = await submitImage({ referenceIds: [id] })
  expect(pending.isError).toBe(true)
  const req = () => new Request(String(ticket.uploadUrl), { method: "PUT", headers: { authorization: "Bearer " + keys[0]!.key, "content-type": "image/png" }, body: new Uint8Array(png) })
  const params = { params: Promise.resolve({ id }) }
  expect((await upload(req(), params)).status).toBe(200)
  expect((await upload(req(), params)).status).toBe(409)
  const [row] = await db.select().from(generationReferences).where(eq(generationReferences.id, id))
  uploads.push(row!.objectUrl)
  return row!
}
async function imageWorker(id: string) {
  // Simulate the consumer taking this specific tenant job from Redis, without consuming other test tenants.
  await processOpenImage(id, 8)
}
describe("企业 MCP 原生生成", () => {
  it("按成员、企业和模型发现工具，固定绑定，REST 没有付费动作", async () => {
    expect((await a.listTools()).tools.filter(t => t.name.startsWith("generation_"))).toHaveLength(7)
    expect((await other.listTools()).tools.some(t => t.name === "generation_submit_image")).toBe(false)
    expect((await bindOpenGenerationMember(keys[0]!.id, nextMember)).ok).toBe(false)
    expect((await createOpenConnection({ name: "越界", scopes: [], generationKinds: ["image"], generationUserId: foreign })).ok).toBe(false)
    const same = keys[0]!.id
    expect((await updateOpenGrantMatrix([{ kind: "generation", media: "video", connectionId: same, granted: false }])).ok).toBe(true)
    expect((await a.listTools()).tools.some(t => t.name === "generation_submit_video")).toBe(false)
    expect((await call(a, "generation_submit_video", {})).isError).toBe(true)
    await updateOpenGrantMatrix([{ kind: "generation", media: "video", connectionId: same, granted: true }])
    const budget = await balance()
    await db.update(enterprises).set({ enabledModules: ["open_platform", "assets", "video"] }).where(eq(enterprises.id, tenants[0]!))
    try {
      expect((await a.listTools()).tools.some(t => t.name === "generation_submit_image")).toBe(false)
      expect((await submitImage()).isError).toBe(true)
    } finally {
      await db.update(enterprises).set({ enabledModules: ["open_platform", "create", "assets", "video"] }).where(eq(enterprises.id, tenants[0]!))
    }
    await db.update(models).set({ isActive: false }).where(eq(models.id, imageModel))
    try {
      expect((await a.listTools()).tools.some(t => t.name === "generation_submit_image")).toBe(false)
      expect(data(await call(a, "generation_list_models", {kind: "image"})).models).toEqual([])
      expect((await submitImage()).isError).toBe(true)
    } finally { await db.update(models).set({ isActive: true }).where(eq(models.id, imageModel)) }
    expect(await balance()).toBe(budget)
    const r = await rest(new Request("http://localhost/api/open/v1/generation_submit_image", { method: "POST",
      headers: { authorization: "Bearer " + keys[0]!.key, "content-type": "application/json" }, body: "{}" }), { params: Promise.resolve({ path: ["generation_submit_image"] }) })
    expect(r.status).toBe(404)
  })

  it("参考图随存储对象到期，签名不延长对象可用期，未发送任务全额退款", async () => {
    const ref = await makeReference()
    expect(ref.objectUrl).toContain("/uploads/.video-input/" + tenants[0] + "/image/")
    for (const client of [b, other]) expect((await call(client, "generation_quote", { request: { ...imageArgs(), kind: "image", referenceIds: [ref.id] } })).isError).toBe(true)
    expect((await submitImage({ referenceImages: [ref.objectUrl] })).isError).toBe(true)
    expect((await call(a, "generation_import_reference", { url: "https://127.0.0.1/image.png" })).isError).toBe(true)
    const download = vi.spyOn(external, "downloadExternalReference").mockResolvedValue(png)
    const imported = data(await call(a, "generation_import_reference", { url: "https://supplier.example/sample.png" }))
    const [copy] = await db.select().from(generationReferences).where(eq(generationReferences.id, String(imported.referenceId)))
    uploads.push(copy!.objectUrl); download.mockRejectedValue(new Error("gone"))
    const before = await balance()
    const paid = data(await submitImage({ referenceIds: [ref.id] }))
    const link = await signedReference(ref)
    const params = { params: Promise.resolve({ id: ref.id }) }
    session.id = ""
    const ok = await reference(new Request(link), params)
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(png)
    expect(ok.headers.get("cache-control")).toContain("no-store")
    const oldDate = new Date("2020-01-01")
    await db.update(generationReferences).set({ createdAt: oldDate, readyAt: oldDate }).where(eq(generationReferences.id, ref.id))
    expect((await reference(new Request(link, { method: "HEAD" }), params)).status).toBe(200)
    const expiredTicket = signMediaPath("/api/open/media/reference/" + ref.id, oldDate)
    expect((await reference(new Request(expiredTicket), params)).status).toBe(403)
    await rm(fixturePath(ref.objectUrl))
    for (const method of ["GET","HEAD"]) expect((await reference(new Request(link, { method }), params)).status).toBe(404)
    const net = vi.fn()
    vi.stubGlobal("fetch", net)
    await imageWorker(String(paid.taskId))
    expect(await db.select().from(generationReferences).where(eq(generationReferences.id, ref.id))).toHaveLength(1)
    expect(net).not.toHaveBeenCalled()
    expect(await balance()).toBe(before)
    expect(data(await call(a, "generation_get_task", { kind: "image", taskId: paid.taskId }))).toMatchObject({ status: "failed", refundedCredits: 5 })
    expect(data(await call(a, "generation_quote", { request: { kind: "image", ...imageArgs(), referenceIds: [copy!.id] } })).estimatedCredits).toBe(5)
    const native = await uploadVideoInput(new Response(new Uint8Array(png)).body!, "image/png", ref.enterpriseId, ref.userId)
    const [webRef] = await db.select().from(generationReferences).where(eq(generationReferences.id,native.url.split("/").at(-1)!))
    uploads.push(webRef!.objectUrl)
    expect(path.dirname(webRef!.objectUrl)).toBe(path.dirname(ref.objectUrl))
    expect(webRef!.connectionId).toBeNull()
    expect((await call(a, "generation_quote", { request: { kind: "image", ...imageArgs(), referenceIds: [webRef!.id] } })).isError).toBe(true)
  })

  it("并发重放、丢失 Redis 应答、重启、转存失败及逐张退款", async () => {
    const before = await balance()
    const input = { operationId: randomUUID(), imageCount: 3, expectedCredits: 15 }
    const original = queue.enqueue
    expect(before).toBe(100)
    const queueAck = vi.spyOn(queue, "enqueue").mockImplementationOnce(async task => { await original(task); throw Error("lost ack") })
    const receipts = await Promise.all([submitImage(input), submitImage(input)])
    const id = String(data(receipts[0]!).taskId)
    expect(data(receipts[1]!).taskId).toBe(id)
    expect((await balance())).toBe(before - 15)
    expect((await submitImage({ ...input, prompt: "变更" })).isError).toBe(true)
    expect(queueAck).toHaveBeenCalledTimes(1)
    const submissions: string[] = []
    let unavailable = true
    const img = "https://relay.example.invalid/output.jpg"
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string, init?: RequestInit) => {
      if (init?.method === "POST") {
        expect(JSON.parse(String(init.body)).replyType).toBe("async")
        submissions.push("post")
        return Response.json({ id: String(submissions.length), status: "running" })
      }
      if (String(url).includes("/api/result")) return Response.json(String(url).endsWith("id=3") ? { status: "failed" } : { status: "succeeded", results: [{ url: img }] })
      return unavailable ? new Response(null, { status: 503 }) : new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } })
    }))
    await Promise.all([imageWorker(id), imageWorker(id)])
    await imageWorker(id)
    expect(submissions).toHaveLength(3)
    expect((await db.select().from(imageDeliveries).where(eq(imageDeliveries.taskId,id))).map(s => s.state).sort()).toEqual(["failed","transferring","transferring"])
    unavailable = false
    await imageWorker(id); await imageWorker(id)
    const result = data(await call(a, "generation_get_task", { taskId: id, kind: "image" }))
    expect(result).toMatchObject({ status: "completed", delivered: 2, estimatedCredits: 15, netCredits: 10, refundedCredits: 5 })
    expect(await balance()).toBe(before - 10)
    expect(submissions).toHaveLength(3)
    expect((await db.select().from(creditTransactions).where(eq(creditTransactions.taskId,id))).map(r => r.amount).sort((a,b) => a-b)).toEqual([-15,5])
    const url = (result.results as { url: string }[])[0]!.url
    const index = new URL(url).pathname.split("/").at(-1)!
    const webParams = { params: Promise.resolve({ id, index }) }
    const imgResponse = await imageResult(new Request(url), webParams)
    expect(imgResponse.headers.get("content-type")).toBe("image/png")
    expect(Buffer.from(await imgResponse.arrayBuffer())).toEqual(png)
    session.id = member
    const asset = (await listAssetsAction()).find(t => t.id === id)
    expect(asset?.resultImages).toHaveLength(2)
    const stored = await db.select().from(imageDeliveries).where(eq(imageDeliveries.taskId, id)).orderBy(imageDeliveries.index)
    imageFiles.push(...stored.flatMap(row => row.resultUrl ? [fixturePath(new URL(row.resultUrl).pathname)] : []))
    const webImage = new URL(asset!.resultImages![0]!, env.NEXT_PUBLIC_APP_URL)
    expect(Buffer.from(await (await imageResult(new Request(webImage), webParams)).arrayBuffer())).toEqual(png)
    const picked = await selectVideoSourceAction("asset", id, 0)
    const referenceId = picked.url!.split("/").at(-1)!
    const [selected] = await db.select().from(generationReferences).where(eq(generationReferences.id, referenceId))
    expect(selected).toMatchObject({ userId: member, connectionId: null, contentType: "image/png" })
    uploads.push(selected!.objectUrl)
    expect(await readFile(fixturePath(selected!.objectUrl))).toEqual(png)
    session.id = nextMember
    expect((await listAssetsAction()).some(t => t.id === id)).toBe(false)
    await expect(selectVideoSourceAction("asset", id, 0)).rejects.toThrow("找不到可用素材")
    for (const client of [b,other]) expect((await call(client, "generation_get_task", { taskId: id, kind: "image" })).isError).toBe(true)

    expect((await imageResult(new Request(webImage), webParams)).status).toBe(404)
    const raw = signUploadToken(stored.find(row => row.index === Number(index))!.resultUrl!)
    const parts = new URL(raw).pathname.split("/").slice(2)
    const params = { params: Promise.resolve({ path: parts }) }
    const opened = await rawUpload(new Request(raw), params)
    expect(opened.headers.get("cache-control")).toContain("no-store")
    expect(opened.status).toBe(404)
    await db.update(imageDeliveries).set({ updatedAt: new Date("2020-01-01") })
      .where(and(eq(imageDeliveries.taskId, id), eq(imageDeliveries.index, Number(index))))
    expect((await rawUpload(new Request(raw), params)).status).toBe(404)
    expect((await imageResult(new Request(url, { method: "HEAD" }), webParams)).status).toBe(200)
    await rm(fixturePath(new URL(raw).pathname))
    expect((await imageResult(new Request(url), webParams)).status).toBe(404)
    const expired = data(await call(a, "generation_get_task", { taskId: id, kind: "image" }))
    expect(expired.status).toBe("unavailable")
    expect(expired.results).toHaveLength(1)
    expect((await db.select().from(imageDeliveries).where(and(eq(imageDeliveries.taskId, id),eq(imageDeliveries.index, Number(index)))))[0]?.resultUrl).toBeTruthy()
  })

  it("未入 Redis 时按原任务恢复，受理不明不重发，到期退一次", async () => {
    const before = await balance()
    vi.spyOn(queue, "enqueue").mockRejectedValueOnce(new Error("offline"))
    const id = String(data(await submitImage()).taskId)
    expect(await queue.isTaskInQueue(tenants[0]!,id)).toBe(false)
    await db.update(generationTasks).set({ openNextAttemptAt: new Date(0) }).where(eq(generationTasks.id,id))
    await enqueueOpenImageTask(id)
    expect(await queue.isTaskInQueue(tenants[0]!,id)).toBe(true)
    const send = vi.fn().mockRejectedValue(new Error("connection closed")); vi.stubGlobal("fetch",send)
    await imageWorker(id); await imageWorker(id)
    expect(data(await call(a, "generation_get_task", { kind: "image", taskId: id })).status).toBe("uncertain")
    await db.update(generationTasks).set({ startedAt: new Date(Date.now()-3*3600_000) }).where(eq(generationTasks.id,id))
    await imageWorker(id); await imageWorker(id)
    expect(await balance()).toBe(before)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it("即梦已结束但少交一张或明确拒单时立即结算", async () => {
    const before = await balance()
    const [model] = await db.insert(models).values({
      enterpriseId: tenants[0]!, name: "jimeng-partial", displayName: "即梦两张", apiFormat: "jimeng",
      apiEndpoint: endpoint, apiKeyEncrypted: encrypt("fixture"), costPerImage: 5, extraConfig: { jimengN: 2 },
    }).returning()
    const send = vi.fn()
      .mockResolvedValueOnce(Response.json({ images: ["data:image/png;base64," + png.toString("base64")] }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
    vi.stubGlobal("fetch", send)
    const partial = String(data(await submitImage({ modelId: model!.id })).taskId)
    await imageWorker(partial)
    const [delivery] = await db.select().from(imageDeliveries).where(and(eq(imageDeliveries.taskId, partial), eq(imageDeliveries.index, 0)))
    if (delivery?.resultUrl) imageFiles.push(fixturePath(new URL(delivery.resultUrl).pathname))
    expect(data(await call(a, "generation_get_task", { taskId: partial, kind: "image" }))).toMatchObject({
      status: "completed", delivered: 1, netCredits: 5, refundedCredits: 5,
      message: expect.stringContaining("已交付 1/2 张，未交付 1 张，已退回 5 积分"),
    })
    const rejected = String(data(await submitImage({ modelId: model!.id })).taskId)
    await imageWorker(rejected)
    expect(data(await call(a, "generation_get_task", { taskId: rejected, kind: "image" }))).toMatchObject({
      status: "failed", delivered: 0, netCredits: 0, refundedCredits: 10,
    })
    expect(send).toHaveBeenCalledTimes(2)
    expect(await balance()).toBe(before - 5)
  })

  it("网页与 MCP 共用企业和模型槽位，原任务回查可释放名额", async () => {
    const before = await balance()
    const slot = { enterpriseId: tenants[0]!, modelId: imageModel, enterpriseMaxConcurrent: 1, modelMaxConcurrent: 1, ttlSec: 120 }
    expect(await queue.acquireImageSlot(slot)).toBe(true)
    const id = String(data(await submitImage()).taskId)
    const relay = vi.fn(async (_url, init?: RequestInit) => Response.json(init?.method === "POST"
      ? { id: "shared-slot", status: "running" } : { status: "failed" }))
    vi.stubGlobal("fetch", relay)
    try {
      await processOpenImage(id, 1)
      expect(relay).not.toHaveBeenCalled()
    } finally { await queue.releaseImageSlot(slot) }
    await processOpenImage(id, 1)
    expect(await queue.acquireImageSlot(slot)).toBe(false)
    await db.update(generationTasks).set({ openNextAttemptAt: new Date(0) }).where(eq(generationTasks.id, id))
    await scheduleOpenImages(true, tenants[0])
    expect(relay).toHaveBeenCalledTimes(2)
    expect(await balance()).toBe(before)
    expect(await queue.acquireImageSlot(slot)).toBe(true)
    await queue.releaseImageSlot(slot)
  })

  it("视频校验、连接独立编号与网页同号、报价过期和原成员结算", async () => {
    // Independent video example starts with 100 credits, including the later cross-source requests.
    await db.update(users).set({ creditsBalance: 100 }).where(eq(users.id, member))
    const before = await balance()
    const v = await videoInput()
    expect((await call(a, "generation_submit_video", { ...v, referenceVideos: ["example"] })).isError).toBe(true)
    expect((await call(a, "generation_submit_video", { ...v, revision: "0".repeat(64) })).isError).toBe(true)
    const ref = await makeReference()
    expect((await call(a, "generation_quote", { request: { kind:"video", ...videoArgs(), firstFrameId:ref.id, lastFrameId:ref.id } })).isError).not.toBe(true)
    expect((await call(a, "generation_quote", { request: { kind:"video", ...videoArgs(), referenceIds:[ref.id], firstFrameId:ref.id } })).isError).toBe(true)
    for (const fields of [{ referenceAudios: [ref.id] }, { lastFrameId: ref.id }]) {
      expect((await call(a, "generation_submit_video", { ...v, ...fields })).isError).toBe(true)
    }
    const [pair] = await db.insert(videoModels).values({
      enterpriseId: tenants[0]!, isActive: true, apiEndpoint: endpoint, apiKeyEncrypted: encrypt("fixture"),
      name: "minimax-h3", displayName: "首尾帧测试", protocol: "grsai", capabilities: getVideoCapabilities("grsai", "minimax-h3")!,
      prices: { "768p": {input: 0, output: 2} },
    }).returning()
    const pairInput = { ...videoArgs(), kind: "video", modelId: pair!.id, resolution: "768p", firstFrameId: ref.id }
    expect((await call(a, "generation_quote", { request: pairInput })).isError).toBe(true)
    expect(data(await call(a, "generation_quote", { request: { ...pairInput, lastFrameId: ref.id } })).estimatedCredits).toBe(20)
    expect(data(await call(a, "generation_quote", { request: { kind: "video", ...videoArgs(), referenceIds: [ref.id] } })).estimatedCredits).toBe(20)
    const original = { ...v, operationId: randomUUID() }
    const [r1, r2] = await Promise.all([call(a, "generation_submit_video", original), call(a, "generation_submit_video", original)])
    const first = data(r1)
    expect(data(r2).taskId).toBe(first.taskId)
    expect(await balance()).toBe(80)
    expect((await submitImage({ operationId: original.operationId })).isError).toBe(true)
    const sameMember = await conn(member, ["video"])
    const second = data(await call(sameMember, "generation_submit_video", original))
    expect(second.batchId).not.toBe(first.batchId)
    const memberCtx = (await loadUserContext(member))!
    const web = await createVideoSubmission(memberCtx,[{ modelId:videoModel, scenario:"create",prompt:"网页",requestedResolution:"720p",requestedSeconds:10,aspectRatio:"16:9",input:{} }],
      original.operationId,[20])
    expect([second.batchId,first.batchId]).not.toContain(web.batchId)
    expect(await balance()).toBe(before-60)
    await setOpenConnectionEnabled(keys[0]!.id,false)
    await db.transaction(async tx => {
      const [t] = await tx.select().from(videoTasks).where(eq(videoTasks.id,String(first.taskId))).for("update")
      await finishVideoTask(tx,t!,"completed",16,{ actualSeconds:8,actualResolution:"720p" })
    })
    await db.transaction(async tx => {
      const [t] = await tx.select().from(videoTasks).where(eq(videoTasks.id,String(first.taskId))).for("update")
      await finishVideoTask(tx,t!,"completed",16)
    })
    expect((await db.select().from(creditTransactions).where(eq(creditTransactions.taskId,String(first.taskId)))).map(r=>r.amount).sort((a,b)=>a-b)).toEqual([-20,4])
    expect(await balance()).toBe(before-56)
    expect((await call(b,"generation_get_task",{ kind:"video",taskId:first.taskId })).isError).toBe(true)
    await setOpenConnectionEnabled(keys[0]!.id,true)
    // Close the two unrelated test submissions before starting the real video worker in the next case.
    await db.transaction(async tx => {
      const rest = await tx.select().from(videoTasks).where(inArray(videoTasks.batchId,[String(second.batchId),web.batchId])).for("update")
      for (const row of rest) await finishVideoTask(tx,row,"cancelled",0)
    })
    expect(await balance()).toBe(84)
  })

  it("本地成片能在我的作品查询并按 Range 读取，旧参考过期后仍查原上游号", async () => {
    const ref = await makeReference()
    await db.update(users).set({ creditsBalance: 100 }).where(eq(users.id, member))
    const input = await videoInput({ firstFrameId:ref.id })
    const id = String(data(await call(a,"generation_submit_video",input)).taskId)
    expect(await balance()).toBe(80)
    let posts = 0
    const mp4 = new Uint8Array(await readFile("src/__tests__/fixtures/video-eight-seconds.mp4"))
    vi.stubGlobal("fetch",async (url: URL | string, init?: RequestInit) => {
      if (init?.method === "POST") { posts++; return Response.json({ id:"existing-video",status:"running" }) }
      if (String(url).includes("/api/result")) return Response.json({ status:"succeeded",results:[{ url:endpoint+"/output.mp4" }] })
      return new Response(mp4,{ headers:{"content-type":"video/mp4"} })
    })
    let running = true
    const worker = runVideoQueue(()=>running,25,tenants[0])
    try {
      await vi.waitFor(async () => {
        const [t] = await db.select().from(videoTasks).where(eq(videoTasks.id,id))
        expect(t?.upstreamId).toBe("existing-video")
      },{ timeout:5000 })
      await rm(fixturePath(ref.objectUrl))
      await db.update(videoTasks).set({ nextPollAt:new Date(0) }).where(eq(videoTasks.id,id))
      await vi.waitFor(async () => {
        const result = data(await call(a,"generation_get_task",{ kind:"video",taskId:id }))
        expect(result).toMatchObject({status: "completed", estimatedCredits: 20, netCredits: 16, refundedCredits: 4})
        const link = (result.results as {url:string}[])[0]!.url
        const playback = await videoMedia(new Request(link,{headers:{Range:"bytes=8-11"}}))
        expect(playback.status).toBe(206)
        expect(new Uint8Array(await playback.arrayBuffer())).toEqual(mp4.slice(8,12))
      }, { timeout:8000, interval:100 })
    } finally { running=false; await worker }
    expect(posts).toBe(1)
    expect(await balance()).toBe(84)
    const [settled] = await db.select().from(videoTasks).where(eq(videoTasks.id, id))
    expect(settled).toMatchObject({ actualSeconds: 8, actualResolution: "720p" })
    const first = data(await call(a, "generation_get_task", {kind: "video", taskId: id}))
    const oldUrl = (first.results as {url: string}[])[0]!.url
    session.id = ""
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000)
    expect((await videoMedia(new Request(oldUrl))).status).toBe(401)
    const renewed = data(await call(a, "generation_get_task", {kind: "video", taskId: id}))
    const newUrl = (renewed.results as {url: string}[])[0]!.url
    expect(newUrl).not.toBe(oldUrl)
    expect((await videoMedia(new Request(newUrl, {method: "HEAD"}))).status).toBe(200)
    clock.mockRestore()
    session.id=member
    const works=await listVideoWorksAction({ taskId:id })
    expect(works.ok && works.data.some(t=>t.id===id)).toBe(true)
    session.id=nextMember
    const others=await listVideoWorksAction({ taskId:id })
    expect(others.ok && others.data.length).toBe(0)
    const nativeFile = path.resolve(UPLOAD_ROOT, ".video-output", tenants[0]!, member, id + ".mp4.bin")
    await rm(nativeFile)
    expect((await videoMedia(new Request(newUrl, {method: "HEAD"}))).status).toBe(404)
    expect(data(await call(a, "generation_get_task", {kind: "video", taskId: id}))).toMatchObject({status: "unavailable", results: []})
  })

  it("站内生图按任务投递，已有失败版本仅补未交付图片并保留原图", async () => {
    const ctx = (await loadUserContext(nextMember))!
    const [model] = await db.select().from(models).where(eq(models.id, imageModel))
    const [otherModel] = await db.insert(models).values({ ...model!, id: randomUUID(), enterpriseId: tenants[1]!,
      name: "other-private-model" }).returning({ id: models.id })
    expect(otherModel?.id).toBeTruthy()
    const visible = await listMemberImageModels(ctx)
    expect(visible.map(m => m.id)).toContain(imageModel)
    expect(visible.map(m => m.id)).not.toContain(otherModel!.id)
    expect(visible.every(m => m.enterpriseId === tenants[0])).toBe(true)
    const before = ctx.user.creditsBalance
    const id = await db.transaction(tx => insertPaidImageTask(tx, ctx, model!, imageArgs(), 2))
    await publishImages([id])
    expect(await queue.isTaskInQueue(tenants[0]!, id)).toBe(true)
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      status: "succeeded", results: [{ url: "data:image/png;base64," + png.toString("base64") }],
    })))
    await processOpenImage(id, 8, tenants[0]!)
    const [row] = await db.select().from(generationTasks).where(eq(generationTasks.id, id))
    expect(row).toMatchObject({ status: "completed", creditsCharged: 10, succeededIndexes: [0, 1] })
    expect(row!.resultImages).toHaveLength(2)
    expect(new URL(row!.resultImages![0]!).pathname).toContain("/uploads/")
    const [old] = await db.insert(generationTasks).values({ enterpriseId: tenants[0]!, userId: nextMember,
      modelId: imageModel, prompt: "补一张", status: "failed", imageCount: 2, creditsCharged: 5, costPerImage: 5,
      adminLogHiddenAt: new Date(), succeededIndexes: [0], resultImages: [row!.resultImages![0]!] }).returning()
    for (const source of ["product", "weartry", "create"] as const) {
      const member = { ...ctx, canAccess: () => true }
      // 模拟旧版页面未传版本号，服务端不能把它当成当前失败版本。
      // @ts-expect-error 旧页面仍可能发出三个参数的请求
      const missing = await retryPaidImage(member, old!.id, source)
      expect(missing).toContain("刷新")
    }
    expect(await retryPaidImage(ctx, old!.id, "create", 1)).toContain("刷新")
    const retries = await Promise.all([0, 0].map(version => retryPaidImage(ctx, old!.id, "create", version)))
    expect(retries.filter(error => error === null)).toHaveLength(1)
    await processOpenImage(old!.id, 8, tenants[0]!)
    const [retried] = await db.select().from(generationTasks).where(eq(generationTasks.id, old!.id))
    expect(retried).toMatchObject({ status: "completed", creditsCharged: 10, retryCount: 1, succeededIndexes: [0, 1], adminLogHiddenAt: null })
    expect(retried!.resultImages![0]).toBe(row!.resultImages![0])
    expect((await db.select().from(providerRequests).where(eq(providerRequests.taskId, old!.id)))).toMatchObject([
      { attempt: 1, indexes: [1], status: "settled", refundedCredits: 0 },
    ])
    expect((await loadUserContext(nextMember))!.user.creditsBalance).toBe(before - 15)
    expect((await db.select().from(creditTransactions).where(eq(creditTransactions.taskId, old!.id))).map(x => x.amount)).toEqual([-5])
  })

  it("余额不足时只登记拒绝，任务和扣款随事务回滚", async () => {
    await db.update(users).set({creditsBalance:0}).where(eq(users.id,member))
    const operationId=randomUUID()
    for (let i=0;i<2;i++) expect((await submitImage({operationId})).isError).toBe(true)
    const [op]=await db.select().from(openOperations).where(and(eq(openOperations.connectionId,keys[0]!.id),eq(openOperations.operationId,operationId)))
    expect(op).toMatchObject({ state:"rejected",error:{code:"insufficient_credits"} })
    expect(await balance()).toBe(0)
  })
})
