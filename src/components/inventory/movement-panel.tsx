"use client"

import { TruncateTooltip } from "@/components/ui/truncate-tooltip"
import * as React from "react"
import { toast } from "sonner"
import type { DateRange } from "react-day-picker"
import { ArrowLeftRight } from "lucide-react"
import { DashRing } from "@/components/ui/dash-ring"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { HistoryDateRangePicker } from "@/components/product-v2/history-date-range-picker"
import { MovementTemuSyncPanel } from "./movement-temu-sync-panel"
import {
  getInventoryMovementProductsAction,
  type InventoryMovementProductRow,
} from "@/server/actions/inventory"
import { cn } from "@/lib/utils"
import { ZoomableImage } from "@/components/ui/zoomable-image"
import { DataTable, type ColumnDef } from "./data-table"
import { MovementDialog, type MovementDialogTarget } from "./movement-dialogs"
import { ProductDetailSheet } from "./product-detail-sheet"

/**
 * 库存出入子视图：日期范围（默认今日）内有变动的商品聚合
 * （笔数/入/出/净/当前库存）；点行开详情抽屉看完整流水；
 * 「库存变动」按钮弹三合一弹窗（与总览操作列同款入口）。
 */

/** 北京时间今日日期串（与 action 日界同口径，和浏览器本地时区解耦） */
function bjToday(): Date {
  // 正午锚点：DateRange 选择器返回本地 Date，取北京今日正午保证 toLocaleDateString 稳定
  const d = new Date()
  return new Date(
    `${d.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" })}T12:00:00`,
  )
}

/** Date → 北京日期串 */
function toBjDay(d: Date): string {
  return d.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" })
}

export function MovementPanel({ canSyncTemu }: { canSyncTemu: boolean }) {
  const [rows, setRows] = React.useState<InventoryMovementProductRow[]>([])
  const [range, setRange] = React.useState<DateRange | undefined>(() => {
    const t = bjToday()
    return { from: t, to: t }
  })
  const [summary, setSummary] = React.useState({ products: 0, inQty: 0, outQty: 0 })
  const [loading, startLoad] = React.useTransition()
  // SSR 首帧无数据：首次加载完成前恒显骨架，避免水合前闪空态文案
  const [loadedOnce, setLoadedOnce] = React.useState(false)
  /** 面板内子视图：出入明细 / TEMU发货单同步（官方后台发货单的人工核对补扣入口） */
  const [view, setView] = React.useState<"records" | "temu-sync">("records")
  const [movementTarget, setMovementTarget] = React.useState<MovementDialogTarget | null>(null)
  const [detailId, setDetailId] = React.useState<string | null>(null)
  // 并发请求序号：快速连续切换日期范围时，旧响应后到不再覆盖新范围的数据
  const loadSeqRef = React.useRef(0)
  /** 库存变动成功后 load 刷新时保持表格滚动位置（DataTable 消费后自动复位） */
  const preserveScrollRef = React.useRef(false)

  const load = React.useCallback((r: DateRange | undefined, opts?: { preserveScroll?: boolean }) => {
    if (!r?.from) {
      toast.error("请选择日期范围")
      return
    }
    const from = toBjDay(r.from)
    // to 空选（只点了起始日）按单日处理
    const to = r.to ? toBjDay(r.to) : from
    // 日期范围切换=换数据集回顶；仅库存变动后刷新保持滚动位置（口径同总览面板）
    const seq = ++loadSeqRef.current
    startLoad(async () => {
      const res = await getInventoryMovementProductsAction({ from, to })
      // 旧响应后到（期间已再切范围）：丢弃，loadedOnce/报错留给最新请求
      if (seq !== loadSeqRef.current) return
      if (res.ok) {
        // 置位须紧贴 setRows 而非请求发起时：在途切日期的先行 setRows 不偷走
        // 置位、失败/丢弃分支不置位无残留（口径同总览面板 load）
        if (opts?.preserveScroll) preserveScrollRef.current = true
        setRows(res.rows)
        setSummary(res.summary)
      } else {
        toast.error(res.error)
      }
      setLoadedOnce(true)
    })
  }, [])

  React.useEffect(() => {
    load(range)
  }, [load, range])

  const columns = React.useMemo<ColumnDef<InventoryMovementProductRow, unknown>[]>(
    () => [
      {
        id: "image",
        header: "图片",
        enableSorting: false,
        cell: ({ row }) =>
          row.original.imageUrl ? (
            <ZoomableImage
              src={row.original.imageUrl}
              className="size-10 shrink-0 rounded object-cover"
            />
          ) : (
            <span className="flex size-10 shrink-0 items-center justify-center rounded bg-muted text-[10px] text-muted-foreground">
              无图
            </span>
          ),
      },
      {
        accessorKey: "productCode",
        header: "货号",
        sortingFn: "text",
        cell: ({ row }) => <span className="font-normal">{row.original.productCode}</span>,
      },
      {
        accessorKey: "name",
        header: "款名",
        sortingFn: "text",
        cell: ({ row }) => (
          <TruncateTooltip as="span" text={row.original.name} className="block max-w-44 truncate" />
        ),
      },
      {
        accessorKey: "count",
        header: "变动笔数",
        cell: ({ row }) => <span className="tabular-nums">{row.original.count}</span>,
      },
      {
        accessorKey: "inQty",
        header: "入库",
        cell: ({ row }) =>
          row.original.inQty > 0 ? (
            <span className="tabular-nums text-emerald-600 dark:text-emerald-400">
              +{row.original.inQty}
            </span>
          ) : (
            <span className="tabular-nums text-muted-foreground">0</span>
          ),
      },
      {
        accessorKey: "outQty",
        header: "出库",
        cell: ({ row }) =>
          row.original.outQty > 0 ? (
            <span className="tabular-nums text-red-600 dark:text-red-400">
              −{row.original.outQty}
            </span>
          ) : (
            <span className="tabular-nums text-muted-foreground">0</span>
          ),
      },
      {
        accessorKey: "netQty",
        header: "净变动",
        cell: ({ row }) => {
          const v = row.original.netQty
          return (
            <span
              className={cn(
                "font-normal tabular-nums",
                v > 0
                  ? "text-emerald-600 dark:text-emerald-400"
                  : v < 0
                    ? "text-red-600 dark:text-red-400"
                    : "text-muted-foreground",
              )}
            >
              {v > 0 ? `+${v}` : v < 0 ? `−${-v}` : "0"}
            </span>
          )
        },
      },
      {
        accessorKey: "currentQty",
        header: "当前库存",
        cell: ({ row }) => (
          <span className="font-normal tabular-nums">{row.original.currentQty}</span>
        ),
      },
    ],
    [],
  )

  /** 视图切换下拉：records 时在父级工具栏；temu-sync 时经 headerSlot 下放与筛选/按钮同排 */
  const viewSelect = canSyncTemu ? (
    <Select
      items={[
        { value: "records", label: "出入明细" },
        { value: "temu-sync", label: "TEMU发货单同步" },
      ]}
      value={view}
      onValueChange={(v) => setView(v === "temu-sync" ? "temu-sync" : "records")}
    >
      <SelectTrigger className="h-8 w-40 text-xs" aria-label="出入视图切换">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="records">出入明细</SelectItem>
        <SelectItem value="temu-sync">TEMU发货单同步</SelectItem>
      </SelectContent>
    </Select>
  ) : null

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      {/* 标题行仅出入明细视图：TEMU发货单同步视图无标题，工具栏（含视图切换下拉）
          由子面板渲染 */}
      {(!canSyncTemu || view === "records") && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-base font-normal">
            库存出入
            {loading ? <DashRing className="size-3.5 text-muted-foreground" /> : null}
            <span className="text-sm font-normal text-muted-foreground">
              （{summary.products} 个货号 · 入 {summary.inQty} · 出 {summary.outQty}）
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {viewSelect}
            <HistoryDateRangePicker required value={range} onChange={setRange} size="sm" className="h-8" />
            <Button size="sm" className="h-8" onClick={() => setMovementTarget({})}>
              <ArrowLeftRight className="size-3.5" /> 库存变动
            </Button>
          </div>
        </div>
      )}
      {canSyncTemu && view === "temu-sync" ? (
        <MovementTemuSyncPanel headerSlot={viewSelect} />
      ) : (
        <DataTable
          columns={columns}
          data={rows}
          containerClassName="min-h-0 flex-1"
          initialSorting={[{ id: "productCode", desc: false }]}
          columnDividers
          infinite
          preserveScrollRef={preserveScrollRef}
          scrollJump
          loading={loading || !loadedOnce}
          onRowClick={(r) => setDetailId(r.productId)}
          empty={
            <div className="space-y-2 py-6 text-center text-muted-foreground">
              <p>所选日期范围无库存变动</p>
            </div>
          }
        />
      )}

      <MovementDialog
        target={movementTarget}
        onOpenChange={(open) => {
          if (!open) setMovementTarget(null)
        }}
        onDone={() => load(range, { preserveScroll: true })}
      />
      <ProductDetailSheet
        productId={detailId}
        onOpenChange={(open) => {
          if (!open) setDetailId(null)
        }}
      />
    </div>
  )
}
