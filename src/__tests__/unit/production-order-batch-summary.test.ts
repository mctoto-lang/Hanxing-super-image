import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { OrderBatchSummary } from "@/components/inventory/production/order-batch-summary"

const batch = {
  quantity: 100, directQty: 12, shippedQty: 35,
  productionDate: "2026-12-15", expectedDate: "2026-12-30",
  factoryShipDate: "2026-12-25", factoryBoxQty: 3,
  auxBarcode: true, auxManual: false, auxBubble: true, auxWarn: false,
  note: "分批交货",
}

it.each([true, false])("生产单按批次展示包装状态（packaged=%s），数量和辅料独立计算", packaged => {
  const html = renderToStaticMarkup(createElement(OrderBatchSummary, { order: { ...batch, packaged } }))
  expect(html).toContain("工厂交货包装")
  expect(html).toContain("批次属性，仅记录")
  expect(html).toContain(packaged ? "已包装" : "未包装")
  expect(html).not.toContain(packaged ? "未包装" : "已包装")
  expect(html).toMatch(/余量<\/dt><dd[^>]*>53 /)
  expect(html).toContain("条码、气泡袋")
  expect(html).toContain(batch.productionDate)
  expect(html).toContain(batch.expectedDate)
  expect(html).toContain(batch.factoryShipDate)
  expect(html).toContain("3 箱")
  expect(html).toContain(batch.note)
})
