export interface MonitorEventPoint {
  date: string
  price: string | null
  currency?: string | null
  stock?: boolean | null
  likesCount: number | null
  commentsCount: number | null
  viewsCount: number | null
}
export function monitorChangeEvents(points: MonitorEventPoint[], threshold = 0) {
  const events: { date: string; kind: string; text: string }[] = []
  for (let i = 1; i < points.length; i++) {
    const previous = points[i - 1]!,
      current = points[i]!
    for (const [key, label] of [
      ["price", "价格"],
      ["likesCount", "点赞"],
      ["commentsCount", "评论"],
      ["viewsCount", "浏览 / 播放"],
    ] as const) {
      if (current[key] == null || previous[key] == null) continue
      if (key === "price" && (!current.currency || current.currency !== previous.currency)) continue
      const before = Number(previous[key]),
        after = Number(current[key])
      if (!Number.isFinite(before) || !Number.isFinite(after) || before === after) continue
      const percent = before === 0 ? null : ((after - before) / Math.abs(before)) * 100
      if (threshold > 0 && (percent == null || Math.abs(percent) < threshold)) continue
      events.push({
        date: current.date,
        kind: key === "price" ? "price" : "engagement",
        text: `${label} ${before} → ${after}${key === "price" ? ` ${current.currency}` : ""}${percent == null ? "" : `（${percent > 0 ? "+" : ""}${percent.toFixed(1)}%）`}`,
      })
    }
    if (
      typeof current.stock === "boolean" &&
      typeof previous.stock === "boolean" &&
      current.stock !== previous.stock
    )
      events.push({
        date: current.date,
        kind: "stock",
        text: current.stock ? "恢复有货" : "变为缺货",
      })
  }
  return events.reverse()
}
