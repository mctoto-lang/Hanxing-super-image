import { describe, expect, it } from "vitest"
import { needsStockProbe, parseStockLimits, stockLocked } from "@/lib/temu/stocking"

describe("自动申报备货", () => {
  it("只解析申报数量，忽略错误码、重试秒数和请求号", () => {
    expect(parseStockLimits("1006 备货量不得超过10，请在30秒后重新申报（请求号 pa-344）", ["11", "22"])).toEqual([10, 10])
    expect(parseStockLimits("备货量不得超过0", ["11"])).toEqual([0])
    expect(parseStockLimits("可申报数量上限为 42 件", ["11"])).toEqual([42])
    expect(parseStockLimits("最大可申请 50 件", ["11"])).toEqual([50])
  })

  it("按 SKU 对齐，不能从顺序猜测或拿部分回执套用全行", () => {
    expect(parseStockLimits("SKU 22 最多可申请300件，SKU 11 最多可申请500件", ["11", "22"])).toEqual([500, 300])
    for (const msg of ["SKU 22 最多可申请300件", "SKU 77 备货量不得超过10", "可申请量为7，最多可申请30件",
      "SKU 11 备货量不得超过10，SKU 11 备货量不得超过20"]) {
      expect(parseStockLimits(msg, ["11", "22"])).toEqual([null, null])
    }
  })

  it.each(["申报请求频率不得超过10", "申报请求已达上限，请等待120秒", "备货量不得超过1.5件",
    "备货量不得超过100001件", "备货量不得超过-2件", "申请上限60秒", "备货量不得超过1,234件"])(
    "无法确认上限时不回填 %s", text => expect(parseStockLimits(text, ["1"])).toEqual([null]),
  )

  it("继续探测只取未探测和可重试的失败行，不动已探测的零上限、正上限或需人工核实的行", () => {
    expect(needsStockProbe()).toBe(true)
    expect(needsStockProbe({ max: null, issue: "limited" })).toBe(true)
    expect(needsStockProbe({ max: null })).toBe(true)
    expect(needsStockProbe({ max: 0 })).toBe(false)
    expect(needsStockProbe({ max: 80 })).toBe(false)
    expect(needsStockProbe({ max: null, issue: "uncertain" })).toBe(false)
    expect(needsStockProbe({ max: null, issue: "rolledBack" })).toBe(false)
    expect(stockLocked({ max: 80 }, { ok: true })).toBe(true)
    expect(stockLocked({ max: 80 }, { ok: false, issue: "uncertain" })).toBe(true)
    expect(stockLocked({ max: 80 }, { ok: false, issue: "limited" })).toBe(false)
  })
})
