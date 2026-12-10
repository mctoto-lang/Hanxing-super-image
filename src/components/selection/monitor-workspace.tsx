"use client"
import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import { Checkbox } from "@/components/ui/checkbox"
import { useEffect, useState, useTransition } from "react"
import Link from "next/link"
import Image from "next/image"
import { useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"
import { ArrowUpRight, ChartNoAxesCombined, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet"
import { FilterSelect } from "./filter-select"
import { platformLabel } from "./labels"
import { MonitorAddDialog } from "./monitor/monitor-add-dialog"
import { MonitorTrend } from "./monitor/monitor-trend"
import { monitorMetrics } from "./monitor/monitor-metrics"
import { useWorkspaceQuery, WorkspacePager } from "./workspace-shared"
import {
  SELECTION_PLATFORMS,
  isMonitorablePlatform,
  estimateCredits,
  hasInlineReviews,
  isSelectionPlatform,
  SELECTION_PLATFORM_CONFIGS,
} from "@/lib/selection/platforms"
import type { MonitorListItem } from "@/lib/selection/monitor-types"
import { getMonitorWorkspaceDetailAction } from "@/server/actions/selection-workspace"
import {
  runSelectionMonitorNowAction,
  updateSelectionMonitorAction,
  removeSelectionMonitorAction,
} from "@/server/actions/selection-monitor"

const date = (d: Date | string | null) =>
  d
    ? new Date(d).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "尚未更新"
export function MonitorWorkspace({
  items,
  total,
  page,
  pageSize,
  currentUserId,
  canManageAll,
}: {
  items: MonitorListItem[]
  total: number
  page: number
  pageSize: number
  currentUserId: string
  canManageAll: boolean
}) {
  const router = useRouter(),
    sp = useSearchParams(),
    push = useWorkspaceQuery("/selection/competitor")
  const [selected, setSelected] = useState<string[]>([]),
    [compare, setCompare] = useState(false),
    [pending, start] = useTransition()
  const [detail, setDetail] = useState<Awaited<
      ReturnType<typeof getMonitorWorkspaceDetailAction>
    > | null>(null),
    [error, setError] = useState(""),
    [days, setDays] = useState<7 | 30 | 90>(30)
  const monitorId = sp.get("monitor")
  useEffect(() => {
    let live = true
    if (monitorId)
      getMonitorWorkspaceDetailAction({ id: monitorId, days })
        .then((r) => {
          if (live) {
            setDetail(r)
            setError("")
          }
        })
        .catch(() => {
          if (live) setError("监控详情加载失败")
        })
    return () => {
      live = false
    }
  }, [monitorId, days])
  const manage = !!detail && (canManageAll || detail.monitor.userId === currentUserId)
  const update = (patch: Record<string, unknown>) =>
    start(async () => {
      if (!detail) return
      const r = await updateSelectionMonitorAction({ id: detail.monitor.id, ...patch })
      if (!r.ok) {
        toast.error(r.error)
        return
      }
      setDetail(await getMonitorWorkspaceDetailAction({ id: detail.monitor.id, days }))
      router.refresh()
    })
  const run = (id: string) =>
    start(async () => {
      const r = await runSelectionMonitorNowAction(id)
      if (r.ok) toast.success("已提交抓取，费用从你的个人积分扣除")
      else toast.error(r.error)
      router.refresh()
    })
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <FilterSelect
          ariaLabel="监控平台"
          placeholder="全部平台"
          value={sp.get("platform") ?? ""}
          onChange={(v) => push({ platform: v })}
          items={[
            { value: "", label: "全部平台" },
            ...SELECTION_PLATFORMS.filter(isMonitorablePlatform).map((p) => ({
              value: p,
              label: platformLabel(p),
            })),
          ]}
        />
        <FilterSelect
          ariaLabel="更新方式"
          placeholder="全部方式"
          value={sp.get("mode") ?? ""}
          onChange={(v) => push({ mode: v })}
          items={[
            { value: "", label: "全部方式" },
            { value: "manual", label: "手动更新" },
            { value: "interval", label: "定时更新" },
          ]}
        />
        <FilterSelect
          ariaLabel="监控状态"
          placeholder="全部状态"
          value={sp.get("status") ?? ""}
          onChange={(v) => push({ status: v })}
          items={[
            { value: "", label: "全部状态" },
            { value: "active", label: "启用" },
            { value: "paused", label: "已暂停" },
          ]}
        />
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            push({ q: new FormData(e.currentTarget).get("q") as string })
          }}
        >
          <Input
            className="h-8 w-48"
            name="q"
            defaultValue={sp.get("q") ?? ""}
            placeholder="搜索标题 / 链接"
            aria-label="搜索监控"
          />
          <Button size="sm" variant="outline" type="submit">
            搜索
          </Button>
        </form>
        <label className="flex items-center gap-2 text-xs">
          <Checkbox
            checked={sp.get("errors") === "1"}
            onCheckedChange={checked => push({ errors: checked ? "1" : undefined })}
          />
          仅异常
        </label>
        <div className="ml-auto">
          <MonitorAddDialog />
        </div>
      </div>
      <div className="overflow-hidden rounded-xl border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <span className="text-xs text-muted-foreground">
            {total} 个监控目标 · 新增默认手动更新
          </span>
          <div className="flex gap-2">
            {selected.length > 1 && (
              <Button size="sm" variant="outline" onClick={() => setCompare(true)}>
                对比 {selected.length} 项
              </Button>
            )}
            <FilterSelect
              ariaLabel="排序"
              placeholder="最近更新"
              value={sp.get("sort") ?? "updated"}
              onChange={(v) => push({ sort: v })}
              items={[
                { value: "updated", label: "最近更新" },
                { value: "created", label: "最近添加" },
                { value: "title", label: "标题" },
                { value: "price", label: "币种 / 价格" },
              ]}
            />
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead className="border-b bg-muted/20 text-xs text-muted-foreground">
              <tr>
                <th className="p-4">对比</th>
                <th>监控对象</th>
                <th>关键指标 / 较上次</th>
                <th>近期趋势</th>
                <th>更新时间</th>
                <th>更新方式</th>
                <th>定时计费账户</th>
                <th className="pr-4">操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((m) => (
                <tr key={m.id} className="border-b hover:bg-muted/20">
                  <td className="p-4">
                    <Checkbox
                      aria-label={`对比 ${m.title || m.targetUrl}`}
                      checked={selected.includes(m.id)}
                      onCheckedChange={checked =>
                        setSelected((s) =>
                          checked ? [...s, m.id].slice(-4) : s.filter((id) => id !== m.id),
                        )
                      }
                    />
                  </td>
                  <td className="max-w-64 py-4 pr-4">
                    <button
                      className="flex items-center gap-3 text-left"
                      onClick={() => push({ monitor: m.id })}
                    >
                      {m.imageUrl && (
                        <Image
                          alt=""
                          src={m.imageUrl}
                          width={40}
                          height={40}
                          unoptimized
                          className="size-10 rounded-md border object-cover"
                        />
                      )}
                      <span className="min-w-0">
                        <span className="line-clamp-2 font-medium hover:text-primary">
                          {m.title || m.targetUrl}
                        </span>
                        <span className="mt-1 block text-xs text-muted-foreground">
                          {platformLabel(m.platform)}
                          {m.country ? ` · ${m.country}` : ""}
                        </span>
                      </span>
                    </button>
                  </td>
                  <td className="py-3 pr-5">
                    <div className="flex gap-5">
                      {monitorMetrics(m.platform, m, m.prev, m.lastCurrency)
                        .slice(0, 3)
                        .map((metric) => (
                          <div key={metric.key}>
                            <span className="text-xs text-muted-foreground">{metric.label}</span>
                            <div className="mt-1 font-medium tabular-nums">
                              {metric.text}
                              <span className="ml-2 text-xs font-normal text-muted-foreground">
                                {metric.delta ?? "—"}
                              </span>
                            </div>
                          </div>
                        ))}
                    </div>
                    {!m.lastMetricsAt && (
                      <span className="text-xs text-muted-foreground">尚无指标快照</span>
                    )}
                    {m.pauseReason && (
                      <p className="mt-1 max-w-64 truncate text-xs text-amber-600">
                        {m.pauseReason}
                      </p>
                    )}
                  </td>
                  <td className="pr-4">
                    <MonitorSparkline monitor={m} />
                  </td>
                  <td className="pr-4 text-xs text-muted-foreground">{date(m.lastMetricsAt)}</td>
                  <td className="pr-4 text-xs">
                    <Badge variant="outline">
                      {m.scheduleMode === "interval" ? `每 ${m.intervalHours} 小时` : "手动"}
                    </Badge>
                    {m.status === "paused" && <p className="mt-1 text-muted-foreground">已暂停</p>}
                  </td>
                  <td className="pr-4 text-xs">
                    {m.scheduleMode === "interval" ? m.creatorName || "创建者" : "—"}
                  </td>
                  <td className="pr-4">
                    <Button size="sm" variant="ghost" onClick={() => push({ monitor: m.id })}>
                      <ChartNoAxesCombined className="size-4" />
                      详情
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!items.length && (
            <div className="p-14 text-center">
              <h2 className="font-medium">暂无匹配的监控对象</h2>
              <p className="mt-2 text-muted-foreground">
                添加商品或帖子链接，先保存，再按需采集数据。
              </p>
            </div>
          )}
        </div>
        <WorkspacePager
          page={page}
          size={pageSize}
          total={total}
          onChange={(p) => push({ page: String(p) })}
        />
      </div>
      <Sheet open={!!monitorId} onOpenChange={(v) => !v && push({ monitor: undefined })}>
        <SheetContent className="overflow-y-auto data-[side=right]:sm:max-w-3xl">
          <SheetHeader>
            <SheetTitle>{detail?.monitor.title || "监控详情"}</SheetTitle>
            <SheetDescription>指标趋势、变动事件与更新设置</SheetDescription>
          </SheetHeader>
          {error ? (
            <p className="p-5 text-destructive">{error}</p>
          ) : !detail || detail.monitor.id !== monitorId ? (
            <p className="p-5 text-muted-foreground">加载监控详情…</p>
          ) : (
            <div className="space-y-6 px-5 pb-6">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={pending} onClick={() => run(detail.monitor.id)}>
                  <RefreshCw className="size-4" />
                  立即采集 ·{" "}
                  {monitorCost(
                    detail.monitor.platform,
                    detail.monitor.trackReviews,
                    detail.monitor.reviewMax,
                  )}{" "}
                  积分起
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  render={<Link href={`/selection/reviews?object=${detail.objectId}`} />}
                  nativeButton={false}
                >
                  评论洞察
                </Button>
                <a
                  href={detail.monitor.targetUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground"
                >
                  原始页面
                  <ArrowUpRight className="size-3" />
                </a>
              </div>
              <p className="text-xs text-muted-foreground">
                手动采集从你的个人积分预扣，按有效结果结算；定时采集从创建者账户扣除。
              </p>
              <section className="rounded-lg border p-4">
                <div className="mb-4 flex justify-between">
                  <h3 className="font-medium">指标趋势</h3>
                  <div className="flex gap-1">
                    {([7, 30, 90] as const).map((n) => (
                      <Button
                        key={n}
                        variant={n === days ? "secondary" : "ghost"}
                        size="sm"
                        onClick={() => setDays(n)}
                      >
                        {n} 天
                      </Button>
                    ))}
                  </div>
                </div>
                <MonitorTrend
                  platform={detail.monitor.platform}
                  currency={detail.monitor.lastCurrency}
                  points={detail.points}
                  loading={false}
                />
              </section>
              <section>
                <h3 className="mb-3 font-medium">
                  变动事件{" "}
                  <span className="text-xs font-normal text-muted-foreground">
                    数值变化阈值 {detail.monitor.changeThreshold}%
                  </span>
                </h3>
                {detail.events.length ? (
                  detail.events.slice(0, 50).map((e, i) => (
                    <div key={i} className="flex gap-4 border-b py-3 text-xs">
                      <span className="shrink-0 text-muted-foreground">{date(e.date)}</span>
                      <span>{e.text}</span>
                    </div>
                  ))
                ) : (
                  <p className="text-xs text-muted-foreground">
                    此时间范围内暂无达到阈值的变化；缺失值不作为零值比较。
                  </p>
                )}
              </section>
              {manage && (
                <section className="space-y-3 rounded-lg border p-4">
                  <h3 className="font-medium">更新设置</h3>
                  <div className="flex flex-wrap gap-3">
                    <FilterSelect
                      ariaLabel="更新方式设置"
                      value={detail.monitor.scheduleMode}
                      onChange={(v) => update({ scheduleMode: v })}
                      placeholder="更新方式"
                      items={[
                        { value: "manual", label: "手动更新" },
                        { value: "interval", label: "定时更新" },
                      ]}
                    />
                    {detail.monitor.scheduleMode === "interval" && (
                      <FilterSelect
                        ariaLabel="更新周期"
                        value={String(detail.monitor.intervalHours)}
                        onChange={(v) => update({ intervalHours: Number(v) })}
                        placeholder="更新周期"
                        items={[6, 12, 24, 48, 72, 168].map((n) => ({
                          value: String(n),
                          label: `每 ${n} 小时`,
                        }))}
                      />
                    )}
                    <FilterSelect
                      ariaLabel="变化阈值"
                      value={String(detail.monitor.changeThreshold)}
                      onChange={(v) => update({ changeThreshold: Number(v) })}
                      placeholder="变化阈值"
                      items={[0, 5, 10, 20, 50].map((n) => ({
                        value: String(n),
                        label: n ? `变化 ≥ ${n}%` : "全部变化",
                      }))}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        update({ status: detail.monitor.status === "active" ? "paused" : "active" })
                      }
                    >
                      {detail.monitor.status === "active" ? "暂停定时任务" : "恢复"}
                    </Button>
                  </div>
                  {isSelectionPlatform(detail.monitor.platform) &&
                    SELECTION_PLATFORM_CONFIGS[detail.monitor.platform].monitor?.reviewActorId && (
                      <label className="flex items-center gap-2 text-xs">
                        <Switch
                          checked={detail.monitor.trackReviews}
                          disabled={
                            pending ||
                            hasInlineReviews(detail.monitor.platform) ||
                            !SELECTION_PLATFORM_CONFIGS[detail.monitor.platform].monitor
                              ?.metricsActorId
                          }
                          onCheckedChange={(v) => update({ trackReviews: v })}
                        />
                        随采集更新评论 · 最多 {detail.monitor.reviewMax} 条
                      </label>
                    )}
                  <p className="text-xs text-muted-foreground">
                    归入其他项目不会更换监控创建者或计费账户。
                  </p>
                </section>
              )}
              <details>
                <DisclosureSummary className="font-medium">最近采集记录</DisclosureSummary>
                {detail.tasks.map((t) => (
                  <Link
                    className="flex justify-between border-b py-3 text-xs"
                    key={t.id}
                    href={`/selection/tasks?status=all&task=${t.id}`}
                  >
                    <span>
                      {date(t.createdAt)} · {t.trigger === "schedule" ? "定时" : "手动"}
                    </span>
                    <span>
                      {t.status} · {t.fetchedCount} 条 · {t.actualCredits ?? t.estimatedCredits}{" "}
                      积分
                    </span>
                  </Link>
                ))}
              </details>
              {manage && (
                <Button
                  variant="ghost"
                  className="text-destructive"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    start(async () => {
                      const r = await removeSelectionMonitorAction(detail.monitor.id)
                      if (r.ok) {
                        push({ monitor: undefined })
                        router.refresh()
                      } else toast.error(r.error)
                    })
                  }
                >
                  移除监控（保留历史数据）
                </Button>
              )}
            </div>
          )}
        </SheetContent>
      </Sheet>
      <Sheet open={compare} onOpenChange={setCompare}>
        <SheetContent className="overflow-auto data-[side=right]:sm:max-w-3xl">
          <SheetHeader>
            <SheetTitle>对象指标对比</SheetTitle>
            <SheetDescription>按同名指标展示，价格按币种分组，缺失数据保留为空。</SheetDescription>
          </SheetHeader>
          <div className="p-5">
            <table className="w-full text-left text-xs">
              <thead>
                <tr>
                  <th className="p-3">指标</th>
                  {items
                    .filter((m) => selected.includes(m.id))
                    .map((m) => (
                      <th key={m.id} className="max-w-48 p-3">
                        {m.title || m.targetUrl}
                      </th>
                    ))}
                </tr>
              </thead>
              <tbody>
                {comparisonRows(items.filter((m) => selected.includes(m.id))).map((r) => (
                  <tr key={r.label} className="border-t">
                    <td className="p-3 text-muted-foreground">{r.label}</td>
                    {r.values.map((v, i) => (
                      <td className="p-3 font-medium" key={i}>
                        {v}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
function monitorCost(platform: string, reviews: boolean, max: number) {
  if (!isSelectionPlatform(platform)) return 0
  const cfg = SELECTION_PLATFORM_CONFIGS[platform].monitor
  return (
    (cfg?.metricsActorId ? estimateCredits(platform, "monitor", 1) : 0) +
    (reviews && cfg?.reviewActorId && !hasInlineReviews(platform)
      ? estimateCredits(platform, "review", Math.min(max, cfg.reviewMaxPerTask))
      : 0)
  )
}
function comparisonRows(items: MonitorListItem[]) {
  const lists = items.map((m) =>
    monitorMetrics(m.platform, m, null, m.lastCurrency).map((v) => ({
      ...v,
      label: v.key === "price" ? `${v.label} (${m.lastCurrency || "未知币种"})` : v.label,
    })),
  )
  const labels = [...new Set(lists.flatMap((l) => l.map((v) => v.label)))]
  return labels.map((label) => ({
    label,
    values: lists.map((l) => l.find((v) => v.label === label)?.text ?? "—"),
  }))
}

function MonitorSparkline({ monitor }: { monitor: MonitorListItem }) {
  const metric = monitorMetrics(monitor.platform, monitor, null, monitor.lastCurrency)[0]
  const aliases: Record<string, keyof import("@/lib/selection/monitor-types").MonitorSnapshot> = {
    price: "price",
    rating: "rating",
    sales: "salesCount",
    reviews: "reviewCount",
    likes: "likesCount",
    comments: "commentsCount",
    views: "viewsCount",
    shares: "sharesCount",
    rank: "rank",
  }
  const key = metric && aliases[metric.key]
  const values = (monitor.history ?? []).map((point) => {
    if (!key || (key === "price" && (!point.currency || point.currency !== monitor.lastCurrency)))
      return null
    const raw = point[key]
    return raw == null || !Number.isFinite(Number(raw)) ? null : Number(raw)
  })
  const present = values.filter((v): v is number => v != null)
  if (present.length < 2) return <span className="text-xs text-muted-foreground">待积累</span>
  const min = Math.min(...present),
    max = Math.max(...present)
  const path = values
    .map((value, i) =>
      value == null
        ? ""
        : `${i === 0 || values[i - 1] == null ? "M" : "L"}${3 + (i * 82) / (values.length - 1)},${max === min ? 18 : 32 - ((value - min) * 28) / (max - min)}`,
    )
    .join(" ")
  return (
    <div>
      <svg
        width="90"
        height="36"
        viewBox="0 0 90 36"
        role="img"
        aria-label={`${metric.label}最近 ${values.length} 次采集趋势`}
        className="text-primary"
      >
        <title>
          {metric.label}：{values.map((v) => v ?? "缺失").join(" → ")}
        </title>
        <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
      <span className="text-[10px] text-muted-foreground">{metric.label} · 最近采集</span>
    </div>
  )
}
