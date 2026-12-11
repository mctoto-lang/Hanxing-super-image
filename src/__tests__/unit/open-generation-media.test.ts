import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import { db } from "@/db/client"
import { allocateReferenceObject, providerReferenceUrl, readGenerationImage, writeReferenceObject } from "@/lib/storage/generation-reference"
import * as config from "@/lib/storage/config"
import { createCosAdapter } from "@/lib/storage/cos"
import { generationImageName } from "@/lib/storage/generation-image-path"
import { boundedImageBytes, downloadExternalReference, isPublicImageAddress } from "@/lib/upload/external-reference"
import { inspectReference } from "@/server/services/open-platform/generation-references"

const mocked = vi.hoisted(() => ({
  putObject: vi.fn(), deleteObject: vi.fn(), headObject: vi.fn(), getObjectUrl: vi.fn(),
  lookup: vi.fn(), get: vi.fn(),
}))
vi.mock("cos-nodejs-sdk-v5", () => ({ default: class {
  putObject = mocked.putObject
  headObject = mocked.headObject
  getObjectUrl = mocked.getObjectUrl
  deleteObject = mocked.deleteObject
} }))
vi.mock("node:dns/promises", async original => ({ ...await original<typeof import("node:dns/promises")>(), lookup: mocked.lookup }))
vi.mock("node:https", async original => ({ ...await original<typeof import("node:https")>(), get: mocked.get }))
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+s8AAAAASUVORK5CYII=", "base64")
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe("生成素材的存储和导入", () => {
  it("参考图和成品按普通网站分类存入测试 COS 适配器，禁止公开或通用签名取件", async () => {
    const cfg: config.StorageConfig = { ...config.DEFAULT_STORAGE, provider: "cos", cosBucket: "fixture-123",
      cosRegion: "fixture", cosSecretId: "local-fixture", cosSecretKey: "local-fixture", refPrefix: "ordinary-ref/", generatePrefix: "ordinary-gen/" }
    vi.spyOn(config, "loadStorageConfig").mockResolvedValue(cfg)
    const ent = randomUUID()
    const raw = await allocateReferenceObject(ent, randomUUID(), "image/png")
    const key = new URL(raw).pathname.slice(1)
    expect(key).toMatch(new RegExp("^ordinary-ref/" + ent + "/"))
    const reader = { select: db.select }
    await writeReferenceObject(raw, png, "image/png", reader)
    expect(config.loadStorageConfig).toHaveBeenLastCalledWith(reader)
    expect(mocked.putObject).toHaveBeenCalledWith(expect.objectContaining({ Bucket: cfg.cosBucket, Key: key, ACL: "private", CacheControl: "private, no-store" }))
    mocked.headObject.mockResolvedValue({ headers: { "content-type": "image/png" } })
    expect((await readGenerationImage(raw, true, "image/png", reader)).headers.get("cache-control")).toContain("no-store")
    expect(config.loadStorageConfig).toHaveBeenLastCalledWith(reader)
    mocked.getObjectUrl.mockReturnValue("https://storage.example.invalid/server-read")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new Uint8Array(png))))
    const response = await readGenerationImage(raw, false, "image/png")
    expect(response.headers.has("location")).toBe(false)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png)
    const cos = createCosAdapter(cfg)
    expect(await cos.presignGet!(raw)).toBeNull()
    await expect(cos.saveFromUrl(raw, ent, "generate")).rejects.toThrow("私有媒体")
    const saved = await cos.saveFromBuffer(png, ent, "jpg", "generate", generationImageName(randomUUID(), 1))
    expect(new URL(saved.url).pathname).toContain("/ordinary-gen/" + ent + "/")
    expect(mocked.putObject).toHaveBeenLastCalledWith(expect.objectContaining({ ACL: "private", CacheControl: "private, no-store",
      Key: expect.stringMatching(/\.png$/), ContentType: "image/png" }))
    expect(await cos.presignGet!(saved.url)).toBeNull()
    expect(await providerReferenceUrl(raw, 7200)).toBe("https://storage.example.invalid/server-read")
    expect(mocked.getObjectUrl).toHaveBeenLastCalledWith(expect.objectContaining({ Bucket: cfg.cosBucket, Key: key, Sign: true, Expires: 7200 }))
    expect(await cos.deleteObjects([raw, saved.url])).toBe(0)
    expect(mocked.deleteObject).not.toHaveBeenCalled()
    mocked.headObject.mockRejectedValue({ statusCode: 404 })
    expect((await readGenerationImage(raw, true)).status).toBe(404)
  })

  it("每次跳转单独核验 DNS，下载时使用已核验的地址", async () => {
    const addr = "93.184.216.34"
    mocked.lookup.mockResolvedValue([{address: addr, family: 4}])
    mocked.get.mockImplementation((_url, options, response) => {
      options.lookup("images.example", {}, (_err: unknown, address: string) => expect(address).toBe(addr))
      const stream = Object.assign(Readable.from([png]), {statusCode: 302, headers: {location: "https://assets.example/ref.png"}})
      response(stream)
      return stream
    })
    await expect(downloadExternalReference("https://images.example/ref", ["assets.example"])).rejects.toThrow("外部公开")
    expect(mocked.get).toHaveBeenCalledTimes(1)
    mocked.lookup.mockResolvedValue([{address: addr, family: 4}, {address: "127.0.0.1", family: 4}])
    await expect(downloadExternalReference("https://images.example/ref", [])).rejects.toThrow("公网")
    expect(mocked.get).toHaveBeenCalledTimes(1)
    mocked.lookup.mockResolvedValue([{address: addr, family: 4}])
    mocked.get.mockImplementation((_url, _options, respond) => {
      const message = Object.assign(Readable.from([png]), {statusCode: 200, headers: {"content-length": png.length}})
      respond(message)
      return message
    })
    expect(await downloadExternalReference("https://images.example/ready.png", [])).toEqual(png)
    expect(isPublicImageAddress("::1")).toBe(false)
    expect(isPublicImageAddress("::ffff:127.0.0.1")).toBe(false)
  })

  it("文件头、结束标记、实际字节大小和空文件均在入库前校验", async () => {
    expect(inspectReference(png)).toBe("image/png")
    expect(() => inspectReference(png.subarray(0,-9))).toThrow("图片损坏")
    expect(() => inspectReference(Buffer.from("unrecognized"))).toThrow("图片损坏")
    await expect(boundedImageBytes(Readable.from([png]), png.length - 1)).rejects.toThrow("超过限制")
    await expect(boundedImageBytes(Readable.from([]))).rejects.toThrow("为空")
  })
})
