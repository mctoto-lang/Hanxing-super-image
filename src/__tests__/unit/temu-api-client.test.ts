import { afterEach, describe, expect, it, vi } from "vitest"
import {
  callTemuApi,
  fetchTemuGatewayProbe,
  forEachTemuPage,
  fulfillmentErrorHint,
  isBoxMarkPending,
  isDefiniteTemuRejection,
  gatewayForType,
  gatewayUrl,
  isTemuNetworkError,
  isTemuPermissionError,
  isTemuRateLimited,
  isTemuTokenExpired,
  TemuApiError,
} from "@/lib/temu-api/client"
import { signTemuRequest } from "@/lib/temu-api/sign"
import { DEMO_APP_KEY } from "@/lib/temu-api/demo-api"
import { fetchTemuDirect } from "@/lib/temu-api/rate-limit"

/**
 * TEMU API 客户端单测（mock fetchImpl，不发真实请求）：
 * 网关路由（PA 迁移表）、公共参数与签名、响应 envelope、错误码映射、翻页字段、
 * 跨进程限速闸门（mock ../../lib/redis，默认 eval 恒放行不影响其余用例）。
 */

const gate = vi.hoisted(() => ({
  evalImpl: async (): Promise<number> => 0,
  finishImpl: async (): Promise<number> => 0,
  calls: [] as Array<{ keys: string[]; args: (string | number)[] }>,
  releases: [] as Array<(string | number)[]>,
}))

vi.mock("../../lib/redis", () => ({
  redis: {
    eval: (_script: string, numKeys: number, ...values: (string | number)[]) => {
      const args = values.slice(numKeys)
      if (args.length === 3) {
        gate.releases.push(args)
        return gate.finishImpl()
      }
      gate.calls.push({ keys: values.slice(0, numKeys) as string[], args })
      return gate.evalImpl()
    },
  },
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  gate.calls.length = gate.releases.length = 0
  gate.evalImpl = async () => 0
  gate.finishImpl = async () => 0
})

const CTX = {
  appKey: "47bb4bb7769e12d9f7aa93cf029fe529",
  appSecret: "ac0a3e952eaaa5b19c0e615c2ef497f50afa6e49",
  accessToken: "test-access-token",
  fetchImpl: undefined,
}

function okEnvelope(result: unknown) {
  return {
    json: async () => ({ result, success: true, errorCode: 1000000, errorMsg: "" }),
    ok: true,
    status: 200,
  } as unknown as Response
}

function errEnvelope(errorCode: number, errorMsg: string) {
  return {
    json: async () => ({ result: null, success: false, errorCode, errorMsg, requestId: "req-1" }),
    ok: true,
    status: 200,
  } as unknown as Response
}

describe("gatewayForType", () => {
  it("十二月仅切换已迁移的备货、加入发货台和销售接口", () => {
    for (const type of [
      "bg.glo.purchaseorder.get", "bg.glo.purchaseorder.apply", "bg.glo.purchaseorder.edit",
      "bg.glo.purchaseorder.cancel", "bg.glo.shiporder.staging.add", "bg.glo.goods.sales.get",
    ]) expect(gatewayForType(type)).toBe("PA")
    for (const type of [
      "bg.goods.salesv2.get", "bg.shiporder.staging.get", "bg.shiporderv2.get",
      "bg.shiporder.packing.match", "bg.shiporder.packing.send", "bg.shiporder.logistics.change",
    ]) expect(gatewayForType(type)).toBe("CN")
  })

  it("已迁移接口走 PA 网关", () => {
    expect(gatewayForType("bg.glo.goods.list.get")).toBe("PA")
    expect(gatewayForType("bg.glo.product.search")).toBe("PA")
    expect(gatewayForType("bg.goods.salesv2.get")).toBe("CN")
    expect(gatewayForType("bg.mall.info.get")).toBe("CN")
    expect(gatewayForType("bg.glo.searchrec.ad.reports.mall.query")).toBe("PA")
    expect(gatewayForType("bg.semi.price.review.confirm.order")).toBe("PA")
  })

  it("网关地址常量", () => {
    expect(gatewayUrl("CN")).toBe("https://openapi.kuajingmaihuo.com/openapi/router")
    expect(gatewayUrl("PA")).toBe("https://openapi-b-partner.temu.com/openapi/router")
  })
})

describe("callTemuApi", () => {
  it("履约查询遇限频先退避，再按同一店的频控重新请求一次", async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ success: false, errorCode: "4000004" }))
        .mockResolvedValueOnce(okEnvelope({ skuSumWeight: 5000 }))
      const request = callTemuApi("bg.shiporder.packing.match", {}, { ...CTX, fetchImpl, rateKey: "limited-read" })
      await vi.advanceTimersByTimeAsync(2999)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect((await request).result).toEqual({ skuSumWeight: 5000 })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      expect(gate.calls).toHaveLength(2)
      expect(gate.releases.map(args => args[1])).toEqual([1, 0])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(["bg.shiporder.logistics.change", "bg.shiporder.packing.send", "bg.logistics.boxmarkinfo.get",
    "bg.glo.shiporder.staging.add", "bg.glo.purchaseorder.apply", "bg.glo.purchaseorder.cancel",
    "bg.glo.goods.add", "bg.glo.goods.edit.pictures.submit", "bg.glo.searchrec.ad.create",
    "bg.glo.searchrec.ad.modify", "bg.goods.image.upload.global", "bg.price.review.confirm", "unknown.api"])(
    "%s 遇系统异常、限频或网络中断时不自动重发", async type => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(errEnvelope(4000000, "SYSTEM_EXCEPTION"))
        .mockResolvedValueOnce(errEnvelope(4000004, "requests too frequently"))
        .mockRejectedValueOnce(new Error("timeout"))
      const send = () => callTemuApi(type, {}, { ...CTX, fetchImpl, rateKey: type })
      await expect(send()).rejects.toMatchObject({ errorCode: 4000000 })
      await expect(send()).rejects.toMatchObject({ errorCode: 4000004 })
      await expect(send()).rejects.toSatisfy(isTemuNetworkError)
      expect(fetchImpl).toHaveBeenCalledTimes(3)
    },
  )

  it.each(["bg.shiporder.packing.send", "bg.shiporder.logistics.change"])(
    "%s 物流异常回执只能通知队列待核实，禁止提前发送成功事件", async apiType => {
      const events: string[] = []
      const fetchImpl = vi.fn().mockResolvedValue(okEnvelope({
        expressBatchSn: "BATCH", createExpressErrorRequestList: [{ errorMsg: "物流异常" }],
      }))
      await expect(callTemuApi(apiType, {}, { ...CTX, fetchImpl, rateKey: apiType,
        mutation: { apiType, onEvent: async e => { events.push(e.state) } },
      })).rejects.toThrow("物流创建存在异常")
      expect(events).toEqual(["sending", "uncertain"])
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    },
  )

  it("只有 4000 时不推断限频或释放防重，保留请求号与真实回执", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(errEnvelope(4000, "未知业务回执"))
    const events: string[] = []
    const apiType = "bg.shiporder.packing.send"
    const failure = await callTemuApi(apiType, {}, {
      ...CTX, fetchImpl, rateKey: "unconfirmed", mutation: { apiType, onEvent: async e => { events.push(e.state) } },
    }).catch(e => e)
    expect(isDefiniteTemuRejection(failure)).toBe(false)
    expect(events).toEqual(["sending", "uncertain"])
    expect(fulfillmentErrorHint(failure)).toMatch(/待核实.*4000.*未知业务回执.*req-1/)
    expect(fulfillmentErrorHint(failure)).not.toContain("频繁")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("按装箱原文区分未打包标签、未打印商品条码和其他 2000000", () => {
    const error = (errorMsg: string) => new TemuApiError(errorMsg, {
      errorMsg, errorCode: 2000000, apiType: "bg.shiporder.packing.match", gateway: "CN",
    })
    const box = error("存在未打印打包标签的发货单，请打印后重试")
    expect(isBoxMarkPending(box)).toBe(true)
    expect(fulfillmentErrorHint(box)).toContain("箱唛")
    const sku = error("请先打印条码")
    expect(isBoxMarkPending(sku)).toBe(false)
    expect(fulfillmentErrorHint(sku)).toContain("打印商品条码")
    expect(fulfillmentErrorHint(error("请填写发货总体积后重试"))).toBeNull()
  })

  it("组装公共参数并附带与签名函数一致的 sign", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(body.type).toBe("bg.mall.info.get")
      expect(body.app_key).toBe(CTX.appKey)
      expect(body.access_token).toBe(CTX.accessToken)
      expect(body.data_type).toBe("JSON")
      expect(typeof body.timestamp).toBe("number")
      const { sign, ...rest } = body
      expect(sign).toBe(signTemuRequest(rest, CTX.appSecret))
      return okEnvelope({ semiManagedMall: false })
    })
    const envelope = await callTemuApi("bg.mall.info.get", {}, { ...CTX, fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(envelope.success).toBe(true)
    expect(envelope.result).toEqual({ semiManagedMall: false })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("业务字段不能覆盖选定的接口、身份和时间戳", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => okEnvelope({}))
    const type = "bg.glo.purchaseorder.get"
    await callTemuApi(type, {
      type: "bg.glo.purchaseorder.apply", app_key: "wrong-app", access_token: "wrong-token",
      timestamp: 1, sign: "wrong-sign", pageNo: 2,
    }, { ...CTX, fetchImpl })
    const { sign, ...body } = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))
    expect(body).toMatchObject({ type, app_key: CTX.appKey, access_token: CTX.accessToken, pageNo: 2 })
    expect(body.timestamp).toBeGreaterThan(1)
    expect(sign).toBe(signTemuRequest(body, CTX.appSecret))
  })

  it("bg.glo.* 打到 PA 网关地址", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toBe("https://openapi-b-partner.temu.com/openapi/router")
      return okEnvelope({ data: [] })
    })
    await callTemuApi("bg.glo.goods.list.get", {}, { ...CTX, fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("业务失败抛 TemuApiError 且带错误码", async () => {
    const fetchImpl = vi.fn(async () => errEnvelope(1000003, "参数错误"))
    await expect(
      callTemuApi("bg.goods.salesv2.get", {}, { ...CTX, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toMatchObject({ name: "TemuApiError", errorCode: 1000003 })
  })

  it("7000007 映射为 token 过期错误（isTemuTokenExpired 命中）", async () => {
    const fetchImpl = vi.fn(async () => errEnvelope(7000007, "access_token is expired"))
    const err = await callTemuApi("bg.mall.info.get", {}, {
      ...CTX,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).catch((e: unknown) => e)
    expect(isTemuTokenExpired(err)).toBe(true)
    expect(err).toBeInstanceOf(TemuApiError)
  })

  it("权限类错误码命中 isTemuPermissionError", () => {
    const err = new TemuApiError("x", { errorCode: 7000022, apiType: "t", gateway: "PA" })
    expect(isTemuPermissionError(err)).toBe(true)
    const other = new TemuApiError("x", { errorCode: 1000003, apiType: "t", gateway: "CN" })
    expect(isTemuPermissionError(other)).toBe(false)
  })

  it("HTTP 非 200 抛 TemuApiError", async () => {
    const fetchImpl = vi.fn(
      async () => ({ ok: false, status: 502 }) as unknown as Response,
    )
    await expect(
      callTemuApi("bg.mall.info.get", {}, { ...CTX, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toMatchObject({ name: "TemuApiError" })
  })

  it("瞬时错误码（100000000/4000000 等）延迟重试一次后成功", async () => {
    for (const code of [100000000, 4000000]) {
      const fetchImpl = vi
        .fn<() => Promise<Response>>()
        .mockResolvedValueOnce(errEnvelope(code, "transient"))
        .mockResolvedValueOnce(okEnvelope({ data: [] }))
      const envelope = await callTemuApi("bg.goods.salesv2.get", {}, {
        ...CTX,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        rateKey: `retry-${code}`,
      })
      expect(envelope.success).toBe(true)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    }
  })

  it("牛皮癣「处理中」（5000000）延迟重试一次后成功", async () => {
    const fetchImpl = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(errEnvelope(5000000, "Image processing in progress"))
      .mockResolvedValueOnce(okEnvelope({ list: [{ imageUrl: "https://x/1.jpg", hasSpot: "false" }] }))
    const envelope = await callTemuApi("bg.compliancepicture.get.global", {}, {
      ...CTX,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateKey: "retry-5000000",
    })
    expect(envelope.success).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("网络层失败（fetch failed）延迟重试一次后成功", async () => {
    const fetchImpl = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(okEnvelope({ data: [] }))
    const envelope = await callTemuApi("bg.glo.goods.list.get", {}, {
      ...CTX,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateKey: "retry-network-ok",
    })
    expect(envelope.success).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("网络层失败重试仍失败→抛 TemuNetworkError 且信息含底层 cause", async () => {
    const cause = Object.assign(new Error("connect ECONNRESET 1.2.3.4:443"), {
      code: "ECONNRESET",
    })
    const fetchImpl = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValue(new TypeError("fetch failed", { cause }))
    await expect(
      callTemuApi("bg.glo.goods.list.get", {}, {
        ...CTX,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        rateKey: "retry-network-fail",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isTemuNetworkError(err)) return false
      return err.message.includes("fetch failed") && err.message.includes("ECONNRESET")
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("瞬时错误码重试仍失败则抛出最后一次错误", async () => {
    const fetchImpl = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(errEnvelope(100000000, "query warehouse sales info error"))
    await expect(
      callTemuApi("bg.goods.salesv2.get", {}, { ...CTX, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toMatchObject({ errorCode: 100000000 })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("非瞬时错误码不重试", async () => {
    const fetchImpl = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(errEnvelope(1000003, "参数错误"))
    await expect(
      callTemuApi("bg.goods.salesv2.get", {}, { ...CTX, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toMatchObject({ errorCode: 1000003 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe("forEachTemuPage", () => {
  it("默认 pageNo 字段，支持 pageField 覆盖（goods-list 用 page）", async () => {
    const seenPages: Array<[string, number]> = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      const page = body.page ?? body.pageNo ?? body.pageNum
      const field = body.page !== undefined ? "page" : body.pageNo !== undefined ? "pageNo" : "pageNum"
      seenPages.push([field, Number(page)])
      // 第 1 页满页，第 2 页半页 → 停
      return okEnvelope({ data: Number(page) === 1 ? new Array(2).fill({}) : [{}] })
    })
    const handle = vi.fn(async (result: { data: unknown[] }) => result.data.length >= 2)
    await forEachTemuPage("bg.glo.goods.list.get", {}, {
      ...CTX,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }, handle, { pageSize: 2, pageField: "page" })
    expect(seenPages).toEqual([["page", 1], ["page", 2]])
    expect(handle).toHaveBeenCalledTimes(2)
  })
})

describe("共享限流", () => {
  it("同一应用跨店铺、跨网关共享间隔与并发位，广告保留店铺身份", async () => {
    const ctx = { ...CTX, fetchImpl: vi.fn(async () => okEnvelope({})), rateKey: "shop-123" }
    await callTemuApi("bg.glo.purchaseorder.get", {}, ctx)
    await callTemuApi("bg.shiporderv2.get", {}, { ...ctx, accessToken: "another", rateKey: "shop-456" })
    await callTemuApi("bg.glo.searchrec.ad.reports.mall.query", {}, ctx)
    const [buy, ship, ad] = gate.calls
    expect(buy.keys[0]).toBe(ship.keys[0])
    expect(buy.keys[4]).toBe(ship.keys[4])
    expect(buy.keys[1]).not.toBe(ship.keys[1])
    expect(buy.keys[1]).toBe(ad.keys[1])
    expect(buy.args.slice(1)).toEqual([3, 30_000, 360, 400, 550, 6300])
    expect(ad.args.slice(-2)).toEqual([2500, 5000])
    for (const secret of [ctx.appKey, ctx.accessToken, ctx.appSecret, ctx.rateKey]) {
      expect(JSON.stringify(gate.calls)).not.toContain(secret)
    }
  })

  it("连续 4000004 和 HTTP 429 使备货查询逐次退避，每次都重新排队，保留最终请求号", async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: false, errorCode: "4000004" }))
      .mockResolvedValueOnce(new Response("Too many requests", { status: 429 }))
      .mockResolvedValueOnce(errEnvelope(4000004, "requests too frequently"))
    const promise = expect(callTemuApi("bg.glo.purchaseorder.get", {}, { ...CTX, fetchImpl }))
      .rejects.toMatchObject({ errorCode: 4000004, requestId: "req-1" })
    await vi.advanceTimersByTimeAsync(6299)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(12600)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await promise
    expect(gate.calls).toHaveLength(3)
    expect(gate.releases.map(args => args.slice(1))).toEqual([[1, "purchase"], [1, "purchase"], [1, "purchase"]])
  })

  it("写入遇到限频会共享冷却，但不自动重放", async () => {
    const fetchImpl = vi.fn(async () => errEnvelope(4000004, "requests too frequently"))
    await expect(callTemuApi("bg.glo.purchaseorder.apply", {}, { ...CTX, fetchImpl }))
      .rejects.toMatchObject({ errorCode: 4000004 })
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(gate.releases[0][1]).toBe(1)
  })

  it.each([[4000004, 4000000], [4000000, 4000004], [4000004, 4000004, 4000000]])(
    "备货混合限频和系统异常保留各自重试机会，成功后只返回当前页", async (...codes) => {
      vi.useFakeTimers()
      const fetchImpl = vi.fn()
      for (const code of codes) fetchImpl.mockResolvedValueOnce(errEnvelope(code, "retry"))
      fetchImpl.mockResolvedValueOnce(okEnvelope({ total: 11 }))
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      const request = callTemuApi("bg.glo.purchaseorder.get", {
        pageNo: 2, pageSize: 10, stockingType: 0, statusList: [0, 1],
      }, { ...CTX, fetchImpl })
      await vi.advanceTimersByTimeAsync(24_000)
      await expect(request).resolves.toMatchObject({ success: true, result: { total: 11 } })
      expect(fetchImpl).toHaveBeenCalledTimes(codes.length + 1)
      for (const [, init] of fetchImpl.mock.calls) {
        expect(JSON.parse(init.body)).toMatchObject({ pageNo: 2, stockingType: 0, statusList: [0, 1] })
      }
      expect(gate.calls.every(c => c.args.at(-2) === 6300)).toBe(true)
      expect(warn).toHaveBeenCalledWith("[temu-purchase] 查询未完成", expect.objectContaining({
        pageNo: 2, stockingType: 0, attempt: 1, errorCode: codes[0], requestId: "req-1",
      }))
      for (const secret of [CTX.appKey, CTX.appSecret, CTX.accessToken]) {
        expect(JSON.stringify(warn.mock.calls)).not.toContain(secret)
      }
    },
  )

  it("备货读响应体超时、网关 504 只重试一次，取消后不再发送", async () => {
    vi.useFakeTimers()
    const type = "bg.glo.purchaseorder.get"
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("{", { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 504 }))
      .mockResolvedValueOnce(errEnvelope(4000004, "limited"))
    const request = expect(callTemuApi(type, { stockingType: 1 }, { ...CTX, fetchImpl }))
      .rejects.toMatchObject({ httpStatus: 504 })
    await vi.advanceTimersByTimeAsync(1500)
    await request
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const controller = new AbortController()
    const second = expect(callTemuApi(type, { stockingType: 1 }, { ...CTX, fetchImpl, signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" })
    await vi.advanceTimersByTimeAsync(500)
    controller.abort()
    await second
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it("只有 HTTP 429 时共享冷却，不伪造业务拒绝或解除发货防重", async () => {
    const apiType = "bg.shiporder.packing.send"
    const events: string[] = []
    const fetchImpl = vi.fn(async () => new Response("Too many requests", { status: 429 }))
    const failure = await callTemuApi(apiType, {}, { ...CTX, fetchImpl,
      mutation: { apiType, onEvent: async event => { events.push(event.state) } },
    }).catch(e => e)
    expect(isTemuRateLimited(failure)).toBe(true)
    expect(failure.errorCode).toBeUndefined()
    expect(isDefiniteTemuRejection(failure)).toBe(false)
    expect(fulfillmentErrorHint(failure)).toMatch(/待核实.*HTTP 429/)
    expect(events).toEqual(["sending", "uncertain"])
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(gate.releases[0][1]).toBe(1)
  })

  it.each([200, 429])("HTTP %i 明确返回业务限频时记录拒绝，保留人工重试提示", async status => {
    const apiType = "bg.shiporderv3.create"
    const events: string[] = []
    const fetchImpl = vi.fn(async () => Response.json({
      success: false, errorCode: "4000004", requestId: "limited",
    }, { status }))
    const failure = await callTemuApi(apiType, {}, { ...CTX, fetchImpl,
      mutation: { apiType, onEvent: async event => { events.push(event.state) } },
    }).catch(e => e)
    expect(isDefiniteTemuRejection(failure)).toBe(true)
    expect(fulfillmentErrorHint(failure)).toMatch(/手动重试.*4000004.*limited/)
    expect(events).toEqual(["sending", "rejected"])
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(gate.releases[0][1]).toBe(1)
  })

  it.each([
    { success: "false", errorCode: "4000004" }, { success: true, errorCode: 4000004 },
    { success: false, errorCode: null }, { success: false, errorCode: "invalid" },
  ])("异常回执 %o 不能作为写入成功或拒绝的凭据", async body => {
    const apiType = "bg.shiporderv3.create"
    const events: string[] = []
    const fetchImpl = vi.fn(async () => Response.json(body))
    await expect(callTemuApi(apiType, {}, { ...CTX, fetchImpl,
      mutation: { apiType, onEvent: async event => { events.push(event.state) } },
    })).rejects.toBeInstanceOf(TemuApiError)
    expect(events).toEqual(["sending", "uncertain"])
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("直连网关探针获得额度后才签名，等待期间不提前生成时间戳", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    gate.evalImpl = async () => gate.calls.length <= 3 ? 500 : 0
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ success: true }))
    vi.stubGlobal("fetch", mock)
    const request = fetchTemuGatewayProbe(CTX, "bg.mall.info.get", "https://example.invalid", {})
    await vi.advanceTimersByTimeAsync(1499)
    expect(mock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await request
    const { sign, ...params } = JSON.parse(String(mock.mock.calls[0][1]?.body))
    expect(params.timestamp).toBe(1_800_000_001)
    expect(sign).toBe(signTemuRequest(params, CTX.appSecret))
  })

  it("广告外层失败不能被内层成功覆盖，直连探针能识别内层限频", async () => {
    const type = "bg.glo.searchrec.ad.detail.query"
    const fetchImpl = vi.fn(async () => Response.json({
      success: false, errorCode: "4000004", result: { success: true, result: {} },
    }))
    await expect(callTemuApi(type, {}, { ...CTX, fetchImpl })).rejects.toSatisfy(isTemuRateLimited)
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true, errorCode: 1000000, result: { success: false, errorCode: "4000004" },
    })))
    const direct = await fetchTemuDirect(CTX, type, "https://example.invalid", {})
    expect((await direct.json()).result.errorCode).toBe("4000004")
    expect(gate.releases.map(args => args[1])).toEqual([1, 1])
  })

  it("直连排队遵守调用方的取消信号，演示店铺不会直连", async () => {
    vi.useFakeTimers()
    gate.evalImpl = async () => 500
    const mock = vi.fn()
    vi.stubGlobal("fetch", mock)
    const controller = new AbortController()
    const request = expect(fetchTemuDirect(CTX, "galerie", "https://example.invalid", { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" })
    await vi.advanceTimersByTimeAsync(10)
    controller.abort()
    await vi.advanceTimersByTimeAsync(30_000)
    await request
    await expect(fetchTemuDirect({ ...CTX, appKey: DEMO_APP_KEY }, "galerie", "https://example.invalid", {}))
      .rejects.toThrow("演示")
    expect(gate.calls).toHaveLength(1)
    expect(gate.releases).toHaveLength(1)
    expect(mock).not.toHaveBeenCalled()
  })

  it("等待超过旧的五秒上限也不会穿透，三十秒退出时没有开始写入", async () => {
    vi.useFakeTimers()
    gate.evalImpl = async () => 750
    const fetchImpl = vi.fn()
    const onEvent = vi.fn()
    const apiType = "bg.shiporder.packing.send"
    const result = expect(callTemuApi(apiType, {}, { ...CTX, fetchImpl, mutation: { apiType, onEvent } }))
      .rejects.toThrow("未发送")
    await vi.advanceTimersByTimeAsync(30_001)
    await result
    expect(gate.calls.length).toBeGreaterThan(10)
    expect(gate.releases).toHaveLength(1)
    expect(onEvent).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("备货排队超过上限只返回队列超时信号，未发送请求且不会占用网关补试次数", async () => {
    vi.useFakeTimers()
    gate.evalImpl = async () => 6300
    const fetchImpl = vi.fn()
    const result = expect(callTemuApi("bg.glo.purchaseorder.get", { pageNo: 1, stockingType: 0 }, { ...CTX, fetchImpl }))
      .rejects.toMatchObject({ name: "TemuQueueTimeoutError" })
    await vi.advanceTimersByTimeAsync(30_100)
    await result
    expect(gate.releases).toHaveLength(1)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("排队期间支持取消，退出队列不占位", async () => {
    vi.useFakeTimers()
    gate.evalImpl = async () => 500
    const fetchImpl = vi.fn()
    const controller = new AbortController()
    const result = expect(callTemuApi("bg.mall.info.get", {}, { ...CTX, fetchImpl, signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" })
    await vi.advanceTimersByTimeAsync(10)
    controller.abort()
    await result
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(gate.releases[0][0]).toBe(gate.calls[0].args[0])
  })

  it("Redis 不回包时在本地停止，迟到的成功结果不能触发写入", async () => {
    vi.useFakeTimers()
    let allow!: (v: number) => void
    gate.evalImpl = () => new Promise<number>(r => { allow = r })
    const fetchImpl = vi.fn()
    const checked = expect(callTemuApi("bg.glo.purchaseorder.apply", {}, { ...CTX, fetchImpl }))
      .rejects.toThrow("未发送")
    await vi.advanceTimersByTimeAsync(3100)
    await checked
    allow(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("归还并发位超时仍保留已确认的发货回执", async () => {
    vi.useFakeTimers()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    gate.finishImpl = () => new Promise<number>(() => {})
    const fetchImpl = vi.fn(async () => okEnvelope({ expressBatchSn: "BATCH" }))
    const reply = callTemuApi("bg.shiporder.packing.send", {}, { ...CTX, fetchImpl })
    await vi.advanceTimersByTimeAsync(1600)
    expect((await reply).result).toEqual({ expressBatchSn: "BATCH" })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("Redis 故障时不跨进程超发，下一次请求恢复后重新检查", async () => {
    gate.evalImpl = async () => { throw new Error("redis down") }
    const fetchImpl = vi.fn(async () => okEnvelope({}))
    await expect(callTemuApi("bg.mall.info.get", {}, { ...CTX, fetchImpl })).rejects.toThrow("未发送")
    expect(fetchImpl).not.toHaveBeenCalled()
    gate.evalImpl = async () => 0
    await callTemuApi("bg.mall.info.get", {}, { ...CTX, fetchImpl })
    expect(gate.calls).toHaveLength(2)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })
})
