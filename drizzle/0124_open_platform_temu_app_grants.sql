ALTER TABLE "temu_app" ADD CONSTRAINT "temu_app_tenant_key" UNIQUE ("id", "enterprise_id");
--> statement-breakpoint
CREATE TABLE "open_platform_temu_app_grant" (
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
CREATE INDEX "open_temu_app_grant_tenant_app" ON "open_platform_temu_app_grant" ("enterprise_id", "app_id");
