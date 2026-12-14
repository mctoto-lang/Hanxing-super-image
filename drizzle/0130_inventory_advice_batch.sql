CREATE TABLE "inventory_advice_batch" (
  "enterprise_id" uuid NOT NULL REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL,
  "batch_id" uuid NOT NULL,
  "fingerprint" text NOT NULL,
  "receipt" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX "advice_batch_identity" ON "inventory_advice_batch" ("enterprise_id", "user_id", "batch_id");
--> statement-breakpoint
CREATE INDEX "selection_unsettled_created" ON "selection_task" ("created_at", "id") WHERE "actual_credits" IS NULL;
