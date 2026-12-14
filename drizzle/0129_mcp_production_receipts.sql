CREATE TABLE "open_production_receipt_approver" (
  "enterprise_id" uuid NOT NULL,
  "connection_id" uuid NOT NULL,
  "kind" varchar(8) NOT NULL CHECK ("kind" IN ('member','group')),
  "subject_id" uuid NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("enterprise_id","connection_id","kind","subject_id"),
  FOREIGN KEY ("connection_id","enterprise_id") REFERENCES "open_platform_connection" ("id","enterprise_id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE "open_production_receipt_request" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "enterprise_id" uuid NOT NULL,
  "connection_id" uuid NOT NULL,
  "operation_id" uuid NOT NULL,
  "order_id" uuid NOT NULL,
  "product_id" uuid NOT NULL,
  "product_code" varchar(32) NOT NULL,
  "warehouse_id" uuid NOT NULL,
  "qty" integer NOT NULL CHECK ("qty" > 0),
  "box_qty" integer,
  "reason" varchar(255) NOT NULL,
  "initial_stock" integer NOT NULL,
  "initial_remaining" integer NOT NULL,
  "status" varchar(24) NOT NULL DEFAULT 'awaiting_site_review',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "reviewed_by" uuid,
  "reviewed_at" timestamptz,
  "decision_reason" text,
  "movement_id" uuid,
  UNIQUE ("enterprise_id","connection_id","operation_id"),
  FOREIGN KEY ("enterprise_id","connection_id","operation_id") REFERENCES "open_platform_operation" ("enterprise_id","connection_id","operation_id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "open_receipt_pending" ON "open_production_receipt_request" ("enterprise_id","status","created_at");
--> statement-breakpoint
CREATE INDEX "open_receipt_order" ON "open_production_receipt_request" ("enterprise_id","order_id");
