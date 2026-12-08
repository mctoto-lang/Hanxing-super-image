import { describe, expect, it } from "vitest"
import { stageGrant, type DraftGrant } from "@/components/open-platform/grant-draft"
import { readCallFilters } from "@/lib/open-platform/call-filters"

const stock: DraftGrant = {
  change: { connectionId: "report", kind: "stock", scope: "inventory.read", granted: true },
  connectionName: "报表助手", scopeLabel: "主仓库存", actionLabel: "查询库存",
}
const shipment = (connectionId: string, storeId: string, granted: boolean): DraftGrant => ({
  change: { connectionId, kind: "temu", storeId, action: "temu_list_shipments", granted },
  connectionName: connectionId, scopeLabel: storeId + " · 履约", actionLabel: "查询发货单",
})

describe("授权工作台草稿", () => {
  it("跨范围变更同时保留，单格改回原值后只提交其余差异", () => {
    const removal = shipment("仓储助手", "旗舰店", false)
    const both = stageGrant(stageGrant({}, stock, false), removal, true)
    expect(Object.values(both)).toEqual([stock, removal])
    const reverted = stageGrant(both, { ...stock, change: { ...stock.change, granted: false } }, false)
    expect(Object.values(reverted).map(entry => entry.change)).toEqual([removal.change])
    expect(Object.values(stageGrant(reverted, shipment("仓储助手", "旗舰店", true), true))).toHaveLength(0)
  })

  it("同一动作按店铺和连接独立计数，同一格重复修改不增加条目", () => {
    const changes = [shipment("甲", "一店", true), shipment("甲", "二店", true), shipment("乙", "一店", true)]
    let draft = changes.reduce((current, entry) => stageGrant(current, entry, false), {})
    draft = stageGrant(draft, changes[0]!, false)
    expect(Object.values(draft)).toEqual(changes)
  })
})

describe("调用记录的已应用筛选", () => {
  const read = (query: string) => readCallFilters(new URLSearchParams(query))
  it("翻页、参数顺序及空输入不重置草稿，实际条件变化或清除会重置", () => {
    expect(read("page=1&result=ok&action=tools%2Flist").key).toBe(read("action=tools%2Flist&page=2&result=ok&from=").key)
    expect(read("result=denied").key).not.toBe(read("result=ok").key)
    expect(read("").key).not.toBe(read("result=ok").key)
  })
  it("逐字段报告问题，修正一项保留其余已应用条件", () => {
    const filters = read("requestId=bad&operationId=123&from=2026-02-30&result=denied")
    expect(Object.keys(filters.errors).sort()).toEqual(["from", "operationId", "requestId"])
    expect(filters.values.result).toBe("denied")
    expect(filters.input).toBeNull()
    expect(read("operationId=123&result=denied").errors).toEqual({ operationId: expect.any(String) })
    expect(read("from=2026-12-08&to=2026-12-07").errors).toEqual({ to: expect.any(String) })
  })
  it("开始与结束按北京时间转换为含起始日、不含次日的范围，允许单边日期", () => {
    expect(read("from=2026-12-07&to=2026-12-07").input).toMatchObject({ from: "2026-12-06T16:00:00.000Z", to: "2026-12-07T16:00:00.000Z" })
    expect(read("to=2026-12-07").input).toMatchObject({ from: undefined, to: "2026-12-07T16:00:00.000Z" })
  })
})
