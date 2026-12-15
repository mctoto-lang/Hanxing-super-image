"use client"

import * as React from "react"
import { Ban, Plus, RefreshCw, TriangleAlert } from "lucide-react"
import { DashRing } from "@/components/ui/dash-ring"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { EmptyHint } from "@/components/temu/empty-hint"
import { TruncTip } from "@/components/temu/trunc-tip"
import { ZoomableImage } from "@/components/ui/zoomable-image"
import { PickupTimePicker, parsePickupSlots } from "@/components/temu/pickup-time-picker"
import { cn } from "@/lib/utils"
import {
  getShipPredictVolumeAction,
  packingMatchAction,
  type TemuLogisticsPrefItem,
  type TemuShipOrderRow,
  type TemuShipPackageInfo,
} from "@/server/actions/temu-ship"
import { defaultPickup } from "@/lib/temu/pickup-windows"
import { quoteReservationAction } from "@/server/actions/temu-reservation"
import { pickPriorityLogisticsOption } from "./ship-logistics-select"
import {
  effectivePackageCount,
  type StockProjection,
  type WarehouseGroup,
} from "./ship-auto-ship-plan"
import { GROUP_TD, GROUP_TH, WarehouseGroupCard } from "./ship-warehouse-group"
import {
  RowStatusIcon,
  type GroupRuntime,
  type InvRef,
  type Phase,
  type RowState,
} from "./ship-auto-ship-shared"

type MatchResult = Extract<Awaited<ReturnType<typeof quoteReservationAction>>, { ok: true }>

/**
 * 自动发货的收货仓分组卡片：组头为该组的发货参数（重量/体积自动回填可改、物流公司、
 * 预约取货时间、重新比价），仅展示已经核实真实包裹的单据。
 * 物流严格口径：比价结果剔除黑名单后必须命中「优先顺序」内公司，否则阻断并提供
 * 「加入优先」（选司即时重选）→ 保存偏好，或手动指定。
 */
function AutoShipGroupCard({
  store,
  group,
  matchToken,
  addressId,
  configLoaded,
  priority,
  blacklist,
  prefDirty,
  prefFailed,
  invLinked,
  invRef,
  stock,
  pkgInfo,
  rowStatus,
  active,
  phase,
  onRuntime,
  onExclude,
  onAddPriority,
  onSavePrefs,
}: {
  store: string
  group: WarehouseGroup<TemuShipOrderRow>
  /** 发货仓库就绪标识（地址 id）；空串=尚未就绪不比价。变化即整组重新比价 */
  matchToken: string
  addressId: number | null
  configLoaded: boolean
  priority: TemuLogisticsPrefItem[]
  blacklist: TemuLogisticsPrefItem[]
  prefDirty: boolean
  /** 偏好配置加载失败：名单不可信，「加入优先/保存偏好」禁用防整体覆盖企业配置 */
  prefFailed: boolean
  invLinked: boolean
  invRef: InvRef | null
  stock: ReadonlyMap<string, StockProjection | null>
  pkgInfo: Record<string, TemuShipPackageInfo[]>
  rowStatus: Record<string, RowState>
  /** 执行中的当前组 */
  active: boolean
  phase: Phase
  onExclude: (key: string, sns: string[]) => void
  onRuntime: (key: string, patch: Partial<GroupRuntime>) => void
  onAddPriority: (item: TemuLogisticsPrefItem) => void
  onSavePrefs: () => void
}) {
  const { key, rows } = group
  const first = rows[0]
  const editable = phase === "confirm"
  const [match, setMatch] = React.useState<MatchResult | null>(null)
  const [option, setOption] = React.useState<GroupRuntime["option"]>(null)
  /** 严格口径阻断原因（null=已选到公司） */
  const [blocked, setBlocked] = React.useState<"empty" | "all-blacklisted" | "no-priority" | "no-slots" | null>(null)
  /** 用户手动指定后，名单变化不再覆盖其选择 */
  const manualRef = React.useRef(false)
  /** 切换发货仓或手动重新比价时，仅允许当前请求回填。 */
  const currentMatch = React.useRef<symbol | null>(null)
  const [quotedAt, setQuotedAt] = React.useState(0)
  const [matching, setMatching] = React.useState(false)
  const [weightKg, setWeightKg] = React.useState("")
  const [volume, setVolume] = React.useState("")

  const totalSkus = rows.reduce((acc, r) => acc + (r.deliverSkcNum ?? 0), 0)
  /** 货号 → 档案装箱数（推算/统一包裹数口径共用） */
  const cartonOf = (r: TemuShipOrderRow) =>
    r.skcExtCode ? (invRef?.[r.skcExtCode]?.cartonQty ?? null) : null
  /** 组头展示的包裹数：真实（官方包裹查询 >0）→ 官方/本地包裹数 → 未打印按装箱数推算 → 兜底 1 */
  const displayPkgs = rows.reduce(
    (acc, r) => acc + effectivePackageCount(r, pkgInfo[r.deliveryOrderSn]?.length ?? null, cartonOf(r)),
    0,
  )
  const slots = React.useMemo(() => parsePickupSlots(option?.channelScheduleTimeList), [option])

  // 调用方已按店、发货地址、收货仓及最多 50 单切分。预估、比价与提交必须共用这份名单。
  const loadWeightVolume = async (kg?: number, vol?: string) => {
    const input = { store, deliveryOrderSns: rows.map(r => r.deliveryOrderSn) }
    // 手动修改预估值后仍要检查平台是否允许发货、标签是否齐全。
    const [weight, volume] = await Promise.all([packingMatchAction(input), vol == null ? getShipPredictVolumeAction(input) : null])
    if (!weight.ok) throw new Error(weight.error)
    if (weight.deliveryOrderSnNotPrintBox.length) {
      const rejected = input.deliveryOrderSns.filter(sn => weight.deliveryOrderSnNotPrintBox.includes(sn))
      if (!rejected.length) throw new Error("平台返回的未打印单号与本批不符，请重新核对")
      return { rejected }
    }
    if (weight.ableUsePlatformExpress === false) throw new Error("该组不可使用平台推荐物流")
    if (kg != null && vol != null) return { kg, vol }
    if (!weight.skuSumWeight || weight.skuSumWeight < 0) throw new Error("未取得完整预估重量，请核对后重新比价")
    if (!volume?.ok) throw new Error(volume?.error ?? "未取得有效体积，请核对后重新比价")
    if (!volume.predictVolume || !(Number(volume.predictVolume) > 0)) throw new Error("未取得有效体积，请核对后重新比价")
    return { kg: Math.ceil(weight.skuSumWeight / 1000), vol: volume.predictVolume }
  }

  const invalidate = (patch: Partial<GroupRuntime>) => {
    setMatch(null)
    setOption(null)
    setBlocked(null)
    onRuntime(key, { ...patch, option: null, pickTimeMs: null, quoteId: null, error: "参数已调整，请重新比价" })
  }

  const runMatch = React.useCallback(
    async (kgIn?: number, volIn?: string) => {
      if (!first?.receiveAddress) {
        onRuntime(key, { loading: false, error: null, option: null, pickTimeMs: null })
        return
      }
      const request = Symbol()
      currentMatch.current = request
      setMatch(null)
      setOption(null)
      setBlocked(null)
      setMatching(true)
      manualRef.current = false
      // 公司清空 → 预约时间一并清空（取货时间选择器按公司 key 重建后回传新默认值）
      onRuntime(key, { loading: true, error: null, option: null, pickTimeMs: null, quoteId: null })
      try {
        const w = await loadWeightVolume(kgIn, volIn)
        if (request !== currentMatch.current) return
        if (w.rejected) {
          // 原重量和体积含异常单，剔除后由新的 rows 触发整批重算。
          onExclude(key, w.rejected)
          return
        }
        const { kg, vol } = w
        if (kgIn == null || volIn == null) {
          setWeightKg(String(kg))
          setVolume(vol)
          onRuntime(key, { weightKg: String(kg), volume: vol })
        }
        if (!Number.isInteger(kg) || kg <= 0 || !Number.isFinite(Number(vol)) || !(Number(vol) > 0)) {
          throw new Error("请填写正整数千克和有效体积")
        }
        const packageCounts = rows.map(r => pkgInfo[r.deliveryOrderSn]?.length ?? 0)
        const m = await quoteReservationAction({
          store,
          deliveryOrderSns: rows.map(r => r.deliveryOrderSn),
          receiveAddressInfo: first.receiveAddress,
          deliveryAddressId: addressId ?? first.deliveryAddressId ?? 0,
          predictTotalPackageWeight: kg * 1000,
          subWarehouseId: first.subWarehouseId ?? 0,
          packageCounts,
          totalPackageNum: packageCounts.reduce((sum, n) => sum + n, 0),
          predictVolume: vol.trim() || undefined,
        })
        if (request !== currentMatch.current) return
        if (m.ok) {
          // loading 保持到自动选司完成（须等物流偏好就绪），由下方 effect 收口
          setQuotedAt(Date.now())
          setMatch(m)
        } else {
          onRuntime(key, { loading: false, error: m.error })
        }
      } catch (e) {
        if (request !== currentMatch.current) return
        onRuntime(key, { loading: false, error: e instanceof Error ? e.message : "比价失败" })
      } finally {
        if (request === currentMatch.current) setMatching(false)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, key, first, addressId, rows, onExclude, pkgInfo],
  )

  // 发货仓库就绪 / 变化 → 重量体积回填 + 比价
  React.useEffect(() => {
    if (!matchToken) return
    void runMatch()
    return () => { currentMatch.current = null }
  }, [matchToken, runMatch])

  // 比价结果到达（或名单变化）→ 严格口径自动选司：剔除黑名单后必须命中优先名单
  React.useEffect(() => {
    if (!match || !configLoaded) return
    if (manualRef.current) {
      // 手动指定后名单变化不再覆盖其选择——除非所选公司已被拉黑：
      // 复位手动标记走自动重选（或进入阻断），不再用黑名单公司发货
      const manualBanned =
        option != null && blacklist.some((b) => b.expressCompanyId === option.expressCompanyId)
      if (!manualBanned) {
        onRuntime(key, { loading: false })
        return
      }
      manualRef.current = false
    }
    const available = match.list.filter(o => o.pickupMethod !== 1 && !!o.expressCompanyName &&
      defaultPickup(parsePickupSlots(o.channelScheduleTimeList), Date.now()))
    const r = pickPriorityLogisticsOption(available, priority, blacklist)
    const noTime = !r.option && !!pickPriorityLogisticsOption(match.list, priority, blacklist).option
    setOption(r.option)
    setBlocked(r.option ? null : noTime ? "no-slots" : r.reason)
    const patch: Partial<GroupRuntime> = { loading: false, quoteId: match.quoteId, option: r.option,
      error: noTime ? "优先物流均无可预约时段" : null }
    if (!r.option || r.option !== option) patch.pickTimeMs = null
    onRuntime(key, patch)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [match, configLoaded, priority, blacklist])

  const pickManual = (id: string) => {
    const opt = match?.list.find((o) => String(o.optionIndex) === id) ?? null
    if (!opt?.expressCompanyId || !opt.expressCompanyName || opt === option || opt.pickupMethod === 1 ||
      !defaultPickup(parsePickupSlots(opt.channelScheduleTimeList), Date.now()) ||
      blacklist.some(b => b.expressCompanyId === opt.expressCompanyId)) return
    manualRef.current = true
    setOption(opt)
    setBlocked((b) => (opt ? null : b))
    const patch: Partial<GroupRuntime> = { option: opt, error: null, pickTimeMs: null }
    onRuntime(key, patch)
  }

  /** 比价结果中不在（优先 ∪ 黑名单）的公司：阻断时一键加入优先 */
  const unknownCompanies = React.useMemo(() => {
    if (!match) return [] as TemuLogisticsPrefItem[]
    const known = new Set([...priority, ...blacklist].map((p) => p.expressCompanyId))
    return [...new Map(match.list
      .filter((o) => o.expressCompanyId != null && !known.has(o.expressCompanyId) && o.expressCompanyName)
      .map((o) => [o.expressCompanyId, { expressCompanyId: o.expressCompanyId!, expressCompanyName: o.expressCompanyName! }])).values()]
  }, [match, priority, blacklist])

  const missingAddress = !first?.receiveAddress
  const rank = option ? priority.findIndex((p) => p.expressCompanyId === option.expressCompanyId) : -1

  return (
    <WarehouseGroupCard
      name={group.name}
      alert={editable && (missingAddress || blocked !== null)}
      badge={
        active && phase === "running" ? (
          <Badge className="rounded-[4px] bg-sky-500/15 text-sky-700 dark:text-sky-400">处理中</Badge>
        ) : null
      }
      meta={`${rows.length} 单 · ${totalSkus} 件 · ${displayPkgs} 包`}
      header={
        <div className="space-y-2 text-xs">
          <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
            <div className="space-y-1">
              <Label className="text-[11px]">
                <span className="text-red-600">*</span> 重量（千克）
              </Label>
              <Input
                className="h-8 w-24 rounded-md text-xs tabular-nums"
                type="number"
                inputMode="numeric"
                min={1}
                step={1}
                disabled={!editable || matching}
                value={weightKg}
                onChange={(e) => {
                  setWeightKg(e.target.value)
                  invalidate({ weightKg: e.target.value })
                }}
              />
            </div>
            <div className="space-y-1">
              <Label className="text-[11px]">体积（m³）</Label>
              <Input
                className="h-8 w-24 rounded-md text-xs tabular-nums"
                disabled={!editable || matching}
                value={volume}
                onChange={(e) => {
                  setVolume(e.target.value)
                  invalidate({ volume: e.target.value })
                }}
              />
            </div>
            <div className="space-y-1">
              <Label className="text-[11px]">
                <span className="text-red-600">*</span> 物流公司
              </Label>
              <Select
                items={(match?.list ?? []).map((o) => ({
                  value: String(o.optionIndex),
                  label: o.expressCompanyName ?? "—",
                }))}
                value={option ? String(option.optionIndex) : null}
                onValueChange={(v) => {
                  if (v) pickManual(v)
                }}
                disabled={!editable}
              >
                <SelectTrigger className="h-8 w-52 text-xs" aria-label="物流公司">
                  <SelectValue placeholder={match ? "手动指定物流公司" : "比价后可选"} />
                </SelectTrigger>
                <SelectContent>
                  {(match?.list ?? []).map((o) => {
                    const inBlack = blacklist.some((b) => b.expressCompanyId === o.expressCompanyId)
                    return (
                      <SelectItem
                        key={o.optionIndex}
                        value={String(o.optionIndex)}
                        disabled={!o.expressCompanyId || !o.expressCompanyName || inBlack || o.pickupMethod === 1 || !defaultPickup(parsePickupSlots(o.channelScheduleTimeList), quotedAt)}
                      >
                        {o.expressCompanyName ?? "—"}
                        {match?.list.some(other => other !== o && other.expressCompanyId === o.expressCompanyId) &&
                          ` · 方案 ${o.optionIndex + 1}（${o.minSupplierChargeAmount ?? "—"}～${o.maxSupplierChargeAmount ?? "—"} 元）`}
                        {inBlack ? "（黑名单）" : o.pickupMethod === 1 || !defaultPickup(parsePickupSlots(o.channelScheduleTimeList), quotedAt) ? "（无可约时段）" : ""}
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
            </div>
            <div className="w-56 space-y-1">
              <Label className="text-[11px]">预约取货时间（默认今日/次日 18:00）</Label>
              <PickupTimePicker
                key={option?.optionIndex ?? "none"}
                slots={slots}
                disabled={!editable || !option}
                autoEarliest
                onChange={(ms) => onRuntime(key, { pickTimeMs: ms })}
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs"
              disabled={!editable || matching || addressId == null || missingAddress}
              onClick={() =>
                void (weightKg && volume ? runMatch(Number(weightKg), volume) : runMatch())
              }
            >
              {matching ? <DashRing className="size-3.5" /> : <RefreshCw className="size-3.5" />} 重新比价
            </Button>
          </div>

          {matching && (
            <p className="flex items-center gap-1.5 text-muted-foreground">
              <DashRing className="size-3.5" /> 重量/体积回填与比价中…
            </p>
          )}
          {missingAddress && (
            <p className="flex items-center gap-1.5 text-red-600 dark:text-red-400">
              <TriangleAlert className="size-3.5" />
              发货单缺少收货地址信息，无法比价发货（可等同步后重试）
            </p>
          )}
          {!missingAddress && blocked === "no-priority" && (
            <div className="space-y-1.5 rounded-md bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-400">
              <p className="flex items-center gap-1.5">
                <TriangleAlert className="size-3.5" />
                比价结果中没有「优先顺序」内的公司，已阻断自动发货——请把公司加入优先顺序后保存，或在上方手动指定。
              </p>
              {unknownCompanies.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>未配置：</span>
                  {unknownCompanies.map((c) => (
                    <Button
                      key={c.expressCompanyId}
                      variant="outline"
                      size="sm"
                      className="h-6 px-1.5 text-[10px]"
                      disabled={!editable || prefFailed}
                      onClick={() => onAddPriority(c)}
                    >
                      <Plus className="size-3" /> {c.expressCompanyName} 加入优先
                    </Button>
                  ))}
                  <Button
                    size="sm"
                    className="h-6 px-2 text-[10px]"
                    disabled={!editable || !prefDirty || prefFailed}
                    onClick={onSavePrefs}
                  >
                    保存偏好
                  </Button>
                </div>
              )}
            </div>
          )}
          {!missingAddress && blocked === "all-blacklisted" && (
            <p className="flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
              <Ban className="size-3.5" />
              比价结果全部在黑名单中，已阻断——请调整黑名单（下拉内黑名单公司不可选）
            </p>
          )}
          {blocked === "no-slots" && <p className="text-amber-700 dark:text-amber-400">优先物流均无可预约时段，本组将跳过。</p>}
          {!missingAddress && blocked === "empty" && (
            <p className="flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
              <TriangleAlert className="size-3.5" />
              本次比价无推荐物流结果（可调整重量/体积后重新比价）
            </p>
          )}
          {!missingAddress && !blocked && option && (
            <p className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <span>将使用</span>
              <span className="text-foreground">{option.expressCompanyName ?? "—"}</span>
              {rank >= 0 ? (
                <Badge className="rounded-[4px] bg-primary/10 text-primary">优先 {rank + 1}</Badge>
              ) : (
                <Badge className="rounded-[4px] bg-muted text-muted-foreground">手动指定</Badge>
              )}
              {option.courierTimeType === 1 && (
                <Badge className="rounded-[4px] bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
                  次日达
                </Badge>
              )}
              {(option.minSupplierChargeAmount != null || option.maxSupplierChargeAmount != null) && (
                <span>
                  · 预估承担 {option.minSupplierChargeAmount ?? "—"} ~ {option.maxSupplierChargeAmount ?? "—"} 元
                </span>
              )}
            </p>
          )}
        </div>
      }
    >
      <div className="overflow-x-auto border-t">
        <table className="w-full text-xs">
          <thead>
            <tr>
              <th className={cn(GROUP_TH, "w-8")}>
                <span className="sr-only">状态</span>
              </th>
              <th className={GROUP_TH}>商品</th>
              <th className={GROUP_TH}>包裹</th>
              <th className={GROUP_TH}>装箱数</th>
              <th className={cn(GROUP_TH, "text-right")}>发货件数</th>
              <th className={GROUP_TH}>库存 → 扣减后</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows.map((r) => {
              const info = pkgInfo[r.deliveryOrderSn]
              const carton = cartonOf(r)
              // undefined=库存参考未就绪；null=未建档（不参与库存联动）
              const st = invRef ? (stock.get(r.deliveryOrderSn) ?? null) : undefined
              const rs = rowStatus[r.deliveryOrderSn]
              const pkgTotal = effectivePackageCount(r, info?.length ?? null, carton)
              return (
                <tr
                  key={r.deliveryOrderSn}
                  className={cn(
                    rs?.status === "failed" && "bg-red-500/5",
                    active &&
                      (rs?.status === "printing" ||
                        rs?.status === "shipping" ||
                        rs?.status === "pending") &&
                      "bg-sky-500/5",
                  )}
                >
                  <td className={cn(GROUP_TD, "pr-0")}>
                    {phase !== "confirm" && <RowStatusIcon state={rs} />}
                  </td>
                  <td className={GROUP_TD}>
                    <div className="flex items-center gap-2.5">
                      {r.productImageUrl ? (
                        <ZoomableImage
                          src={r.productImageUrl}
                          alt={r.productName ?? ""}
                          className="size-10 shrink-0 rounded object-cover"
                        />
                      ) : (
                        <div className="size-10 shrink-0 rounded bg-muted" />
                      )}
                      <div className="min-w-0">
                        <TruncTip text={r.productName} className="max-w-44" />
                        <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          {r.skcExtCode ? (
                            <Badge className="rounded-[4px] bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                              {r.skcExtCode}
                            </Badge>
                          ) : (
                            <EmptyHint />
                          )}
                          <span className="font-mono">{r.deliveryOrderSn}</span>
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className={GROUP_TD}>
                    <div className="space-y-0.5">
                      <p className="whitespace-nowrap text-[11px] text-muted-foreground">{pkgTotal} 个包裹 · 标签已生成</p>
                      {info?.map(p => (
                        <p key={p.packageSn} className="whitespace-nowrap font-mono text-[11px]">
                          {p.packageSn} · {p.skcNum ?? p.packageDetails.reduce((sum, item) => sum + (item.skuNum ?? 0), 0)} 件
                        </p>
                      ))}
                    </div>
                  </td>
                  <td className={cn(GROUP_TD, "whitespace-nowrap text-muted-foreground")}>
                    {carton != null && carton > 0 ? `${carton} 件/包` : "未设置"}
                  </td>
                  <td className={cn(GROUP_TD, "text-right tabular-nums")}>
                    {r.deliverSkcNum ?? <EmptyHint />}
                  </td>
                  <td className={cn(GROUP_TD, "whitespace-nowrap tabular-nums")}>
                    {!invLinked ? <span className="text-muted-foreground">联动已关闭</span> : !stock.has(r.deliveryOrderSn) && st === null && invRef?.[r.skcExtCode ?? ""]?.shipState ? (
                      <span className="text-muted-foreground">本次不扣减</span>
                    ) : st === undefined ? (
                      <span className="text-muted-foreground">—</span>
                    ) : st ? (
                      <span className={cn(st.short && invLinked && "text-red-600 dark:text-red-400")}>
                        {st.before} → {st.after}
                        {st.short && invLinked && <span className="ml-1">不足</span>}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">未联动库存</span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </WarehouseGroupCard>
  )
}

export { AutoShipGroupCard }
