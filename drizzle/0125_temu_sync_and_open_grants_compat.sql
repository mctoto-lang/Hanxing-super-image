-- 早期环境的 0123/0124 台账时间可能与合并后的迁移相同，但对应的对象不同。
-- 仅补齐缺失对象，保持已安装环境的迁移记录和同步结果。
ALTER TABLE "temu_store" ADD COLUMN IF NOT EXISTS "is_shipping_main" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "temu_store_shipping_main" ON "temu_store" ("app_id") WHERE "is_shipping_main";
--> statement-breakpoint
ALTER TABLE "temu_product"
  ADD COLUMN IF NOT EXISTS "goods_data_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "lifecycle_data_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "price_data_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "image_data_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "temu_ship_order" ADD COLUMN IF NOT EXISTS "synced_at" timestamptz;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('temu_sync_source_state') IS NULL THEN
    CREATE TABLE "temu_sync_source_state" (
      "store_id" uuid NOT NULL REFERENCES "temu_store"("id") ON DELETE CASCADE,
      "source" varchar(64) NOT NULL,
      "subject" varchar(64) NOT NULL DEFAULT '',
      "error" text,
      "observed_at" timestamptz NOT NULL,
      PRIMARY KEY ("store_id", "source", "subject")
    );

    -- 旧日志仅能恢复整店来源。取每个来源最近的结果，以免重新显示已经恢复的故障。
    WITH events AS (
      SELECT store_id, source, detail->>'error' AS error, received_at AS observed_at
      FROM temu_ingest_log
      WHERE detail->>'via' = 'official-api' AND NOT (detail ? 'skipped')
        AND detail->>'scope' IS DISTINCT FROM 'links'
      UNION ALL
      SELECT s.id, entry.key, entry.value->>'error', s.last_sync_at
      FROM temu_store s CROSS JOIN LATERAL jsonb_each(s.last_sync_status->'sources') entry
      WHERE s.last_sync_at IS NOT NULL AND NOT coalesce((entry.value->>'skipped')::boolean, false)
        AND coalesce(entry.value->>'error', '') NOT LIKE '部分链接：%'
    ), latest AS (
      SELECT DISTINCT ON (store_id, source) store_id, source, error, observed_at
      FROM events ORDER BY store_id, source, observed_at DESC, error NULLS FIRST
    )
    INSERT INTO temu_sync_source_state(store_id, source, error, observed_at)
    SELECT store_id, CASE WHEN source = 'api-ads-reports' AND error NOT LIKE '%reports.mall.query%'
      THEN 'ads-products' ELSE source END, error, observed_at
    FROM latest WHERE error IS NOT NULL
      AND (source <> 'fatal' OR observed_at = (SELECT last_sync_at FROM temu_store WHERE id = latest.store_id))
    ORDER BY observed_at DESC
    ON CONFLICT DO NOTHING;
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "temu_sync_open_issues" ON "temu_sync_source_state" ("store_id", "subject") WHERE "error" IS NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'temu_app'::regclass AND conname = 'temu_app_tenant_key'
  ) THEN
    ALTER TABLE "temu_app" ADD CONSTRAINT "temu_app_tenant_key" UNIQUE ("id", "enterprise_id");
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "open_platform_temu_app_grant" (
  "enterprise_id" uuid NOT NULL,
  "connection_id" uuid NOT NULL,
  "app_id" uuid NOT NULL,
  "action" varchar(80) NOT NULL,
  PRIMARY KEY ("connection_id", "app_id", "action"),
  CONSTRAINT "open_temu_app_grant_connection" FOREIGN KEY ("connection_id", "enterprise_id")
    REFERENCES "open_platform_connection" ("id", "enterprise_id") ON DELETE CASCADE,
  CONSTRAINT "open_temu_app_grant_app" FOREIGN KEY ("app_id", "enterprise_id")
    REFERENCES "temu_app" ("id", "enterprise_id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "open_temu_app_grant_tenant_app" ON "open_platform_temu_app_grant" ("enterprise_id", "app_id");
