CREATE TABLE "temu_packing_submission" (
  "enterprise_id" uuid NOT NULL REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "delivery_order_sn" varchar(64) NOT NULL,
  "store_id" uuid NOT NULL,
  "attempt_id" uuid NOT NULL,
  "state" varchar(16) NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("enterprise_id", "delivery_order_sn")
);
--> statement-breakpoint
CREATE INDEX "temu_packing_submission_attempt" ON "temu_packing_submission" ("enterprise_id", "attempt_id");
