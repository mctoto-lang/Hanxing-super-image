ALTER TABLE "open_platform_operation"
  ADD COLUMN "store_id" uuid,
  ADD COLUMN "payload" jsonb,
  ADD COLUMN "started_at" timestamptz;
--> statement-breakpoint
CREATE INDEX "open_op_temu_queue" ON "open_platform_operation" ("created_at", "id")
  WHERE "store_id" IS NOT NULL AND "state" = 'pending' AND "started_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "open_op_temu_running_store" ON "open_platform_operation" ("store_id")
  WHERE "store_id" IS NOT NULL AND "state" = 'pending' AND "started_at" IS NOT NULL;
