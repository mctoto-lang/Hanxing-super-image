import { afterEach, describe, expect, it, vi } from "vitest"
import { POST } from "@/app/api/temu/video-upload/route"

const gate = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => 0))
vi.mock("@/lib/redis", () => ({ redis: { eval: gate } }))
vi.mock("@/server/services/temu-access", () => ({
  requireTemuStore: async (id: string) => ({ ok: true, store: { id, isDemo: id === "demo" } }),
}))
vi.mock("@/server/services/temu-sync", () => ({
  getTemuCallContext: async () => ({ appKey: "app", accessToken: "token", appSecret: "fixture" }),
}))

function part(store = "shop", number = "2") {
  const form = new FormData()
  form.set("op", "part")
  form.set("store", store)
  form.set("uploadSign", "upload-sign")
  form.set("partNum", number)
  form.set("file", new File(["part"], "part.mp4"))
  return POST(new Request("http://localhost/api/temu/video-upload", { method: "POST", body: form }))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  gate.mockClear()
})

describe("TEMU 视频上传分片回执", () => {
  it.each([
    { error_code: 4000004 }, { errorCode: "4000004" }, { result: { errorCode: 4000004 } },
  ])("收到限频 %o 时登记冷却，不重放或返回成功", async body => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    const send = vi.fn(async () => Response.json(body))
    vi.stubGlobal("fetch", send)
    const response = await part()
    expect(response.status).toBe(502)
    expect(await response.text()).toContain("4000004")
    expect(send).toHaveBeenCalledOnce()
    expect(gate.mock.calls.at(-1)?.slice(-2)).toEqual([1, "other"])
  })

  it("只接受本次分片的成功编号，拒绝缺失和错号回执", async () => {
    const send = vi.fn().mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ uploaded_part_num: 1 }))
      .mockResolvedValueOnce(Response.json({ uploaded_part_num: 2 }))
    vi.stubGlobal("fetch", send)
    expect((await part()).status).toBe(502)
    expect((await part()).status).toBe(502)
    expect(await (await part()).json()).toEqual({ ok: true, uploadedPartNum: 2 })
    expect(send).toHaveBeenCalledTimes(3)
  })

  it("演示和无效编号不出网，也不申请额度", async () => {
    const send = vi.fn()
    vi.stubGlobal("fetch", send)
    expect((await part("shop", "0")).status).toBe(400)
    expect(await (await part("demo")).json()).toEqual({ ok: true, uploadedPartNum: 2 })
    expect(send).not.toHaveBeenCalled()
    expect(gate).not.toHaveBeenCalled()
  })
})
