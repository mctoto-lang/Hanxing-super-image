import { describe, expect, it } from "vitest"
import { actionNames } from "@/lib/open-platform/catalog"
import { generationToolNames } from "@/lib/open-platform/generation-catalog"
import { businessNames, businessTools, inboundWarning, isProductionWrite, receiptRequestScope } from "@/lib/open-platform/mcp-business"
import { businessExamples, makeOpenApi, agentGuide } from "@/lib/open-platform/documentation"
import { searchDirectory, type DirectoryEntry } from "@/lib/open-platform/docs-directory"
import { stageGrant, type DraftGrant } from "@/components/open-platform/grant-draft"
import { readCallFilters } from "@/lib/open-platform/call-filters"
import { connectionHref, connectionList } from "@/lib/open-platform/connection-list"
import { managedTemuActions, mcpListShipments } from "@/lib/open-platform/temu-catalog"
import { changeLogistics, logisticsHistory, previewLogistics, logisticsChangeInput, logisticsPreviewInput } from "@/lib/open-platform/shipment-logistics"

describe("连接列表与改约入口", () => {
  it("筛选状态、名称，详情与调用翻页后仍能回到原列表页", () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ name: "Agent " + i,
      revokedAt: i === 0 ? new Date() : null, disabledAt: i < 2 ? new Date() : null }))
    const list = connectionList(rows, new URLSearchParams("q=agent&status=active&page=2"))
    expect(list.total).toBe(23)
    expect(list.items).toHaveLength(3)
    const url = new URL(connectionHref(list.origin, "calls", "id"), "https://example.test")
    url.searchParams.set("page", "7")
    expect(connectionList(rows, url.searchParams).back).toBe("/open-platform/mcp?q=agent&status=active&page=2")
    expect(connectionList(rows, new URLSearchParams("status=revoked")).total).toBe(1)
    expect(connectionList(rows, new URLSearchParams("status=disabled")).total).toBe(1)
    expect(connectionList(rows, new URLSearchParams("q=missing&page=99")).page).toBe(1)
  })
  it("预览随改约授权，明确确认且仅接受北京时间，排除生产与自定义写入参数", () => {
    expect(managedTemuActions).toContain(changeLogistics)
    expect(managedTemuActions).not.toContain(previewLogistics)
    expect(isProductionWrite(changeLogistics)).toBe(false)
    expect(JSON.stringify(makeOpenApi())).not.toContain("logisticsSnapshots")
    expect(businessTools[changeLogistics].output.shape.receipt.unwrap().shape.logisticsSnapshots).toBeDefined()
    const submit = businessExamples[changeLogistics].input
    expect(logisticsChangeInput.safeParse({ ...submit, confirmed: false }).success).toBe(false)
    expect(logisticsChangeInput.safeParse({ ...submit, expressCompanyId: 9 }).success).toBe(false)
    for (const pickupAt of ["2026-12-15T10:00:00Z", "2026-12-15T18:00:10+08:00", "2026-02-31T18:00:00+08:00"]) {
      expect(logisticsPreviewInput.safeParse({ ...businessExamples[previewLogistics].input, pickupAt }).success).toBe(false)
    }
  })
  it("MCP 尾号限定为 4 或 5 位，物流历史独立授权并且必须指定一种查询依据", () => {
    const input = businessTools[logisticsHistory].input
    const { storeId } = businessExamples[logisticsHistory].input
    expect(managedTemuActions).toContain(logisticsHistory)
    expect(businessTools[logisticsHistory].readOnly).toBe(true)
    expect(isProductionWrite(logisticsHistory)).toBe(false)
    expect(JSON.stringify(makeOpenApi())).not.toContain("expressDeliverySnSuffix")
    for (const schema of [input, mcpListShipments.input]) {
      for (const expressDeliverySnSuffix of ["0001", "A1b02"]) {
        expect(schema.parse({ storeId, expressDeliverySnSuffix }).expressDeliverySnSuffix).toBe(expressDeliverySnSuffix)
      }
      for (const expressDeliverySnSuffix of ["", "123", "123456", "%001", "123_", "12 34", 1234]) {
        expect(schema.safeParse({ storeId, expressDeliverySnSuffix }).success).toBe(false)
      }
      expect(schema.safeParse({ storeId, expressDeliverySn: "WAY-1234", expressDeliverySnSuffix: "1234" }).success).toBe(false)
    }
    expect(input.safeParse({ storeId }).success).toBe(false)
    expect(input.safeParse({ storeId, deliveryOrderSn: "D", expressDeliverySn: "E" }).success).toBe(false)
    expect(input.safeParse({ storeId, expressDeliverySn: "E", connectionId: storeId }).success).toBe(false)
  })
})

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

describe("MCP 专属工具目录", () => {
  it("13 个业务工具的示例匹配声明，按业务筛选，HTTP 文档不增加动作", () => {
    const spec = JSON.stringify(makeOpenApi())
    const guide = agentGuide()
    expect(actionNames).toHaveLength(35)
    expect(businessNames).toHaveLength(13)
    expect(new Set([...actionNames, ...generationToolNames, ...businessNames]).size).toBe(55)
    const entries: DirectoryEntry[] = businessNames.map(name => ({ ...businessTools[name], name, method: "MCP", path: "/api/open/mcp" }))
    for (const name of businessNames) {
      expect(spec).not.toContain(name)
      expect(guide).toContain(name)
      businessTools[name].input.parse(businessExamples[name].input)
      businessTools[name].output.parse(businessExamples[name].output)
    }
    for (const [module, count] of [["production", 5], ["temu", 7], ["stock", 1], ["generation", 0]] as const) {
      expect(searchDirectory(entries, { q: "", module, page: 1 })).toHaveLength(count)
    }
  })

  it("普通入库和生产申请独立授权，仅两项都选中时提示重复入库", () => {
    expect([[], ["inventory.inbound"], [receiptRequestScope], ["inventory.inbound", receiptRequestScope]].map(inboundWarning))
      .toEqual([false, false, false, true])
  })
})
