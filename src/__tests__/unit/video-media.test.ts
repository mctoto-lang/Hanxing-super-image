import { UPLOAD_ROOT } from "@/lib/storage/upload-root"
import { randomUUID } from "node:crypto"
import { readFile, rm } from "node:fs/promises"
import path from "node:path"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { parseMediaPath, videoByteRange } from "@/lib/video/media-key"
import { getVideoInputMetadata, getVideoInputUrl, storeGeneratedVideo, uploadVideoInput } from "@/lib/video/media"
import { GET } from "@/app/api/video/media/[...parts]/route"
import { importTemplate, playTemplate, templateObject } from "@/lib/video/template-media"
import { videoTemplates } from "@/lib/video/templates"
import { DEFAULT_STORAGE } from "@/lib/storage/config"

const ctx = vi.hoisted(() => ({ value: null as null | { user: { id: string }; enterprise: { id: string }; canAccess: () => boolean } }))
const cloud = vi.hoisted(() => ({
  enabled: false,
  objects: new Map<string, Record<string, string>>(),
  acl: "",
}))
vi.mock("@/lib/auth/session", () => ({ getCurrentUserContext: () => ctx.value }))
vi.mock("cos-nodejs-sdk-v5", () => ({ default: class {
  async putObject(args: { Key: string; Headers: Record<string, string>; ACL: string; Body: AsyncIterable<Uint8Array> }) {
    cloud.objects.set(args.Key, args.Headers)
    cloud.acl = args.ACL
    for await (const bytes of args.Body) { expect(bytes.length).toBeGreaterThan(0) }
  }
  async headObject({ Key }: { Key: string }) {
    const headers = cloud.objects.get(Key)
    if (!headers) throw Object.assign(new Error("Missing object"), { statusCode: 404 })
    return { headers }
  }
  getObjectUrl({ Key }: { Key: string }) { return "https://signed.example/" + Key + "?signature=test" }
} }))
vi.mock("@/lib/storage/config", async (getOriginal) => {
  const original = await getOriginal<typeof import("@/lib/storage/config")>()
  return { ...original, loadStorageConfig: async () => cloud.enabled
    ? { ...original.DEFAULT_STORAGE, provider: "cos", cosBucket: "test-bucket", cosRegion: "test",
      cosSecretId: "test", cosSecretKey: "test" } : original.DEFAULT_STORAGE }
})
const tenant = randomUUID()
const user = randomUUID()
const fixture = path.resolve("src/__tests__/fixtures/video-two-seconds.mp4")
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); ctx.value = null; cloud.enabled = false; cloud.objects.clear() })
afterAll(async () => {
  for (const kind of ["input", "output"]) {
    const root = path.resolve(UPLOAD_ROOT, ".video-" + kind)
    const dir = path.resolve(root, tenant)
    if (path.dirname(dir) === root) await rm(dir, { recursive: true, force: true })
  }
})

describe("私有视频存储", () => {
  it("实际测读两秒 MP4、转存、精确返回 Range，拒绝未授权和其他成员", async () => {
    vi.stubEnv("FFPROBE_PATH", "missing-test-ffprobe")
    const bytes = new Uint8Array(await readFile(fixture))
    const asset = await uploadVideoInput(new Response(bytes).body!, "video/mp4", tenant, user)
    expect(await getVideoInputMetadata(asset.url, tenant, user)).toMatchObject({ durationSeconds: 2, width: 160, height: 90 })
    expect(() => getVideoInputMetadata(asset.url, tenant, randomUUID())).toThrow()
    const raw = "http://localhost" + asset.url
    expect((await GET(new Request(raw))).status).toBe(401)
    ctx.value = { user: { id: randomUUID() }, enterprise: { id: tenant }, canAccess: () => true }
    expect((await GET(new Request(raw))).status).toBe(403)
    ctx.value.user.id = user
    const slice = await GET(new Request(raw, { headers: { Range: "bytes=8-11" } }))
    expect(slice.status).toBe(206)
    expect(slice.headers.get("Content-Range")).toBe(`bytes 8-11/${bytes.length}`)
    expect(new Uint8Array(await slice.arrayBuffer())).toEqual(bytes.slice(8, 12))
    expect((await GET(new Request(raw, { headers: { Range: "bytes=99999-" } }))).status).toBe(416)
    ctx.value = null
    const link = await getVideoInputUrl(asset.url, tenant, user)
    expect((await GET(new Request(link, { method: "HEAD" }))).status).toBe(200)
    const download = vi.fn().mockResolvedValue(new Response(bytes))
    vi.stubGlobal("fetch", download)
    const taskId = randomUUID()
    const output = await storeGeneratedVideo("https://file1.aitohumanize.com/sample", tenant, user, taskId, "https://api.example")
    expect(output).toMatchObject({ durationSeconds: 2, width: 160, height: 90 })
    expect(parseMediaPath(output.mediaUrl)?.kind).toBe("output")
    expect(await storeGeneratedVideo("https://expired.example/result", tenant, user, taskId, "https://api.example")).toEqual(output)
    expect(download).toHaveBeenCalledTimes(1)
  })
  it("拒绝伪造媒体和不可信跳转", async () => {
    await expect(uploadVideoInput(new Response("html").body!, "video/mp4", tenant, user)).rejects.toThrow("MP4")
    await expect(uploadVideoInput(new Response("html").body!, "image/png", tenant, user)).rejects.toThrow("图片")
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://127.0.0.1:81/" } }))
    vi.stubGlobal("fetch", fetch)
    await expect(storeGeneratedVideo("https://file1.aitohumanize.com/a", tenant, user, randomUUID(), "https://api.example"))
      .rejects.toThrow("未经授权")
    expect(fetch).toHaveBeenCalledTimes(1)
  })
  it("COS 以私有对象保存，服务端校验归属、读实测元数据并转发 Range", async () => {
    cloud.enabled = true
    const bytes = new Uint8Array(await readFile(fixture))
    const asset = await uploadVideoInput(new Response(bytes).body!, "video/mp4", tenant, user)
    expect(cloud.acl).toBe("private")
    expect(await getVideoInputMetadata(asset.url, tenant, user)).toMatchObject({ durationSeconds: 2 })
    const link = await getVideoInputUrl(asset.url, tenant, user)
    expect(link).toContain("signed.example/video/" + tenant + "/" + user)
    ctx.value = { user: { id: user }, enterprise: { id: tenant }, canAccess: () => true }
    const fetch = vi.fn().mockResolvedValue(new Response(bytes.slice(8, 12), { status: 206 }))
    vi.stubGlobal("fetch", fetch)
    const part = await GET(new Request("http://localhost" + asset.url + "?download=1", { headers: { Range: "bytes=8-11" } }))
    expect(fetch.mock.calls[0]?.[1].headers).toEqual({ Range: "bytes=8-11" })
    expect(part.headers.get("Content-Disposition")).toContain("attachment")
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(8, 12))
  })
  it("范围请求支持后缀和开放区间，屏蔽重复与无效范围", () => {
    expect(videoByteRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 })
    expect(videoByteRange("bytes=10-", 100)).toEqual({ start: 10, end: 99 })
    expect(videoByteRange("bytes=0-9,15-18", 100)).toBe(false)
    expect(parseMediaPath("/api/video/media/local/../../abc")).toBeNull()
  })
  it("新成片与模板共用 video 顶层目录，模板播放和导入均可读取旧对象", async () => {
    cloud.enabled = true
    const item = videoTemplates.find(t => t.sourceFile === t.file)!
    const key = templateObject(DEFAULT_STORAGE, item.file).Key
    expect(key).toBe("video/templates/" + item.file)
    const old = "config/video-templates/" + item.file
    const bytes = new Uint8Array(await readFile(fixture))
    const fetch = vi.fn(async () => new Response(bytes))
    vi.stubGlobal("fetch", fetch)
    cloud.objects.set(old, { "content-length": String(bytes.length) })
    const request = new Request("https://app.example/api/video/templates/" + item.id)
    expect((await playTemplate(item.id, request)).headers.get("Location")).toContain("/" + old + "?")
    const input = await importTemplate(item.id, tenant, user)
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/" + old + "?"), expect.anything())
    expect(cloud.objects.has("video/" + parseMediaPath(input.url)!.key)).toBe(true)
    cloud.objects.set(key, { "content-length": String(bytes.length) })
    expect((await playTemplate(item.id, request)).headers.get("Location")).toContain("/" + key + "?")
    const task = randomUUID()
    await storeGeneratedVideo("https://relay.example/result", tenant, user, task, "https://relay.example")
    expect(cloud.objects.has(`video/${tenant}/${user}/output/${task}.mp4`)).toBe(true)
  })
})
