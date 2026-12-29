"use client"

import * as React from "react"
import { toast } from "sonner"
import { Ban, Clock3, Flame, PackageX, RefreshCw, Send, Truck, Zap } from "lucide-react"
import { DashRing } from "@/components/ui/dash-ring"
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { TEMU_TABLE_HEADER_CLASS } from "@/components/temu/table-header-style"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { ZoomableImage } from "@/components/ui/zoomable-image"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  cancelTemuPurchaseOrdersAction,
  type TemuPurchaseOrderRow,
} from "@/server/actions/temu-fulfillment"
import { addShipStagingAction } from "@/server/actions/temu-ship"
import { getPriorityShipLinksAction, getStopReplenishLinksAction } from "@/server/actions/temu"
import { AutoApplyDialog, AutoJoinDialog, type AutoStockStore } from "./auto-stock-dialogs"
import { loadInvRef, loadPurchaseView, purchaseRequestError } from "./purchase-query"
import { canJoinStage } from "@/lib/temu/purchase-orders"
import { ProductNameCell, EmptyHint } from "@/components/temu/products-table"
import { TemuSearchBar, type SearchBarField } from "@/components/temu/search-bar"
import { TruncTip } from "@/components/temu/trunc-tip"
import { TableSkeletonRows } from "@/components/temu/table-skeleton"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import { formatDateTime as fmtTs } from "@/lib/datetime"

/**
 * 备货工作台（官方 bg.glo.purchaseorder.get / bg.glo.purchaseorder.cancel 实时拉取）：
 * - 列表：状态预设筛选（默认待办=待接单+已接单待发货）、货号、SKU 建议量/下单量、时效与标记
 * - 取消（仅早期状态，二次确认）；「自动操作」双弹窗（VMI 申报探测 / 一键创建发货单，均库存联动）
 * 写操作复核备货页权限和行级店铺归属，取消走二次确认。
 */

const STATUS_OPTIONS = [
  { value: "todo", label: "待办（待接单+待发货）" },
  { value: "shipped", label: "已送货/已收货" },
  { value: "closed", label: "已验收及之后" },
  { value: "all", label: "全部状态" },
]

/** 每次只向 PA 请求所选类型。 */
const STOCKING_TYPE_OPTIONS = [
  { value: "0", label: "常规备货" },
  { value: "1", label: "海外备货" },
]

/** 共享搜索条可搜索项（官方 glo.purchaseorder.get 无关键词入参，客户端过滤已加载行） */
const PURCHASE_SEARCH_FIELDS: SearchBarField[] = [
  { value: "all", label: "全部", placeholder: "子单号 / 货号 / 商品名" },
  { value: "sn", label: "子单号", placeholder: "输入备货单子单号" },
  { value: "ext", label: "货号", placeholder: "输入货号" },
  { value: "name", label: "商品名", placeholder: "输入商品名关键词" },
]

/** 可取消状态：待接单/已接单待发货（官方业务门槛，实测送货后报 100000002） */
function cancellable(row: TemuPurchaseOrderRow): boolean {
  return row.status === 0 || row.status === 1
}

/** 取消按钮：同核价调价「拒绝」的红色描边口径（仅图标与文字着色） */
const CANCEL_BTN_CLS =
  "h-7 border-red-600/40 text-xs text-red-700 hover:bg-red-600/10 hover:text-red-700 dark:border-red-500/40 dark:text-red-400"

/** 最晚发货是否已超时（epoch 秒/毫秒同 formatDateTime 口径归一后与当前时刻比较；
 *  未超时=默认前景色（深色主题下白色）/ 已超时=黄） */
function latestOverdue(ts: number): boolean {
  return ts > 0 && (ts < 1e12 ? ts * 1000 : ts) < Date.now()
}

function StatusBadge({ status, label }: { status: number; label: string }) {
  const cls =
    status === 0 || status === 1
      ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
      : status === 2 || status === 3
        ? "bg-sky-500/15 text-sky-700 dark:text-sky-400"
        : status === 8 || status === 9 || status === 10 || status === 4 || status === 5
          ? "bg-red-500/15 text-red-700 dark:text-red-400"
          : "bg-muted text-muted-foreground"
  return <Badge className={`rounded-[4px] ${cls}`}>{label}</Badge>
}

export function TemuPurchasePanel({
  store,
  stores,
  app,
}: {
  store?: string
  /** 企业内启用店铺（全部店铺视图下自动申报弹窗逐店扇出用，page 侧透传） */
  stores: AutoStockStore[]
  /** 应用（主体）过滤：全部店铺视图按应用切分（page 侧透传） */
  app?: string
}) {
  /** 自动备货弹窗：apply=自动申报备货（在售链接探测上限批量申报）/
   *  create=自动创建备货（待接单单按量创建）；单店直查，全部店铺扇出（行级店铺归属） */
  const [autoDlg, setAutoDlg] = React.useState<"apply" | "create" | null>(null)
  const [status, setStatus] = React.useState("todo")
  const [stockType, setStockType] = React.useState("0")
  const [rows, setRows] = React.useState<TemuPurchaseOrderRow[]>([])
  const [total, setTotal] = React.useState(0)
  const [hasMore, setHasMore] = React.useState(false)
  const [progress, setProgress] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  /** 全部店铺视图下个别店铺失败（未录 token 等）不阻断，展示为部分失败提示 */
  const [partialErrors, setPartialErrors] = React.useState<Array<{ store: string; error: string }>>([])
  /** 库存参考（批次4）：货号 → 库存合计 + 已创建未装箱（充足/不足徽章参考） */
  const [invRef, setInvRef] = React.useState<Record<string, { totalQty: number; pendingUnpacked: number }>>({})
  /** 优先发货链接集合（商品信息页设置菜单打的本地标记）：标记列按 productSkcId 匹配 */
  const [prioritySkcs, setPrioritySkcs] = React.useState<Set<string>>(new Set())
  /** 停止补货链接集合（商品信息页设置菜单打的本地标记）：标记列徽章 + 自动操作弹窗排除 */
  const [stoppedSkcs, setStoppedSkcs] = React.useState<Set<string>>(new Set())
  /** 共享搜索条（按钮/回车触发提交；空关键词=清除筛选）——draft 两态防逐键过滤 */
  const [searchField, setSearchField] = React.useState(PURCHASE_SEARCH_FIELDS[0]!.value)
  const [searchKeyword, setSearchKeyword] = React.useState("")
  const [appliedSearch, setAppliedSearch] = React.useState<{ field: string; keyword: string }>({
    field: PURCHASE_SEARCH_FIELDS[0]!.value,
    keyword: "",
  })
  const [loading, setLoading] = React.useState(true)
  const [revision, load] = React.useReducer((n: number) => n + 1, 0)
  const [canceling, setCanceling] = React.useState<Array<{ sn: string; storeId: string }> | null>(null)
  const [joining, setJoining] = React.useState<{ sn: string; storeId: string } | null>(null)
  const [joiningPending, setJoiningPending] = React.useState(false)

  // 优先发货/停止补货标记与企业店铺视图无关（集合含全部店），进面板各拉一次
  React.useEffect(() => {
    let cancelled = false
    void Promise.allSettled([getPriorityShipLinksAction(), getStopReplenishLinksAction()]).then(([priority, stopped]) => {
      if (cancelled) return
      if (priority.status === "fulfilled") setPrioritySkcs(new Set(priority.value.skcIds))
      if (stopped.status === "fulfilled") setStoppedSkcs(new Set(stopped.value.skcIds))
      if (priority.status === "rejected" || stopped.status === "rejected") {
        toast.warning("部分发货或补货标记加载失败，请刷新后核对")
      }
    })
    return () => {
      cancelled = true
    }
  }, [])

  React.useEffect(() => {
    setInvRef({})
    if (!rows.length) return
    const controller = new AbortController()
    const { signal } = controller
    void loadInvRef(store, rows.map(r => r.productSn), signal)
      .then(ref => {
        if (!signal.aborted) setInvRef(ref)
      })
      .catch(() => {
        if (!signal.aborted) toast.warning("库存参考加载失败，请刷新后核对")
      })
    return () => controller.abort()
  }, [rows, store])

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    setError(null)
    setPartialErrors([])
    setRows([])
    setTotal(0)
    setHasMore(false)
    setProgress("")
    setJoining(null)
    setCanceling(null)
    void loadPurchaseView({
      store, stores, app, status, stockingType: stockType === "1" ? 1 : 0,
      signal, onErrors: setPartialErrors, onProgress: setProgress,
    })
      .then(r => {
        if (signal.aborted) return
        setRows(r.rows)
        setTotal(r.total)
        setHasMore(!!r.hasMore)
        setPartialErrors(r.errors)
        setError(r.error)
      })
      .catch(err => {
        if (!signal.aborted) setError(purchaseRequestError(err))
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [store, stores, status, stockType, app, revision])

  /** 切换类型时不显示上一批结果。关键词只筛选本次已加载的行。 */
  const searchKw = appliedSearch.keyword.trim().toLowerCase()
  const visibleRows = rows.filter(
    (r) =>
      String(r.stockingType) === stockType &&
      (!searchKw ||
        (appliedSearch.field === "sn"
          ? r.subPurchaseOrderSn.toLowerCase().includes(searchKw)
          : appliedSearch.field === "ext"
            ? (r.productSn ?? "").toLowerCase().includes(searchKw)
            : appliedSearch.field === "name"
              ? (r.productName ?? "").toLowerCase().includes(searchKw)
              : r.subPurchaseOrderSn.toLowerCase().includes(searchKw) ||
                (r.productSn ?? "").toLowerCase().includes(searchKw) ||
                (r.productName ?? "").toLowerCase().includes(searchKw))),
  )

  const doJoinStage = async (storeId: string, sn: string) => {
    setJoiningPending(true)
    try {
      const r = await addShipStagingAction({ store: storeId, subPurchaseOrderSns: [sn] })
      if (!r.ok) {
        toast.error(r.error, { duration: 6000 })
        return
      }
      if (r.errors.length > 0) {
        toast.warning(`加入发货台失败：${r.errors[0]?.reason ?? "官方未返回原因"}`, { duration: 8000 })
      } else {
        toast.success(`已加入发货台，可在「发货」页向导继续创建发货单`)
      }
    } catch (e) {
      toast.error(purchaseRequestError(e, true), { duration: 8000 })
    } finally {
      setJoiningPending(false)
      setJoining(null)
      load()
    }
  }

  /** 批量取消：全部店铺视图下勾选行可能跨店——按行级 storeId 分组逐店调用 */
  const doCancel = async (items: Array<{ sn: string; storeId: string }>) => {
    try {
      let okCount = 0
      const failed: Array<{ sn: string; reason: string }> = []
      const hardErrors: string[] = []
      for (const [storeId, group] of Object.entries(
        items.reduce<Record<string, string[]>>((acc, it) => {
          ;(acc[it.storeId] ??= []).push(it.sn)
          return acc
        }, {}),
      )) {
        const r = await cancelTemuPurchaseOrdersAction({ store: storeId, subPurchaseOrderSns: group })
        if (r.ok) {
          okCount += group.length - r.failed.length
          failed.push(...r.failed)
        } else {
          hardErrors.push(r.error)
        }
      }
      if (hardErrors.length > 0) {
        toast.error(hardErrors[0] ?? "操作失败", { duration: 6000 })
      } else if (failed.length > 0) {
        toast.warning(`取消完成：${okCount} 成功 / ${failed.length} 失败`, { duration: 8000 })
        for (const f of failed) toast.error(`${f.sn || "单据"}：${f.reason}`, { duration: 8000 })
      } else {
        toast.success(`已取消 ${okCount} 个备货单`)
      }
    } catch (e) {
      // action 内权限校验等以 throw 结束（不走 {ok:false} 分支）：提示错误并
      // 复位——确认弹窗随之关闭，pending 不再永久卡死
      toast.error(purchaseRequestError(e, true), { duration: 8000 })
    } finally {
      setCanceling(null)
      load()
    }
  }

  return (
    <>
      <Card className="flex min-h-0 flex-1 flex-col">
        <CardHeader className="flex flex-wrap items-center justify-between gap-3 space-y-0">
          <CardTitle className="text-base">
            备货单（{visibleRows.length}）
            {loading && progress && (
              <span role="status" className="ml-2 text-xs font-normal text-muted-foreground">{progress}</span>
            )}
            {!loading && (hasMore || total > rows.length) && (
              <span className="ml-1 text-xs font-normal text-muted-foreground">
                {store && total > rows.length
                  ? `已加载 ${rows.length} / 官方共 ${total}`
                  : `已加载 ${rows.length} 张去重子单，仍有未加载的订单`}
              </span>
            )}
          </CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            {/* 自动操作双弹窗：申报备货（单店直查，全部店铺扇出）+ 批量加入发货台（成功后跳发货页） */}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button size="sm" className="h-8 text-xs" aria-label="自动操作">
                    <Zap className="size-4" /> 自动操作
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="min-w-40">
                <DropdownMenuItem onClick={() => setAutoDlg("apply")}>
                  <Send className="size-3.5" /> 自动申报备货
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setAutoDlg("create")}>
                  <Truck className="size-3.5" /> 批量加入发货
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <TemuSearchBar
              fields={PURCHASE_SEARCH_FIELDS}
              field={searchField}
              onFieldChange={setSearchField}
              keyword={searchKeyword}
              onKeywordChange={setSearchKeyword}
              onSearch={(f, kw) => {
                setSearchField(f)
                setAppliedSearch({ field: f, keyword: kw })
              }}
              searching={loading}
              className="w-72"
            />
            <Select value={stockType} onValueChange={(v) => v && setStockType(v)}>
              <SelectTrigger className="h-8 w-28 text-xs" aria-label="备货类型筛选">
                <SelectValue>
                  {STOCKING_TYPE_OPTIONS.find((o) => o.value === stockType)?.label ?? stockType}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {STOCKING_TYPE_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={status} onValueChange={(v) => v && setStatus(v)}>
              <SelectTrigger className="h-8 w-44 text-xs" aria-label="备货单状态筛选">
                <SelectValue>{STATUS_OPTIONS.find((o) => o.value === status)?.label ?? status}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {STATUS_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={load} disabled={loading} aria-label="刷新备货单">
              {loading ? <DashRing className="size-4" /> : <RefreshCw className="size-4" />}
              刷新
            </Button>
          </div>
        </CardHeader>
        <CardContent className="min-h-0 flex-1 overflow-auto scrollbar-hide">
        {partialErrors.length > 0 && (
          <ul role="alert" className="mb-2 space-y-1 rounded-md bg-amber-500/10 px-3 py-1.5 text-xs break-words text-amber-700 dark:text-amber-400">
            {partialErrors.map((e, i) => <li key={i}>{e.store} · {e.error}</li>)}
          </ul>
        )}
        {error ? (
            <p className="py-8 text-center text-sm text-red-600 dark:text-red-400">{error}</p>
          ) : (
            // overflow-clip 只按圆角裁剪（非滚动容器，sticky 表头仍锚定页侧 CardContent）
            <div className="w-max min-w-full overflow-clip rounded-md border">
            <table className="w-max min-w-full caption-bottom text-xs [&_td:not(:first-child)]:border-l [&_td:not(:first-child)]:border-border">
              <TableHeader className={TEMU_TABLE_HEADER_CLASS}>
                <TableRow>
                  {/* 全列显式定宽（压缩口径：商品名/货号截断+Tooltip，目标主流屏免横向滚动）：
                      列宽由表头决定，不随筛选行集漂移（口径同 ship-panel/ship-staging） */}
                  <TableHead className="w-14">主图</TableHead>
                  <TableHead className="w-44">商品名</TableHead>
                  <TableHead className="w-24">货号</TableHead>
                  <TableHead className="w-28">子单号</TableHead>
                  <TableHead className="w-36">建议 / 下单 / 发货</TableHead>
                  <TableHead className="w-32">库存参考</TableHead>
                  <TableHead className="w-24">备货类型</TableHead>
                  <TableHead className="w-28">状态</TableHead>
                  <TableHead className="w-24">标记</TableHead>
                  {/* 单店筛选下店铺列冗余，隐藏让表格更紧凑 */}
                  {!store && <TableHead className="w-24">店铺</TableHead>}
                  <TableHead className="w-40">最晚发货</TableHead>
                  <TableHead className="w-36">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading && rows.length === 0 && <TableSkeletonRows cols={store ? 11 : 12} />}
                {/* 空态按 visibleRows 判（备货类型/搜索均为客户端过滤）：rows 非空但
                    全被筛掉时提示切换/清词，避免表体整块空白无提示 */}
                {!loading && visibleRows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={store ? 11 : 12} className="h-20 text-center text-muted-foreground">
                      {searchKw
                        ? "未找到匹配的备货单，可清除关键词后重试"
                        : "当前筛选下暂无备货单"}
                    </TableCell>
                  </TableRow>
                )}
                {visibleRows.map((r) => {
                  return (
                    <TableRow key={`${r.storeId}:${r.subPurchaseOrderSn}`}>
                      <TableCell>
                        {r.productPicture ? (
                          <ZoomableImage src={r.productPicture} className="size-10 rounded object-cover" />
                        ) : (
                          <div className="size-10 rounded bg-muted" />
                        )}
                      </TableCell>
                      <TableCell className="max-w-40">
                        <ProductNameCell name={r.productName} />
                        {r.category && (
                          <TruncTip text={r.category} className="max-w-40 text-muted-foreground" />
                        )}
                      </TableCell>
                      <TableCell className="max-w-24 font-mono text-xs">
                        <TruncTip text={r.productSn ?? ""} className="max-w-24 font-mono" />
                      </TableCell>
                      <TableCell className="max-w-28 font-mono text-xs">
                        <TruncTip text={r.subPurchaseOrderSn} className="max-w-28 font-mono">
                          {r.subPurchaseOrderSn}
                          {r.originalPurchaseOrderSn && (
                            <span className="block truncate text-muted-foreground">{r.originalPurchaseOrderSn}</span>
                          )}
                        </TruncTip>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        <span className="tabular-nums">
                          <span className="text-muted-foreground">建议 </span>{r.adviceTotal ?? <EmptyHint />}
                          <span className="text-muted-foreground"> · 下单 </span>{r.purchaseTotal ?? <EmptyHint />}
                          <span className="text-muted-foreground"> · 发货 </span>{r.deliverTotal ?? <EmptyHint />}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">
                        {(() => {
                          const ref = r.productSn ? invRef[r.productSn] : undefined
                          if (!ref) return <EmptyHint />
                          const toDeliver = Math.max(0, (r.purchaseTotal ?? 0) - (r.deliverTotal ?? 0))
                          const okStock = ref.totalQty >= toDeliver && toDeliver > 0
                          const lack = toDeliver > 0 && ref.totalQty < toDeliver
                          return (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span className="inline-flex cursor-default items-center gap-1 tabular-nums">
                                    {ref.totalQty}
                                    {lack ? (
                                      <Badge className="rounded-[4px] bg-red-500/15 px-1 text-[10px] text-red-700 dark:text-red-400">
                                        库存不足
                                      </Badge>
                                    ) : okStock ? (
                                      <Badge className="rounded-[4px] bg-emerald-500/15 px-1 text-[10px] text-emerald-700 dark:text-emerald-400">
                                        库存充足
                                      </Badge>
                                    ) : null}
                                  </span>
                                }
                              />
                              <TooltipContent className="max-w-72">
                                库存 {ref.totalQty} · 待发货 {toDeliver}
                                {lack ? ` · 缺 ${toDeliver - ref.totalQty}` : ""} · 已创建未装箱 {ref.pendingUnpacked}
                              </TooltipContent>
                            </Tooltip>
                          )
                        })()}
                      </TableCell>
                      <TableCell>
                        {r.stockingType === 1 ? (
                          <Badge className="rounded-[4px] bg-violet-500/15 text-violet-700 dark:text-violet-400">海外备货</Badge>
                        ) : (
                          <Badge className="rounded-[4px] bg-blue-500/15 text-blue-700 dark:text-blue-400">常规备货</Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={r.status} label={r.statusLabel} />
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {r.urgencyType === 1 && (
                            <Badge className="gap-0.5 rounded-[4px] bg-red-500/15 text-red-700 dark:text-red-400">
                              <Flame className="size-3" /> 紧急
                            </Badge>
                          )}
                          {r.lackTag && (
                            <Badge className="rounded-[4px] bg-orange-500/15 text-orange-700 dark:text-orange-400">缺货</Badge>
                          )}
                          {r.isCustomProduct && (
                            <Badge className="rounded-[4px] bg-violet-500/15 text-violet-700 dark:text-violet-400">定制</Badge>
                          )}
                          {r.todayCanDeliver && (
                            <Badge className="rounded-[4px] bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">今日可发</Badge>
                          )}
                          {r.productSkcId != null && prioritySkcs.has(String(r.productSkcId)) && (
                            <Badge className="gap-0.5 rounded-[4px] bg-cyan-500/15 text-cyan-700 dark:text-cyan-400">
                              <Zap className="size-3" /> 优先发货
                            </Badge>
                          )}
                          {r.productSkcId != null && stoppedSkcs.has(String(r.productSkcId)) && (
                            <Badge className="gap-0.5 rounded-[4px] bg-red-500/15 text-red-700 dark:text-red-400">
                              <Ban className="size-3" /> 停止补货
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      {!store && (
                        <TableCell className="max-w-24 truncate whitespace-nowrap text-xs">{r.storeName}</TableCell>
                      )}
                      <TableCell className="whitespace-nowrap text-xs">
                        {r.expectLatestDeliverTime != null ? (
                          <span
                            className={`inline-flex items-center gap-1 ${
                              cancellable(r) && latestOverdue(r.expectLatestDeliverTime)
                                ? "text-amber-600 dark:text-amber-400"
                                : ""
                            }`}
                          >
                            <Clock3 className="size-3" />
                            {fmtTs(r.expectLatestDeliverTime)}
                          </span>
                        ) : (
                          <EmptyHint />
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap justify-start gap-1">
                          {canJoinStage(r) && (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-7 text-xs"
                                    onClick={() => setJoining({ sn: r.subPurchaseOrderSn, storeId: r.storeId })}
                                  >
                                    <Truck className="size-3.5" /> 创建
                                  </Button>
                                }
                              />
                              <TooltipContent>加入发货台（创建发货单第一步）</TooltipContent>
                            </Tooltip>
                          )}
                          {cancellable(r) && (
                            <Button
                              size="sm"
                              variant="outline"
                              className={CANCEL_BTN_CLS}
                              onClick={() => setCanceling([{ sn: r.subPurchaseOrderSn, storeId: r.storeId }])}
                            >
                              <PackageX className="size-3.5" /> 取消
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* 取消二次确认（渲染在 Card 外保持层级简单） */}
      {canceling && (
        <ConfirmCancel
          count={canceling.length}
          onConfirm={() => void doCancel(canceling)}
          onOpenChange={(v) => !v && setCanceling(null)}
        />
      )}

      {/* 自动备货双弹窗（单店直查/全部店铺扇出；申报/创建成功后刷新备货单列表） */}
      {autoDlg === "apply" && (
        <AutoApplyDialog
          key={store ?? stores.map(s => s.id).join(",")}
          store={store}
          stores={stores}
          onClose={() => setAutoDlg(null)}
          onApplied={load}
        />
      )}
      {autoDlg === "create" && (
        <AutoJoinDialog store={store} stores={stores} app={app} onClose={() => setAutoDlg(null)} onCreated={load} />
      )}

      {/* 加入发货台二次确认（官方无移出发货台接口，需确认） */}
      <ConfirmDialog
        open={joining != null}
        onOpenChange={(v) => !v && setJoining(null)}
        title="加入发货台"
        description={`将备货单 ${joining?.sn ?? ""} 加入发货台（创建发货单第一步）。官方无移出发货台接口，加入后请到「发货」页向导继续创建发货单。`}
        confirmText="确认加入"
        pending={joiningPending}
        onConfirm={() => {
          if (joining) void doJoinStage(joining.storeId, joining.sn)
        }}
      />
    </>
  )
}

function ConfirmCancel({
  count,
  onConfirm,
  onOpenChange,
}: {
  count: number
  onConfirm: () => void
  onOpenChange: (v: boolean) => void
}) {
  const [pending, setPending] = React.useState(false)
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>确认取消备货单</DialogTitle>
          <DialogDescription>
            将取消 {count} 个备货单。官方仅允许待接单/待接发货早期状态取消，送货后的单会失败并展示原因。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
            再想想
          </Button>
          <Button
            variant="destructive"
            disabled={pending}
            onClick={() => {
              setPending(true)
              onConfirm()
            }}
          >
            {pending && <DashRing className="size-4" />}
            确认取消
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
