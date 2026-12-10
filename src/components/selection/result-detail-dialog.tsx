"use client"

import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import * as React from "react"
import Link from "next/link"
import { Crosshair, ExternalLink, Star } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { DashRing } from "@/components/ui/dash-ring"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { CountryFlag, PlatformInlineIcon } from "@/components/selection/platform-badges"
import { MediaGallery } from "@/components/selection/detail/media-gallery"
import { EcommerceSections } from "@/components/selection/detail/ecommerce-sections"
import { SocialSections } from "@/components/selection/detail/social-sections"
import { ReviewSection } from "@/components/selection/detail/review-section"
import { Metric, Section } from "@/components/selection/detail/detail-shared"
import { isSocialPlatform, resultMonitorLabels, type ResultMonitorProps } from "@/components/selection/result-card"
import { amazonRankMetric, compactNumber, formatPrice, platformLabel } from "@/components/selection/labels"
import { getResultRawDataAction } from "@/server/actions/selection"
import { formatDateTime } from "@/lib/datetime"
import { resolveVideo } from "@/lib/selection/extras"
import { countryLabel } from "@/lib/selection/platforms"
import type { SelectionPoolItem } from "@/lib/selection/pool-types"
import { cn } from "@/lib/utils"

export function ResultDetailDialog({
  item,
  open,
  onOpenChange,
  bookmarked,
  onToggleBookmark,
  monitorState,
  monitorPending,
  onToggleMonitor,
  readOnly = false,
}: {
  item: SelectionPoolItem | null
  open: boolean
  onOpenChange: (open: boolean) => void
  bookmarked?: boolean
  onToggleBookmark?: (id: string) => void
  readOnly?: boolean
} & ResultMonitorProps) {
  if (!item) return null

  const isSocial = isSocialPlatform(item.platform)
  const showMedia = (isSocial && !readOnly) || !!item.images?.length || resolveVideo(item.platform, item).kind !== "none"
  const price = item.price != null ? Number(item.price) : null
  const originalPrice = item.originalPrice != null ? Number(item.originalPrice) : null
  const rating = item.rating != null ? Number(item.rating) : null
  const taskTypeName =
    item.taskType === "discover" ? "发现" : item.taskType === "monitor" ? "监控" : item.taskType === "market" ? "市场" : ""
  const poolBase = isSocial ? "/selection/market" : "/selection/discover"
  const monitorLabels = monitorState ? resultMonitorLabels[monitorState] : null

  const metrics: Array<{ label: string; value: React.ReactNode }> = []
  if (rating != null) metrics.push({ label: "评分", value: rating.toFixed(1) })
  if (item.reviewCount != null) metrics.push({ label: "评论数", value: compactNumber(item.reviewCount) })
  if (!isSocial && item.salesCount != null) {
    metrics.push({ label: item.platform === "amazon" ? "月购买" : "销量", value: compactNumber(item.salesCount) })
  }
  if (item.platform === "amazon") {
    const rank = amazonRankMetric(item)
    if (rank) metrics.push({ label: rank.label, value: "#" + rank.rank })
  } else if (!isSocial && item.rank != null) {
    metrics.push({ label: "名次", value: "#" + item.rank })
  }
  if (!isSocial && item.likesCount != null && rating == null) {
    metrics.push({ label: item.platform === "etsy" ? "收藏" : "赞", value: compactNumber(item.likesCount) })
  }
  if (isSocial) {
    const ex = item.extras
    if (item.viewsCount != null) metrics.push({ label: "浏览", value: compactNumber(item.viewsCount) })
    if (item.likesCount != null) {
      const label = item.platform === "pinterest" ? "保存" : item.platform === "reddit" ? "获赞" : "点赞"
      metrics.push({ label, value: compactNumber(item.likesCount) })
    }
    if (item.commentsCount != null) metrics.push({ label: "评论", value: compactNumber(item.commentsCount) })
    if (item.sharesCount != null) metrics.push({ label: "转发", value: compactNumber(item.sharesCount) })
    if (ex?.tiktok?.collectCount != null) metrics.push({ label: "收藏", value: compactNumber(ex.tiktok.collectCount) })
    if (ex?.x?.quoteCount != null) metrics.push({ label: "引用", value: compactNumber(ex.x.quoteCount) })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="result-detail-dialog"
        className={cn(
          "flex max-h-[88dvh] flex-col gap-4 overflow-y-auto",
          isSocial ? "sm:max-w-[780px]" : "sm:max-w-[860px]",
        )}
      >
        <DialogHeader>
          <DialogTitle className="pr-6 text-left text-base leading-snug [overflow-wrap:anywhere]">
            {item.title ?? (isSocial ? "社媒帖子详情" : "（无标题）")}
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="flex items-center gap-1.5 rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
              <PlatformInlineIcon platform={item.platform} size={13} />
              {platformLabel(item.platform)}
            </span>
            {item.country ? (
              <span className="flex items-center gap-1 rounded bg-muted px-1.5 py-0.5">
                <CountryFlag code={item.country} size={12} />
                {countryLabel(item.country)}（{item.country}）
              </span>
            ) : null}
            {!readOnly && taskTypeName ? <span className="rounded bg-muted px-1.5 py-0.5">{taskTypeName}</span> : null}
            {item.sellerName && !isSocial ? <span>卖家 {item.sellerName}</span> : null}
            {item.scrapedAt ? <span>抓取于 {formatDateTime(item.scrapedAt)}</span> : null}
          </DialogDescription>
        </DialogHeader>

        <div
          className={cn(
            "grid min-w-0 items-start gap-4",
            showMedia && (isSocial ? "sm:grid-cols-[minmax(0,300px)_minmax(0,1fr)]" : "sm:grid-cols-[minmax(0,260px)_minmax(0,1fr)]"),
          )}
        >
          {showMedia ? <MediaGallery item={item} /> : null}
          <div className="min-w-0 space-y-3">
            {!isSocial && price != null ? (
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="text-2xl font-semibold tabular-nums">{formatPrice(price, item.currency)}</span>
                {originalPrice != null && originalPrice > price ? (
                  <span className="text-sm text-muted-foreground line-through tabular-nums">
                    {formatPrice(originalPrice, item.currency)}
                  </span>
                ) : null}
              </div>
            ) : null}

            {monitorLabels || onToggleBookmark || item.sourceUrl ? (
              <div className="flex flex-wrap items-center gap-2">
                {monitorLabels && onToggleMonitor ? (
                  <Tooltip>
                    <TooltipTrigger render={<span className="inline-flex" />}>
                      <Button
                        variant="outline"
                        size="sm"
                        className={cn(monitorState === "remove" && "text-destructive")}
                        disabled={monitorPending || monitorState === "managed"}
                        onClick={() => onToggleMonitor(item)}
                      >
                        {monitorPending ? <DashRing className="size-3.5" /> : <Crosshair className="size-3.5" />}
                        {monitorLabels.label}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{monitorLabels.hint}</TooltipContent>
                  </Tooltip>
                ) : null}
                {onToggleBookmark ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className={cn(bookmarked && "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400")}
                    onClick={() => onToggleBookmark(item.id)}
                  >
                    <Star className={cn("size-3.5", bookmarked && "fill-current")} />
                    {bookmarked ? "已收藏" : "收藏"}
                  </Button>
                ) : null}
                {item.sourceUrl ? (
                  <Button
                    variant="outline"
                    size="sm"
                    nativeButton={false}
                    render={<a href={item.sourceUrl} target="_blank" rel="noreferrer" />}
                  >
                    <ExternalLink className="size-3.5" />
                    查看来源
                  </Button>
                ) : null}
              </div>
            ) : null}

            {metrics.length ? (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {metrics.map((metric) => (
                  <Metric key={metric.label} label={metric.label} value={metric.value} />
                ))}
              </div>
            ) : null}
            {isSocial ? <SocialSections item={item} /> : null}
          </div>
        </div>

        {!isSocial ? (
          <div className="min-w-0 space-y-3 [overflow-wrap:anywhere]">
            {item.categoryPath?.length || item.category ? (
              <p className="text-xs text-muted-foreground">类目 {item.categoryPath?.join(" / ") || item.category}</p>
            ) : null}
            {item.tags?.length ? (
              <div className="flex flex-wrap gap-1">
                {item.tags.slice(0, 12).map((tag, i) => (
                  <span key={tag + i} className="max-w-full rounded bg-muted px-1.5 py-0.5 text-xs">
                    {tag}
                  </span>
                ))}
              </div>
            ) : null}
            <EcommerceSections item={item} />
            {item.content ? (
              <Section title="商品描述">
                <p className="whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">{item.content}</p>
              </Section>
            ) : null}
          </div>
        ) : null}

        {!readOnly && item.taskId ? (
          <Button
            variant="ghost"
            size="sm"
            className="self-start text-xs"
            nativeButton={false}
            render={<Link href={poolBase + "?platform=" + item.platform + "&task=" + item.taskId} />}
          >
            来源任务 · {item.taskKeyword || "查看"}
          </Button>
        ) : null}
        {!readOnly ? <ReviewSection item={item} /> : null}
        {isSocial && !readOnly ? <SocialResultRawData key={item.id} resultId={item.id} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function SocialResultRawData({ resultId }: { resultId: string }) {
  const [state, setState] = React.useState<{
    status: "idle" | "loading" | "loaded" | "error"
    data?: Record<string, unknown> | null
    error?: string
  }>({ status: "idle" })

  const load = async () => {
    if (state.status === "loading") return
    setState({ status: "loading" })
    try {
      const result = await getResultRawDataAction(resultId)
      setState(result.ok ? { status: "loaded", data: result.rawData } : { status: "error", error: result.error })
    } catch {
      setState({ status: "error" })
    }
  }

  return (
    <details
      className="rounded-lg border px-3 py-2"
      onToggle={(event) => { if (event.currentTarget.open && state.status === "idle") void load() }}
    >
      <DisclosureSummary className="text-xs text-muted-foreground">原始数据（JSON，调试/溯源）</DisclosureSummary>
      {state.status === "loading" ? (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
          <DashRing className="size-3.5" /> 加载中…
        </p>
      ) : state.status === "error" ? (
        <div className="mt-2 flex items-center gap-2 text-xs">
          <span className="text-destructive">{state.error || "原始数据加载失败"}</span>
          <Button variant="outline" size="xs" onClick={() => void load()}>重试</Button>
        </div>
      ) : state.status === "loaded" ? (
        state.data ? (
          <pre className="mt-2 max-h-56 overflow-auto rounded bg-muted/50 p-2 text-[10px] leading-relaxed">
            {JSON.stringify(state.data, null, 2)}
          </pre>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">（该行无原始数据）</p>
        )
      ) : null}
    </details>
  )
}
