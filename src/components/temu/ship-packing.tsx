"use client"

import * as React from "react"
import { toast } from "sonner"
import { RefreshCw } from "lucide-react"
import { DashRing } from "@/components/ui/dash-ring"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"
import { PickupTimePicker, parsePickupSlots } from "@/components/temu/pickup-time-picker"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  getLogisticsMatchAction,
  getMallAddressesAction,
  getShipBarcodePrintUrlAction,
  getShipBoxMarkPrintUrlAction,
  sendPackingAction,
  type TemuShipMallAddress,
  type TemuShipOrderRow,
  type TemuShipPackingMatchResult,
} from "@/server/actions/temu-ship"
import { TruncTip } from "@/components/temu/trunc-tip"
import { packingBatches, reservationEstimate } from "./ship-packing-estimate"
import { validVolume } from "@/lib/temu/shipping-estimates"

/**
 * 装箱发货（官方右侧抽屉样式，对齐卖家后台）：
 * - 打印门槛前移到列表入口（硬拦截）：未打印箱唛的单不允许装箱发货，
 *   须先「批量打印商品打包标签」（请求 dataKey 即按官方口径标记已打印）；
 * - 仅平台推荐物流（方式 2）：比价选公司 → 揽收方式/预约时段 → 确认发货；
 * - 预估重量/体积打开时静默回填（packing.match / predict.volume.get，可改），
 *   体积到位后自动比价（比价必填体积），根治「请填写发货总体积」报错。
 */

/** 「打印商品打包标签」（只请求不打开打印页）：请求 dataKey 即按官方口径标记该批已打印
 *  （包裹数与件数锁定）。行内/批量入口统一先过列表的两步确认弹窗（图2 继续打印 /
 *  图3 先发货后打印）再调本函数。 */
export async function requestShipBoxMark(store: string, sns: string[]): Promise<boolean> {
  if (sns.length === 0) return false
  const r = await getShipBoxMarkPrintUrlAction({ store, deliveryOrderSns: sns }).catch(() => null)
  if (!r || !r.ok) {
    toast.error(r && !r.ok ? r.error : "打印请求失败", { duration: 8000 })
    return false
  }
  toast.success(
    "打印请求已发送：该批发货单已按官方口径标记打印（包裹数与件数锁定）",
    { duration: 10_000 },
  )
  return true
}

/** 「打印商品打包标签」静默版（自动发货执行用）：与 requestShipBoxMark 同一请求
 *  （dataKey 即按官方口径标记已打印、锁定件数），但不弹 toast、返回错误文案——
 *  逐组逐批执行时由进度区逐行展示结果，避免成串 toast 淹没真正的失败信息。 */
export async function requestShipBoxMarkQuiet(
  store: string,
  sns: string[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (sns.length === 0) return { ok: false, error: "没有可打印的发货单" }
  const r = await getShipBoxMarkPrintUrlAction({ store, deliveryOrderSns: sns }).catch(
    (e: unknown) =>
      ({ ok: false as const, error: e instanceof Error ? e.message : "打印请求失败" }) as const,
  )
  return r.ok ? { ok: true } : { ok: false, error: r.error }
}

/** 「打印商品打包标签」补打（开官方打印页直出）：待仓库收货场景——件数已锁定，
 *  直接开打印页；deliveryOrderSnList 传多单时官方一个 dataKey 页含全部箱唧
 *  （组级=同批次多单，行级=单单补打）。与首打的 requestShipBoxMark（仅请求锁定）区分。
 *  返回是否成功打开打印页（true=已跳转官方页，调用方据此标「已打印」绿勾）。 */
export async function openShipBoxMarkPage(store: string, sns: string[]): Promise<boolean> {
  if (sns.length === 0) return false
  const w = window.open("", "_blank")
  if (!w) {
    toast.error("打印窗口被拦截，请允许弹出窗口后重试")
    return false
  }
  try {
    w.opener = null
    const r = await getShipBoxMarkPrintUrlAction({ store, deliveryOrderSns: sns })
    if (!r.ok) {
      w?.close()
      toast.error(r.error, { duration: 8000 })
      return false
    }
    if (w.closed) return false
    w.location.href = r.url
    toast.success(
      sns.length > 1
        ? `已打开官方打印页（${sns.length} 单打包标签合并一页；链接 10 分钟内单次有效）`
        : "已打开官方打印页（链接 10 分钟内单次有效）",
      { duration: 8000 },
    )
    return true
  } catch (e) {
    w?.close()
    toast.error(e instanceof Error ? e.message : "打印页获取失败", { duration: 8000 })
    return false
  }
}

/** 「打印商品条码」：按发货单 SKU 维度提交（labelv2 按供应商主体隔离，货号会打出别家
 *  条码；SKU id 是主体内精确键，服务端自动路由同企业已授权店铺 token），与箱唧同款
 *  同步开窗模式，10min 单次有效；跨主体批次会返回多个打印页（按主体分组各一页）。
 *  返回是否成功打开打印页（true=已跳转官方页，调用方据此标「已打印」绿勾）。 */
export async function openShipBarcodePrint(store: string, skuIds: Array<number | null | undefined>, onlyThisStore = false): Promise<boolean> {
  const ids = [...new Set(skuIds.filter((v): v is number => v != null && v > 0))]
  if (ids.length === 0) {
    toast.error("所选单据缺少 SKU 明细，无法打印商品条码")
    return false
  }
  const w = window.open("", "_blank")
  if (!w) {
    toast.error("打印窗口被拦截，请允许弹出窗口后重试")
    return false
  }
  try {
    w.opener = null
    const r = await getShipBarcodePrintUrlAction({ store, productSkuIds: ids, onlyThisStore })
    if (!r.ok) {
      w?.close()
      toast.error(r.error, { duration: 8000 })
      return false
    }
    const [first, ...rest] = r.urls
    if (w.closed) return false
    w.location.href = first
    for (const u of rest) {
      const extra = window.open("", "_blank")
      if (!extra) {
        toast.warning("部分商品条码窗口被拦截，请核对已打开的打印页，本批未标记为已打印")
        return false
      }
      extra.opener = null
      extra.location.href = u
    }
    if (r.urls.length > 1) {
      toast.success(`已打开 ${r.urls.length} 个官方打印页（发货单跨供应商主体，按主体分组；链接 10 分钟内单次有效）`, { duration: 10_000 })
    }
    return true
  } catch (e) {
    w?.close()
    toast.error(e instanceof Error ? e.message : "打印页获取失败", { duration: 8000 })
    return false
  }
}

/* ─── 装箱发货（右侧抽屉，官方样式） ─── */

export const chunkSns = packingBatches<string>

type PackingProps = {
  store: string
  storeLabel: string
  rows: TemuShipOrderRow[]
  onOpenChange: (open: boolean) => void
  onDone: () => void
}

/** 每一批都使用自己的单号、重量、体积、箱数及报价。关闭时刷新已提交的批次。 */
export function PackingDialog({ open, ...props }: PackingProps & { open: boolean }) {
  return open && props.rows.length ? <PackingBatches {...props} /> : null
}

function PackingBatches({ store, storeLabel, rows, onOpenChange, onDone }: PackingProps) {
  const batches = React.useMemo(() => packingBatches(rows), [rows])
  const [index, setIndex] = React.useState(0)
  const [factoryDirect, setFactoryDirect] = React.useState(false)
  return <PackingStep key={index} store={store} storeLabel={storeLabel} rows={batches[index]!}
    index={index} count={batches.length} factoryDirect={factoryDirect} setFactoryDirect={setFactoryDirect}
    onOpenChange={open => {
      if (!open && index > 0) onDone()
      onOpenChange(open)
    }}
    onDone={() => {
      if (index + 1 < batches.length) setIndex(index + 1)
      else {
        onDone()
        onOpenChange(false)
      }
    }} />
}

function PackingStep({ store, storeLabel, rows, onOpenChange, onDone, index, count, factoryDirect, setFactoryDirect }: PackingProps & {
  index: number
  count: number
  factoryDirect: boolean
  setFactoryDirect: (value: boolean) => void
}) {
  const [loading, startLoading] = React.useTransition()
  const [sending, startSending] = React.useTransition()
  const [weightKg, setWeightKg] = React.useState("")
  const [volume, setVolume] = React.useState("")
  const [matchInfo, setMatchInfo] = React.useState<TemuShipPackingMatchResult | null>(null)
  const [mallAddrs, setMallAddrs] = React.useState<TemuShipMallAddress[]>([])
  const [addressError, setAddressError] = React.useState("")
  const [addressId, setAddressId] = React.useState<number | null>(null)
  const [pkgNum, setPkgNum] = React.useState("")
  const [logistics, setLogistics] = React.useState<Awaited<ReturnType<typeof getLogisticsMatchAction>> | null>(null)
  const [selOption, setSelOption] = React.useState<Extract<Awaited<ReturnType<typeof getLogisticsMatchAction>>, { ok: true }>["list"][number] | null>(null)
  const [pickupMethod] = React.useState(0) // 官方口径仅上门揽收（pickupMethod=0）
  /** 预约取货时间（epoch 毫秒；null=不预约）——选择器内部状态，换公司 key 重置 */
  const [pickTimeMs, setPickTimeMs] = React.useState<number | null>(null)

  const sns = React.useMemo(() => rows.map((r) => r.deliveryOrderSn), [rows])
  /** 每单包裹数：官方应发包裹数 deliverPackageNum 优先（packageSns 服务端截断 10 个会低估；
   *  待装箱阶段官方字段常为 0，回落打印箱唛拆分出的包裹号数，最后兜底 1） */
  const pkgCountOf = (r: TemuShipOrderRow) =>
    r.deliverPackageNum && r.deliverPackageNum > 0
      ? r.deliverPackageNum
      : r.packageSns.length > 0
        ? r.packageSns.length
        : 1
  const totalPackages = rows.reduce((acc, r) => acc + pkgCountOf(r), 0)
  const totalSkus = rows.reduce((acc, r) => acc + (r.deliverSkcNum ?? 0), 0)
  const receive = rows[0]?.receiveAddress ?? null
  const selAddr = mallAddrs.find((a) => a.id === addressId)
  const fieldsDisabled = loading || sending || !mallAddrs.length
  /** 所选公司可约时段（官方对象数组 → 槽位；选择器共用组件解析） */
  const slots = React.useMemo(() => parsePickupSlots(selOption?.channelScheduleTimeList), [selOption])

  const current = React.useRef<symbol | null>(null)
  const [notice, setNotice] = React.useState("")
  const clearQuote = () => {
    current.current = null
    setSelOption(null)
    setLogistics(null)
    setPickTimeMs(null)
  }

  const fetchLogistics = (kg: number | undefined, vol: string | undefined, addrId: number, packages: number) => {
    clearQuote()
    const first = rows[0]
    if (!first?.receiveAddress) {
      toast.error("发货单缺少收货地址信息，无法比价（可等同步后重试）", { duration: 8000 })
      return
    }
    if ((kg != null && !(Number.isSafeInteger(kg) && kg > 0)) || !Number.isSafeInteger(packages) || packages <= 0 ||
      (vol != null && !validVolume(vol))) {
      toast.error("请核对整千克重量、正整数箱数和发货总体积")
      return
    }
    const request = Symbol()
    current.current = request
    const active = () => current.current === request
    const input = { store, deliveryOrderSns: sns }
    startLoading(async () => {
      try {
        const estimate = await reservationEstimate(input, active, kg, vol)
        if (!estimate || !active()) return
        if (estimate.rejected) throw new Error(`打包标签尚未确认，请重新核对 ${estimate.rejected.join("、")}`)
        setMatchInfo(estimate.match)
        setWeightKg(estimate.kg == null ? "" : String(estimate.kg))
        setVolume(estimate.vol)
        if (vol == null) setNotice(estimate.notice)
        if (estimate.kg == null) throw new Error("未取得完整预估重量，请填写实际重量后重新比价")
        if (!validVolume(estimate.vol)) throw new Error("未取得发货总体积，请稍后重新比价或填写实测体积")
        const r = await getLogisticsMatchAction({
          ...input,
          receiveAddressInfo: first.receiveAddress!,
          deliveryAddressId: addrId,
          predictTotalPackageWeight: estimate.kg * 1000,
          subWarehouseId: first.subWarehouseId ?? 0,
          totalPackageNum: packages,
          predictVolume: estimate.vol,
        })
        if (!active()) return
        if (r.ok) setLogistics(r)
        else toast.error(r.error, { duration: 8000 })
      } catch (e) {
        if (active()) toast.error(e instanceof Error ? e.message : "比价失败，请稍后重试", { duration: 8000 })
      }
    })
  }

  React.useEffect(() => {
    let cancelled = false
    const packages = Math.max(1, totalPackages)
    setPkgNum(String(packages))
    // 先核对操作店的仓库，再用同一地址比价和提交。旧地址失效时由用户选择新地址。
    void getMallAddressesAction(store).catch(() => null).then(r => {
      if (cancelled) return
      if (!r?.ok || !r.rows.length) {
        setAddressError(r && !r.ok ? r.error : "未取得当前操作店铺的发货仓库，请核对后重新打开")
        return
      }
      setMallAddrs(r.rows)
      const addresses = new Set(rows.map(row => row.deliveryAddressId))
      const addr = r.rows.find(a => addresses.has(a.id))
      if (!addr || addresses.size !== 1) {
        setAddressError(addresses.size > 1 ? "本批发货地址不一致，请选择本次发货仓库并重新比价" :
          "原发货地址在当前操作店铺不可用，请选择发货仓库并重新比价")
        return
      }
      setAddressId(addr.id)
      fetchLogistics(undefined, undefined, addr.id, packages)
    })
    return () => {
      cancelled = true
      current.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, store])

  const submitPacking = () => {
    const opt = selOption
    if (!selAddr || opt?.expressCompanyId == null || !opt.expressCompanyName || !validVolume(volume.trim())) return
    startSending(async () => {
      const r = await sendPackingAction({
        store,
        deliveryOrderSns: sns,
        deliveryAddressId: selAddr.id,
        predictPackageVolume: volume.trim(),
        factoryDirect: factoryDirect || undefined,
        payload: {
          deliverMethod: 2,
          expressCompanyId: opt.expressCompanyId,
          expressCompanyName: opt.expressCompanyName,
          predictTotalPackageWeight: Number(weightKg) * 1000,
          expectPickUpGoodsTime: pickTimeMs ?? undefined,
          pickupMethod,
          predictId: opt.predictId ?? undefined,
          expressPackageNum: Number(pkgNum),
        },
      })
      if (!r.ok) {
        toast.error(r.error, { duration: 8000 })
        if ("uncertain" in r && r.uncertain) clearQuote()
        return
      }
      if (r.warning) toast.warning(r.warning, { duration: 10_000 })
      toast.success(`装箱发货成功，发货批次 ${r.expressBatchSn}。可在「待仓库收货」列表打印运单标签和商品条码。`, { duration: 10_000 })
      onDone()
    })
  }

  return (
    <Sheet open onOpenChange={v => { if (!sending) onOpenChange(v) }}>
      {/* 官方抽屉宽约 40% 视口；基础类 sm:max-w-sm 需带前缀覆盖 */}
      <SheetContent side="right" className="flex h-full flex-col gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="border-b px-5 py-4">
          <SheetTitle className="text-base">装箱发货{count > 1 && ` · 第 ${index + 1} / ${count} 批`}</SheetTitle>
          <SheetDescription className="text-xs">
            <span className="mb-1 block font-medium text-foreground">操作店铺 {storeLabel}</span>
            本批 {sns.length} 单，使用平台推荐物流。{count > 1 && "每批最多 50 单，请分别核对重量、体积和报价。"}成功后转入「待仓库收货」。
          </SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4 scrollbar-hide">
          {/* 库存联动：工厂直发（硬阻断口径；单仓制固定主仓） */}
          <section className="space-y-2 rounded-lg border border-violet-500/30 bg-violet-500/5 px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm font-medium">库存联动</span>
              <label className="flex items-center gap-1.5">
                <Checkbox
                  checked={factoryDirect}
                  disabled={sending}
                  onCheckedChange={(v) => setFactoryDirect(v === true)}
                />
                工厂直发（跳过库存校验与扣减）
              </label>
            </div>
            <p className="text-muted-foreground">
              {factoryDirect
                ? "本批货物从工厂直发 TEMU：不校验库存、不扣减（生产单「工厂直发」登记数量）。"
                : "发货前按库存硬校验，不足将阻断；成功后自动扣减并记「发货扣减」流水。未建档货号不参与校验。"}
            </p>
          </section>

          {/* 收货信息（官方蓝竖条样式） */}
          <section className="space-y-1 border-l-2 border-sky-500 pl-3 text-xs">
            <p className="text-sm font-medium">收货信息</p>
            {receive ? (
              <>
                <p>
                  收货人：{receive.receiverName || "—"}
                  {receive.phone ? ` · ${receive.phone}` : ""}
                </p>
                <p className="text-muted-foreground">
                  收货地址：
                  {[receive.provinceName, receive.cityName, receive.districtName, receive.detailAddress]
                    .filter(Boolean)
                    .join("")}
                </p>
              </>
            ) : (
              <p className="text-muted-foreground">收货地址信息待同步</p>
            )}
          </section>

          {/* 发货信息表单 */}
          <section className="space-y-3">
            <p className="text-sm font-medium">发货信息</p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs">
                  <span className="text-red-600">*</span> 预估总重量（千克）
                </Label>
                <Input
                  className="h-8 text-xs tabular-nums"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  step={1}
                  value={weightKg}
                  disabled={fieldsDisabled}
                  onChange={(e) => { setWeightKg(e.target.value); clearQuote() }}
                  placeholder="系统预估自动回填"
                />
                <p className="text-[11px] text-muted-foreground">系统预估可修正，须为整数千克</p>
              </div>
              <div className="space-y-1">
                <Label className="text-xs"><span className="text-red-600">*</span> 预估总体积（m³）</Label>
                <Input
                  className="h-8 text-xs tabular-nums"
                  value={volume}
                  disabled={fieldsDisabled}
                  onChange={(e) => { setVolume(e.target.value); setNotice(""); clearQuote() }}
                  placeholder="官方预估自动回填"
                />
                <p className="text-[11px] text-muted-foreground">官方预估自动回填、可修正；比价与提交自动携带</p>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">
                  <span className="text-red-600">*</span> 发货总箱/包数
                </Label>
                <Input
                  className="h-8 text-xs tabular-nums"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  value={pkgNum}
                  disabled={fieldsDisabled}
                  onChange={(e) => { setPkgNum(e.target.value); clearQuote() }}
                />
                <p className="text-[11px] text-muted-foreground">填写交接给快递公司的预估箱数</p>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">
                  <span className="text-red-600">*</span> 发货仓库
                </Label>
                <Select
                  items={mallAddrs.map((a) => ({ value: String(a.id), label: a.label }))}
                  value={selAddr ? String(selAddr.id) : null}
                  disabled={fieldsDisabled}
                  onValueChange={(v) => {
                    if (!v) return
                    setAddressId(Number(v))
                    setAddressError("")
                    // 仓库变化影响比价口径，清空已选公司
                    clearQuote()
                  }}
                >
                  <SelectTrigger className="h-8 w-full min-w-0 text-xs" aria-label="发货仓库">
                    <SelectValue placeholder={!mallAddrs.length && !addressError ? "地址加载中…" : "选择发货仓库"} />
                  </SelectTrigger>
                  {/* 弹层默认锁触发器宽（w-(--anchor-width)），地址长会被截断——放宽，项内自显全文 */}
                  <SelectContent className="w-auto min-w-72 max-w-[26rem]">
                    {mallAddrs.map((a) => (
                      <SelectItem key={a.id} value={String(a.id)}>
                        {a.label}（{a.fullText}）
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">{selAddr ? `发货地址：${selAddr.fullText}` : " "}</p>
              </div>
            </div>

            {addressError && <p role="status" className="text-xs text-amber-700 dark:text-amber-400">{addressError}</p>}
            {notice && <p className="text-xs text-amber-700 dark:text-amber-400">{notice}</p>}
            {matchInfo && (
              <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-md bg-muted/40 px-2.5 py-2 text-[11px] text-muted-foreground">
                {matchInfo.skuSumWeight != null && <span>SKU 总重 {matchInfo.skuSumWeight} 克（已按整千克预填）</span>}
                {matchInfo.ableUsePlatformExpress === false && (
                  <span className="text-orange-600 dark:text-orange-400">官方预检：平台推荐物流不可用</span>
                )}
                {matchInfo.shouldAdd.length > 0 && (
                  <span className="text-sky-600 dark:text-sky-400">
                    官方建议同地址合并发货：{matchInfo.shouldAdd.map((s) => s.deliveryOrderSn).join("、")}
                  </span>
                )}
              </div>
            )}

            {/* 物流公司比价（体积到位后自动拉取） */}
            <div className="space-y-2 rounded-md border p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium">
                  <span className="mr-0.5 text-red-600">*</span> 物流公司（平台推荐）
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => selAddr && fetchLogistics(weightKg ? Number(weightKg) : undefined, volume.trim() || undefined, selAddr.id, Number(pkgNum))}
                  disabled={loading || sending || !selAddr}
                >
                  {loading ? <DashRing className="size-3.5" /> : <RefreshCw className="size-3.5" />} 重新比价
                </Button>
              </div>
              {logistics?.ok && (
                <div className="space-y-1.5">
                  {logistics.mostUsed && (
                    <p className="text-[11px] text-muted-foreground">
                      常用物流：{logistics.mostUsed.expressCompanyName ?? "—"}
                      {logistics.mostUsed.canSaveChargeAmount ? `（选其他可省约 ${logistics.mostUsed.canSaveChargeAmount} 元）` : ""}
                    </p>
                  )}
                  <p className="text-[11px] text-muted-foreground">价格特权{logistics.usePricePrivileges ? "已启用" : "未启用"}</p>
                  {logistics.list.length === 0 && (
                    <p className="text-[11px] text-muted-foreground">无推荐结果（可调整重量/体积后重新比价）</p>
                  )}
                  {logistics.list.map((opt, i) => (
                    <button
                      key={i}
                      type="button"
                      disabled={loading || sending}
                      onClick={() => {
                        if (selOption === opt) return
                        setPickTimeMs(null)
                        setSelOption(opt)
                      }}
                      className={`flex w-full flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors ${
                        selOption === opt ? "border-primary bg-primary/5" : "hover:bg-muted/60"
                      }`}
                    >
                      <span className="text-xs font-medium">
                        {opt.expressCompanyName ?? "—"}
                        {opt.hasUsedThisLogistics && <Badge className="ml-1.5 rounded-[4px] bg-blue-500/15 text-blue-700 dark:text-blue-400">用过</Badge>}
                        {opt.courierTimeType === 1 && <Badge className="ml-1.5 rounded-[4px] bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">次日达</Badge>}
                        {opt.courierTimeType === 2 && <Badge className="ml-1.5 rounded-[4px] bg-cyan-500/15 text-cyan-700 dark:text-cyan-400">隔日达</Badge>}
                      </span>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {opt.minSupplierChargeAmount != null || opt.maxSupplierChargeAmount != null
                          ? `预估承担 ${opt.minSupplierChargeAmount ?? "—"} ~ ${opt.maxSupplierChargeAmount ?? "—"} 元`
                          : "官方未返回报价"}
                        {opt.channelScheduleTimeList.length > 0 ? ` · ${opt.channelScheduleTimeList.length} 个可约时段` : ""}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {!logistics && !loading && (
                <p className="text-[11px] text-muted-foreground">
                  {volume.trim() ? "点「重新比价」获取推荐物流" : "体积回填后自动比价；也可手填体积后点「重新比价」"}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs">预约取货时间</Label>
              <PickupTimePicker
                key={selOption && logistics?.ok ? logistics.list.indexOf(selOption) : "none"}
                slots={slots}
                disabled={!selOption || sending}
                onChange={setPickTimeMs}
              />
            </div>

            <p className="rounded-md bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-400">
              号码保护：官方对收派双方启用虚拟号联系，隐私号码不影响揽收与派送。
            </p>
          </section>

          {/* 已选发货单（官方蓝色标题条） */}
          <section className="space-y-2">
            <div className="flex items-center justify-between rounded-md bg-sky-500/10 px-3 py-1.5">
              <p className="text-xs font-medium text-sky-700 dark:text-sky-400">已选发货单</p>
              <p className="text-[11px] text-muted-foreground">
                发货单总数 <span className="tabular-nums">{rows.length}</span> · 包裹{" "}
                <span className="tabular-nums">{totalPackages}</span> · 件数{" "}
                <span className="tabular-nums">{totalSkus}</span>
              </p>
            </div>
            <div className="divide-y rounded-md border">
              {rows.map((r, i) => (
                <div key={r.deliveryOrderSn} className="flex items-center gap-2.5 px-2.5 py-2">
                  <span className="w-4 text-center text-[11px] text-muted-foreground tabular-nums">{i + 1}</span>
                  {r.productImageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={r.productImageUrl} alt="" className="size-9 shrink-0 rounded object-cover" loading="lazy" />
                  ) : (
                    <div className="size-9 shrink-0 rounded bg-muted" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="font-mono text-[11px]">{r.deliveryOrderSn}</p>
                    <TruncTip
                      text={r.productName ?? "—"}
                      className="mt-0.5 max-w-full text-[11px] text-muted-foreground"
                    >
                      <span>
                        {r.subPurchaseOrderSn ?? "—"} · {r.productName ?? "—"}
                      </span>
                    </TruncTip>
                    <p className="text-[11px] text-muted-foreground">
                      SKC {r.productSkcId ?? "—"} · 货号 {r.skcExtCode ?? "—"}
                    </p>
                  </div>
                  <span className="text-xs tabular-nums">{r.deliverSkcNum ?? "—"} 件</span>
                </div>
              ))}
            </div>
          </section>
        </div>

        <SheetFooter className="gap-2 border-t px-5 py-3">
          <Button variant="outline" size="sm" className="h-8 text-xs" disabled={sending} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            size="sm"
            className="h-8 text-xs"
            disabled={
              sending ||
              loading ||
              !selAddr ||
              selOption?.expressCompanyId == null ||
              !selOption?.expressCompanyName
            }
            onClick={submitPacking}
          >
            {sending ? "提交中…" : "确认发货"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
