ALTER TABLE "generation_task" ADD COLUMN "billing_batch_id" uuid;
--> statement-breakpoint
CREATE INDEX "image_attempt_due" ON "generation_task" ("open_next_attempt_at", "id") WHERE "open_next_attempt_at" IS NOT NULL AND "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "image_billing_batch" ON "generation_task" ("billing_batch_id") WHERE "billing_batch_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "chat_task" ADD COLUMN "lease_token" uuid, ADD COLUMN "lease_until" timestamptz;
--> statement-breakpoint
ALTER TABLE "temu_store" ADD COLUMN "sync_token" uuid, ADD COLUMN "sync_pending_id" uuid, ADD COLUMN "sync_running_id" uuid;
--> statement-breakpoint
CREATE TABLE "temu_sync_receipt" (
  "id" uuid PRIMARY KEY,
  "store_id" uuid NOT NULL REFERENCES "temu_store"("id") ON DELETE CASCADE,
  "status" jsonb NOT NULL,
  "finished_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "provider_request" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "enterprise_id" uuid NOT NULL REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "task_id" uuid NOT NULL, "kind" text NOT NULL, "model_id" uuid NOT NULL, "attempt" integer NOT NULL,
  "indexes" jsonb, "started_at" timestamptz NOT NULL, "submitted_at" timestamptz NOT NULL DEFAULT now(),
  "upstream_id" text, "status" text NOT NULL DEFAULT 'submitted', "refunded_credits" integer NOT NULL DEFAULT 0,
  "supplier_cost_micros" integer, "currency" varchar(8), "reviewed_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX "provider_request_task" ON "provider_request" ("task_id","attempt");
--> statement-breakpoint
CREATE INDEX "provider_request_review" ON "provider_request" ("enterprise_id","status","submitted_at");
