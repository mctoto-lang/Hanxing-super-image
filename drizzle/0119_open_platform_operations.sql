CREATE TABLE "open_platform_operation" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "enterprise_id" uuid NOT NULL,
  "connection_id" uuid NOT NULL,
  "operation_id" uuid NOT NULL,
  "action" varchar(80) NOT NULL,
  "parameter_hash" varchar(64) NOT NULL,
  "state" varchar(16) NOT NULL,
  "receipt" jsonb,
  "error" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "open_operation_connection" FOREIGN KEY ("connection_id", "enterprise_id")
    REFERENCES "open_platform_connection" ("id", "enterprise_id") ON DELETE CASCADE,
  CONSTRAINT "open_operation_identity" UNIQUE ("enterprise_id", "connection_id", "operation_id")
);
--> statement-breakpoint
ALTER TABLE "open_platform_call" ADD COLUMN "operation_id" uuid;
--> statement-breakpoint
CREATE INDEX "open_call_operation" ON "open_platform_call" ("enterprise_id", "connection_id", "operation_id") WHERE "operation_id" IS NOT NULL;
