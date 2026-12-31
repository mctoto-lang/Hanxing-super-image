"use client"

import { overseasPackageWarning } from "@/lib/temu-api/ship-packages"

import * as React from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { PageTabs, type PageTabItem } from "@/components/shared/page-tabs"
import type { TemuAppBrief } from "@/server/actions/temu"
import { toast } from "sonner"
import { Printer, PrinterCheck, RefreshCw, TriangleAlert, Zap } from "lucide-react"
import { DashRing } from "@/components/ui/dash-ring"
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { TEMU_TABLE_HEADER_CLASS } from "@/components/temu/table-header-style"
import { TablePagination } from "@/components/ui/table-pagination"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { ZoomableImage } from "@/components/ui/zoomable-image"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { TemuSearchBar, type SearchBarField } from "@/components/temu/search-bar"
import { pickPrintLockedRows, shipListLoadOpts } from "@/components/temu/ship-panel-refresh"
import {
  cancelShipOrderAction,
  editShipPackagesAction,
  getChangeLogisticsBatchAction,
  getShipExpressNoteAction,
  getShipOrdersNeedingBarcodeAction,
  getShipPackagesAction,
  getShipExpressOptionsAction,
  getShipWarehouseOptionsAction,
  getTemuShipOrdersAction,
  markShipPrintedAction,
  type TemuExpressNoteItem,
  type TemuShipOrderRow,
} from "@/server/actions/temu-ship"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import { EmptyHint } from "@/components/temu/products-table"
import { TruncTip } from "@/components/temu/trunc-tip"
import { TableSkeletonRows } from "@/components/temu/table-skeleton"
import {
  EXPRESS_REJECT_STATUS,
  EXPRESS_WEIGHT_FEEDBACK_STATUS,
  SHIP_DELIVERY_METHOD,
  SHIP_ORDER_STATUS,
} from "@/lib/temu-api/workbench-labels"
import { formatDateTime as fmtTs } from "@/lib/datetime"
import { ShipStaging, PackageSplitTable, type ShipPackageDraft } from "./ship-staging"
import { shipStoreLabel, ShipStorePicker, ShipSubjectSelect, type ShipStoreOption } from "./ship-store-picker"
import {
  PackingDialog,
  openShipBarcodePrint,
  openShipBoxMarkPage,
  requestShipBoxMark,
} from "./ship-packing"
import { ShipBatchNotice } from "./ship-batch-notice"
import {
  packingDestinationError, packingRowsForStore, reservationFocus, reservationTarget,
  selectedShipStores, shipmentRoutes, uniqueTargets,
  type CreatedOrderResult, type ShipFocus, type ShipTarget,
} from "@/lib/temu/auto-shipment"
import { AutoShipDialog } from "./ship-auto-ship-dialog"
import { ChangeLogisticsDialog } from "./ship-change-logistics-dialog"
import { TemuDateRangeFilter } from "./date-range-filter"
import { Combobox } from "@/components/ui/combobox"
import type { DateRange } from "react-day-picker"
import { bjToday, toBjDay } from "@/lib/temu-bj-day"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"

/**
 * 发货工作台（两视图）：「发货单列表」（本地落库列表，官方块状列：发货单号时间轴/
 * 商品信息/发货信息/包裹号/状态/链接式操作；待装箱+待仓库收货支持勾选批量）与
 * 「发货台」（备货单勾选 → 独立创建发货单视图）。装箱发货弹窗在待装箱态承接。
 */

const STATUS_OPTIONS = [
  { value: "pending", label: "待装箱发货" },
  { value: "shipping", label: "待仓库收货" },
  { value: "done", label: "已收货/已入库" },
  { value: "closed", label: "已退货/已取消" },
  { value: "partial", label: "部分收货" },
  { value: "all", label: "全部状态" },
]

const VIEW_OPTIONS = [
  { value: "staging", label: "发货台" },
  { value: "orders", label: "发货单列表" },
]

/** 发货单列表共享搜索条字段（本地库精确过滤，temu-ship 查询条件已支持四入参；
 *  物流单号对应一个批次下多张发货单，命中返回多行属正常语义；单号只在装箱发货
 *  status≥1 后产生，提交该字段搜索时状态筛选自动放宽为全部——见 onSearch） */
const SHIP_SEARCH_FIELDS: SearchBarField[] = [
  { value: "sn", label: "发货单号", placeholder: "输入完整单号…" },
  { value: "subSn", label: "备货单号", placeholder: "输入完整单号…" },
  { value: "ext", label: "货号", placeholder: "输入货号…" },
  { value: "expressSn", label: "物流单号", placeholder: "输入完整物流单号…" },
]

/** 绝对截止时间 → 「X小时Y分后自动取消」；过期返回「已到期」 */
const fmtCancelLeft = (iso: string | null): string | null => {
  if (!iso) return null
  const ms = new Date(iso).getTime() - Date.now()
  if (Number.isNaN(ms)) return null
  if (ms <= 0) return "已到期"
  const h = Math.floor(ms / 3_600_000)
  if (h >= 24) return `${Math.floor(h / 24)}天${h % 24}小时后自动取消`
  if (h >= 1) return `${h}小时${Math.floor((ms % 3_600_000) / 60_000)}分后自动取消`
  return `${Math.max(1, Math.floor(ms / 60_000))}分钟后自动取消`
}

function StatusBadge({ status }: { status: number }) {
  const label = SHIP_ORDER_STATUS[status] ?? `状态 ${status}`
  const dot =
    status === 0
      ? "bg-amber-500"
      : status === 1
        ? "bg-sky-500"
        : status === 2 || status === 3 || status === 6
          ? "bg-emerald-500"
          : "bg-red-500"
  return (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <span className={`size-1.5 rounded-full ${dot}`} />
      {label}
    </span>
  )
}

/** 商品信息块（官方图3/图4）：图 + 备货单号（链接色）+ 货号 + SKC + 标记（柔和底徽章） */
function ProductInfoCell({ row, needBarcode }: { row: TemuShipOrderRow; needBarcode?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      {row.productImageUrl ? (
        <ZoomableImage src={row.productImageUrl} className="size-10 shrink-0 rounded object-cover" />
      ) : (
        <div className="size-10 shrink-0 rounded bg-muted" />
      )}
      <div className="min-w-0">
        <p className="font-mono text-xs text-primary">{row.subPurchaseOrderSn ?? <EmptyHint />}</p>
        {row.skcExtCode ? (
          <TruncTip text={row.skcExtCode} className="mt-0.5 max-w-56 text-[11px]">
            <span>货号 {row.skcExtCode}</span>
          </TruncTip>
        ) : (
          <p className="mt-0.5 text-[11px]">货号 <EmptyHint /></p>
        )}
        <p className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
          <span>SKC {row.productSkcId ?? <EmptyHint />}</span>
          {row.urgencyType === 1 && <Badge className="rounded-[4px] bg-red-500/15 px-1 text-[10px] text-red-700 dark:text-red-400">急采</Badge>}
          {row.purchaseStockType === 1 && <Badge className="rounded-[4px] bg-muted px-1 text-[10px] text-muted-foreground">JIT</Badge>}
          {row.isCustomProduct && <Badge className="rounded-[4px] bg-violet-500/15 px-1 text-[10px] text-violet-700 dark:text-violet-400">定制</Badge>}
          {row.fragileTag && <Badge className="rounded-[4px] bg-orange-500/15 px-1 text-[10px] text-orange-700 dark:text-orange-400">易破损</Badge>}
          {needBarcode && <Badge className="rounded-[4px] bg-amber-500/15 px-1 text-[10px] text-amber-700 dark:text-amber-400">需要打印条码</Badge>}
        </p>
      </div>
    </div>
  )
}

/** 发货信息块：发货数量 / 发货仓库（卖家地址）/ 收货仓库 */
function DeliverInfoCell({ row }: { row: TemuShipOrderRow }) {
  return (
    <div className="space-y-0.5 text-[11px] leading-4">
      <p>
        <span className="text-muted-foreground">发货数量：</span>
        <span className="tabular-nums">{row.deliverSkcNum ?? <EmptyHint />}</span> 件
      </p>
      <p>
        <span className="text-muted-foreground">发货仓库：</span>
        {row.deliveryAddressLabel ?? <EmptyHint />}
      </p>
      <p className="flex items-center gap-0.5">
        <span className="text-muted-foreground">收货仓库：</span>
        {row.subWarehouseName ? (
          <TruncTip text={row.subWarehouseName} className="max-w-36" />
        ) : (
          <EmptyHint />
        )}
      </p>
    </div>
  )
}

/** 包裹号块：官方口径——打印商品打包标签前不显示包裹号，打印后显示「N 个包裹」+包裹号 */
function PackageCell({ row }: { row: TemuShipOrderRow }) {
  if (row.isPrintBoxMark !== true || row.packageSns.length === 0) {
    return <span className="text-[11px] text-muted-foreground">
      {row.isPrintBoxMark || row.status === 1 ? "包裹号待同步" : "生成打包标签后显示"}
    </span>
  }
  return (
    <div className="space-y-0.5">
      <p className="text-[11px] text-muted-foreground">
        {row.deliverPackageNum && row.deliverPackageNum > 0 ? row.deliverPackageNum : row.packageSns.length} 个包裹
      </p>
      {row.packageSns.map((sn) => (
        <p key={sn} className="font-mono text-[11px]">
          {sn}
        </p>
      ))}
    </div>
  )
}

/** 发货单号 + 时间轴（按状态渲染可用节点；无数据不造假） */
function SnTimelineCell({ row }: { row: TemuShipOrderRow }) {
  const cancelLeft = row.status === 0 ? fmtCancelLeft(row.cancelDeadline) : null
  return (
    <div className="space-y-0.5">
      <p className="font-mono text-xs font-medium">{row.deliveryOrderSn}</p>
      {cancelLeft && (
        <p className="text-[11px] font-medium text-red-600 dark:text-red-400">{cancelLeft}</p>
      )}
      {row.status !== 0 && row.deliverTime && (
        <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <span className="size-1 rounded-full bg-emerald-500" /> 已发货 {fmtTs(row.deliverTime)}
        </p>
      )}
      {row.status === 1 && row.expectLatestPickTime && (
        <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <span className="size-1 rounded-full bg-amber-500" /> 需 {fmtTs(row.expectLatestPickTime)} 前揽收
        </p>
      )}
      {row.receiveTime && (
        <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <span className="size-1 rounded-full bg-emerald-500" /> 已收货 {fmtTs(row.receiveTime)}
        </p>
      )}
    </div>
  )
}

/** 物流信息块（官方图4）：发货方式 / 揽收方式 / 物流单号 / 预约取货时间 */
function LogisticsInfoCell({ row }: { row: TemuShipOrderRow }) {
  // 揽收方式：方式 1 商家自送，其余（平台推荐/第三方）均为快递上门取件
  const pickup = row.deliveryMethod === 1 ? "自送" : row.driverName ? `上门取件（${row.driverName}）` : "上门取件"
  return (
    <div className="space-y-0.5 text-[11px] leading-4">
      <p>
        <span className="text-muted-foreground">发货方式：</span>
        {row.deliveryMethod != null ? SHIP_DELIVERY_METHOD[row.deliveryMethod] ?? "—" : <EmptyHint />}
      </p>
      <p>
        <span className="text-muted-foreground">揽收方式：</span>
        {pickup}
      </p>
      <p>
        <span className="text-muted-foreground">物流单号：</span>
        {row.expressCompany ? (
          <>
            {row.expressCompany}
            {row.expressDeliverySn && <span className="ml-1 font-mono">{row.expressDeliverySn}</span>}
          </>
        ) : (
          <EmptyHint />
        )}
      </p>
      {row.expectPickUpGoodsTime && (
        <p>
          <span className="text-muted-foreground">预约取货时间：</span>
          {fmtTs(row.expectPickUpGoodsTime)}
        </p>
      )}
    </div>
  )
}

/** 官方链接式操作按钮 */
function LinkButton({
  children,
  onClick,
  disabled,
}: {
  children: React.ReactNode
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-6 px-1 text-xs text-primary hover:underline"
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </Button>
  )
}

/** 「已打印」绿勾（操作列打印项后方）：本站记录的「成功打开过官方打印页」标记
 *  （迁移 0107，企业内共享；悬停显示打印时间）。Trigger 渲染为 span——宿主
 *  LinkButton 是 button，嵌 button 会破 HTML 结构。 */
function PrintedMark({ at }: { at: string }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger render={<span className="ml-0.5 inline-flex cursor-default align-middle" />}>
          <PrinterCheck className="size-3.5 text-emerald-500" aria-label="已打印" />
        </TooltipTrigger>
        <TooltipContent>已于 {fmtTs(at)} 打印</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

export function TemuShipPanel({ tabs, shops, apps, children }: {
  tabs: PageTabItem[]
  shops: ShipStoreOption[]
  apps: TemuAppBrief[]
  children?: React.ReactNode
}) {
  const params = useSearchParams()
  const router = useRouter()
  const lastQueryRef = React.useRef<string | null>(null)
  const view = params.get("shipView") === "orders" ? "orders" : "staging"
  const statusPreset = STATUS_OPTIONS.find(o => o.value === params.get("shipStatus"))?.value ?? "pending"
  const app = apps.find(option => option.id === params.get("app"))?.id
  const multi = !app && view === "orders" && (statusPreset === "pending" || statusPreset === "shipping")
  const inApp = React.useMemo(() => app ? shops.filter(s => s.appId === app) : shops, [shops, app])
  const single = inApp.find(s => s.id === params.get("store"))?.id ?? inApp[0]?.id
  const savedStores = params.get("shipStores")
  const [batch, setBatch] = React.useState<ShipFocus | null>(null)
  const focus = view === "orders" && batch?.status === statusPreset ? batch : null
  const ids = React.useMemo(() => selectedShipStores(inApp.map(s => s.id), single, multi,
    savedStores, statusPreset === "pending" || !!focus), [multi, savedStores, inApp, single, statusPreset, focus])
  const operator = params.get("shipOperator")
  const store = multi && operator && ids.includes(operator) ? operator : single && ids.includes(single) ? single : ids[0]
  function updateFilters(changes: Record<string, string | null>, navigate = false) {
    // 已发货切店补打时保留回执。待装箱切换操作店需退出原批次，避免沿用旧店的勾选和地址。
    const switchingOperator = statusPreset === "pending" && changes.shipOperator !== store
    if (switchingOperator || Object.keys(changes).some(key => key !== "shipOperator")) setBatch(null)
    const url = new URL(window.location.href)
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) url.searchParams.delete(key)
      else url.searchParams.set(key, value)
    }
    if (navigate) router.push(url.pathname + url.search, { scroll: false })
    else window.history.replaceState(null, "", url.pathname + url.search)
  }
  function selectSubject(subject: string | null) {
    const available = subject ? shops.filter(s => s.appId === subject) : shops
    const nextStore = available.find(s => s.id === store)?.id ?? available[0]?.id ?? null
    updateFilters({ app: subject, store: nextStore, shipStores: null, shipOperator: null }, true)
  }
  function applyStores(next: string[]) {
    if (!next.length) lastQueryRef.current = null
    updateFilters({
      shipStores: next.join(","),
      shipOperator: store && next.includes(store) ? store : null,
    })
  }
  const viewSwitch = <Select items={VIEW_OPTIONS} value={view} onValueChange={v => {
    if (v === "orders" || v === "staging") updateFilters({ shipView: v, store: store ?? single ?? null })
  }}>
    <SelectTrigger className="h-8 w-32 text-xs" aria-label="切换视图"><SelectValue /></SelectTrigger>
    <SelectContent>{VIEW_OPTIONS.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
  </Select>
  return (
    <>
      <PageTabs tabs={tabs} value="ship" className="@container flex-nowrap gap-2">
        {/* 给折叠后的「发货」页签留出空间，选择器按剩余宽度收窄。 */}
        <div className="flex w-[calc(100cqw_-_7rem)] min-w-0 max-w-[22.5rem] items-center justify-end gap-2">
          {apps.length > 0 && <ShipSubjectSelect apps={apps} app={app} onChange={selectSubject} />}
          <ShipStorePicker
            key={`${app ?? "all"}:${multi}`}
            shops={inApp}
            ids={ids}
            operator={store}
            multi={multi}
            defaultMulti={multi && statusPreset === "pending" && savedStores === null}
            onSelect={id => updateFilters({ store: id, shipStores: multi ? id : null, shipOperator: null }, true)}
            onApply={applyStores}
            onOperator={id => updateFilters({ shipOperator: id })}
          />
        </div>
      </PageTabs>
      {children}
      <div className="flex min-h-0 flex-1 flex-col">
        {store ? (
          <ShipWorkspace key={`${store}:${savedStores ?? store}`} store={store} ids={ids} shops={shops}
            view={view} viewSwitch={viewSwitch} statusPreset={statusPreset}
            setStatusPreset={v => updateFilters({ shipStatus: v, store })} lastQueryRef={lastQueryRef}
            focus={focus}
            onFocus={next => {
              if (next) {
                const operationStore = next.status === "shipping" && !next.targets.some(r => r.storeId === store)
                  ? next.targets[0]?.storeId ?? store : store
                updateFilters({ shipView: "orders", shipStatus: next.status, store, shipOperator: operationStore })
              }
              setBatch(next)
            }}
            onCreated={results => {
              updateFilters({ shipView: "orders", shipStatus: "pending", store, shipStores: null, shipOperator: store })
              const targets = uniqueTargets((results ?? []).filter(r => r.ok)
                .map(r => ({ storeId: store, deliveryOrderSn: r.sn, confirmed: true })))
              if (targets.length) setBatch({ status: "pending", targets, creationIssues: results?.filter(r => !r.ok) })
            }} />
        ) : (
          <Card><CardHeader>{viewSwitch}<p className="text-sm text-muted-foreground">请选择要查看的店铺。</p></CardHeader></Card>
        )}
      </div>
    </>
  )
}

type ShipWorkspaceProps = {
  store: string; ids: string[]; shops: ShipStoreOption[]; view: "orders" | "staging"; viewSwitch: React.ReactNode
  statusPreset: string; setStatusPreset: (v: string) => void; lastQueryRef: React.RefObject<string | null>
  onCreated: (results?: CreatedOrderResult[]) => void
  focus: ShipFocus | null
  onFocus: (next: ShipFocus | null) => void
}

type ShipSearch = { field: string; keyword: string }

function ShipWorkspace(props: ShipWorkspaceProps) {
  // 同一操作店内按物流单号查全部状态时保留搜索；实际查询店铺变化时重置订单勾选和操作弹窗。
  const [appliedSearch, setAppliedSearch] = React.useState<ShipSearch>({ field: SHIP_SEARCH_FIELDS[0]!.value, keyword: "" })
  return <ShipWorkspaceContent key={props.ids.join(",")} {...props} appliedSearch={appliedSearch} setAppliedSearch={setAppliedSearch} />
}

function ShipWorkspaceContent({ store, ids, shops, view, viewSwitch, statusPreset, setStatusPreset, lastQueryRef, onCreated,
  focus, onFocus, appliedSearch, setAppliedSearch }: ShipWorkspaceProps & { appliedSearch: ShipSearch; setAppliedSearch: (search: ShipSearch) => void }) {
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState(20)
  /** 共享搜索条（按钮/回车触发提交；空关键词=清除筛选）——draft 两态防逐键重查 */
  const [searchField, setSearchField] = React.useState(appliedSearch.field)
  const [searchKeyword, setSearchKeyword] = React.useState(appliedSearch.keyword)
  /** 发货仓库筛选（null=全部；addrId=卖家发货地址 id）与选项（随店拉取） */
  const [warehouseId, setWarehouseId] = React.useState<number | null>(null)
  const [warehouseStore, setWarehouseStore] = React.useState<string | undefined>()
  /** 预约取货时间筛选（仅待仓库收货视图；默认今日，清空=全部；北京日界半开区间） */
  const [pickupRange, setPickupRange] = React.useState<DateRange | undefined>(() => ({
    from: bjToday(),
    to: bjToday(),
  }))
  const [warehouseOptions, setWarehouseOptions] = React.useState<Array<{ store: string; id: number; label: string }>>([])
  /** 物流商筛选（null=全部；expressCompanyId 精确）与按当前筛选上下文计数的选项 */
  const [expressCompanyId, setExpressCompanyId] = React.useState<number | null>(null)
  const [unprinted, setUnprinted] = React.useState(false)
  const onlyUnprinted = unprinted && statusPreset === "shipping" && !focus
  const [printRevision, refreshPrints] = React.useReducer((n: number) => n + 1, 0)
  const [expressOptions, setExpressOptions] = React.useState<Array<{ id: number; name: string; count: number }>>([])
  const [rows, setRows] = React.useState<TemuShipOrderRow[]>([])
  const [total, setTotal] = React.useState(0)
  const [error, setError] = React.useState<string | null>(null)
  const [loading, startLoading] = React.useTransition()
  /** 按产品档案设置需要打印商品条码的发货单号。 */
  const [barcodeSns, setBarcodeSns] = React.useState<Set<string>>(new Set())

  // 待装箱/待仓库收货勾选批量操作
  const [selSns, setSelSns] = React.useState<Set<string>>(new Set())
  const [packingRows, setPackingRows] = React.useState<TemuShipOrderRow[] | null>(null)
  const [reserveRows, setReserveRows] = React.useState<ShipTarget[] | null>(null)
  const pageTargets = React.useRef(new Map<string, ShipTarget>())
  const initializedBatch = React.useRef<ShipFocus | null>(null)
  const batchOrders = React.useMemo(() => focus?.targets.map(({ storeId, deliveryOrderSn }) =>
    ({ storeId, deliveryOrderSn })), [focus])

  // 行内操作
  const [cancelingSn, setCancelingSn] = React.useState<string | null>(null)
  const [cancelPending, setCancelPending] = React.useState(false)
  const [pkgEdit, setPkgEdit] = React.useState<{ sn: string; inventoryRegion: number | null; skuIds: number[]; deliverNums: Record<number, number>; packages: ShipPackageDraft[] } | null>(null)
  const [pkgPending, startPkgPending] = React.useTransition()
  /** 更换物流弹窗（自动预约式，仅平台推荐物流）：批次全部行 */
  const [changeLogisticsRows, setChangeLogisticsRows] = React.useState<TemuShipOrderRow[] | null>(null)
  /** 打印商品打包标签两步确认（图2：继续打印/先发货后打印；图3：件数锁定二次确认）；
   *  then=「批量装箱发货」入口遇未打印单直弹图3（跳过图2），确认锁定并刷新后自动
   *  继续打开原弹窗（kind 标记目标；续接用刷新后的最新行，不用勾选快照）。
   *  自动预约在通过库存预检后自动生成标签，不弹此确认框 */
  const [boxMarkConfirm, setBoxMarkConfirm] = React.useState<{
    sns: string[]
    then?: { kind: "packing" }
  } | null>(null)
  const [shipAfterPrint, setShipAfterPrint] = React.useState(false)

  /** 请求序号守卫：预约日期/仓库/状态筛选切换时 load 先以旧 expressCompanyId 发请求 A，
   *  物流商选项 effect 重置选择后再发请求 B——乱序时 A 晚归不能覆盖 B 的结果，
   *  仅最新序号的请求允许写回列表状态 */
  const loadSeqRef = React.useRef(0)

  /** 查询发货单列表并 resolve 刷新后的行（打印锁定直弹路径据此取最新行开弹窗；
   *  startTransition 不回传结果，外层 Promise 兜底 resolve——异常也 resolve 空行，
   *  与「错误置空列表」口径一致，保证 await load(...) 不悬挂） */
  const load = React.useCallback((opts?: { fresh?: boolean }): Promise<TemuShipOrderRow[]> => {
    if (!store) return Promise.resolve([])
    const kw = batchOrders ? "" : appliedSearch.keyword.trim()
    const seq = ++loadSeqRef.current
    return new Promise((resolve) => {
      startLoading(async () => {
        let out: TemuShipOrderRow[] = []
        try {
          const r = await getTemuShipOrdersAction({
            store,
            stores: ids,
            batch: batchOrders,
            warehouseStore: batchOrders ? undefined : warehouseStore,
            page,
            pageSize,
            statusPreset,
            onlyUnprinted,
            skcExtCode: appliedSearch.field === "ext" && kw ? kw : undefined,
            subPurchaseOrderSn: appliedSearch.field === "subSn" && kw ? kw : undefined,
            deliveryOrderSn: appliedSearch.field === "sn" && kw ? kw : undefined,
            expressDeliverySn: appliedSearch.field === "expressSn" && kw ? kw : undefined,
            warehouseId: batchOrders ? undefined : warehouseId ?? undefined,
            expressCompanyId: batchOrders ? undefined : expressCompanyId ?? undefined,
            // 预约取货时间范围仅待仓库收货视图生效（to 空选按单日处理）
            pickupFrom:
              !batchOrders && statusPreset === "shipping" && pickupRange?.from
                ? toBjDay(pickupRange.from)
                : undefined,
            pickupTo:
              !batchOrders && statusPreset === "shipping" && pickupRange?.from
                ? toBjDay(pickupRange.to ?? pickupRange.from)
                : undefined,
            fresh: opts?.fresh || (focus && initializedBatch.current !== focus) ? true : undefined,
          })
          if (seq === loadSeqRef.current) {
            if (r.ok) {
              out = r.rows
              for (const row of r.rows) {
                pageTargets.current.set(row.deliveryOrderSn, reservationTarget(row))
              }
              if (focus && initializedBatch.current !== focus) {
                initializedBatch.current = focus
                if (focus.status === "pending" && !focus.results) {
                  const matching = new Set(r.matchingSns)
                  setSelSns(matching)
                  if (matching.size < focus.targets.length) {
                    toast.warning(`${focus.targets.length - matching.size} 单未核实为待装箱，未自动勾选，请刷新核对`)
                  }
                }
              }
              setRows(r.rows)
              setTotal(r.total)
              if (onlyUnprinted && page > 1 && !r.rows.length) {
                setPage(Math.max(1, Math.ceil(r.total / pageSize)))
              }
              setError(null)
              if (r.freshStats && r.freshStats.missing > 0) {
                toast.info(`实时核对：${r.freshStats.missing} 单官方侧已移除，本地已置为「已取消」`)
              }
              if (r.freshWarning) toast.warning(r.freshWarning, { duration: 8000 })
            } else {
              setRows([])
              setTotal(0)
              setError(r.error)
            }
          }
        } finally {
          resolve(out)
        }
      })
    })
  }, [store, ids, page, pageSize, statusPreset, onlyUnprinted, appliedSearch, warehouseId, warehouseStore, expressCompanyId, pickupRange, batchOrders, focus])

  // 进入「发货单列表」即拉实时单（action 内：裸查最新一页落库 + 当前页单号核对；
  // 待装箱等新单无须等 15 分钟同步）；此后视图内翻页/状态筛选/仓库筛选/搜索提交与切店
  // 靠 load 身份变化触发本地重查（不打官方）。装箱/自动预约/换物流/改包裹/打印成功后的
  // 回调直调 load({ fresh: true })——等价于点「刷新」，官方侧变更即时回列表
  const lastPrint = React.useRef(0)
  React.useEffect(() => {
    const key = ids.join(",")
    const opts = shipListLoadOpts(lastQueryRef.current === key ? "orders" : null, view)
    lastQueryRef.current = view === "orders" ? key : null
    const justPrinted = lastPrint.current !== printRevision
    lastPrint.current = printRevision
    if (opts) void load(justPrinted && !onlyUnprinted ? { fresh: true } : opts)
  }, [load, view, ids, lastQueryRef, printRevision, onlyUnprinted])

  // 建单回执包含完整单号，不能以当前页替代本批。普通切换清空上一次勾选。
  React.useEffect(() => {
    pageTargets.current.clear()
    setUnprinted(false)
    setSelSns(new Set())
    setPage(1)
  }, [statusPreset, store, view, focus])

  // 待装箱和待仓库收货共用商品条码打印提示。
  React.useEffect(() => {
    const sns = Array.from(
      new Set(rows.filter((r) => r.status === 0 || r.status === 1).map((r) => r.deliveryOrderSn)),
    )
    if (sns.length === 0) {
      setBarcodeSns(new Set())
      return
    }
    let active = true
    const batch = focus ? rows.map(({ storeId, deliveryOrderSn }) => ({ storeId, deliveryOrderSn })) : undefined
    void getShipOrdersNeedingBarcodeAction({ sns, stores: ids, batch }).then(r => {
      if (active) setBarcodeSns(new Set(r.ok ? r.sns : []))
    }).catch(() => { if (active) setBarcodeSns(new Set()) })
    return () => { active = false }
  }, [rows, ids, focus])

  // 发货仓库筛选选项（随店拉取；切店重置选中仓库，避免跨店残留无效 addrId）
  React.useEffect(() => {
    setWarehouseId(null)
    if (view !== "orders" || focus) {
      setWarehouseOptions([])
      return
    }
    let cancelled = false
    void Promise.all(ids.map(async id => {
      const r = await getShipWarehouseOptionsAction({ store: id })
      return r.ok ? r.rows.map(o => ({ ...o, store: id,
        label: ids.length > 1 ? shipStoreLabel(shops.find(s => s.id === id)) + " · " + o.label : o.label })) : []
    })).then(groups => {
      if (!cancelled) setWarehouseOptions(groups.flat())
    })
    return () => {
      cancelled = true
    }
  }, [ids, shops, view, focus])

  // 物流商筛选选项（切店重置选择；计数按当前 状态/预约日期/仓库 筛选上下文联动刷新——
  // 「按结果显示数量」口径，用户改筛选后徽标数随之变化）
  React.useEffect(() => {
    setExpressCompanyId(null)
  }, [store, ids, view, statusPreset, pickupRange, warehouseId, warehouseStore, focus])

  React.useEffect(() => {
    if (view !== "orders" || focus) {
      setExpressOptions([])
      return
    }
    let cancelled = false
    void getShipExpressOptionsAction({
      store,
      stores: ids,
      warehouseStore,
      statusPreset,
      onlyUnprinted,
      pickupFrom:
        statusPreset === "shipping" && pickupRange?.from ? toBjDay(pickupRange.from) : undefined,
      pickupTo:
        statusPreset === "shipping" && pickupRange?.from
          ? toBjDay(pickupRange.to ?? pickupRange.from)
          : undefined,
      warehouseId: warehouseId ?? undefined,
    }).then((r) => {
      if (!cancelled && r.ok) setExpressOptions(r.rows)
    })
    return () => {
      cancelled = true
    }
  }, [store, ids, view, statusPreset, pickupRange, warehouseId, warehouseStore, focus, onlyUnprinted, printRevision])


  if (view === "staging") {
    return (
      <ShipStaging
        store={store}
        storeName={shops.find(s => s.id === store)?.name}
        viewSwitch={viewSwitch}
        onCreated={onCreated}
      />
    )
  }

  const storeLabel = (id: string) => shipStoreLabel(shops.find(s => s.id === id))
  const ownRows = packingRowsForStore(rows, store)
  const selectedRows = ownRows.filter(r => selSns.has(r.deliveryOrderSn))
  const sources = (row: TemuShipOrderRow) => ids.length > 1 && (
    <p className="mb-1 max-w-80 text-xs font-medium wrap-anywhere whitespace-normal">
      {row.sourceStoreIds.map(id => shops.find(s => s.id === id)?.name).join(" / ")}
      {row.operatorRow && (
        <span className="block text-muted-foreground">筛选仓库 {row.deliveryAddressLabel ?? row.deliveryAddressId}</span>
      )}
      {row.status === 0 && row.sourceStoreIds.length > 1 && <span className="block text-muted-foreground">
        {row.reservationStoreId ? "预约和装箱使用 " + storeLabel(row.reservationStoreId) : "当前操作店无此待装箱单，请切换操作店铺"}
      </span>}
      {row.status === 0 && row.sourceStoreIds.length === 1 && row.storeId !== store && (
        <span className="block text-muted-foreground">自动预约使用 {storeLabel(row.storeId)}</span>
      )}
    </p>
  )
  const isPendingView = statusPreset === "pending"
  const destinationError = isPendingView ? packingDestinationError(selectedRows) : ""
  const isShippingView = statusPreset === "shipping"
  /** 聚簇渲染视图=已发货后各状态（含待仓库收货/已收货/部分收货/退货取消/全部）：
   *  套用待仓库收货的字段标准（发货批次/物流信息/物流操作 + 批次聚簇）；
   *  待装箱未发货无批次无物流，保持平铺结构不参与聚簇 */
  const clusterView = !isPendingView
  /** 勾选列与批量条只在待装箱/待仓库收货出现（官方两视图才有批量操作） */
  const selectable = isPendingView || isShippingView
  const selectableRows = isPendingView ? rows : ownRows
  const manualBlocked = isPendingView && selectedRows.length !== selSns.size
  const allPageSelected = selectableRows.length > 0 && selectableRows.every((r) => selSns.has(r.deliveryOrderSn))
  const somePageSelected = selectableRows.some((r) => selSns.has(r.deliveryOrderSn))

  /** 聚簇视图（已发货后各状态）：按物流批次聚簇（保持首现顺序、组内原顺序；无批次号
   *  行各自成组——「全部状态」里的待装箱单也走此兜底）。同批次多行时「发货批次/
   *  物流信息/物流操作」三列合并居中（官方两级结构），行级列（发货单号/商品/发货
   *  信息/包裹号/状态/操作）逐行独立——同批次可能含不同货号条码。 */
  const shippingGroups: TemuShipOrderRow[][] = (() => {
    if (!clusterView) return []
    const groups: TemuShipOrderRow[][] = []
    const byKey = new Map<string, TemuShipOrderRow[]>()
    for (const r of rows) {
      const key = r.storeId + "/" + (r.expressBatchSn ?? `__single__:${r.deliveryOrderSn}`)
      let list = byKey.get(key)
      if (!list) {
        list = []
        byKey.set(key, list)
        groups.push(list)
      }
      list.push(r)
    }
    return groups
  })()

  const sameWarehouseGroups = !isPendingView ? [] :
    shipmentRoutes(selectableRows.map(row => row.operatorRow ?? row)).map(([key, group]) => {
      const r = group[0]!
      return {
        key,
        from: (ids.length > 1 ? storeLabel(r.storeId) + " · " : "") + (r.deliveryAddressLabel ?? (r.deliveryAddressId != null ? `地址${r.deliveryAddressId}` : "未设发货仓")),
        to: r.subWarehouseName ?? `收货仓${r.subWarehouseId ?? "?"}`,
        sns: group.map(row => row.deliveryOrderSn),
      }
    })

  /** 同仓分组 chip：全组勾选/取消（再点取消组内勾选） */
  const toggleSameWarehouseGroup = (sns: string[]) => {
    setSelSns((s) => {
      const allIn = sns.every((sn) => s.has(sn))
      const n = new Set(s)
      if (allIn) sns.forEach((sn) => n.delete(sn))
      else sns.forEach((sn) => n.add(sn))
      return n
    })
  }

  const doCancel = async (sn: string) => {
    setCancelPending(true)
    try {
      const r = await cancelShipOrderAction({ store, deliveryOrderSn: sn })
      if (r.ok && r.warning) toast.warning(r.warning, { duration: 8000 })
      else if (r.ok) {
        toast.success(`已取消 ${sn}`)
        // 已取消的单移出勾选，避免「已选 N 单」虚高
        setSelSns((s) => {
          if (!s.has(sn)) return s
          const n = new Set(s)
          n.delete(sn)
          return n
        })
      } else
        toast.error(`${r.error}（本地状态可能滞后于官方，已实时核对并刷新列表）`, { duration: 8000 })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "操作失败", { duration: 6000 })
    } finally {
      setCancelPending(false)
      setCancelingSn(null)
      void load({ fresh: true })
    }
  }

  const openPkgEdit = async (row: TemuShipOrderRow) => {
    const r = await getShipPackagesAction({ store, deliveryOrderSn: row.deliveryOrderSn }).catch(() => null)
    if (!r || !r.ok) {
      toast.error(r && !r.ok ? r.error : "包裹查询失败", { duration: 6000 })
      return
    }
    const deliverNums: Record<number, number> = {}
    const packages: ShipPackageDraft[] = r.rows.map((p) => {
      const draft: ShipPackageDraft = {}
      for (const d of p.packageDetails) {
        if (d.productSkuId != null) {
          draft[d.productSkuId] = d.skuNum ?? 0
          deliverNums[d.productSkuId] = (deliverNums[d.productSkuId] ?? 0) + (d.skuNum ?? 0)
        }
      }
      return draft
    })
    setPkgEdit({ sn: row.deliveryOrderSn, inventoryRegion: row.inventoryRegion, skuIds: Object.keys(deliverNums).map(Number), deliverNums, packages: packages.length > 0 ? packages : [{}] })
  }

  const pkgSumValid =
    pkgEdit != null &&
    pkgEdit.skuIds.every(
      (id) => pkgEdit.packages.reduce((acc, p) => acc + (p[id] ?? 0), 0) === pkgEdit.deliverNums[id],
    )
  const packageWarning = pkgEdit?.inventoryRegion === 2 && overseasPackageWarning(pkgEdit.packages)

  const submitPkgEdit = () => {
    if (!pkgEdit) return
    startPkgPending(async () => {
      const r = await editShipPackagesAction({
        store,
        deliveryOrderSn: pkgEdit.sn,
        deliverOrderDetailInfos: pkgEdit.skuIds.map((id) => ({ productSkuId: id, deliverSkuNum: pkgEdit.deliverNums[id] })),
        packageInfos: pkgEdit.packages.map((p) => ({
          packageDetailSaveInfos: Object.entries(p)
            .filter(([, n]) => n > 0)
            .map(([id, n]) => ({ productSkuId: Number(id), skuNum: n })),
        })),
      })
      if (r.ok) {
        if (r.warning) toast.warning(r.warning, { duration: 8000 })
        else toast.success("包裹已调整")
        setPkgEdit(null)
        void load({ fresh: true })
      } else {
        toast.error(r.error, { duration: 8000 })
      }
    })
  }

  /** 更换物流（自动预约式弹窗）：按批次号服务端拉该批次全部行——前端只按当前页
   *  命中行组批会低估跨页批次的比价/重量/箱数；拉取失败回落当前页行并 toast 提示 */
  const openChange = (row: TemuShipOrderRow) => {
    if (!row.expressBatchSn) {
      setChangeLogisticsRows([row])
      return
    }
    const expressBatchSn = row.expressBatchSn
    /** 失败回落：当前页命中行（跨页批次成员不在页内时至少带上入口行） */
    const fallbackRows = () => {
      const batchRows = ownRows.filter((r) => r.expressBatchSn === expressBatchSn)
      return batchRows.length > 0 ? batchRows : [row]
    }
    startLoading(async () => {
      const r = await getChangeLogisticsBatchAction({ store, expressBatchSn }).catch(() => null)
      if (r && r.ok) {
        setChangeLogisticsRows(r.rows)
      } else {
        setChangeLogisticsRows(fallbackRows())
        toast.warning(`批次全量行拉取失败，已按当前页行继续${r ? `（${r.error}）` : ""}`, {
          duration: 8000,
        })
      }
    })
  }

  const toggleSelRow = (sn: string) =>
    setSelSns((s) => {
      const n = new Set(s)
      if (n.has(sn)) n.delete(sn)
      else n.add(sn)
      return n
    })

  const batchPrintBoxMark = () => {
    const sns = [...selSns]
    if (sns.length === 0) return
    // 两步确认（图2/图3）：两条路径统一「仅请求标记已打印」不打开官方打印页
    setBoxMarkConfirm({ sns })
  }

  /** 确认后执行打印请求（请求 dataKey 即官方标记已打印+锁定件数；viaShipAfter=先发货后打印路径文案；
   *  after=直弹路径锁定并刷新成功后自动继续（拿刷新后的最新行打开原弹窗），此时不再提示「请再勾选装箱」） */
  const runBoxMarkPrint = (sns: string[], viaShipAfter: boolean, after?: (freshRows: TemuShipOrderRow[]) => void) => {
    const listSequence = loadSeqRef.current
    startLoading(async () => {
      // schema deliveryOrderSns 单次上限 50：按 ≤50 一组循环分批请求；
      // 单批失败已在 requestShipBoxMark 内 toast 该批错误并继续其余批
      let anyOk = false
      for (let i = 0; i < sns.length; i += 50) {
        const ok = await requestShipBoxMark(store, sns.slice(i, i + 50))
        if (ok) anyOk = true
      }
      // 官方标记已打印后实时核对刷新（isPrintBoxMark 回填，解锁装箱发货与包裹号显示）；
      // load 会等查询完成再 resolve 刷新后的行（快照行 packageSns 为空，不能直接拿来开弹窗）
      if (anyOk) {
        // 等待标签时可能已经翻页或改了筛选，不能再用旧查询覆盖列表并续接装箱。
        if (listSequence !== loadSeqRef.current) {
          toast.info("列表已切换，请刷新核对打包标签后继续")
          return
        }
        const freshRows = await load({ fresh: true })
        if (after) {
          after(freshRows)
        } else if (viaShipAfter) {
          toast.info(
            "件数已锁定（视为已打印）；请在列表勾选后「批量装箱发货」；发货后可在【待仓库收货】列表打印运单标签",
            { duration: 10_000 },
          )
        }
      }
    })
  }

  /** 只记录已打开打印页的单据。先落库再按最新筛选重查，避免旧结果覆盖打印记录。 */
  const markPrinted = async (kind: "boxMark" | "barcode", sns: string[]) => {
    if (sns.length === 0) return
    for (let i = 0; i < sns.length; i += 100) {
      const saved = await markShipPrintedAction({ store, sns: sns.slice(i, i + 100), kind }).catch(() => null)
      if (!saved?.ok) toast.warning("打印页已打开，但打印标记未能保存，请核对后再打印")
    }
    if (onlyUnprinted) setSelSns(new Set())
    refreshPrints()
  }

  /** 打开官方打包标签打印页（行级/组级/批量共用；成功打开才标绿勾，返回是否成功打开）；
   *  打印成功后实时刷新（等价于点「刷新」，拿回官方 isPrintBoxMark 等最新状态）；
   *  refresh=false 供批量分批路径抑制每批各自的标绿勾+刷新，由调用方在全部批次完成后统一补一次 */
  const printBoxMarkPage = async (sns: string[], refresh = true): Promise<boolean> => {
    if (await openShipBoxMarkPage(store, sns)) {
      if (refresh) {
        await markPrinted("boxMark", sns)
      }
      return true
    }
    return false
  }

  /** 待仓库收货批量补打打包标签：件数已锁定（首打完成），无需确认弹窗，直接开官方打印页（多单一页）；
   *  schema deliveryOrderSns 单次上限 50：分批各开一页（同步循环开窗避免拦截，单批失败已在
   *  openShipBoxMarkPage 内 toast 该批错误并继续其余批）；全部批次结束后任一批成功则统一
   *  标绿勾+实时刷新一次（避免每批各自拉取同一份数据、连弹多条「实时拉取失败」） */
  const batchPrintBoxMarkPage = () => {
    const all = [...selSns]
    const batches: Array<{ sns: string[]; ok: Promise<boolean> }> = []
    for (let i = 0; i < all.length; i += 50) {
      const sns = all.slice(i, i + 50)
      batches.push({ sns, ok: printBoxMarkPage(sns, false) })
    }
    void Promise.all(batches.map((b) => b.ok)).then((oks) => {
      const marked = batches.flatMap((b, i) => (oks[i] ? b.sns : []))
      if (marked.length > 0) void markPrinted("boxMark", marked)
    })
  }

  /** 打开官方商品条码打印页（skuIds 所属单号由调用方传入；成功打开才标绿勾） */
  const printBarcodePage = async (skuIds: number[], sns: string[]) => {
    if (await openShipBarcodePrint(store, skuIds, !!focus || ids.length > 1)) {
      await markPrinted("barcode", sns)
    }
  }

  const batchPrintBarcode = () => {
    const contrib = selectedRows.filter((r) => r.productSkuIds.some((v) => v > 0))
    const skuIds = [...new Set(contrib.flatMap((r) => r.productSkuIds).filter((v) => v > 0))]
    if (skuIds.length === 0) return
    // schema productSkuIds 单次上限 200：先去重再分批打印（顺序 await 开窗避免弹窗拦截；
    // 单批失败已在 openShipBarcodePrint 内 toast 该批错误并继续其余批）。
    // 绿勾按「该单全部 SKU 均已成功打开打印页」标记（同款 SKU 跨单去重共享）
    void (async () => {
      const done = new Set<number>()
      for (let i = 0; i < skuIds.length; i += 200) {
        const batch = skuIds.slice(i, i + 200)
        if (await openShipBarcodePrint(store, batch, !!focus || ids.length > 1)) batch.forEach((id) => done.add(id))
      }
      const marked = contrib
        .filter((r) => r.productSkuIds.filter((v) => v > 0).every((id) => done.has(id)))
        .map((r) => r.deliveryOrderSn)
      if (marked.length > 0) await markPrinted("barcode", marked)
    })()
  }

  /** 打印运单标签：按快递单号去重（≤10/批分批）→ 服务端签名代理取内容 → 自渲染打印文档（非官方页跳转） */
  const printExpressNotes = (pairsIn: Array<{ expressCompanyId: number; expressDeliverySn: string }>) => {
    if (!store || pairsIn.length === 0) return
    // 同一快递单号去重（多单合并发货共用一单号）
    const seen = new Set<string>()
    const pairs = pairsIn.filter((p) => {
      const key = `${p.expressCompanyId}:${p.expressDeliverySn}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    startLoading(async () => {
      const items: TemuExpressNoteItem[] = []
      const failed: string[] = []
      for (let i = 0; i < pairs.length; i += 10) {
        const r = await getShipExpressNoteAction({ store, notes: pairs.slice(i, i + 10) }).catch(() => null)
        if (!r) {
          toast.error("运单标签请求失败", { duration: 8000 })
          return
        }
        if (!r.ok) {
          toast.error(r.error, { duration: 8000 })
          return
        }
        for (const res of r.results) {
          if (res.ok) items.push(...res.items)
          else failed.push(`${res.expressDeliverySn}：${res.error ?? "未返回标签"}`)
        }
      }
      if (items.length === 0) {
        toast.error(failed[0] ?? "官方未返回运单标签", { duration: 8000 })
        return
      }
      // 组装打印文档：image/* 用 dataURI 图、text/html 内嵌 iframe，其余回落下载
      const pages: string[] = []
      const downloads: Array<{ contentType: string; dataBase64: string }> = []
      for (const it of items) {
        if (it.contentType.startsWith("image/")) {
          pages.push(
            `<div class="page"><img src="data:${it.contentType};base64,${it.dataBase64}" alt="${it.childWaybillSn}"/></div>`,
          )
        } else if (it.contentType.includes("html")) {
          pages.push(
            `<div class="page"><iframe src="data:text/html;base64,${it.dataBase64}" title="${it.childWaybillSn}"></iframe></div>`,
          )
        } else {
          downloads.push(it)
        }
      }
      if (pages.length > 0) {
        const html = `<!doctype html><html><head><meta charset="utf-8"><title>运单标签</title><style>
          @page { margin: 8mm } body { margin: 0 } .page { page-break-after: always; }
          .page:last-child { page-break-after: auto }
          img { max-width: 100%; } iframe { width: 100%; height: 96vh; border: 0 }
        </style></head><body>${pages.join("")}<script>window.addEventListener("load",()=>setTimeout(()=>window.print(),400))</script></body></html>`
        const url = URL.createObjectURL(new Blob([html], { type: "text/html" }))
        window.open(url, "_blank", "noopener")
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
      for (const d of downloads) {
        const url = URL.createObjectURL(
          new Blob([Uint8Array.from(atob(d.dataBase64), (c) => c.charCodeAt(0))], { type: d.contentType }),
        )
        const a = document.createElement("a")
        a.href = url
        a.download = `运单标签.${d.contentType.split("/")[1] ?? "bin"}`
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
      const okN = items.length
      if (failed.length > 0) {
        toast.warning(`运单标签：成功 ${okN} 张 / 失败 ${failed.length} 个单号（${failed[0]}）`, { duration: 10_000 })
      } else {
        toast.success(`已获取 ${okN} 张运单标签并打开打印预览`)
      }
      void load({ fresh: true })
    })
  }

  const openPacking = () => {
    if (manualBlocked) {
      toast.error("批量装箱仅限当前页、当前操作店铺的单据，跨店或跨页请使用自动预约")
      return
    }
    if (destinationError) {
      toast.error(destinationError, { duration: 8000 })
      return
    }
    const sel = selectedRows
    if (sel.length === 0) return
    if (sel.some((r) => r.status !== 0)) {
      toast.error("仅「待装箱发货」状态的单据可装箱发货")
      return
    }
    // 官方规定须先打印商品打包标签（打印后包裹数与件数锁定）才可装箱发货；
    // 有未打印单时直弹「先发货后打印」件数锁定确认（跳过第一步），确认锁定后自动继续打开装箱弹窗
    if (sel.some((r) => r.isPrintBoxMark !== true)) {
      setBoxMarkConfirm({ sns: sel.map((r) => r.deliveryOrderSn), then: { kind: "packing" } })
      setShipAfterPrint(true)
      return
    }
    setPackingRows(sel)
  }

  const openAutoReserve = () => {
    const known = new Map(focus?.targets.map(target => [target.deliveryOrderSn, target]))
    const selected = [...selSns].map(sn => known.get(sn) ?? pageTargets.current.get(sn))
    const targets = selected.filter((row): row is ShipTarget => !!row && ids.includes(row.storeId))
    if (!targets.length || targets.length !== selSns.size) {
      toast.error("部分勾选单据已不在选店范围，请刷新后重新勾选")
      return
    }
    setReserveRows(targets)
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  return (
    // h-full 高度链（tab 包装层 flex-1）：CardHeader 固定，CardContent 为内部滚动区
    <Card className="flex h-full min-h-0 flex-col">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            items={STATUS_OPTIONS}
            value={statusPreset}
            onValueChange={(v) => {
              if (v) {
                setStatusPreset(v)
                setPage(1)
              }
            }}
          >
            <SelectTrigger className="h-8 w-40 text-xs" aria-label="状态筛选">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATUS_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {!focus && <>
          <Select
            items={[
              { value: "__all__", label: "全部仓库" },
              ...warehouseOptions.map((o) => ({ value: o.store + "/" + o.id, label: o.label })),
            ]}
            value={warehouseId != null ? warehouseStore + "/" + warehouseId : "__all__"}
            onValueChange={(v) => {
              const choice = warehouseOptions.find(o => o.store + "/" + o.id === v)
              setWarehouseStore(choice?.store)
              setWarehouseId(choice?.id ?? null)
              setPage(1)
            }}
          >
            <SelectTrigger className="h-8 w-44 text-xs" aria-label="发货仓库筛选">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">全部仓库</SelectItem>
              {warehouseOptions.map((o) => (
                <SelectItem key={o.store + "/" + o.id} value={o.store + "/" + o.id}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Combobox
            value={expressCompanyId != null ? String(expressCompanyId) : null}
            onChange={(v) => {
              setExpressCompanyId(v ? Number(v) : null)
              setPage(1)
            }}
            options={expressOptions.map((o) => ({
              value: String(o.id),
              label: o.name,
              badge: `${o.count} 单`,
            }))}
            placeholder="物流商（全部）"
            searchPlaceholder="搜索物流商..."
            className="h-8 w-44 text-xs"
          />
          <TemuSearchBar
            fields={SHIP_SEARCH_FIELDS}
            field={searchField}
            onFieldChange={setSearchField}
            keyword={searchKeyword}
            onKeywordChange={setSearchKeyword}
            onSearch={(f, kw) => {
              setSearchField(f)
              setAppliedSearch({ field: f, keyword: kw })
              setPage(1)
              // 物流单号只在装箱发货（status≥1）后产生：按单号搜索时把状态筛选放宽为
              // 全部，避免默认「待装箱发货」与物流单号条件互斥恒空（用户可在状态下拉再收紧）
              if (f === "expressSn" && kw && statusPreset !== "all") setStatusPreset("all")
            }}
            searching={loading}
            className="w-72"
          />
          </>}
          <div className="ml-auto flex items-center gap-2">
            {!focus && isShippingView && (
              <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs">
                <Checkbox checked={onlyUnprinted} onCheckedChange={(checked) => {
                  setUnprinted(checked === true)
                  setSelSns(new Set())
                  setPage(1)
                }} />
                只看未打印
              </label>
            )}
            {!focus && isShippingView && (
              <TemuDateRangeFilter
                placeholder="预约取货日期"
                value={pickupRange}
                onChange={(range) => {
                  setPickupRange(range)
                  setPage(1)
                }}
              />
            )}
            {viewSwitch}
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => void load({ fresh: true })} disabled={loading}>
              {loading ? <DashRing className="size-3.5" /> : <RefreshCw className="size-3.5" />} 刷新
            </Button>
          </div>
        </div>
        {focus && <ShipBatchNotice batch={focus} shops={shops} visible={total} retry={setReserveRows} update={onFocus} exit={() => onFocus(null)} />}
        {isPendingView && (
          /* 官方橙色发货提醒条 */
          <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            点击自动预约发货后，系统会生成缺少的打包标签并锁定件数，即使退出也会保留。请核对数量，避免发货单超时取消。
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          {isPendingView && <span className="mr-3 font-medium text-foreground">当前操作店铺 {storeLabel(store)}</span>}
          {focus ? "仅显示本批单据，刷新可核对平台最新状态。" : "进入页面或点击刷新时核对最新发货单，历史单据由后台同步。"}共 {total} 单。
        </p>
      </CardHeader>
      {/* 双轴滚动且滚动条可见（对齐商品信息页口径）：宽表横向拖滚动条查看，
          横向溢出不再逃逸到页面级；表体保持 w-max+overflow-clip 保 sticky 吸顶锚定本容器 */}
      <CardContent className="min-h-0 flex-1 space-y-3 overflow-x-auto overflow-y-auto">
        {error ? (
          <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        ) : (
          <>
            {/* 同仓合并快捷勾选（仅待装箱视图，常驻）：按 发货仓+收货仓 分组，一键勾选整组
                与「自动预约发货/批量装箱发货」联动（组内必同收货仓，不会触发跨仓拦截） */}
            {isPendingView && sameWarehouseGroups.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-muted-foreground">同仓合并：</span>
                {sameWarehouseGroups.map((g) => {
                  const allIn = g.sns.every((sn) => selSns.has(sn))
                  return (
                    <button
                      key={g.key}
                      type="button"
                      onClick={() => toggleSameWarehouseGroup(g.sns)}
                      className={`rounded-[4px] border px-2.5 py-0.5 text-[11px] transition-colors ${
                        allIn
                          ? "border-primary bg-primary/10 text-primary"
                          : "text-muted-foreground hover:bg-muted/60"
                      }`}
                    >
                      {g.from} → {g.to} · {g.sns.length} 单
                    </button>
                  )
                })}
              </div>
            )}
            {/* 批量条与表格同包 w-max 容器：表格列超容器宽时批量条随表格宽度延伸（恒等宽，
                修「批量条比表格短」）；表体自身保持 overflow-clip 非Scroll容器保 sticky 吸顶 */}
            <div className="flex w-max min-w-full flex-col gap-3">
            {/* 批量操作条常驻（对齐发货台按钮行）：按钮组靠左、「已选 N 单」靠右 */}
            {selectable && (
              <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 p-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 text-xs"
                    disabled={loading || (manualBlocked && ids.length > 1) || selSns.size === 0}
                    onClick={() => {
                      if (isShippingView) {
                        // 待仓库收货：分批开官方打印页补打，全部批次结束后统一标绿勾+实时刷新一次
                        batchPrintBoxMarkPage()
                      } else {
                        batchPrintBoxMark()
                      }
                    }}
                  >
                    {loading ? <DashRing className="size-3.5" /> : <Printer className="size-3.5" />} 批量打印商品打包标签
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={batchPrintBarcode}
                    // 批量条码只打当前页选中行（selectedRows）；仅他页有勾选时置灰，避免点击无响应
                    disabled={loading || manualBlocked || selectedRows.length === 0}
                  >
                    批量打印商品条码
                  </Button>
                  {isShippingView && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 text-xs"
                      disabled={loading || selectedRows.every((r) => !r.expressDeliverySn || r.expressCompanyId == null)}
                      onClick={() =>
                        printExpressNotes(
                          selectedRows
                            .filter((r) => r.expressDeliverySn && r.expressCompanyId != null)
                            .map((r) => ({ expressCompanyId: r.expressCompanyId!, expressDeliverySn: r.expressDeliverySn! })),
                        )
                      }
                    >
                      批量打印运单标签
                    </Button>
                  )}
                  {isPendingView && (
                    <>
                      <Button
                        size="sm"
                        className="h-8 text-xs"
                        onClick={openAutoReserve}
                        disabled={loading || !selSns.size}
                      >
                        <Zap className="size-3.5" /> 自动预约发货
                      </Button>
                      <Button
                        size="sm"
                        className="h-8 text-xs"
                        onClick={openPacking}
                        // 批量装箱发货仍要求同收货仓；仅他页有勾选时当前页无可装箱行，置灰而非点击静默返回
                        disabled={loading || manualBlocked || !!destinationError || selectedRows.length === 0}
                      >
                        批量装箱发货
                      </Button>
                    </>
                  )}
                </div>
                <span className="ml-auto whitespace-nowrap">
                  已选 {selSns.size} 单
                  {manualBlocked && <span className="text-muted-foreground"> · 跨店或跨页请使用自动预约</span>}
                  {destinationError && (
                    <span className="text-orange-600 dark:text-orange-400"> · {destinationError}</span>
                  )}
                </span>
              </div>
            )}
            <div className="w-max min-w-full overflow-clip rounded-md border">
              <table className="w-max min-w-full caption-bottom text-xs [&_td:not(:first-child)]:border-l [&_td:not(:first-child)]:border-border">
                <TableHeader className={TEMU_TABLE_HEADER_CLASS}>
                  <TableRow>
                    {selectable && (
                      <TableHead className="w-8">
                        <Checkbox
                          disabled={selectableRows.length === 0}
                          checked={allPageSelected}
                          indeterminate={!allPageSelected && somePageSelected}
                          // 部分勾选（半选「-」态）或全选时点击 = 取消全部；
                          // 全选本页 = 在既有勾选之上并入本页（跨页勾选不丢，与行级/组级增量语义一致）
                          onCheckedChange={() =>
                            setSelSns((s) => {
                              if (allPageSelected || somePageSelected) return new Set()
                              const n = new Set(s)
                              selectableRows.forEach((r) => n.add(r.deliveryOrderSn))
                              return n
                            })
                          }
                          aria-label="全选本页"
                        />
                      </TableHead>
                    )}
                    {clusterView && <TableHead className="w-36">发货批次</TableHead>}
                    {clusterView && <TableHead className="w-48">物流信息</TableHead>}
                    <TableHead className="w-44">发货单号</TableHead>
                    <TableHead className="min-w-64">商品信息</TableHead>
                    <TableHead className="w-44">发货信息</TableHead>
                    <TableHead className="w-40">包裹号</TableHead>
                    <TableHead className="w-32">发货单状态</TableHead>
                    <TableHead className="w-52">操作</TableHead>
                    {clusterView && <TableHead className="w-40">物流操作</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loading && rows.length === 0 ? (
                    <TableSkeletonRows cols={selectable ? (clusterView ? 10 : 8) : clusterView ? 9 : 7} />
                  ) : rows.length === 0 && !loading ? (
                    <TableRow>
                      <TableCell colSpan={selectable ? (clusterView ? 10 : 8) : clusterView ? 9 : 7} className="h-20 text-center text-muted-foreground">
                        暂无发货单（当前筛选下）；可在「发货台」创建新发货单，或点「刷新」实时拉取。
                      </TableCell>
                    </TableRow>
                  ) : clusterView ? (
                    /* 已发货后各状态（含待仓库收货）：批次聚簇渲染——发货批次/物流信息/
                       物流操作组内合并居中，行级列逐行独立（同批次可含不同货号条码，
                       条码/单单补打必须行级）；无批次单（如「全部状态」里的待装箱）自成单组 */
                    shippingGroups.flatMap((group) =>
                      group.map((r, gi) => {
                        const head = group[0]!
                        const isFirst = gi === 0
                        return (
                          <TableRow key={r.deliveryOrderSn}>
                            {selectable &&
                              (isFirst ? (
                                /* 勾选按钮随批次合并居中：组级三态（全选/半选/清空）= 选中该批次全部发货单 */
                                <TableCell rowSpan={group.length} className="align-middle">
                                  {(() => {
                                    const groupSns = group.map((g) => g.deliveryOrderSn)
                                    const allIn = groupSns.every((sn) => selSns.has(sn))
                                    const someIn = groupSns.some((sn) => selSns.has(sn))
                                    return (
                                      <Checkbox
                                        disabled={head.storeId !== store}
                                        checked={allIn}
                                        indeterminate={!allIn && someIn}
                                        onCheckedChange={() =>
                                          setSelSns((s) => {
                                            const n = new Set(s)
                                            if (allIn) groupSns.forEach((sn) => n.delete(sn))
                                            else groupSns.forEach((sn) => n.add(sn))
                                            return n
                                          })
                                        }
                                        aria-label={`选择批次 ${head.expressBatchSn ?? head.deliveryOrderSn}`}
                                      />
                                    )
                                  })()}
                                </TableCell>
                              ) : null)}
                            {isFirst && (
                              <TableCell rowSpan={group.length} className="align-middle text-xs">
                                <p className="font-mono">{head.expressBatchSn ?? <EmptyHint />}</p>
                                {(() => {
                                  // 官方无物流轨迹状态（待揽收/运输中为卖家中心内部链路），
                                  // 仅以接口已有的异常字段做组级徽章：拒收 / 计费重量异常
                                  const badges: Array<{ text: string; tip: string; cls: string }> = []
                                  if (head.expressRejectStatus != null && head.expressRejectStatus > 0)
                                    badges.push({
                                      text: "物流拒收",
                                      tip:
                                        EXPRESS_REJECT_STATUS[head.expressRejectStatus] ??
                                        `拒收状态 ${head.expressRejectStatus}`,
                                      cls: "bg-red-500/15 text-red-700 dark:text-red-400",
                                    })
                                  if (
                                    head.expressWeightFeedbackStatus != null &&
                                    [1, 2, 4].includes(head.expressWeightFeedbackStatus)
                                  )
                                    badges.push({
                                      text: "重量异常",
                                      tip:
                                        EXPRESS_WEIGHT_FEEDBACK_STATUS[head.expressWeightFeedbackStatus] ??
                                        `重量异常状态 ${head.expressWeightFeedbackStatus}`,
                                      cls: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
                                    })
                                  if (badges.length === 0) return null
                                  return (
                                    <div className="mt-1 flex flex-wrap gap-1">
                                      {badges.map((b) => (
                                        <TooltipProvider key={b.text}>
                                          <Tooltip>
                                            <TooltipTrigger className="cursor-default">
                                              <Badge className={`rounded-[4px] px-1 text-[10px] ${b.cls}`}>{b.text}</Badge>
                                            </TooltipTrigger>
                                            <TooltipContent>{b.tip}</TooltipContent>
                                          </Tooltip>
                                        </TooltipProvider>
                                      ))}
                                    </div>
                                  )
                                })()}
                              </TableCell>
                            )}
                            {isFirst && (
                              <TableCell rowSpan={group.length} className="align-middle">
                                <LogisticsInfoCell row={head} />
                              </TableCell>
                            )}
                            {/* 续行首格显式左边线：rowSpan 合并后 :not(:first-child) 边线选择器会漏画 */}
                            <TableCell className={isFirst ? undefined : "border-l border-border"}>
                              {sources(r)}<SnTimelineCell row={r} />
                            </TableCell>
                            <TableCell>
                              <ProductInfoCell
                                row={r}
                                needBarcode={r.status <= 1 && barcodeSns.has(r.deliveryOrderSn)}
                              />
                            </TableCell>
                            <TableCell>
                              <DeliverInfoCell row={r} />
                            </TableCell>
                            <TableCell>
                              <PackageCell row={r} />
                            </TableCell>
                            <TableCell>
                              <StatusBadge status={r.status} />
                            </TableCell>
                            <TableCell>
                              {/* 行级操作：打包标签=单单补打（件数已在首打锁定，直接开官方页）+ 行级条码 */}
                              <fieldset disabled={r.storeId !== store} className="flex flex-col items-start gap-0.5 disabled:opacity-50">
                                {r.status !== 4 && r.status !== 5 && (
                                  <LinkButton onClick={() => void printBoxMarkPage([r.deliveryOrderSn])}>
                                    打印商品打包标签
                                    {r.boxMarkPrintedAt && <PrintedMark at={r.boxMarkPrintedAt} />}
                                  </LinkButton>
                                )}
                                <LinkButton
                                  onClick={() => void printBarcodePage(r.productSkuIds, [r.deliveryOrderSn])}
                                  disabled={r.productSkuIds.length === 0}
                                >
                                  打印商品条码
                                  {r.barcodePrintedAt && <PrintedMark at={r.barcodePrintedAt} />}
                                </LinkButton>
                              </fieldset>
                            </TableCell>
                            {isFirst && (
                              /* 组级物流操作：打包标签多单合并一页 / 运单标签按批次快递单号 / 更换物流按批次 */
                              <TableCell rowSpan={group.length} className="align-middle">
                                <fieldset disabled={head.storeId !== store} className="flex flex-col items-start gap-0.5 disabled:opacity-50">
                                  <LinkButton
                                    onClick={() =>
                                      void printBoxMarkPage(group.map((g) => g.deliveryOrderSn))
                                    }
                                  >
                                    合并打印商品打包标签
                                  </LinkButton>
                                  {head.status === 1 && head.expressDeliverySn && head.expressCompanyId != null && (
                                    <LinkButton
                                      onClick={() =>
                                        printExpressNotes([
                                          {
                                            expressCompanyId: head.expressCompanyId!,
                                            expressDeliverySn: head.expressDeliverySn!,
                                          },
                                        ])
                                      }
                                    >
                                      打印运单标签
                                    </LinkButton>
                                  )}
                                  {head.status !== 5 && head.expressBatchSn && (
                                    <LinkButton onClick={() => openChange(head)}>更换物流</LinkButton>
                                  )}
                                </fieldset>
                              </TableCell>
                            )}
                          </TableRow>
                        )
                      }),
                    )
                  ) : (
                    rows.map((listed) => {
                      const r = listed.operatorRow ?? listed
                      return <TableRow key={r.deliveryOrderSn}>
                        {selectable && (
                          <TableCell>
                            <Checkbox
                              disabled={!isPendingView && r.storeId !== store}
                              checked={selSns.has(r.deliveryOrderSn)}
                              onCheckedChange={() => toggleSelRow(r.deliveryOrderSn)}
                              aria-label={`选择 ${r.deliveryOrderSn}`}
                            />
                          </TableCell>
                        )}
                        <TableCell>
                          {sources(listed)}<SnTimelineCell row={r} />
                        </TableCell>
                        <TableCell>
                          <ProductInfoCell
                            row={r}
                            needBarcode={r.status === 0 && barcodeSns.has(r.deliveryOrderSn)}
                          />
                        </TableCell>
                        <TableCell>
                          <DeliverInfoCell row={r} />
                        </TableCell>
                        <TableCell>
                          <PackageCell row={r} />
                        </TableCell>
                        <TableCell>
                          <StatusBadge status={r.status} />
                        </TableCell>
                        <TableCell>
                          <fieldset disabled={listed.storeId !== store} className="flex flex-col items-start gap-0.5 disabled:opacity-50">
                            {r.status !== 4 && r.status !== 5 && (
                              <LinkButton onClick={() => setBoxMarkConfirm({ sns: [r.deliveryOrderSn] })}>
                                打印商品打包标签
                              </LinkButton>
                            )}
                            <LinkButton
                              onClick={() => void printBarcodePage(r.productSkuIds, [r.deliveryOrderSn])}
                              disabled={r.productSkuIds.length === 0}
                            >
                              打印商品条码
                              {r.barcodePrintedAt && <PrintedMark at={r.barcodePrintedAt} />}
                            </LinkButton>
                            {r.status === 0 && r.isPrintBoxMark !== true && (
                              <LinkButton onClick={() => void openPkgEdit(r)}>调整备货信息</LinkButton>
                            )}
                            {r.status === 0 && (
                              <LinkButton onClick={() => setCancelingSn(r.deliveryOrderSn)}>取消发货单</LinkButton>
                            )}
                            {r.status !== 5 && r.expressBatchSn && (
                              <LinkButton onClick={() => openChange(r)}>更换物流</LinkButton>
                            )}
                          </fieldset>
                        </TableCell>
                      </TableRow>
                    })
                  )}
                </TableBody>
              </table>
            </div>
            </div>
          </>
        )}
        <TablePagination
          className="mt-1 justify-end px-0"
          pageIndex={page - 1}
          pageCount={totalPages}
          total={total}
          pageSize={pageSize}
          onPageChange={(i) => setPage(i + 1)}
          onPageSizeChange={(n) => {
            setPageSize(n)
            setPage(1)
          }}
          disabled={loading}
        />
      </CardContent>

      {/* 装箱发货（待装箱勾选进入；打印门槛 + 三方式 + 比价） */}
      <PackingDialog
        store={store}
        storeLabel={storeLabel(store)}
        rows={packingRows ?? []}
        open={packingRows != null}
        onOpenChange={(v) => !v && setPackingRows(null)}
        onDone={() => {
          setSelSns(new Set())
          void load({ fresh: true })
        }}
      />

      {/* 自动预约发货（自动发货向导：按收货仓分组预览 → 严格口径选物流 → 逐组合并发货带进度） */}
      {reserveRows && (
        <AutoShipDialog
          shops={shops}
          targets={reserveRows}
          onClose={() => {
            setReserveRows(null)
            void load({ fresh: true })
          }}
          onDone={results => {
            setReserveRows(null)
            setSelSns(new Set())
            const merged = new Map(focus?.results?.map(r => [r.deliveryOrderSn, r]))
            for (const result of results) merged.set(result.deliveryOrderSn, result)
            onFocus({ ...reservationFocus([...merged.values()]), creationIssues: focus?.creationIssues })
          }}
        />
      )}

      {/* 取消确认 */}
      <ConfirmDialog
        open={cancelingSn != null}
        onOpenChange={(v) => !v && setCancelingSn(null)}
        title="取消发货单"
        description={`确认取消 ${cancelingSn ?? ""}？仅装箱发货前可取消，取消后库存台额度回退（官方侧）。`}
        confirmText="确认取消"
        destructive
        pending={cancelPending}
        onConfirm={() => {
          if (cancelingSn) void doCancel(cancelingSn)
        }}
      />

      {/* 打印商品打包标签两步确认（官方同款图2/图3；两条路径统一仅请求不打开网页）；
          then 直弹路径只出图3（不渲染图2，取消也不回退到图2） */}
      <Dialog
        open={boxMarkConfirm != null && !boxMarkConfirm.then}
        onOpenChange={(v) => !v && !shipAfterPrint && setBoxMarkConfirm(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <TriangleAlert className="size-4 shrink-0 text-amber-500" />
              确认打印商品打包标签？
            </DialogTitle>
            {/* render 换根为 div：DialogDescription 默认渲染 <p>，内部 div/button 会触发水合错误 */}
            <DialogDescription render={<div />} className="space-y-1.5 text-left text-xs leading-5">
              <div>1. 打印后，包裹内商品件数将不可调整。</div>
              <div>
                2. 当前商品打包标签<b>无物流信息</b>
                ，如需打印包含物流信息的标签，请点击
                <button
                  type="button"
                  className="mx-0.5 text-primary underline underline-offset-2"
                  onClick={() => setShipAfterPrint(true)}
                >
                  先发货后打印
                </button>
                ，并在装箱发货后前往【待仓库收货】菜单下打印。
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setBoxMarkConfirm(null)} disabled={loading}>
              取消
            </Button>
            <Button
              size="sm"
              disabled={loading}
              onClick={() => {
                const sns = boxMarkConfirm?.sns ?? []
                setBoxMarkConfirm(null)
                runBoxMarkPrint(sns, false)
              }}
            >
              {loading ? <DashRing className="size-4" /> : null}
              继续打印
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 先发货后打印：件数锁定二次确认（图3） */}
      <Dialog
        open={shipAfterPrint}
        onOpenChange={(v) => !v && setShipAfterPrint(false)}
      >
        <DialogContent className="sm:max-w-[360px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <TriangleAlert className="size-4 shrink-0 text-amber-500" />
              确认后包裹商品件数不再支持调整，确认继续？
            </DialogTitle>
            <DialogDescription className="text-xs">操作店铺 {storeLabel(store)} · {boxMarkConfirm?.sns.length ?? 0} 单</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setShipAfterPrint(false)}>
              取消
            </Button>
            <Button
              size="sm"
              disabled={loading}
              onClick={() => {
                const sns = boxMarkConfirm?.sns ?? []
                const then = boxMarkConfirm?.then
                setShipAfterPrint(false)
                setBoxMarkConfirm(null)
                // 直弹路径：锁定并刷新成功后，用刷新返回的最新行按单号继续打开原弹窗
                // （快照行 packageSns 为空、deliverPackageNum 常为 0，会让箱数预填与比价低估）
                runBoxMarkPrint(
                  sns,
                  true,
                  then
                    ? (freshRows) => {
                        const picked = pickPrintLockedRows(packingRowsForStore(freshRows, store), sns)
                        if (picked.rows.length === 0) {
                          toast.error("打印锁定后未找到可继续的发货单（可能已被取消或移出当前页），请刷新后重试", { duration: 8000 })
                          return
                        }
                        const error = packingDestinationError(picked.rows)
                        if (error) {
                          toast.error(error, { duration: 8000 })
                          return
                        }
                        if (picked.missingSns.length > 0) {
                          toast.warning(
                            `${picked.missingSns.length} 单未锁定成功或已不在当前列表（如 ${picked.missingSns[0]}），已用其余 ${picked.rows.length} 单继续`,
                            { duration: 8000 },
                          )
                        }
                        setPackingRows(picked.rows)
                      }
                    : undefined,
                )
              }}
            >
              确认
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 调整备货信息（官方 package.edit） */}
      <Dialog open={pkgEdit != null} onOpenChange={(v) => !v && setPkgEdit(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>调整备货信息 · {pkgEdit?.sn}</DialogTitle>
            <DialogDescription>
              官方 package.edit：重新分配各包裹 SKU 数量；每 SKU 分箱合计须等于发货数（上方可改发货数）。
            </DialogDescription>
          </DialogHeader>
          {pkgEdit && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-3">
                {pkgEdit.skuIds.map((id) => (
                  <div key={id} className="flex items-center gap-1.5">
                    <span className="font-mono text-[11px] text-muted-foreground">{id}</span>
                    <Input
                      className="h-7 w-20 text-xs tabular-nums"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      value={pkgEdit.deliverNums[id] ?? 0}
                      onChange={(e) => {
                        const v = Math.max(0, Math.round(Number(e.target.value) || 0))
                        setPkgEdit((p) => (p ? { ...p, deliverNums: { ...p.deliverNums, [id]: v } } : p))
                      }}
                    />
                  </div>
                ))}
              </div>
              <PackageSplitTable
                skuIds={pkgEdit.skuIds}
                skuLabels={(id) => String(id)}
                packages={pkgEdit.packages}
                deliverNums={pkgEdit.deliverNums}
                onPackageChange={(pi, id, n) =>
                  setPkgEdit((p) =>
                    p ? { ...p, packages: p.packages.map((pkg, k) => (k === pi ? { ...pkg, [id]: n } : pkg)) } : p,
                  )
                }
                onAddPackage={() =>
                  setPkgEdit((p) =>
                    p
                      ? { ...p, packages: [...p.packages, Object.fromEntries(p.skuIds.map((id) => [id, 0]))] }
                      : p,
                  )
                }
                onRemovePackage={(pi) =>
                  setPkgEdit((p) => (p ? { ...p, packages: p.packages.filter((_, k) => k !== pi) } : p))
                }
              />
              {packageWarning && <p className="text-xs text-amber-700 dark:text-amber-400">{packageWarning}</p>}
            </div>
          )}
          <DialogFooter className="gap-2">
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setPkgEdit(null)}>
              取消
            </Button>
            <Button size="sm" className="h-8 text-xs" disabled={!pkgSumValid || pkgPending} onClick={submitPkgEdit}>
              {pkgPending ? "提交中…" : "保存包裹"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 更换物流（自动预约式 UI，仅平台推荐物流；官方 logistics.change 按批次提交） */}
      {changeLogisticsRows && (
        <ChangeLogisticsDialog
          store={store}
          rows={changeLogisticsRows}
          onClose={() => setChangeLogisticsRows(null)}
          onDone={() => {
            setSelSns(new Set())
            // 实时刷新：换物流只清缓存不回写本地库，非 fresh 重查拿到的仍是旧物流
            void load({ fresh: true })
          }}
        />
      )}
    </Card>
  )
}
