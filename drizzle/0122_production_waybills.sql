CREATE TABLE "inventory_production_waybill" (
  "order_id" uuid PRIMARY KEY REFERENCES "inventory_production_order"("id") ON DELETE CASCADE,
  "enterprise_id" uuid NOT NULL REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "carrier" varchar(40) NOT NULL,
  "tracking_no" varchar(80) NOT NULL,
  "version" uuid DEFAULT gen_random_uuid() NOT NULL,
  "phone_kind" text,
  "phone_encrypted" text,
  "trace" jsonb,
  "checked_at" timestamptz,
  "last_error" text,
  "request_id" uuid,
  "request_started_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX "inv_waybill_enterprise" ON "inventory_production_waybill" ("enterprise_id");
