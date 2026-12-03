import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { Writable } from "node:stream"
import type COS from "cos-nodejs-sdk-v5"
import { describe, expect, it, vi } from "vitest"
import { copyReleaseFile, parseVideoRelease, stagingUrl } from "../../../scripts/video-template-release"

const content = Buffer.from("verified source")
const sha256 = createHash("sha256").update(content).digest("hex")
const file = sha256.slice(0, 24) + ".mp4"
const bucket = "test-video-12345"
const region = "ap-guangzhou"
const entry = { url: stagingUrl(bucket, region, file), sha256, bytes: content.length, etag: '"source-etag"' }
const release = { bucket, region, files: [entry] }
const key = { Bucket: "prod-video-67890", Region: region, Key: "video/templates/" + file }
const headers = { "content-length": String(content.length), "x-cos-meta-sha256": sha256 }
const head = { ETag: entry.etag, headers }

function mockCos() {
  const api = { headObject: vi.fn(), putObjectCopy: vi.fn(), getObject: vi.fn() }
  return { api, client: api as unknown as COS }
}

describe("视频素材跨桶发布", () => {
  it("Git 中的链接完整覆盖当前模板、参考片和视频案例", () => {
    const manifest = parseVideoRelease(JSON.parse(readFileSync("scripts/video-template-sources.json", "utf8")))
    expect(manifest.files.length).toBeGreaterThan(0)
  })

  it("仅接纳本次清单的一套无签名测试桶地址", () => {
    expect(parseVideoRelease(release, [file])).toEqual(release)
    for (const url of [entry.url + "?sign=token", entry.url.replace("https:", "http:"), entry.url.replace(bucket, "other-67890")]) {
      expect(() => parseVideoRelease({ ...release, files: [{ ...entry, url }] }, [file])).toThrow()
    }
    expect(() => parseVideoRelease({ ...release, files: [entry, entry] }, [file])).toThrow()
    expect(() => parseVideoRelease({ ...release, files: [] }, [file])).toThrow()
    expect(() => parseVideoRelease(release, ["another.mp4"])).toThrow()
  })

  it("复制时锁定源 ETag 并指定私有访问，目标校验后才能成功", async () => {
    const { api, client } = mockCos()
    api.headObject.mockRejectedValueOnce({ statusCode: 404 }).mockResolvedValue(head)
    expect((await copyReleaseFile(client, key, entry)).created).toBe(true)
    expect(api.putObjectCopy).toHaveBeenCalledWith(expect.objectContaining({
      ...key, CopySource: entry.url.slice(8), CopySourceIfMatch: entry.etag, ACL: "private",
      Headers: { "x-cos-meta-sha256": sha256, "x-cos-forbid-overwrite": "true" },
    }))
    expect(api.headObject).toHaveBeenCalledTimes(2)
  })

  it("已验证的目标可在暂存源被清理后重跑", async () => {
    const { api, client } = mockCos()
    api.headObject.mockResolvedValue(head)
    expect((await copyReleaseFile(client, key, entry)).created).toBe(false)
    expect(api.putObjectCopy).not.toHaveBeenCalled()
    expect(api.getObject).not.toHaveBeenCalled()
  })

  it("并发发布遇到同名对象时验证最终内容", async () => {
    const { api, client } = mockCos()
    api.headObject.mockRejectedValueOnce({ statusCode: 404 }).mockResolvedValue(head)
    api.putObjectCopy.mockRejectedValue({ statusCode: 409 })
    expect((await copyReleaseFile(client, key, entry)).created).toBe(false)
  })

  it("旧对象按内容验证；同大小但内容变化不能作为已就绪", async () => {
    const { api, client } = mockCos()
    api.headObject.mockResolvedValue({ ETag: '"legacy"', headers: { "content-length": String(content.length) } })
    api.getObject.mockImplementationOnce(async ({ Output }: { Output: Writable }) => { Output.end(content) })
    expect((await copyReleaseFile(client, key, entry)).created).toBe(false)
    api.headObject.mockResolvedValue({ ETag: '"changed"', headers })
    api.getObject.mockImplementationOnce(async ({ Output }: { Output: Writable }) => { Output.end(Buffer.alloc(content.length)) })
    await expect(copyReleaseFile(client, key, entry)).rejects.toThrow("SHA-256")
    expect(api.putObjectCopy).not.toHaveBeenCalled()
  })

  it("权限失败不会触发写入，源被替换时复制失败会中止", async () => {
    const { api, client } = mockCos()
    api.headObject.mockRejectedValueOnce({ statusCode: 403 })
    await expect(copyReleaseFile(client, key, entry)).rejects.toMatchObject({ statusCode: 403 })
    expect(api.putObjectCopy).not.toHaveBeenCalled()
    api.headObject.mockRejectedValueOnce({ statusCode: 404 })
    api.putObjectCopy.mockRejectedValue({ statusCode: 412 })
    await expect(copyReleaseFile(client, key, entry)).rejects.toMatchObject({ statusCode: 412 })
  })
})
