import { describe, expect, it } from "vitest"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { videoNavigationUrl, videoWorkspaceUrl } from "@/lib/video/workspace-url"
import { adaptDraft, appendMedium, applyVideoPreset, presets, estimateVideo, materialCount, referenceMode } from "@/components/video/draft"
import { makeDraft, type StudioModel } from "@/components/video/common"
import { applyReplicateMode, attachToolImage, attachToolVideo, changeToolModel, toolDraft, validateTool } from "@/components/video/tool-draft"
import { summarizeVideoBatch } from "@/components/video/work-details"
import { replication, videoWorkflowPrompt } from "@/lib/video/workflows"

const wan: StudioModel = { id: "wan", name: "wan-3.0", displayName: "Wan", protocol: "grsai",
  capabilities: getVideoCapabilities("grsai", "wan-3.0")!, prices: { "720p": { input: 2, output: 3 } } }
const jm: StudioModel = { id: "jm", name: "jimeng-video-3.0", displayName: "即梦", protocol: "jimeng",
  capabilities: getVideoCapabilities("jimeng", "jimeng-video-3.0")!, prices: wan.prices }

describe("视频输入卡", () => {
  it("复刻切换到即梦后可分别替换和移除两帧，移除首帧不会让尾帧换位", () => {
    const draft = { ...toolDraft("replicate", wan), input: { images: ["first", "last"] } }
    const frames = changeToolModel(draft, jm)
    expect(frames.input).toMatchObject({ firstFrame: "first", lastFrame: "last" })
    const replaced = attachToolImage(frames, jm, "lastFrame", "new-last")
    const onlyLast = attachToolImage(replaced, jm, "firstFrame", undefined)
    expect(onlyLast.input).toMatchObject({ firstFrame: undefined, lastFrame: "new-last" })
    expect(validateTool(onlyLast, jm)).toContain("首帧")
    const restored = attachToolImage(onlyLast, jm, "firstFrame", "new-first")
    expect(validateTool(restored, jm)).toBe("")
    expect(changeToolModel(restored, wan).input.images).toEqual(["new-first", "new-last"])
    const onlyFirst = attachToolImage(restored, jm, "lastFrame", undefined)
    expect(onlyFirst.input).toMatchObject({ firstFrame: "new-first", lastFrame: undefined })
    expect(validateTool(onlyFirst, jm)).toBe("")
  })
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
  it("复刻支持文字和自己的参考素材，历史提示词与素材可原样读回", () => {
    const fresh = toolDraft("replicate", wan)
    expect(fresh.brief?.replicateMode).toBe("subject")
    expect(validateTool(fresh, wan)).toBe("")
    expect(validateTool({ ...fresh, prompt: "  " }, wan)).toMatch("提示词")
    const saved = { ...fresh, prompt: "手写动作指令", brief: { replicateMode: "motion" as const, templateId: "motion-02" },
      input: { images: ["my-image"], videos: [{ url: "my-source", seconds: 3 }] } }
    expect(toolDraft("replicate", wan, saved)).toEqual(saved)
    expect(() => changeToolModel(saved, jm)).toThrow("素材")
    const frame = attachToolImage(toolDraft("replicate", jm), jm, "extra", "my-image")
    expect(frame.input.firstFrame).toBe("my-image")
    expect(videoWorkflowPrompt(frame.prompt, frame.brief, frame.input as { firstFrame: string })).not.toContain("源视频")
  })
  it("营销历史的商品信息可在补充要求内编辑，切换参数不丢失商品图，商品广告仍需商品图", () => {
    const saved = { ...makeDraft(wan, "commerce"), prompt: "微距拍摄", brief: { product: "杯子", sellingPoints: "耐热" },
      input: { images: ["product"] }, requestedSeconds: 8 }
    const restored = toolDraft("commerce", wan, saved)
    expect(restored.prompt).toBe("微距拍摄\n商品名称：杯子\n商品卖点：耐热")
    expect(restored.brief).toMatchObject({ productImage: "product" })
    expect(restored.brief?.product).toBeUndefined()
    expect(validateTool(restored, wan)).toBe("")
    expect(validateTool(toolDraft("commerce", wan), wan)).toContain("商品图")
    expect(toolDraft("commerce", wan, restored)).toEqual(restored)
  })
  it("指定复刻模式会切换提示词并保留素材，同模式浏览保留手写提示词", () => {
    const original = toolDraft("replicate", wan, { ...makeDraft(wan, "replicate"), prompt: "保留手写动作",
      input: { images: ["character"] }, brief: { replicateMode: "motion", templateId: "motion-02" } })
    expect(applyReplicateMode(original, "motion")).toBe(original)
    const creative = applyReplicateMode(original, "creative")
    expect(creative.brief?.replicateMode).toBe("creative")
    expect(creative.brief?.templateId).toBeUndefined()
    expect(creative.prompt).toBe(replication.creative.prompt)
    expect(creative.input).toEqual(original.input)
    expect(original.brief?.templateId).toBe("motion-02")
  })
  it("整批耗时按最早开拍到末条结束计算，积分只计实收，兼容缺少时间的旧任务", () => {
    const time = (seconds: number) => new Date(2026, 0, 1, 14, 0, seconds)
    const rows = [
      { status: "completed" as const, startedAt: time(5), completedAt: time(17), actualCredits: 8 },
      { status: "completed" as const, startedAt: time(10), completedAt: time(25), actualCredits: 8 },
      { status: "failed" as const, startedAt: time(8), completedAt: time(14), actualCredits: 0 },
      { status: "cancelled" as const, startedAt: null, completedAt: time(3), actualCredits: 0 },
    ]
    expect(summarizeVideoBatch(rows)).toEqual({ ended: true, seconds: 20, credits: 16 })
    expect(summarizeVideoBatch([...rows, { ...rows[0]!, status: "uncertain" }])).toEqual({ ended: false, seconds: null, credits: null })
    expect(summarizeVideoBatch([{ ...rows[0]!, startedAt: null }])).toEqual({ ended: true, seconds: null, credits: 8 })
  })
  it("仅普通视频生成携带对话，独立工具按作品恢复编辑", () => {
    expect(videoNavigationUrl("/video/create", "/video/create", "abc")).toBe("/video/create?c=abc")
    expect(videoNavigationUrl("/video/commerce", "/video/create", "abc")).toBe("/video/commerce")
    expect(videoNavigationUrl("/video/batch", "/video/create", "abc")).toBe("/video/batch")
    expect(videoWorkspaceUrl("replicate", "abc", "task")).toBe("/video/replicate?edit=task")
  })
})
