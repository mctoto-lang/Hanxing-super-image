import { randomUUID } from "node:crypto"
import { eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { db } from "@/db/client"
import { enterprises, users, videoModels } from "@/db/schema"
import { requireEnterpriseContext } from "@/lib/auth/session"
import { decrypt, encrypt } from "@/lib/crypto"
import { getVideoCapabilities } from "@/lib/video/capabilities"
import { checkJimengCatalogAction, listVideoModelsForAdmin, saveVideoModelAction } from "@/server/actions/video-models"
import { accessibleVideoModels } from "@/server/services/video-models"

const session = vi.hoisted(() => ({ id: "" }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => ({ user: { id: session.id } }) }))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))

const tag = randomUUID().slice(0, 10)
const tenant = randomUUID(), other = randomUUID(), mine = randomUUID(), foreign = randomUUID()
const shown = randomUUID(), hidden = randomUUID()
const input = {
  protocol: "grsai" as const, name: "wan-3.0", displayName: "视频测试",
  apiEndpoint: "https://relay-" + tag + ".example", apiKey: "fixture-" + tag,
  prices: { "720p": { input: 2, output: 3 } }, maxConcurrent: 2, sortOrder: 0, isActive: true,
}

beforeAll(async () => {
  await db.insert(enterprises).values([
    { id: tenant, slug: "vm-" + tag, name: "视频管理测试企业", visiblePresetVideoModels: [shown] },
    { id: other, slug: "vm-other-" + tag, name: "其他企业" },
  ])
  await db.insert(users).values([ [mine, tenant], [foreign, other] ].map(([id, enterpriseId]) => ({
    id, enterpriseId, enterpriseRole: "owner" as const, username: "vm-" + id, passwordHash: "fixture",
  })))
  await db.insert(videoModels).values([shown, hidden].map((id) => ({
    id, enterpriseId: null, name: input.name, displayName: input.displayName,
    apiEndpoint: "https://preset-" + id + ".example", apiKeyEncrypted: encrypt(input.apiKey),
    protocol: input.protocol, capabilities: getVideoCapabilities(input.protocol, input.name)!,
    prices: input.prices, isActive: true,
  })))
})

afterAll(async () => {
  await db.delete(users).where(inArray(users.id, [mine, foreign]))
  await db.delete(videoModels).where(inArray(videoModels.id, [shown, hidden]))
  await db.delete(enterprises).where(inArray(enterprises.id, [tenant, other]))
})

describe("企业视频模型设置", () => {
  it("预置只读，企业隔离，密钥加密，关闭自建后拒绝变更", async () => {
    session.id = mine
    const display = { description: "支持多种参考素材", badgeText: "热门", badgeColor: "blue", iconUrl: "/uploads/config/test.png" }
    expect((await saveVideoModelAction("enterprise", null, { ...input, ...display })).ok).toBe(true)
    const rows = await listVideoModelsForAdmin("enterprise")
    expect(rows.filter((m) => !m.enterpriseId).map((m) => m.id)).toEqual([shown])
    const model = rows.find((m) => m.enterpriseId === tenant)!
    expect(model).toMatchObject(display)
    expect(model).not.toHaveProperty("apiKeyEncrypted")
    expect(model.capabilities.resolutions).toEqual(["720p"])
    const [saved] = await db.select().from(videoModels).where(eq(videoModels.id, model.id))
    expect(decrypt(saved!.apiKeyEncrypted)).toBe(input.apiKey)
    expect(saved!.apiKeyEncrypted).not.toBe(input.apiKey)
    expect((await saveVideoModelAction("enterprise", shown, input)).ok).toBe(false)
    expect((await saveVideoModelAction("enterprise", null, input)).ok).toBe(false)

    expect((await saveVideoModelAction("enterprise", model.id, { ...input, apiKey: "", displayName: "已修改" })).ok).toBe(true)
    const visible = await accessibleVideoModels(await requireEnterpriseContext())
    expect(visible.find((row) => row.id === model.id)).toMatchObject({ ...display, displayName: "已修改" })
    expect(visible.find((row) => row.id === shown)).toMatchObject({ description: null, badgeText: null, iconUrl: null })
    expect((await saveVideoModelAction("enterprise", model.id, { ...input, apiKey: "",
      description: "", badgeText: "", badgeColor: "", iconUrl: null })).ok).toBe(true)
    const cleared = (await listVideoModelsForAdmin("enterprise")).find((row) => row.id === model.id)
    expect(cleared).toMatchObject({ description: null, badgeText: null, badgeColor: null, iconUrl: null })
    expect((await saveVideoModelAction("enterprise", model.id, { ...input, apiKey: "", apiEndpoint: input.apiEndpoint + "/other" })).ok).toBe(false)
    session.id = foreign
    expect((await listVideoModelsForAdmin("enterprise")).some((m) => m.id === model.id)).toBe(false)
    expect((await saveVideoModelAction("enterprise", model.id, input)).ok).toBe(false)
    await expect(saveVideoModelAction("platform", shown, input)).rejects.toThrow()

    session.id = mine
    await db.update(enterprises).set({ allowCustomModels: false }).where(eq(enterprises.id, tenant))
    expect((await saveVideoModelAction("enterprise", model.id, { ...input, isActive: false })).ok).toBe(false)
    expect((await saveVideoModelAction("enterprise", null, input)).ok).toBe(false)
    const [unchanged] = await db.select().from(videoModels).where(eq(videoModels.id, model.id))
    expect(unchanged!.isActive).toBe(true)
    expect(unchanged!.apiKeyEncrypted).toBe(saved!.apiKeyEncrypted)
  })

  it("即梦草稿不访问网络，启用校验部署目录，已存密钥只对本模型原地址使用", async () => {
    session.id = foreign
    const form = { ...input, protocol: "jimeng" as const, name: "jimeng-video-seedance-2.0-vip",
      apiEndpoint: "https://jm-" + tag + ".example/proxy/v1/videos/generations", isActive: false }
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    try {
      expect((await saveVideoModelAction("enterprise", null, form)).ok).toBe(true)
      const model = (await listVideoModelsForAdmin("enterprise")).find((v) => v.enterpriseId === other)!
      const test = { ...form, apiKey: "", tiers: ["720p"] }
      expect((await checkJimengCatalogAction("enterprise", model.id, { ...test, apiEndpoint: "https://elsewhere.example" })).ok).toBe(false)
      expect((await checkJimengCatalogAction("enterprise", shown, test)).ok).toBe(false)
      expect(fetch).not.toHaveBeenCalled()
      const directory = (tiers: string[]) => new Response(JSON.stringify({ data: [
        { id: form.name, owned_by: "jimeng-video", supported_resolutions: tiers, source: "dynamic" },
      ] }))
      fetch.mockResolvedValueOnce(directory(["1080p"]))
      expect((await saveVideoModelAction("enterprise", model.id, { ...form, isActive: true, apiKey: "" })).ok).toBe(false)
      fetch.mockResolvedValueOnce(directory(["720p"]))
      expect((await checkJimengCatalogAction("enterprise", model.id, test)).ok).toBe(true)
      expect(fetch).toHaveBeenLastCalledWith("https://jm-" + tag + ".example/proxy/v1/models?type=video", expect.objectContaining({
        headers: { Authorization: "Bearer " + form.apiKey }, redirect: "error",
      }))
      fetch.mockResolvedValueOnce(directory(["720p"]))
      expect((await saveVideoModelAction("enterprise", model.id, { ...form, isActive: true, apiKey: "" })).ok).toBe(true)
    } finally { vi.unstubAllGlobals() }
  })
})
