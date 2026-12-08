import { sql } from "drizzle-orm"
import { db } from "@/db/client"
import { temuSyncSourceStates } from "@/db/schema"

const sourceLabels: Record<string, string> = {
  "api-goods-list": "商品资料",
  "api-lifecycle": "商品生命周期",
  "api-sales-overview": "销售数据",
  "api-price-list": "申报价格",
  "api-soldout": "售罄数据",
  "api-ship-orders": "发货单",
  "api-ads-reports": "广告报表",
  "ads-products": "商品广告报表",
  "ads-detail": "商品广告报表",
  "ads-goods": "商品广告报表",
  "product-image-mirror": "商品主图",
  credentials: "同步凭证",
  authorization: "授权信息",
  fatal: "同步任务",
}

export interface ProductSyncIssue {
  source: string
  title: string
  reason: string
  hasData: boolean
  dataAt: string | null
}

export function syncErrorText(error: unknown) {
  if (error instanceof Error && error.message.startsWith("Failed query:")) {
    const cause = error.cause
    return cause && typeof cause === "object" && "code" in cause && /^[A-Z0-9]{5}$/.test(String(cause.code))
      ? `本地数据库操作失败（${cause.code}）` : "本地数据库操作失败"
  }
  return (error instanceof Error ? error.message : String(error))
    .replace(/https?:\/\/[^\s)）]+/gi, "[链接]")
    .replace(/(["']?\b(?:access[_-]?token|app[_-]?secret|api[_-]?key|authorization)["']?\s*[=:]\s*)(?:(?:Bearer|Basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,，;}]+)/gi, "$1[已隐藏]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已隐藏]")
    .slice(0, 500)
}

/** 较早开始的请求不能覆盖较新的结果。成功返回空集也可以清除本次覆盖的故障。 */
export async function recordSyncResult(
  storeId: string, source: string, subjects: string[], observedAt: Date, error: string | null,
) {
  const keys = [...new Set(subjects)].sort()
  for (let i = 0; i < keys.length; i += 500) {
    await db.insert(temuSyncSourceStates)
      .values(keys.slice(i, i + 500).map(subject => ({ storeId, source, subject, observedAt, error })))
      .onConflictDoUpdate({
        target: [temuSyncSourceStates.storeId, temuSyncSourceStates.source, temuSyncSourceStates.subject],
        set: { observedAt: sql`excluded.observed_at`, error: sql`excluded.error` },
        setWhere: sql`${temuSyncSourceStates.observedAt} <= excluded.observed_at`,
      })
  }
}

/** 只查本页真实商品行及其未恢复的原因。旧版共用 last_seen_at，不能用它推算各来源写入时间。 */
export async function productSyncIssues(enterpriseId: string, rowIds: string[]) {
  const result = new Map<string, ProductSyncIssue[]>()
  if (!rowIds.length) return result
  const rows = await db.execute<{
    id: string; source: string; subject: string; error: string; data_ms: string | null; has_data: boolean
  }>(sql`
    select p.id, f.source, f.subject, f.error, extract(epoch from old.data_at) * 1000 as data_ms,
      old.data_at is not null or case f.source
        when 'api-goods-list' then coalesce(p.product_name, p.main_image_url) is not null or p.skc_status is not null
        when 'api-lifecycle' then p.has_skc_selected is not null or p.lifecycle_detail is not null
        when 'api-price-list' then p.supplier_price is not null
        when 'product-image-mirror' then p.main_image_cos_url is not null
        when 'api-sales-overview' then exists (select 1 from temu_sales_overview s where s.store_id=p.store_id and s.skc_id=p.product_skc_id)
        when 'api-ship-orders' then exists (select 1 from temu_ship_order o where o.store_id=p.store_id)
        when 'credentials' then true when 'authorization' then true when 'fatal' then true else false end as has_data
    from temu_product p join temu_store t on t.id=p.store_id
    join temu_sync_source_state f on f.store_id=p.store_id and f.error is not null and
      (f.subject='' or f.subject='skc:' || p.product_skc_id or f.subject='product:' || p.product_id)
    cross join lateral (select case
      when f.source='api-goods-list' then p.goods_data_at
      when f.source='api-lifecycle' then p.lifecycle_data_at
      when f.source='api-price-list' then p.price_data_at
      when f.source='product-image-mirror' then p.image_data_at
      when f.source='api-ads-reports' then (select max(d.updated_at) from temu_ads_daily d where d.store_id=p.store_id)
      when f.source in ('ads-products','ads-detail','ads-goods') then (select max(d.updated_at) from temu_ads_product_daily d where d.store_id=p.store_id and d.product_id=p.product_id)
      when f.source='api-sales-overview' then (select case when s.received_at >= s.captured_at then s.received_at end
        from temu_sales_overview s where s.store_id=p.store_id and s.skc_id=p.product_skc_id order by s.captured_at desc limit 1)
      when f.source='api-soldout' then (select max(m.received_at) from temu_metric_snapshot m where m.store_id=p.store_id and m.source=f.source)
      when f.source='api-ship-orders' then (select max(o.synced_at) from temu_ship_order o where o.store_id=p.store_id)
      end as data_at) old
    where t.enterprise_id=${enterpriseId} and p.id in (${sql.join(rowIds.map(id => sql`${id}::uuid`), sql`, `)})
    order by p.id, f.subject, f.source
  `)
  for (const row of rows) {
    const issues = result.get(row.id) ?? []
    issues.push({
      source: row.source,
      title: (row.subject ? "本链接" : "所属店铺") + (sourceLabels[row.source] ?? row.source) + "未更新"
        + (row.source === "ads-detail" ? "（投放清单查询失败）" : ""),
      reason: syncErrorText(row.error),
      hasData: row.has_data,
      dataAt: row.data_ms === null ? null : new Date(Number(row.data_ms)).toISOString(),
    })
    result.set(row.id, issues)
  }
  return result
}
