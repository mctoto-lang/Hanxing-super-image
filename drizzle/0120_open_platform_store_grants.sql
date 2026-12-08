ALTER TABLE "temu_store" ADD CONSTRAINT "temu_store_tenant_key" UNIQUE ("id", "enterprise_id");
--> statement-breakpoint
CREATE TABLE "open_platform_store_grant" (
  "enterprise_id" uuid NOT NULL,
  "connection_id" uuid NOT NULL,
  "store_id" uuid NOT NULL,
  "action" varchar(80) NOT NULL,
  PRIMARY KEY ("connection_id", "store_id", "action"),
  CONSTRAINT "open_store_grant_connection" FOREIGN KEY ("connection_id", "enterprise_id")
    REFERENCES "open_platform_connection" ("id", "enterprise_id") ON DELETE CASCADE,
  CONSTRAINT "open_store_grant_store" FOREIGN KEY ("store_id", "enterprise_id")
    REFERENCES "temu_store" ("id", "enterprise_id") ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE "open_platform_call" ADD COLUMN "store_id" uuid;
--> statement-breakpoint
CREATE INDEX "open_call_store_time" ON "open_platform_call" ("enterprise_id", "store_id", "created_at") WHERE "store_id" IS NOT NULL;
