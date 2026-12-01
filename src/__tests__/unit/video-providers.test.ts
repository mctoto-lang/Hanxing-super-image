import { afterEach, describe, expect, it, vi } from "vitest"
import { buildVideoRequest, pollVideo, submitVideo, type VideoProviderModel } from "@/lib/video/providers"

const minimax: VideoProviderModel = {
  protocol: "grsai", name: "minimax-h3", apiEndpoint: "https://relay.invalid/prefix/v1", apiKey: "test-key",
}
const input = { ratio: "9:16", duration: 10, resolution: "1080p", prompt: "商品展示" }
afterEach(() => vi.unstubAllGlobals())

describe("视频模型公开协议", () => {
  it("MiniMax 比例映射、1080p 时长与首尾帧互斥", () => {
    expect(buildVideoRequest(minimax, input)).toMatchObject({ aspectRatio: "portrait", replyType: "async" })
    expect(() => buildVideoRequest(minimax, { ...input, duration: 11 })).toThrow()
    expect(() => buildVideoRequest(minimax, { ...input, firstFrame: "a" })).toThrow()
    expect(() => buildVideoRequest(minimax, { ...input, firstFrame: "a", lastFrame: "b", images: ["c"] })).toThrow()
  })
  it("Wan 只发送真实素材链接，不转交客户端的秒数作为上游参数", () => {
    const wan = { ...minimax, name: "wan-3.0" }
    expect(buildVideoRequest(wan, { ...input, videos: [{ url: "signed", seconds: 5 }] }))
      .toMatchObject({ videos: [{ url: "signed" }], aspectRatio: "9:16" })
  })
  it("Grsai 保存任务编号，按相同前缀查询，返回成片地址和上游用量", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: "A", status: "running" }))
      .mockResolvedValueOnce(Response.json({ status: "succeeded", results: [{ url: "result" }], usage: { duration: 8 } }))
    vi.stubGlobal("fetch", fetch)
    expect(await submitVideo(minimax, input)).toEqual({ kind: "remote", id: "A" })
    expect(await pollVideo(minimax, "A")).toMatchObject({ status: "succeeded", url: "result", usage: { outputSeconds: 8 } })
    expect(fetch.mock.calls.map(([u]) => u.toString())).toEqual([
      "https://relay.invalid/prefix/v1/api/generate", "https://relay.invalid/prefix/v1/api/result?id=A",
    ])
  })
  it("Grsai 返回任务 ID 但遗漏状态或成片地址时仍然可以继续查询", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ id: "async-id" }))
      .mockResolvedValueOnce(Response.json({ status: "succeeded", id: "async-id" })))
    expect(await submitVideo(minimax, input)).toEqual({ kind: "remote", id: "async-id" })
    expect(await submitVideo(minimax, input)).toEqual({ kind: "remote", id: "async-id" })
  })
  it("查询收到 HTTP 400 + failed 时返回可结算的终态", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      id: "A", status: "failed", error: "generate failed",
    }, { status: 400 })))
    expect(await pollVideo(minimax, "A")).toEqual({ status: "failed", error: "模型生成失败" })
  })
  it("Jimeng 同步回包、图片下划线字段和按序首尾帧", async () => {
    const model: VideoProviderModel = { ...minimax, protocol: "jimeng", name: "jimeng-video-seedance-2.0" }
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: [{ url: "result" }] }))
    vi.stubGlobal("fetch", fetch)
    expect(await submitVideo(model, { ...input, resolution: "720p", firstFrame: "one", lastFrame: "two" }))
      .toEqual({ kind: "ready", url: "result" })
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({ file_paths: ["one", "two"], duration: 10 })
    expect(fetch.mock.calls[0]![0].pathname).toBe("/prefix/v1/videos/generations")
    await expect(pollVideo(model, "A")).rejects.toThrow()
  })
  it("提交连接中断或无任务 ID 时保留受理不确定标志，明确上游拒绝直接告知", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("reset"))
      .mockResolvedValueOnce(Response.json({ status: "running" }))
      .mockResolvedValueOnce(Response.json({ status: "violation" })))
    await expect(submitVideo(minimax, input)).rejects.toMatchObject({ uncertain: true })
    await expect(submitVideo(minimax, input)).rejects.toMatchObject({ uncertain: true })
    await expect(submitVideo(minimax, input)).rejects.toMatchObject({ uncertain: false })
  })
})
