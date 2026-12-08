ALTER TABLE "temu_store" ADD COLUMN "is_shipping_main" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "temu_store_shipping_main" ON "temu_store" ("app_id") WHERE "is_shipping_main";
--> statement-breakpoint
ALTER TABLE "temu_product"
  ADD COLUMN "goods_data_at" timestamptz,
  ADD COLUMN "lifecycle_data_at" timestamptz,
  ADD COLUMN "price_data_at" timestamptz,
  ADD COLUMN "image_data_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "temu_ship_order" ADD COLUMN "synced_at" timestamptz;
--> statement-breakpoint
CREATE TABLE "temu_sync_source_state" (
  "store_id" uuid NOT NULL REFERENCES "temu_store"("id") ON DELETE CASCADE,
  "source" varchar(64) NOT NULL,
  "subject" varchar(64) NOT NULL DEFAULT '',
  "error" text,
  "observed_at" timestamptz NOT NULL,
  PRIMARY KEY ("store_id", "source", "subject")
);
--> statement-breakpoint
CREATE INDEX "temu_sync_open_issues" ON "temu_sync_source_state" ("store_id", "subject") WHERE "error" IS NOT NULL;
--> statement-breakpoint
-- 老 worker 的单品日志没有可靠的链接编号。只迁移可定位的整店失败，跳过不适用来源的记录。
WITH events AS (
  SELECT store_id, source, detail->>'error' AS error, received_at AS observed_at
  FROM temu_ingest_log
  WHERE detail->>'via' = 'official-api' AND NOT (detail ? 'skipped')
  UNION ALL
  SELECT s.id, entry.key, entry.value->>'error', s.last_sync_at
  FROM temu_store s CROSS JOIN LATERAL jsonb_each(s.last_sync_status->'sources') entry
  WHERE s.last_sync_at IS NOT NULL AND NOT coalesce((entry.value->>'skipped')::boolean, false)
), latest AS (
  SELECT DISTINCT ON (store_id, source) store_id, source, error, observed_at
  FROM events ORDER BY store_id, source, observed_at DESC
)
INSERT INTO temu_sync_source_state(store_id, source, error, observed_at)
SELECT store_id, CASE WHEN source = 'api-ads-reports' AND error NOT LIKE '%reports.mall.query%'
  THEN 'ads-products' ELSE source END, error, observed_at
FROM latest WHERE error IS NOT NULL
  AND (source <> 'fatal' OR observed_at = (SELECT last_sync_at FROM temu_store WHERE id = latest.store_id));
