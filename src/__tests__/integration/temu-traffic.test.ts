import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { describe, expect, it, vi } from "vitest"
import { callTemuApi } from "@/lib/temu-api/client"
import { fetchTemuDirect, withTemuTraffic } from "@/lib/temu-api/rate-limit"
import { invalidateTemuCache, temuCached } from "@/server/services/temu-cache"

function shop(appKey = randomUUID()) {
  return { appKey, appSecret: "fixture", accessToken: randomUUID(), rateKey: randomUUID() }
}

describe("TEMU 共享流量控制（真实 Redis，模拟网关）", () => {
  it("同一应用的六个店铺共用三个并发位，分散发送，慢响应结束才释放", async () => {
    const appKey = randomUUID()
    const times: number[] = []
    let active = 0
    let peak = 0
    await Promise.all(Array.from({ length: 6 }, (_, i) =>
      withTemuTraffic(shop(appKey), i % 2 ? "bg.shiporderv2.get" : "bg.glo.goods.list.get", async () => {
        times.push(Date.now())
        peak = Math.max(peak, ++active)
        await delay(1600)
        active--
      })))
    expect(times).toHaveLength(6)
    expect(peak).toBe(3)
    expect(times[3] - times[0]).toBeGreaterThanOrEqual(1550)
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(320)
  }, 15_000)

  it("备货查询收到 4000004 后，不重试的调用也会通知同应用的其他店铺，其他应用独立", async () => {
    const ctx = shop()
    const type = "bg.glo.purchaseorder.get"
    const fetchImpl = vi.fn(async () => Response.json({ success: false, errorCode: "4000004", requestId: "pa-test" }))
    await expect(callTemuApi(type, {}, { ...ctx, fetchImpl, disableRetries: true })).rejects.toMatchObject({
      errorCode: 4000004, requestId: "pa-test",
    })
    const start = Date.now()
    const [same, other] = await Promise.all([shop(ctx.appKey), shop()].map(store =>
      withTemuTraffic(store, type, async () => Date.now() - start)))
    expect(same).toBeGreaterThanOrEqual(6200)
    expect(other).toBeLessThan(1500)
    expect(fetchImpl).toHaveBeenCalledOnce()
    // 退避后恢复阶段仍降低同应用备货页频率。
    const resumed = await withTemuTraffic(ctx, type, async () => Date.now() - start)
    expect(resumed - same).toBeGreaterThanOrEqual(6200)
  }, 20_000)

  it("相同令牌的不同入口与同店换令牌不会分别获取额度", async () => {
    const ctx = shop()
    const times = []
    for (const entry of [ctx, { ...shop(), accessToken: ctx.accessToken }, { ...ctx, appKey: randomUUID() }]) {
      times.push(await withTemuTraffic(entry, "bg.mall.info.get", async () => Date.now()))
    }
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(360)
    const next = await withTemuTraffic({ ...shop(), rateKey: ctx.rateKey }, "bg.mall.info.get", async () => Date.now())
    expect(next - times[2]).toBeGreaterThanOrEqual(360)
  })

  it("探测和申报共享独立冷却，排队中的同应用请求退出且不重放，查询和其他应用可继续", async () => {
    const ctx = shop()
    const type = "bg.glo.purchaseorder.apply"
    const sent = vi.fn()
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const first = withTemuTraffic(ctx, type, async limited => {
      started()
      await delay(150)
      limited("pa-test")
    })
    await ready
    const queued = withTemuTraffic(shop(ctx.appKey), type, sent)
    await Promise.all([first, expect(queued).rejects.toMatchObject({ name: "TemuStockCooldownError" })])
    await expect(withTemuTraffic(ctx, type, sent)).rejects.toMatchObject({ name: "TemuStockCooldownError" })
    expect(sent).not.toHaveBeenCalled()
    await withTemuTraffic(ctx, "bg.glo.purchaseorder.get", async () => true)
    await withTemuTraffic(shop(), type, async () => true)
  })

  it("广告限频只让同应用广告冷却，排队的广告不阻塞履约查询", async () => {
    const ctx = shop()
    const type = "bg.glo.searchrec.ad.detail.query"
    const request = vi.fn(async () => Response.json({
      success: true, errorCode: 1000000, result: { success: false, errorCode: 4000004 },
    }))
    await expect(callTemuApi(type, {}, { ...ctx, fetchImpl: request })).rejects.toMatchObject({ errorCode: 4000004 })
    const start = Date.now()
    const [ad, ship] = await Promise.all([
      withTemuTraffic(shop(ctx.appKey), "bg.glo.searchrec.ad.reports.mall.query", async () => Date.now() - start),
      withTemuTraffic(shop(ctx.appKey), "bg.shiporderv2.get", async () => Date.now() - start),
    ])
    expect(ship).toBeLessThan(2000)
    expect(ad).toBeGreaterThanOrEqual(2900)
    expect(request).toHaveBeenCalledOnce()
  }, 12_000)

  it("直传接口和网关共用流量约束，直传保留原始响应供业务读取", async () => {
    const ctx = shop()
    const start = await withTemuTraffic(ctx, "bg.goods.video.upload.sign.get.global", async () => Date.now())
    const mock = vi.fn(async () => Response.json({ vid: "video" }))
    vi.stubGlobal("fetch", mock)
    try {
      const response = await fetchTemuDirect(ctx, "galerie", "https://example.invalid", { method: "POST" })
      expect(await response.json()).toEqual({ vid: "video" })
      expect(Date.now() - start).toBeGreaterThanOrEqual(360)
      expect(mock).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("写入清缓存后，旧查询晚返回不会覆盖更新后的备货单", async () => {
    const enterprise = randomUUID()
    const key = enterprise + ":purchase:shop:todo"
    let finish!: (s: string) => void
    const first = temuCached(key, () => new Promise<string>(resolve => { finish = resolve }))
    await Promise.resolve()
    invalidateTemuCache(enterprise, "shop")
    expect(await temuCached(key, async () => "new")).toBe("new")
    finish("old")
    await first
    expect(await temuCached(key, async () => "miss")).toBe("new")
    invalidateTemuCache(enterprise)
  })
})
