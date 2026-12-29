"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { CircleAlert, CircleCheck, Filter, Send, Truck, Zap } from "lucide-react"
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
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { Progress } from "@/components/ui/progress"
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
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  getStockableProductsAction,
  batchApplyTemuStockingAction,
  autoStockingLinkAction,
  type TemuStockableRow,
} from "@/server/actions/temu-fulfillment"
import { addShipStagingAction } from "@/server/actions/temu-ship"
import { getStopReplenishLinksAction } from "@/server/actions/temu"
import { loadInvRef, loadPurchaseView, purchaseRequestError } from "./purchase-query"
import { canJoinStage, prepareJoinRows, type PurchaseInventory } from "@/lib/temu/purchase-orders"
import { needsStockProbe, stockLocked, type ProbeState, type StockStatus } from "@/lib/temu/stocking"
import { EmptyHint } from "@/components/temu/products-table"
import { TruncTip } from "@/components/temu/trunc-tip"
import { TableSkeletonRows } from "@/components/temu/table-skeleton"
import { ConfirmDialog } from "@/components/shared/confirm-dialog"
import { temuImageSrc } from "@/lib/temu/image"

/**
 * 自动操作双弹窗（备货 Tab 工具栏「自动操作」入口）：
 * - AutoApplyDialog 自动申报备货：在售链接按近7日销量降序 → 大数值探测官方上限（错误
 *   文案解析）回填申报量并自动勾选 → 手改（≤上限，0 锁定）→ 筛选（上限<X 取消勾选）→
 *   批量申报（仅勾选行，逐行进度、可中止，限频后手动继续）
 * - AutoJoinDialog 批量加入发货：可加入发货台的备货单（已接单+官方可加入标记+常规备货，
 *   默认全选）→ 一键加入发货台（逐块进度+可中止；2026-11-05 口径：不再自动创建发货单
 *   ——发货数/包裹/发货仓库在发货台创建视图里可控）→ 全部完成后跳转「发货」页·发货台
 * 两者均支持全部店铺视图：行级携带店铺归属，写操作按 storeId 分组逐店调用。
 * 2026-11-12 口径：停止补货（商品信息页本地标记）与本地库存=0 的行不再隐藏——置顶显示、
 * 不可勾选（可申报上限/库存核对列徽标提示原因，保证用户可见不可操作），主表手动操作不受影响。
 */

/** 店铺简要（page 侧 enabledStores 透传；全部店铺扇出用） */
export interface AutoStockStore {
  id: string
  name: string
}

/** 弹窗内滚动容器 + sticky 表头公共口径：
 *  - scrollbar-hide 隐藏滚动条（保留滚动）
 *  - DialogContent 必须 overflow-y-hidden 覆盖基类 overflow-y-auto（tailwind-merge 同组覆盖），
 *    否则外层弹窗与内层表格双层滚动导致 sticky 表头错位、行内容从头缘露出
 *  - th 自身加实色 bg-muted（基类只挂 thead，避免 thead/th 子像素缝隙透出内容）
 *  - transform-gpu：滚动容器提升为合成层——否则懒加载图片等独立合成子层在分数设备缩放
 *    （Windows 125%/150%）下会越过 overflow 裁剪、画到 sticky 表头上方（主图列露头，实测） */
const DIALOG_SCROLL_CLS =
  "min-h-0 flex-1 overflow-auto scrollbar-hide rounded-md border transform-gpu"
/** thead 上探 12px 同色阴影：分数设备缩放下 sticky 表头背景顶边与容器裁剪边有取整缝隙，
 *  表体像素会从缝里露出（主线程绘制，不依赖合成层，任何缩放下都填缝）；
 *  scrollTop=0 时 thead 贴内容顶、阴影全被容器裁剪不可见。仅弹窗口径——页级表
 *  未滚动时 thead 上方有其他内容，加阴影会覆盖上方元素，不可加。
 *  注意直接工具类（无 [&_thead]: 变体）：本类挂在 thead 自身，变体会去找后代 thead 永不匹配。 */
const DIALOG_HEADER_CLS = `${TEMU_TABLE_HEADER_CLASS} [&_th]:bg-muted [box-shadow:0_-12px_0_0_var(--color-muted)]`
const DIALOG_CONTENT_CLS = "flex max-h-[85vh] flex-col overflow-y-hidden sm:max-w-3xl"

/** 表头三态全选 Checkbox（作用域=传入行键集合） */
function SelectAllCheckbox({
  allChecked,
  someChecked,
  onToggle,
}: {
  allChecked: boolean
  someChecked: boolean
  onToggle: () => void
}) {
  return (
    <Checkbox
      checked={allChecked}
      indeterminate={!allChecked && someChecked}
      onCheckedChange={onToggle}
      aria-label="全选当前列表"
    />
  )
}

/** 行级状态图标（圆形图标口径，同 EmptyHint 一族）：处理中（旋转加载）/
 *  成功（CircleCheck，悬停发货单号）/ 失败（CircleAlert，悬停官方错误原文，
 *  标识用 SKC ID / 子单号不用商品名） */
function StatusIconCell({
  status,
  rowKey,
  processing,
}: {
  status: { ok: boolean; deliveryOrderSn?: string; error?: string } | undefined
  rowKey: string
  /** 属于当前正在提交的块（旋转加载图标，逐块聚焦） */
  processing?: boolean
}) {
  if (processing) return <DashRing className="size-3.5 text-muted-foreground" aria-label="处理中" />
  if (!status) return <span className="text-muted-foreground">—</span>
  if (status.ok)
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger className="cursor-default">
            <CircleCheck className="size-3.5 text-emerald-600 dark:text-emerald-400" />
          </TooltipTrigger>
          {status.deliveryOrderSn && (
            <TooltipContent>发货单 {status.deliveryOrderSn}</TooltipContent>
          )}
        </Tooltip>
      </TooltipProvider>
    )
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger className="cursor-default">
          <CircleAlert className="size-3.5 text-red-600 dark:text-red-400" />
        </TooltipTrigger>
        <TooltipContent className="max-w-72 break-all">
          {rowKey}：{status.error ?? "未知原因"}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/* ─── 弹窗1：自动申报备货 ─── */

/** 单链接探测结果：max=各 SKU 上限最小值（null=解析失败），error=探测调用失败原因 */
interface ProbeLimit extends ProbeState {
  perSku: Array<{ skuId: string; maxQuantity: number | null }>
  error?: string
}

/** 行 = 在售链接 + 店铺归属（全部店铺视图跨店合并） */
interface StockRow extends TemuStockableRow {
  storeId: string
  storeName: string
}

export function AutoApplyDialog({
  store,
  stores,
  onClose,
  onApplied,
}: {
  /** 选中具体店铺；缺省=全部店铺（stores 扇出合并） */
  store?: string
  stores: AutoStockStore[]
  onClose: () => void
  /** 任一申报成功后回调（父层刷新备货单列表） */
  onApplied: () => void
}) {
  const [rows, setRows] = React.useState<StockRow[]>([])
  const [invMap, setInvMap] = React.useState<PurchaseInventory>({})
  /** 停止补货链接集合（商品信息页设置菜单打的本地标记；集合含全部店）：行禁选+置顶 */
  const [stoppedSkcs, setStoppedSkcs] = React.useState<Set<string>>(new Set())
  const [error, setError] = React.useState<string | null>(null)
  const [partialErrors, setPartialErrors] = React.useState<Array<{ store: string; error: string }>>([])
  const [loading, setLoading] = React.useState(true)
  const [q, setQ] = React.useState("")
  /** 探测上限（行键 → 结果；无记录=未探测。行键=storeId:skcId，跨店同 skcId 不串行） */
  const [limits, setLimits] = React.useState<Record<string, ProbeLimit>>({})
  const [quantities, setQuantities] = React.useState<Record<string, string>>({})
  /** 勾选行（行键；探测出正上限自动勾选，联动批量申报） */
  const [selected, setSelected] = React.useState<Set<string>>(new Set())
  /** 用户明确取消的行（手动取消勾选 / 筛选取消 / 取消全选）：重新探测不再自动勾选
   *  复活（只回填上限），手动重新勾选或全选时移除——保证「取消勾选后数量随之删减」
   *  的口径在二次探测后依然成立 */
  const excludedRef = React.useRef(new Set<string>())
  const [probing, setProbing] = React.useState(false)
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null)
  const [cursor, setCursor] = React.useState(-1)
  /** 批量申报逐行结果（行键 → 成功/失败，悬停官方错误原文） */
  const [statusBySkc, setStatusBySkc] = React.useState<Record<string, StockStatus>>({})
  const [notice, setNotice] = React.useState("")
  const [cooldown, setCooldown] = React.useState(0)
  const coolUntil = React.useRef(0)
  const [review, setReview] = React.useState("")
  const running = React.useRef(false)
  React.useEffect(() => {
    if (!cooldown) return
    const timer = setTimeout(() => setCooldown(Math.max(0, Math.ceil((coolUntil.current - Date.now()) / 1000))), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])
  const [filterOpen, setFilterOpen] = React.useState(false)
  const [filterValue, setFilterValue] = React.useState("")
  const [applying, setApplying] = React.useState(false)
  const [confirming, setConfirming] = React.useState(false)
  /** 中止标记：关闭弹窗/点「中止」后不再继续逐链接探测或后续申报块 */
  const abortedRef = React.useRef(false)
  /** 一次只提交一个链接，暂停时其余行仍为未提交。 */
  const [applyProgress, setApplyProgress] = React.useState<{ done: number; total: number } | null>(null)
  const [processingSkc, setProcessingSkc] = React.useState("")

  /** 行唯一键（店+SKC）：本地唯一键是 (store_id, skc_id)，全部店铺视图同 skcId
   *  双落（历史 token 错绑残留）时勾选/数量/状态互不串行 */
  const rowKey = (r: { storeId: string; productSkcId: string }) => `${r.storeId}:${r.productSkcId}`
  const isLocked = (row: StockRow) => stockLocked(limits[rowKey(row)], statusBySkc[rowKey(row)])
  const blocked = !!review || cooldown > 0
  const busy = probing || applying

  function pause(row: StockRow, result: Pick<StockStatus, "issue" | "error" | "retryAfterMs">) {
    if (result.retryAfterMs) {
      coolUntil.current = Date.now() + result.retryAfterMs
      setCooldown(Math.ceil(result.retryAfterMs / 1000))
    }
    if (result.issue === "uncertain") {
      setReview(`${row.storeName} · SKC ${row.productSkcId} 结果待核实。${result.error ?? ""} 请先核对备货单，切勿重复提交。`)
    }
    if (result.issue === "limited") return "TEMU 限频，已暂停"
    if (result.issue === "uncertain") return "结果待核实，已暂停"
    if (result.issue === "paused") return result.error ?? "请求未发送，已暂停"
    return ""
  }

  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        // 全部在售链接（不预筛 canPurchase——可申报与否交给探测上限判断）；
        // 全部店铺视图逐店扇出（本地 DB 读、无需 token），失败店收部分失败横幅
        const all: StockRow[] = []
        const partials: Array<{ store: string; error: string }> = []
        if (store) {
          const r = await getStockableProductsAction({ store, onlyCanPurchase: false })
          if (!r.ok) {
            setError(r.error)
            return
          }
          const name = stores.find((s) => s.id === store)?.name ?? ""
          all.push(...r.rows.map((x) => ({ ...x, storeId: store, storeName: name })))
        } else {
          const results = await Promise.all(
            stores.map(async (s) => ({
              s,
              r: await getStockableProductsAction({ store: s.id, onlyCanPurchase: false })
                .catch(err => ({ ok: false as const, error: purchaseRequestError(err) })),
            })),
          )
          for (const { s, r } of results) {
            if (!r.ok) partials.push({ store: s.name, error: r.error })
            else all.push(...r.rows.map((x) => ({ ...x, storeId: s.id, storeName: s.name })))
          }
        }
        if (cancelled) return
        // 库存联动：有 SKU 明细且带货号的链接才入列（本地库存=0 与停止补货行不
        // 隐藏——置顶禁选，可申报上限列徽标提示，保证用户可见不可操作）
        const eligible = all.filter((x) => x.skus.length > 0 && !!x.productSn)
        // 跨店同 skcId 双落（历史 token 错绑残留）只保留 lastSeenAt 最新行——
        // 残留治理前的显示兜底，防止同一物理链接出现两行
        const freshest = new Map<string, StockRow>()
        for (const x of eligible) {
          const cur = freshest.get(x.productSkcId)
          if (!cur || new Date(x.lastSeenAt).getTime() > new Date(cur.lastSeenAt).getTime()) {
            freshest.set(x.productSkcId, x)
          }
        }
        const deduped = [...freshest.values()]
        setPartialErrors(partials)
        if (partials.length && partials.length === stores.length) {
          setError("在售链接加载失败，请根据上方提示处理后重试")
          return
        }
        const [ref, stopped] = await Promise.all([
          loadInvRef(store, deduped.map((x) => x.productSn)),
          getStopReplenishLinksAction(),
        ])
        if (cancelled) return
        setStoppedSkcs(new Set(stopped.skcIds))
        setRows(deduped)
        setInvMap(ref)
      } catch (err) {
        if (!cancelled) setError(purchaseRequestError(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
      abortedRef.current = true
    }
  }, [store, stores])

  const kw = q.trim().toLowerCase()
  const visibleRows = kw
    ? rows.filter(
        (r) =>
          r.productName?.toLowerCase().includes(kw) ||
          r.productSn?.toLowerCase().includes(kw) ||
          r.productSkcId.toLowerCase().includes(kw),
      )
    : rows

  /** 行禁选原因：停止补货（商品信息页本地标记）优先于本地库存=0；null=可选 */
  const blockReason = (r: StockRow): "stopped" | "nostock" | null => {
    if (stoppedSkcs.has(r.productSkcId)) return "stopped"
    if ((invMap[r.productSn ?? ""]?.totalQty ?? 0) <= 0) return "nostock"
    return null
  }
  const rankOf = (r: StockRow) => {
    const b = blockReason(r)
    return b === "stopped" ? 0 : b === "nostock" ? 1 : 2
  }
  // 展示排序：禁选行置顶（停止补货 → 已无库存），可选行维持销量降序（保证可见不可操作）
  const orderedRows = [...visibleRows].sort((a, b) => rankOf(a) - rankOf(b))
  const eligible = orderedRows.filter(r => blockReason(r) == null)
  const probeTargets = eligible.filter(r => needsStockProbe(limits[rowKey(r)], statusBySkc[rowKey(r)]))

  // 禁选口径异步晚到（停止补货集合/库存引用后到）时，探测期自动勾选的行可能已变
  // 禁选——到位后修剪勾选集，消除「禁选行仍计数」的 footer 虚高（提交另有
  // applicable 硬过滤兜底，此处只管展示口径；同 AutoJoinDialog）
  React.useEffect(() => {
    setSelected((s) => {
      if (s.size === 0) return s
      const n = new Set(s)
      let changed = false
      for (const r of rows) {
        if (n.has(rowKey(r)) && blockReason(r) != null) {
          n.delete(rowKey(r))
          changed = true
        }
      }
      return changed ? n : s
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, stoppedSkcs, invMap])

  /** 可勾选行（停止补货/本地库存=0 禁选；探测出上限 0 的行申报无意义，同样禁用勾选） */
  const checkableRows = visibleRows.filter(
    (r) => blockReason(r) == null && !isLocked(r) && limits[rowKey(r)]?.max !== 0,
  )
  const allChecked = checkableRows.length > 0 && checkableRows.every((r) => selected.has(rowKey(r)))
  const someChecked = checkableRows.some((r) => selected.has(rowKey(r)))

  // 部分勾选（半选「-」态）或全选时点击 = 取消全部（同 TEMU 主表/库存面板口径）
  const toggleAll = () => {
    if (busy) return
    setSelected((s) => {
      const n = new Set(s)
      if (allChecked || someChecked) {
        // 取消全部：取消的行记入排除集，重探测不复活
        checkableRows.forEach((r) => {
          n.delete(rowKey(r))
          excludedRef.current.add(rowKey(r))
        })
      } else {
        // 全选：清除这些行的排除标记
        checkableRows.forEach((r) => {
          n.add(rowKey(r))
          excludedRef.current.delete(rowKey(r))
        })
      }
      return n
    })
  }

  /** 从可见行中只取失败或尚未探测的链接，成功上限（含 0）与手填量原样保留。 */
  const probeAll = async () => {
    if (blocked || running.current || !probeTargets.length) return
    running.current = true
    abortedRef.current = false
    setNotice("")
    setProbing(true)
    setProgress({ done: 0, total: probeTargets.length })
    let reason = ""
    let done = 0
    let failed = 0
    try {
      for (const row of probeTargets) {
        if (abortedRef.current) { reason = "探测已中止"; break }
        const key = rowKey(row)
        setCursor(orderedRows.indexOf(row))
        let limit: ProbeLimit & { retryAfterMs?: number }
        try {
          const r = await autoStockingLinkAction({
            store: row.storeId,
            productSkcId: Number(row.productSkcId),
            productName: row.productName ?? undefined,
            skuIds: row.skus.map(s => s.skuId),
            minQuantity: 1,
            probeQuantity: 100_000,
            dryRun: true,
          })
          if (!r.ok) {
            limit = { max: null, perSku: [], error: r.error, issue: r.issue, retryAfterMs: r.retryAfterMs }
          } else if (r.result.rollbackNote) {
            limit = { max: null, perSku: [], error: r.result.rollbackNote,
              issue: r.result.rolledBack ? "rolledBack" : "uncertain" }
          } else {
            const perSku = r.result.skuLimits
            const valid = perSku.length === row.skus.length && perSku.every(s => s.maxQuantity != null)
            limit = { max: valid ? Math.min(...perSku.map(s => s.maxQuantity!)) : null, perSku }
          }
        } catch (err) {
          limit = { max: null, perSku: [], error: purchaseRequestError(err, true), issue: "uncertain" }
        }
        setLimits(prev => ({ ...prev, [key]: limit }))
        if (limit.max == null) failed++
        if (limit.max != null && limit.max > 0) {
          const value = String(limit.max)
          setQuantities(prev => ({ ...prev, [key]: value }))
        }
        const select = !!limit.max && !excludedRef.current.has(key)
        setSelected(prev => {
          const n = new Set(prev)
          if (select) n.add(key)
          else n.delete(key)
          return n
        })
        setProgress({ done: ++done, total: probeTargets.length })
        reason = pause(row, limit)
        if (reason) break
      }
      const summary = `${reason || "本轮探测完成"} · 成功 ${done - failed} · 失败 ${failed} · 未探测 ${probeTargets.length - done}`
      setNotice(summary)
      if (reason || failed) toast.warning(summary)
      else toast.success(summary)
    } finally {
      running.current = false
      setCursor(-1)
      setProbing(false)
      setProgress(null)
    }
  }

  /** 筛选：可申报上限 < X 的行自动取消勾选（需先探测） */
  const applyFilter = () => {
    const x = Math.round(Number(filterValue))
    if (!Number.isFinite(x) || x < 1) {
      toast.error("请输入 ≥1 的整数")
      return
    }
    const toRemove = rows.filter(
      (r) => selected.has(rowKey(r)) && (limits[rowKey(r)]?.max ?? 0) < x,
    )
    setSelected((s) => {
      const n = new Set(s)
      toRemove.forEach((r) => {
        n.delete(rowKey(r))
        excludedRef.current.add(rowKey(r))
      })
      return n
    })
    setFilterOpen(false)
    toast.success(`已取消勾选可申报上限小于 ${x} 的 ${toRemove.length} 行`)
  }

  /** 数量有效性：探测出正上限且 1 ≤ 值 ≤ 上限 */
  const qtyState = (row: StockRow): { valid: boolean; value: number } | null => {
    const lim = limits[rowKey(row)]
    if (!lim || lim.max == null || lim.max <= 0) return null
    const v = Number(quantities[rowKey(row)])
    if (!Number.isSafeInteger(v) || v < 1 || v > lim.max) return { valid: false, value: v }
    return { valid: true, value: v }
  }

  /** 提交前再次检查可补货状态、勾选、数量以及上次申报结果。 */
  const applicable = orderedRows.filter(
    (r) => blockReason(r) == null && !isLocked(r) && selected.has(rowKey(r)) && qtyState(r)?.valid,
  )

  /** footer「已勾选」计数限定当前筛选可见行（与 applicable 同基），避免搜索隐藏行
   *  计入 selected 导致「取消勾选后数量不减」的误读 */
  const visibleChecked = visibleRows.filter((r) => selected.has(rowKey(r))).length

  const runApply = async () => {
    if (blocked || running.current || !applicable.length) return
    running.current = true
    abortedRef.current = false
    setNotice("")
    setApplying(true)
    const total = applicable.length
    setApplyProgress({ done: 0, total })
    let done = 0
    let okCount = 0
    let reason = ""
    try {
      for (const row of applicable) {
        if (abortedRef.current) { reason = "已中止申报"; break }
        const key = rowKey(row)
        setProcessingSkc(key)
        let status: StockStatus
        try {
          const r = await batchApplyTemuStockingAction({ store: row.storeId, items: [{
            productSkcId: Number(row.productSkcId),
            skuIds: row.skus.map(s => s.skuId),
            quantity: qtyState(row)!.value,
          }] })
          status = !r.ok ? { ok: false, error: r.error, issue: "paused" } :
            r.results[0] ?? { ok: false, error: "未收到申报回执", issue: "uncertain" }
        } catch (err) {
          status = { ok: false, error: purchaseRequestError(err, true), issue: "uncertain" }
        }
        setStatusBySkc(prev => ({ ...prev, [key]: status }))
        if (status.ok) okCount++
        if (stockLocked(undefined, status)) {
          setSelected(prev => {
            const n = new Set(prev)
            n.delete(key)
            return n
          })
        }
        setApplyProgress({ done: ++done, total })
        reason = pause(row, status)
        if (reason) break
      }
      const summary = `${reason || "本轮申报完成"} · 成功 ${okCount} · 未成功 ${done - okCount} · 未提交 ${total - done}`
      setNotice(summary)
      if (reason || done !== okCount) toast.warning(summary)
      else toast.success(summary)
      if (okCount > 0) onApplied()
    } finally {
      running.current = false
      setProcessingSkc("")
      setApplyProgress(null)
      setApplying(false)
    }
  }

  const doneCount = Object.keys(statusBySkc).length
  const okDone = Object.values(statusBySkc).filter(s => s.ok).length
  const uncertain = Object.values(statusBySkc).filter(s => s.issue === "uncertain").length

  return (
    <>
    <Dialog
      open
      onOpenChange={(v, details) => {
        if (!v && busy) {
          // 探测中（可能触发官方创建+回滚）/申报中拦截关闭，避免后台继续调用
          details.cancel()
          toast.warning(probing ? "探测执行中，请先「中止」或等待完成" : "批量申报执行中，请先「中止」或等待完成")
          return
        }
        if (!v) onClose()
      }}
    >
      <DialogContent className={DIALOG_CONTENT_CLS}>
        <DialogHeader>
          <DialogTitle>自动申报备货（{rows.length} 个在售链接）</DialogTitle>
          <DialogDescription>
            获取可申报量会对当前列表中可补货的链接逐个尝试真实申报（每个 SKU 10 万件），从平台回复读取上限。若平台受理，将尝试自动取消。
            继续探测只处理失败和未探测的链接。正式申报仅提交已勾选且数量有效的行。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="h-8 w-52 text-xs"
            placeholder="搜索商品名 / 货号 / SKC"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            disabled={busy}
          />
          {probing ? (
            <>
              <Progress
                value={progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0}
                aria-label="探测进度"
                className="min-w-24 max-w-40 flex-1"
              />
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {progress ? `${progress.done}/${progress.total}` : ""}
              </span>
              <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => (abortedRef.current = true)}>
                中止
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" className="h-8 text-xs" disabled={blocked || busy || loading || probeTargets.length === 0} onClick={probeAll}>
                <Zap className="size-4" />
                {Object.keys(limits).length ? "继续探测" : "获取可申报量"}（{probeTargets.length}）
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                disabled={busy || Object.keys(limits).length === 0}
                onClick={() => {
                  setFilterValue("")
                  setFilterOpen(true)
                }}
              >
                <Filter className="size-4" /> 筛选
              </Button>
            </>
          )}
        </div>

        {notice && <p role="status" className="text-xs text-muted-foreground">
          {notice}{cooldown > 0 && ` · ${cooldown} 秒后可手动继续`}
        </p>}
        {review && <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs break-all text-destructive">{review}</p>}
        {partialErrors.length > 0 && (
          <p className="rounded-md bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-400">
            部分店铺加载失败：{partialErrors.map((e) => `${e.store}（${e.error}）`).join("；")}
          </p>
        )}

        <div className={DIALOG_SCROLL_CLS}>
          <table className="w-full caption-bottom text-xs">
            <TableHeader className={DIALOG_HEADER_CLS}>
              <TableRow>
                <TableHead className="w-8">
                  <SelectAllCheckbox allChecked={allChecked} someChecked={someChecked} onToggle={toggleAll} />
                </TableHead>
                <TableHead className="w-14">主图</TableHead>
                <TableHead className="w-24">货号</TableHead>
                <TableHead className="w-20">近7日销量</TableHead>
                <TableHead className="w-20">本地库存</TableHead>
                <TableHead className="w-24">可申报上限</TableHead>
                <TableHead className="w-28">申报数量</TableHead>
                <TableHead className="w-20">状态</TableHead>
                {!store && <TableHead className="w-24">店铺</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && visibleRows.length === 0 && <TableSkeletonRows rows={3} colSpan={store ? 8 : 9} />}
              {!loading && visibleRows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={store ? 8 : 9} className="h-20 text-center text-muted-foreground">
                    {error ?? "暂无符合条件的在售链接"}
                  </TableCell>
                </TableRow>
              )}
              {orderedRows.map((r, i) => {
                const lim = limits[rowKey(r)]
                const qs = qtyState(r)
                const over = qs != null && !qs.valid
                const locked = isLocked(r) || !lim || lim.max == null || lim.max <= 0
                const block = blockReason(r)
                return (
                  <TableRow
                    key={rowKey(r)}
                    className={
                      i === cursor || processingSkc === rowKey(r) ? "bg-primary/5" : undefined
                    }
                  >
                    <TableCell>
                      <Checkbox
                        checked={selected.has(rowKey(r))}
                        disabled={busy || isLocked(r) || block != null || lim?.max === 0}
                        onCheckedChange={() =>
                          setSelected((s) => {
                            const n = new Set(s)
                            if (n.has(rowKey(r))) {
                              n.delete(rowKey(r))
                              excludedRef.current.add(rowKey(r))
                            } else {
                              n.add(rowKey(r))
                              excludedRef.current.delete(rowKey(r))
                            }
                            return n
                          })
                        }
                        aria-label="选择"
                      />
                    </TableCell>
                    <TableCell>
                      {/* 图片打开即解码（勿 lazy）：lazy 图滚动进视口时异步解码获独立合成层，分数缩放下会越界画到 sticky 表头上方 */}
                      {r.mainImageUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={temuImageSrc(r.mainImageCosUrl, r.mainImageUrl)}
                          alt=""
                          className="size-9 rounded object-cover"
                        />
                      ) : (
                        <div className="size-9 rounded bg-muted" />
                      )}
                    </TableCell>
                    <TableCell className="max-w-24 truncate font-mono">{r.productSn ?? <EmptyHint />}</TableCell>
                    <TableCell className="tabular-nums">{r.last7DaysSalesVolume ?? <EmptyHint />}</TableCell>
                    <TableCell className="tabular-nums">{invMap[r.productSn ?? ""]?.totalQty ?? <EmptyHint />}</TableCell>
                    <TableCell>
                      {(() => {
                        // 禁选行徽标提示原因（置顶展示，保证用户可见不可操作）
                        if (block === "stopped")
                          return (
                            <TooltipProvider>
                              <Tooltip>
                                <TooltipTrigger className="cursor-default">
                                  <Badge className="rounded-[4px] bg-red-500/15 px-1 text-[10px] text-red-700 dark:text-red-400">
                                    停止补货
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent>
                                  该链接已设为停止补货（商品信息页可取消），不可申报
                                </TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          )
                        if (block === "nostock")
                          return (
                            <TooltipProvider>
                              <Tooltip>
                                <TooltipTrigger className="cursor-default">
                                  <Badge className="rounded-[4px] bg-muted px-1 text-[10px] text-muted-foreground">
                                    已无库存
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent>本地库存为 0，请先入库后再申报</TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          )
                        if (!lim)
                          return (
                            <Badge className="rounded-[4px] bg-muted px-1 text-[10px] text-muted-foreground">未探测</Badge>
                          )
                        if (lim.error)
                          return (
                            <TooltipProvider>
                              <Tooltip>
                                <TooltipTrigger className="cursor-default">
                                  <Badge className="rounded-[4px] bg-red-500/15 px-1 text-[10px] text-red-700 dark:text-red-400">
                                    {lim.issue === "limited" ? "平台限频" : lim.issue === "uncertain" ? "待核实" :
                                      lim.issue === "rolledBack" ? "已自动取消" : "探测失败"}
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent className="max-w-64 break-all">{lim.error}</TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          )
                        if (lim.max === 0)
                          return (
                            <TooltipProvider>
                              <Tooltip>
                                <TooltipTrigger className="cursor-default">
                                  <Badge className="rounded-[4px] bg-red-500/15 px-1 text-[10px] text-red-700 dark:text-red-400">
                                    不可申报
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent>官方返回可申报上限为 0，当前不可申报</TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          )
                        if (lim.max == null)
                          return (
                            <TooltipProvider>
                              <Tooltip>
                                <TooltipTrigger
                                  className="cursor-default text-amber-600 dark:text-amber-400"
                                  aria-label="未能解析上限"
                                >
                                  <CircleAlert className="size-3.5" />
                                </TooltipTrigger>
                                <TooltipContent className="text-xs">
                                  官方错误文案未能解析出该 SKU 的可申报上限，可重新探测
                                </TooltipContent>
                              </Tooltip>
                            </TooltipProvider>
                          )
                        return (
                          <TooltipProvider>
                            <Tooltip>
                              <TooltipTrigger className="cursor-default tabular-nums">{lim.max}</TooltipTrigger>
                              <TooltipContent className="max-w-72">
                                各 SKU 上限：
                                {lim.perSku.map((s) => `${s.skuId}:${s.maxQuantity ?? "?"}`).join("、")}
                              </TooltipContent>
                            </Tooltip>
                          </TooltipProvider>
                        )
                      })()}
                    </TableCell>
                    <TableCell>
                      <Input
                        className={`h-7 w-20 text-xs tabular-nums ${over ? "border-red-500 focus-visible:ring-red-500" : ""}`}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={lim?.max ?? undefined}
                        value={quantities[rowKey(r)] ?? "0"}
                        disabled={busy || locked}
                        onChange={(e) =>
                          setQuantities((s) => ({ ...s, [rowKey(r)]: e.target.value }))
                        }
                        aria-label="申报数量"
                      />
                    </TableCell>
                    <TableCell>
                      <StatusIconCell
                        status={statusBySkc[rowKey(r)]}
                        rowKey={`${store ? "" : `${r.storeName} · `}SKC ${r.productSkcId}`}
                        processing={processingSkc === rowKey(r)}
                      />
                    </TableCell>
                    {!store && (
                      <TableCell className="max-w-24 truncate text-xs">{r.storeName || <EmptyHint />}</TableCell>
                    )}
                  </TableRow>
                )
              })}
            </TableBody>
          </table>
        </div>

        <DialogFooter className="items-center gap-2">
          <span className="mr-auto text-xs text-muted-foreground">
            {doneCount > 0
              ? `申报结果：成功 ${okDone} / 失败 ${doneCount - okDone - uncertain} / 待核实 ${uncertain}`
              : applicable.length > 0
                ? `已勾选 ${visibleChecked} 行，其中 ${applicable.length} 行数量有效待申报`
                : "勾选并探测后按「批量申报」提交（数量需 ≤ 可申报上限）"}
          </span>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
            关闭
          </Button>
          {applying ? (
            // 批量申报执行中：同「获取可申报量」探测口径——进度条 + done/total + 中止
            <>
              <Progress
                value={applyProgress && applyProgress.total > 0 ? Math.round((applyProgress.done / applyProgress.total) * 100) : 0}
                aria-label="申报进度"
                className="min-w-24 max-w-40"
              />
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {applyProgress ? `${applyProgress.done}/${applyProgress.total}` : ""}
              </span>
              <Button variant="outline" size="sm" onClick={() => (abortedRef.current = true)}>
                中止
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              disabled={blocked || busy || applicable.length === 0}
              onClick={() => setConfirming(true)}
            >
              <Send className="size-4" />
              批量申报（{applicable.length}）
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>

    {confirming && (
      <ConfirmDialog
        open
        onOpenChange={(v) => !v && setConfirming(false)}
        title="确认批量申报"
        description={`将依次向官方申报 ${applicable.length} 个勾选链接的备货（每 SKU 按所填数量）。官方校验失败的单会在状态列逐行展示原因。`}
        confirmText="开始申报"
        pending={applying}
        onConfirm={() => {
          setConfirming(false)
          runApply()
        }}
      />
    )}

    {filterOpen && (
      <Dialog open onOpenChange={(v) => !v && setFilterOpen(false)}>
        <DialogContent className="sm:max-w-[360px]">
          <DialogHeader>
            <DialogTitle>筛选取消勾选</DialogTitle>
            <DialogDescription>
              可申报上限小于 X 的行将自动取消勾选（需先「获取可申报量」）。输入 X：
            </DialogDescription>
          </DialogHeader>
          <Input
            className="h-8 text-xs"
            inputMode="numeric"
            min={1}
            placeholder="如 100"
            value={filterValue}
            onChange={(e) => setFilterValue(e.target.value)}
            aria-label="筛选阈值 X"
          />
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setFilterOpen(false)}>
              取消
            </Button>
            <Button size="sm" onClick={applyFilter}>
              确认
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )}
    </>
  )
}

/* ─── 弹窗2：批量加入发货（原自动创建发货，2026-11-05 改只入发货台不自动创建） ─── */

export function AutoJoinDialog({
  store,
  stores,
  app,
  onClose,
  onCreated,
}: {
  /** 与备货列表共用所选主体的启用店铺，保留行级店铺归属。 */
  store?: string
  stores: AutoStockStore[]
  app?: string
  onClose: () => void
  /** 任一备货单加入成功后回调（父层刷新备货单列表） */
  onCreated: () => void
}) {
  const router = useRouter()
  const [{ rows, shortageRows }, setList] = React.useState<ReturnType<typeof prepareJoinRows>>({
    rows: [], shortageRows: [],
  })
  const [error, setError] = React.useState<string | null>(null)
  const [partialErrors, setPartialErrors] = React.useState<Array<{ store: string; error: string }>>([])
  const [loading, setLoading] = React.useState(true)
  /** 勾选行（子单号；初始默认全选，批量加入仅提交勾选行） */
  const [selected, setSelected] = React.useState<Set<string>>(new Set())
  const [queryProgress, setQueryProgress] = React.useState("")
  const [hasMore, setHasMore] = React.useState(false)
  /** 加入结果（子单号 → 成功 / 失败原因） */
  const [statusBySn, setStatusBySn] = React.useState<Record<string, { ok: boolean; deliveryOrderSn?: string; error?: string }>>({})
  const [applying, startApplying] = React.useTransition()
  const [confirming, setConfirming] = React.useState(false)
  /** 批量加入进度（按单计）与当前正在提交块内的子单号（行高亮 + 状态列旋转图标） */
  const [applyProgress, setApplyProgress] = React.useState<{ done: number; total: number } | null>(null)
  const [processingSns, setProcessingSns] = React.useState<Set<string>>(new Set())
  /** 中止标记：点「中止」后不再继续后续块（块间生效，已提交块不回滚） */
  const abortedRef = React.useRef(false)

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    // 重新查询期间和查询失败后，不允许提交上一轮的店铺或勾选项。
    setLoading(true)
    setList({ rows: [], shortageRows: [] })
    setSelected(new Set())
    setConfirming(false)
    setStatusBySn({})
    setPartialErrors([])
    setError(null)
    setQueryProgress("")
    setHasMore(false)
    void (async () => {
      try {
        // 可加入发货台 = 已接单待发货(status=1) + 官方可加入发货台标记 + 常规备货
        // （海外备货勿创建/发货——顶部红色横幅警示，弹窗备货类型筛选固定常规且海外禁选）
        const r = await loadPurchaseView({
          store, stores, app, status: "todo", stockingType: 0, signal,
          onErrors: setPartialErrors, onProgress: setQueryProgress,
        })
        if (signal.aborted) return
        setQueryProgress("")
        setHasMore(!!r.hasMore || r.total > r.rows.length)
        setPartialErrors(r.errors)
        if (r.error) {
          setError(r.error)
          return
        }
        const candidates = r.rows.filter(canJoinStage)
        const [ref, stopped] = await Promise.all([
          loadInvRef(store, candidates.map((x) => x.productSn), signal),
          getStopReplenishLinksAction(),
        ])
        if (signal.aborted) return
        const list = prepareJoinRows(candidates, ref, new Set(stopped.skcIds))
        setList(list)
        setSelected(new Set(list.rows.filter(r => !r.block && !r.shortage).map(r => r.subPurchaseOrderSn)))
      } catch (err) {
        if (!signal.aborted) setError(purchaseRequestError(err))
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    })()
    return () => {
      controller.abort()
      abortedRef.current = true
    }
  }, [store, stores, app])

  // 禁选行置顶。中止后重新开始时，已经加入成功的子单不能再次提交。
  const rankOf = (r: typeof rows[number]) => r.block === "stopped" ? 0 : r.block === "nostock" ? 1 : 2
  const orderedRows = [...rows].sort((a, b) => rankOf(a) - rankOf(b))
  const checkableRows = rows.filter(r => !r.block && !statusBySn[r.subPurchaseOrderSn]?.ok)
  const allChecked = checkableRows.length > 0 && checkableRows.every((r) => selected.has(r.subPurchaseOrderSn))
  const someChecked = checkableRows.some((r) => selected.has(r.subPurchaseOrderSn))
  // 部分勾选（半选「-」态）或全选时点击 = 取消全部（同 TEMU 主表/库存面板口径）
  const toggleAll = () =>
    setSelected(() =>
      allChecked || someChecked
        ? new Set()
        : new Set(checkableRows.map((r) => r.subPurchaseOrderSn)),
    )

  const joinable = checkableRows.filter((r) => selected.has(r.subPurchaseOrderSn))

  const runJoin = () => {
    // 按店铺分组 → 每店 ≤20/块串行加入发货台（官方 staging.add 单次上限 50，取 20
    // 让逐块聚焦可见）；进度/中止同申报弹窗口径，逐块结果写状态列
    const groups = new Map<string, string[]>()
    for (const r of joinable) {
      const list = groups.get(r.storeId) ?? []
      list.push(r.subPurchaseOrderSn)
      groups.set(r.storeId, list)
    }
    const total = joinable.length
    abortedRef.current = false
    setApplyProgress({ done: 0, total })
    startApplying(async () => {
      let done = 0
      let okCount = 0
      let badCount = 0
      try {
        let stopped = false
        for (const [storeId, sns] of groups) {
          if (stopped) break
          for (let i = 0; i < sns.length; i += 20) {
            if (abortedRef.current) {
              stopped = true
              break
            }
            const chunk = sns.slice(i, i + 20)
            setProcessingSns(new Set(chunk))
            const r = await addShipStagingAction({ store: storeId, subPurchaseOrderSns: chunk })
            if (!r.ok) {
              toast.error(r.error, { duration: 8000 })
              setStatusBySn((prev) => {
                const n = { ...prev }
                for (const sn of chunk) n[sn] = { ok: false, error: r.error }
                return n
              })
              badCount += chunk.length
            } else {
              setStatusBySn((prev) => {
                const n = { ...prev }
                for (const sn of chunk) n[sn] = { ok: r.joined.includes(sn) }
                for (const e of r.errors) n[e.sn] = { ok: false, error: e.reason }
                return n
              })
              okCount += r.joined.length
              badCount += r.errors.length
            }
            done += chunk.length
            setApplyProgress({ done, total })
          }
        }
        if (stopped) {
          // 中止：已提交块不回滚，剩余单停留未处理，留在弹窗看结果（不自动跳发货页）
          if (okCount > 0) onCreated()
          toast.warning(`已中止加入：完成 ${done} / 共 ${total}，剩余 ${total - done} 单未提交`, { duration: 6000 })
        } else if (okCount + badCount > 0) {
          if (badCount === 0) toast.success(`已加入发货台 ${okCount} 单，请在发货台创建发货单`)
          else toast.warning(`加入完成：${okCount} 成功 / ${badCount} 失败（状态列悬停看原因）`, { duration: 8000 })
          if (okCount > 0) {
            onCreated()
            onClose()
            // 跳转发货页（默认视图=发货台，挂载即拉官方 staging 列表，新加入的备货单直接可见）
            const p = new URLSearchParams(window.location.search)
            p.set("tab", "ship")
            router.push(`?${p.toString()}`)
          }
        }
      } catch (err) {
        toast.error(purchaseRequestError(err, true), { duration: 8000 })
      } finally {
        setProcessingSns(new Set())
        setApplyProgress(null)
      }
    })
  }

  const doneCount = Object.keys(statusBySn).length
  const okDone = Object.values(statusBySn).filter((s) => s.ok).length

  return (
    <>
    <Dialog
      open
      onOpenChange={(v, details) => {
        if (!v && applying) {
          details.cancel()
          toast.warning("批量加入执行中，请先「中止」或等待完成")
          return
        }
        if (!v) onClose()
      }}
    >
      <DialogContent className={DIALOG_CONTENT_CLS}>
        <DialogHeader>
          <DialogTitle>批量加入发货（{rows.length} 个可加入单）</DialogTitle>
          <DialogDescription>
            仅列已接单待发货、官方标记可加入发货台、常规备货的备货单（默认全选；库存不足的行默认不勾选，可手动勾选）。停止补货与本地库存为
            0 的行置顶显示、不可勾选（库存核对列徽标提示原因）。一键加入发货台后自动前往「发货」页·发货台，
            在创建发货单视图里按收货仓分组创建（可调发货数/包裹/发货仓库）。海外备货请勿加入（顶部红色横幅警示）。
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2">
          {/* 仅请求常规备货，海外备货不参与批量加入。 */}
          <Select value="0" onValueChange={() => {}}>
            <SelectTrigger className="h-8 w-32 text-xs" aria-label="备货类型筛选">
              <SelectValue>常规备货</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="0">常规备货</SelectItem>
              <SelectItem value="1" disabled>
                海外备货（暂不可用）
              </SelectItem>
            </SelectContent>
          </Select>
          <span className="text-xs text-muted-foreground">加入发货台不需要物流商/重量（创建发货单/装箱时才需要）</span>
        </div>
        {loading && queryProgress && <p role="status" className="text-xs text-muted-foreground">{queryProgress}</p>}
        {!loading && hasMore && <p className="text-xs text-amber-700 dark:text-amber-400">部分订单尚未加载，本次仅处理列表内勾选的常规备货单。</p>}

        {partialErrors.length > 0 && (
          <p className="rounded-md bg-amber-500/10 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-400">
            部分店铺加载失败：{partialErrors.map((e) => `${e.store}（${e.error}）`).join("；")}
          </p>
        )}

        <div className={DIALOG_SCROLL_CLS}>
          <table className="w-full caption-bottom text-xs">
            <TableHeader className={DIALOG_HEADER_CLS}>
              <TableRow>
                <TableHead className="w-8">
                  <SelectAllCheckbox allChecked={allChecked} someChecked={someChecked} onToggle={toggleAll} />
                </TableHead>
                <TableHead className="w-14">主图</TableHead>
                <TableHead className="w-24">货号</TableHead>
                <TableHead className="w-40">子单号</TableHead>
                <TableHead className="w-28">建议 / 下单</TableHead>
                <TableHead className="w-20">本地库存</TableHead>
                <TableHead className="w-24">库存核对</TableHead>
                <TableHead className="w-20">状态</TableHead>
                {!store && <TableHead className="w-24">店铺</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && rows.length === 0 && <TableSkeletonRows rows={3} colSpan={store ? 8 : 9} />}
              {!loading && rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={store ? 8 : 9} className="h-20 text-center text-muted-foreground">
                    {error ?? "暂无可加入发货台的备货单（需已接单+可加入标记+常规备货）"}
                  </TableCell>
                </TableRow>
              )}
              {orderedRows.map((r) => {
                const { shortage, snDemand, snOrders, block } = r
                const snPending = r.ref?.pendingUnpacked ?? 0
                const joined = statusBySn[r.subPurchaseOrderSn]?.ok
                return (
                  <TableRow
                    key={r.subPurchaseOrderSn}
                    className={processingSns.has(r.subPurchaseOrderSn) ? "bg-primary/5" : undefined}
                  >
                    <TableCell>
                      <Checkbox
                        checked={!joined && selected.has(r.subPurchaseOrderSn)}
                        disabled={applying || block != null || joined}
                        onCheckedChange={() =>
                          setSelected((s) => {
                            const n = new Set(s)
                            if (n.has(r.subPurchaseOrderSn)) n.delete(r.subPurchaseOrderSn)
                            else n.add(r.subPurchaseOrderSn)
                            return n
                          })
                        }
                        aria-label="选择"
                      />
                    </TableCell>
                    <TableCell>
                      {/* 图片打开即解码（勿 lazy）：防滚动中途异步解码的合成层越界画到表头上方 */}
                      {r.productPicture ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={r.productPicture} alt="" className="size-9 rounded object-cover" />
                      ) : (
                        <div className="size-9 rounded bg-muted" />
                      )}
                    </TableCell>
                    <TableCell className="max-w-24 font-mono">
                      <TruncTip text={r.productSn ?? ""} className="max-w-24 font-mono" />
                    </TableCell>
                    <TableCell className="max-w-40 font-mono">
                      <TruncTip text={r.subPurchaseOrderSn} className="max-w-40 font-mono" />
                    </TableCell>
                    <TableCell className="whitespace-nowrap tabular-nums">
                      <span className="text-muted-foreground">建议 </span>
                      {r.adviceTotal ?? <EmptyHint />}
                      <span className="text-muted-foreground"> · 下单 </span>
                      {r.purchaseTotal ?? <EmptyHint />}
                    </TableCell>
                    <TableCell className="tabular-nums">{r.ref?.totalQty ?? <EmptyHint />}</TableCell>
                    <TableCell>
                      {/* 禁选行徽标提示原因（置顶展示，保证用户可见不可操作） */}
                      {block === "stopped" ? (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger className="cursor-default">
                              <Badge className="rounded-[4px] bg-red-500/15 px-1 text-[10px] text-red-700 dark:text-red-400">
                                停止补货
                              </Badge>
                            </TooltipTrigger>
                            <TooltipContent>
                              该链接已设为停止补货（商品信息页可取消），不可加入发货
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : block === "nostock" ? (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger className="cursor-default">
                              <Badge className="rounded-[4px] bg-muted px-1 text-[10px] text-muted-foreground">
                                已无库存
                              </Badge>
                            </TooltipTrigger>
                            <TooltipContent>本地库存为 0，请先入库或补货</TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : shortage > 0 ? (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger className="cursor-default">
                              <Badge className="rounded-[4px] bg-red-500/15 px-1 text-[10px] text-red-700 dark:text-red-400">
                                库存不足
                              </Badge>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-72">
                              该货号本列表共 {snOrders} 单、合计下单 {snDemand} 件，加上已创建未装箱 {snPending} 件，共需{" "}
                              {snDemand + snPending} 件；本地库存 {r.ref?.totalQty ?? 0} 件，缺 {shortage} 件
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : (
                        <Badge className="rounded-[4px] bg-emerald-500/15 px-1 text-[10px] text-emerald-700 dark:text-emerald-400">
                          库存充足
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <StatusIconCell
                        status={statusBySn[r.subPurchaseOrderSn]}
                        rowKey={r.subPurchaseOrderSn}
                        processing={processingSns.has(r.subPurchaseOrderSn)}
                      />
                    </TableCell>
                    {!store && (
                      <TableCell className="max-w-24 truncate text-xs">{r.storeName || <EmptyHint />}</TableCell>
                    )}
                  </TableRow>
                )
              })}
            </TableBody>
          </table>
        </div>

        <DialogFooter className="items-center gap-2">
          <span className="mr-auto text-xs text-muted-foreground">
            {doneCount > 0
              ? `加入结果：成功 ${okDone} / 失败 ${doneCount - okDone}（悬停状态列看原因）`
              : rows.length > 0
                ? shortageRows.length > 0
                  ? `已勾选 ${selected.size}/${rows.length}；${shortageRows.length} 个货号库存不足（${shortageRows.join("、")}）`
                  : `已勾选 ${selected.size}/${rows.length}，可选订单库存充足`
                : ""}
          </span>
          <Button variant="outline" size="sm" onClick={onClose} disabled={applying}>
            关闭
          </Button>
          {applying ? (
            // 批量加入执行中：同申报弹窗/探测口径——进度条 + done/total + 中止
            <>
              <Progress
                value={applyProgress && applyProgress.total > 0 ? Math.round((applyProgress.done / applyProgress.total) * 100) : 0}
                aria-label="加入进度"
                className="min-w-24 max-w-40"
              />
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {applyProgress ? `${applyProgress.done}/${applyProgress.total}` : ""}
              </span>
              <Button variant="outline" size="sm" onClick={() => (abortedRef.current = true)}>
                中止
              </Button>
            </>
          ) : (
            <Button size="sm" disabled={loading || !!error || joinable.length === 0} onClick={() => setConfirming(true)}>
              <Truck className="size-4" />
              批量加入（{joinable.length}）
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>

    {confirming && (
      <ConfirmDialog
        open
        onOpenChange={(v) => !v && setConfirming(false)}
        title="确认批量加入发货台"
        description={`将对 ${joinable.length} 个勾选的备货单执行：加入发货台，成功后自动前往「发货」页·发货台创建发货单（可调发货数/包裹/发货仓库）。${
          shortageRows.length > 0
            ? `\n注意：${shortageRows.length} 个货号库存不足（${shortageRows.join("、")}），创建发货单时可能无法足量发货。`
            : ""
        }\n官方无移出发货台接口，加入后请在「发货」页继续完成创建发货单。`}
        confirmText="开始加入"
        pending={applying}
        onConfirm={() => {
          setConfirming(false)
          runJoin()
        }}
      />
    )}
    </>
  )
}
