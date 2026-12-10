"use client"

import { TooltipHint } from "@/components/ui/tooltip"
import * as React from "react"
import { Crosshair, Star } from "lucide-react"
import type { SelectionPoolItem } from "@/lib/selection/pool-types"
import {
  SELECTION_PLATFORM_CONFIGS,
  isMonitorablePlatform,
  isSelectionPlatform,
} from "@/lib/selection/platforms"
import { EcommerceCard } from "@/components/selection/ecommerce-card"
import { SocialCard } from "@/components/selection/social-card"
import { cn } from "@/lib/utils"

/**
 * 数据池结果卡片入口（2026-11-21 二次设计，用户拍板双形态；0108 按平台定制指标）：
 *   电商 = 方案 A「情报浮层卡」（ecommerce-card）：图满格 + 底部渐变叠价格/评分，
 *          hover 展开第二行平台指标（Amazon BSR/月购买、TEMU 销量/降幅…）
 *   社媒 = 方案 C「大图 Bento 卡」（social-card）：4:5 大图 + 磨砂数据条，
 *          各平台展示自己的互动指标与视频角标
 * 点击卡片主体打开详情弹窗（父级持有弹窗状态）。
 */

export const resultMonitorLabels = {
  add: { label: "加入竞品监控", hint: "保存为手动监控（不立即抓取或扣费）" },
  remove: { label: "取消监控", hint: "停止更新并保留已采集数据" },
  managed: { label: "已在竞品监控中", hint: "可在竞品监控页查看" },
}

export type ResultMonitorState = keyof typeof resultMonitorLabels

export interface ResultMonitorProps {
  monitorState?: ResultMonitorState
  monitorPending?: boolean
  onToggleMonitor?: (item: SelectionPoolItem) => void
}

export interface ResultCardProps extends ResultMonitorProps {
  item: SelectionPoolItem
  bookmarked?: boolean
  onToggleBookmark?: (id: string) => void
  onOpen: (item: SelectionPoolItem) => void
  /** 卡片下方的收藏可见性或公开信息 */
  footnote?: React.ReactNode
  /** 外层容器（我的选品需要 footnote 时由调用方包裹） */
  className?: string
}

export function isSocialPlatform(platform: string): boolean {
  return (
    isSelectionPlatform(platform) &&
    SELECTION_PLATFORM_CONFIGS[platform].category === "social"
  )
}

/** 卡片可否加入竞品监控（平台有直抓入口且有来源链接） */
export function canMonitorItem(item: SelectionPoolItem): boolean {
  return Boolean(
    item.sourceUrl != null &&
      isSelectionPlatform(item.platform) &&
      isMonitorablePlatform(item.platform),
  )
}

/** 卡片右上角提供监控和收藏快捷操作。 */
export function CardActions({
  item,
  bookmarked,
  onToggleBookmark,
  monitorState,
  monitorPending,
  onToggleMonitor,
}: Pick<ResultCardProps, "item" | "bookmarked" | "onToggleBookmark"> & ResultMonitorProps) {
  const monitorable = monitorState && onToggleMonitor
  if (!monitorable && !onToggleBookmark) return null
  const monitored = monitorState !== "add"
  const monitorDisabled = monitorPending || monitorState === "managed"
  return (
    <div className="flex shrink-0 items-center gap-1">
      {monitorState && onToggleMonitor ? (
        <TooltipHint text={monitorState === "add" ? resultMonitorLabels.add.hint : resultMonitorLabels[monitorState].label}>
          <button
            type="button"
            aria-label={resultMonitorLabels[monitorState].label}
            aria-disabled={monitorDisabled}
            aria-busy={monitorPending}
            className={cn(
              "rounded-md p-1.5 backdrop-blur-md transition-all",
              monitored
                ? "bg-sky-500/85 text-white"
                : "bg-black/40 text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
              monitorPending && "cursor-wait",
            )}
            onClick={(event) => {
              event.stopPropagation()
              if (!monitorDisabled) onToggleMonitor(item)
            }}
          >
            <Crosshair className="size-3.5" />
          </button>
        </TooltipHint>
      ) : null}
      {onToggleBookmark ? (
        <button
          type="button"
          aria-label={bookmarked ? "取消收藏" : "收藏"}
          className={cn(
            "rounded-md p-1.5 backdrop-blur-md transition-all",
            bookmarked
              ? "bg-amber-500/85 text-white"
              : "bg-black/40 text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
          )}
          onClick={(event) => {
            event.stopPropagation()
            onToggleBookmark(item.id)
          }}
        >
          <Star className={cn("size-3.5", bookmarked && "fill-current")} />
        </button>
      ) : null}
    </div>
  )
}

/** 键盘可达的卡片外壳（点击 / Enter / 空格打开详情） */
export function useCardOpen(onOpen: (item: SelectionPoolItem) => void, item: SelectionPoolItem) {
  const open = React.useCallback(() => onOpen(item), [onOpen, item])
  const onKeyDown = React.useCallback(
    (e: React.KeyboardEvent) => {
      // 焦点在内嵌按钮上时不拦截：preventDefault
      // 会取消按钮的 Enter/Space 默认激活，键盘将无法操作这些按钮（按钮 onClick
      // 里的 stopPropagation 已阻止冒泡开弹窗）
      if (e.target !== e.currentTarget) return
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault()
        open()
      }
    },
    [open],
  )
  return { open, onKeyDown }
}

export function ResultCard({
  item,
  footnote,
  className,
  ...rest
}: ResultCardProps) {
  const card = isSocialPlatform(item.platform) ? (
    <SocialCard item={item} {...rest} />
  ) : (
    <EcommerceCard item={item} {...rest} />
  )
  if (!footnote) return card
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {card}
      {footnote}
    </div>
  )
}
