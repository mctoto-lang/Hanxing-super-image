import type { inventoryProductionOrders } from "@/db/schema/inventory"
import { InvBadge } from "../inv-badge"

type Batch = Pick<typeof inventoryProductionOrders.$inferSelect,
  | "quantity" | "directQty" | "shippedQty" | "packaged"
  | "productionDate" | "expectedDate" | "factoryShipDate" | "factoryBoxQty"
  | "auxBarcode" | "auxManual" | "auxBubble" | "auxWarn" | "note"
>

export function OrderBatchSummary({ order }: { order: Batch }) {
  const quantities = [
    ["生产数量", order.quantity],
    ["已直发", order.directQty],
    ["已入库", order.shippedQty],
    ["余量", order.quantity - order.directQty - order.shippedQty],
  ] as const
  const materials = [
    order.auxBarcode && "条码", order.auxManual && "说明书",
    order.auxBubble && "气泡袋", order.auxWarn && "警告标",
  ].filter(Boolean)

  return (
    <section aria-label="生产批次" className="space-y-3">
      <div className="divide-y rounded-lg border">
        <dl className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
          <dt className="text-sm font-medium">
            工厂交货包装
            <span className="ml-2 inline-block text-xs font-normal text-muted-foreground">批次属性，仅记录</span>
          </dt>
          <dd>
            {order.packaged ? (
              <InvBadge className="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">已包装</InvBadge>
            ) : (
              <InvBadge className="border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400">未包装</InvBadge>
            )}
          </dd>
        </dl>
        <dl className="grid grid-cols-4 gap-2 bg-muted/30 px-3 py-3">
          {quantities.map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 font-medium tabular-nums wrap-anywhere">{value} <span className="text-xs font-normal">件</span></dd>
            </div>
          ))}
        </dl>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs tabular-nums">
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          <dt className="text-muted-foreground">生产日期</dt>
          <dd>{order.productionDate}</dd>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          <dt className="text-muted-foreground">预计交期</dt>
          <dd>{order.expectedDate ?? "—"}</dd>
        </div>
        {(order.factoryShipDate || order.factoryBoxQty != null) && <>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">工厂发货</dt>
            <dd>{order.factoryShipDate ?? "—"}</dd>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">发货箱数</dt>
            <dd>{order.factoryBoxQty == null ? "—" : `${order.factoryBoxQty} 箱`}</dd>
          </div>
        </>}
        <div className="col-span-2 flex gap-3">
          <dt className="shrink-0 text-muted-foreground">随单辅料</dt>
          <dd>{materials.join("、") || "无"}</dd>
        </div>
        {order.note && <div className="col-span-2 flex gap-3">
          <dt className="shrink-0 text-muted-foreground">生产备注</dt>
          <dd className="whitespace-pre-wrap wrap-anywhere">{order.note}</dd>
        </div>}
      </dl>
    </section>
  )
}
