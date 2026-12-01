import { describe, expect, it } from "vitest"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { videoNavigationUrl, videoWorkspaceUrl } from "@/lib/video/workspace-url"
import { adaptDraft, appendMedium, applyVideoPreset, presets, estimateVideo, materialCount, referenceMode } from "@/components/video/draft"
import { makeDraft, type StudioModel } from "@/components/video/common"
import { attachToolImage, attachToolVideo, toolDraft } from "@/components/video/tool-draft"

const wan: StudioModel = { id: "wan", name: "wan-3.0", displayName: "Wan", protocol: "grsai",
  capabilities: getVideoCapabilities("grsai", "wan-3.0")!, prices: { "720p": { input: 2, output: 3 } } }
const jm: StudioModel = { id: "jm", name: "jimeng-video-3.0", displayName: "即梦", protocol: "jimeng",
  capabilities: getVideoCapabilities("jimeng", "jimeng-video-3.0")!, prices: wan.prices }

describe("视频输入卡", () => {
  it("切换首尾帧按顺序保留图片，提示损失，仅保留目标支持的种子和时长", () => {
    const draft = { ...makeDraft(wan, "create"), prompt: "开盒", publishCopy: "Reveal", requestedSeconds: 4,
      input: { images: ["a", "b", "c"], videos: [{ url: "d", seconds: 2 }], seed: 0 } }
    const result = adaptDraft(draft, jm, "frames")
    expect(result).toMatchObject({ prompt: "开盒", publishCopy: "Reveal", requestedSeconds: 5, input: { firstFrame: "a", lastFrame: "b" } })
    expect(materialCount(draft.input) - materialCount(result.input)).toBe(2)
    expect(result.input.seed).toBeUndefined()
    expect(adaptDraft(result, wan, "references").input.images).toEqual(["a", "b"])
    expect(referenceMode(result, jm.capabilities)).toBe("frames")
  })
  it("按素材能力、首尾帧和参考视频实长计算积分", () => {
    const row = makeDraft(wan, "replicate")
    const input = appendMedium(row.input, { contentType: "video/mp4", url: "ref", durationSeconds: 2.2 }, wan.capabilities, "references")
    expect(estimateVideo({ ...row, input }, wan)).toBe(21)
    expect(() => appendMedium({}, { contentType: "audio/mpeg", url: "a" }, jm.capabilities, "frames")).toThrow("图片")
    expect(() => appendMedium({ firstFrame: "a", lastFrame: "b" }, { contentType: "image/png", url: "c" }, jm.capabilities, "frames")).toThrow("移除")
  })
  it("历史营销草稿添加角色或视频时保留商品与原有两帧", () => {
    const saved = toolDraft("commerce", wan, { ...makeDraft(wan, "commerce"), input: { firstFrame: "product", lastFrame: "end" } })
    const withCharacter = attachToolImage(saved, wan, "characterImage", "character")
    expect(withCharacter.input).toMatchObject({ images: ["product", "end", "character"] })
    expect(withCharacter.input.firstFrame).toBeUndefined()
    expect(withCharacter.brief).toMatchObject({ productImage: "product", characterImage: "character" })
    expect(attachToolVideo(saved, wan, { url: "video", seconds: 3 }).input).toMatchObject({
      images: ["product", "end"], videos: [{ url: "video", seconds: 3 }],
    })
    expect(attachToolImage(saved, jm, "productImage", "replacement").input).toMatchObject({ firstFrame: "replacement", lastFrame: "end" })
  })
  it("切换镜头预设时保留自写提示词和发布文案", () => {
    const base = { ...makeDraft(wan, "commerce"), prompt: "手动分镜", publishCopy: "My own caption." }
    const first = applyVideoPreset(base, presets[0])
    const second = applyVideoPreset(first, presets[1])
    expect(second.prompt).toBe("手动分镜\n" + presets[1].prompt)
    expect(second.publishCopy).toBe(base.publishCopy)
    expect(applyVideoPreset(second, presets[1])).toEqual(second)
  })
  it("仅普通视频生成携带对话，独立工具按作品恢复编辑", () => {
    expect(videoNavigationUrl("/video/create", "/video/create", "abc")).toBe("/video/create?c=abc")
    expect(videoNavigationUrl("/video/commerce", "/video/create", "abc")).toBe("/video/commerce")
    expect(videoNavigationUrl("/video/batch", "/video/create", "abc")).toBe("/video/batch")
    expect(videoWorkspaceUrl("replicate", "abc", "task")).toBe("/video/replicate?edit=task")
  })
})
