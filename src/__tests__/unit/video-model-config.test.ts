import { describe, expect, it, vi } from "vitest"
import type { UserContext } from "@/lib/auth/session"
import { videoModelFormSchema, type VideoModelForm } from "@/lib/video/model-form"
import { checkVideoModelAccess } from "@/server/services/video-models"
import { jimengCatalogUrl, verifyJimengCatalog } from "@/lib/video/jimeng-catalog"

function context(overrides: { presets?: string[]; group?: string[]; open?: boolean } = {}) {
  return {
    enterprise: { id: "tenant", visiblePresetVideoModels: overrides.presets ?? [], allowCustomModels: false },
    group: { allowedVideoModels: overrides.group ?? [] },
    canAccess: () => overrides.open ?? true,
  } as unknown as UserContext
}

const preset = { id: "model", enterpriseId: null, isActive: true }
const form: VideoModelForm = {
  protocol: "grsai", name: "wan-3.0", displayName: "万相", apiEndpoint: "https://relay.example",
  apiKey: "", prices: { "720p": { input: 3, output: 8 } }, maxConcurrent: 2, sortOrder: 0, isActive: false,
}

describe("视频模型管理与使用权限", () => {
  it("企业及权限组的白名单均生效，关闭自建保留已有私有模型的使用权限", () => {
    expect(checkVideoModelAccess(context(), preset)).toBeNull()
    expect(checkVideoModelAccess(context({ presets: ["other"] }), preset)).toBeTruthy()
    expect(checkVideoModelAccess(context({ group: ["other"] }), preset)).toBeTruthy()
    expect(checkVideoModelAccess(context({ presets: ["other"] }), { ...preset, enterpriseId: "tenant" })).toBeNull()
    expect(checkVideoModelAccess(context(), { ...preset, enterpriseId: "other" })).toBeTruthy()
    expect(checkVideoModelAccess(context({ open: false }), preset)).toBeTruthy()
    expect(checkVideoModelAccess(context(), { ...preset, isActive: false })).toBeTruthy()
  })

  it("允许配置部分档位和免费模型，拒绝无价格或协议未支持的档位", () => {
    expect(videoModelFormSchema.safeParse(form).success).toBe(true)
    expect(videoModelFormSchema.safeParse({ ...form, prices: { "480p": { input: 0, output: 0 } } }).success).toBe(true)
    for (const prices of [{}, { "2k": { input: 2, output: 3 } }, { "720p": { input: 0, output: 1.2 } }]) {
      expect(videoModelFormSchema.safeParse({ ...form, prices }).success).toBe(false)
    }
    expect(videoModelFormSchema.safeParse({ ...form, name: "unknown" }).success).toBe(false)
    expect(videoModelFormSchema.safeParse({ ...form, apiEndpoint: "file:///secret" }).success).toBe(false)
  })
  it("从基础地址和完整生成端点查询同一视频目录，区分静态目录、型号缺失和网络异常", async () => {
    const base = "https://relay.example/prefix"
    for (const suffix of ["", "/v1/", "/v1/videos/generations/", "/v1/models"]) {
      expect(jimengCatalogUrl(base + suffix)).toBe(base + "/v1/models?type=video")
    }
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    const opts = { apiEndpoint: base, apiKey: "fixture", name: "jimeng-video-3.0", tiers: ["720p"] }
    try {
      fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: opts.name, source: "static", supported_resolutions: ["720P"] }] })))
      expect(await verifyJimengCatalog(opts)).toEqual({ source: "static" })
      fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [] })))
      await expect(verifyJimengCatalog(opts)).rejects.toThrow("没有这个视频模型")
      fetch.mockResolvedValueOnce(new Response("credentials must stay private", { status: 401 }))
      await expect(verifyJimengCatalog(opts)).rejects.toThrow("HTTP 401")
      fetch.mockRejectedValueOnce(new TypeError("fetch failed"))
      await expect(verifyJimengCatalog(opts)).rejects.toThrow("无法连接")
    } finally { vi.unstubAllGlobals() }
  })
})
