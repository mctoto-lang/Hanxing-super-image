"use client"

import * as React from "react"

import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { getProductionOrderDetailAction } from "@/server/actions/inventory-production"
import { LogisticsSection } from "./logistics-section"
import { OrderBatchSummary } from "./order-batch-summary"
import { cn } from "@/lib/utils"
import { formatDateTime } from "@/lib/datetime"
import { InvBadge } from "../inv-badge"
import {
  MOVEMENT_TYPE_BADGE,
  MOVEMENT_TYPE_LABELS,
  PRODUCTION_STATUS_BADGE,
  PRODUCTION_STATUS_DOT,
  PRODUCTION_STATUS_LABELS,
} from "../labels"

/** 生产单详情右抽屉：批次信息、成品物流、直发记录和库存流水。 */
export function OrderDetailSheet({
  orderId,
  onOpenChange,
}: {
  orderId: string | null
  onOpenChange: (open: boolean) => void
}) {
  const [loaded, setData] = React.useState<{
    id: string
    result: Awaited<ReturnType<typeof getProductionOrderDetailAction>>
  } | null>(null)
  const [, startLoad] = React.useTransition()

  React.useEffect(() => {
    if (!orderId) {
      setData(null)
      return
    }
    let active = true
    setData(null)
    startLoad(async () => {
      try {
        const r = await getProductionOrderDetailAction(orderId)
        if (active) setData({ id: orderId, result: r })
      } catch {
        if (active) setData({ id: orderId, result: { ok: false, error: "读取生产单详情失败，请重新打开" } })
      }
    })
    return () => { active = false }
  }, [orderId])

  const result = loaded?.id === orderId ? loaded.result : null
  const data = result?.ok && result.order.id === orderId ? result : null
  const order = data?.order ?? null

  return (
    <Sheet open={Boolean(orderId)} onOpenChange={onOpenChange}>
      <SheetContent
        className="flex h-full flex-col gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[520px]"
        overlayBlur={false}
      >
        <SheetHeader className="border-b px-5 py-4">
          <SheetTitle className="flex items-center gap-2.5 pr-9">
            {data?.product.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={data.product.imageUrl}
                alt=""
                className="size-12 shrink-0 rounded-md object-cover"
              />
            ) : null}
            <span className="min-w-0 flex-1">
              <span className="block wrap-anywhere">
                {data?.product.productCode ?? "生产单详情"}
              </span>
              <span className="line-clamp-2 text-sm font-normal wrap-anywhere text-muted-foreground">
                {data?.product.name}
              </span>
            </span>
            {order ? (
              <InvBadge
                className={cn("shrink-0", PRODUCTION_STATUS_BADGE[order.status])}
                dot={PRODUCTION_STATUS_DOT[order.status]}
              >
                {PRODUCTION_STATUS_LABELS[order.status]}
              </InvBadge>
            ) : null}
          </SheetTitle>
          <SheetDescription className="pt-1 text-xs wrap-anywhere">
            {data ? `工厂 ${data.factory.code} · ${data.factory.name}` :
              result && !result.ok ? result.error : "正在读取生产单…"}
          </SheetDescription>
        </SheetHeader>

        {data && <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <OrderBatchSummary order={data.order} />
          <LogisticsSection key={data.order.id} orderId={data.order.id} initial={data.logistics} />
          <section>
            <h4 className="mb-2 text-xs font-normal text-muted-foreground">直发记录</h4>
            <div className="space-y-1.5">
              {data.ships.map((s) => (
                <div
                  key={s.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs wrap-anywhere"
                >
                  <span>{s.shipDate}</span>
                  <span>{s.destType === "temu" ? "TEMU 直发" : "直发自有仓"}</span>
                  <span className="font-normal tabular-nums">{s.qty} 件</span>
                  <span className="text-muted-foreground">{s.boxQty ?? "—"} 箱</span>
                  {s.temuRef && <span className="text-muted-foreground">{s.temuRef}</span>}
                  {s.note && <span className="w-full whitespace-pre-wrap text-muted-foreground">{s.note}</span>}
                </div>
              ))}
              {data.ships.length === 0 ? (
                <p className="text-xs text-muted-foreground">无直发记录</p>
              ) : null}
            </div>
          </section>
          <section>
            <h4 className="mb-2 text-xs font-normal text-muted-foreground">
              入库/直发流水（含冲正）
            </h4>
            <div className="space-y-1.5">
              {data.movements.map((m) => (
                <div
                  key={m.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs wrap-anywhere"
                >
                  <InvBadge className={MOVEMENT_TYPE_BADGE[m.type] ?? ""}>
                    {MOVEMENT_TYPE_LABELS[m.type] ?? m.type}
                  </InvBadge>
                  <span className="text-muted-foreground">{m.warehouseName}</span>
                  <span
                    className={cn(
                      "font-normal tabular-nums",
                      m.qtyChange > 0 ? "text-emerald-600" : "text-red-600",
                    )}
                  >
                    {m.qtyChange > 0 ? "+" : ""}
                    {m.qtyChange}
                  </span>
                  <span className="text-muted-foreground">{formatDateTime(m.createdAt)}</span>
                </div>
              ))}
              {data.movements.length === 0 ? (
                <p className="text-xs text-muted-foreground">无流水</p>
              ) : null}
            </div>
          </section>
        </div>}
      </SheetContent>
    </Sheet>
  )
}
