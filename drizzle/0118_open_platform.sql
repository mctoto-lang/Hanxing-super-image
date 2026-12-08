CREATE TABLE "open_platform_connection" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "enterprise_id" uuid NOT NULL REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "name" varchar(80) NOT NULL,
  "key_hash" varchar(64) NOT NULL UNIQUE,
  "scopes" text[] NOT NULL,
  "created_by" uuid NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "revoked_at" timestamptz,
  CONSTRAINT "open_connection_tenant_key" UNIQUE ("id", "enterprise_id")
);
--> statement-breakpoint
CREATE INDEX "open_connection_tenant_time" ON "open_platform_connection" ("enterprise_id", "created_at");
--> statement-breakpoint
CREATE TABLE "open_platform_call" (
  "request_id" uuid PRIMARY KEY,
  "enterprise_id" uuid NOT NULL,
  "connection_id" uuid NOT NULL,
  "transport" varchar(8) NOT NULL,
  "action" varchar(80) NOT NULL,
  "target" varchar(128),
  "status" integer NOT NULL,
  "error_code" varchar(64),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY ("connection_id", "enterprise_id")
    REFERENCES "open_platform_connection" ("id", "enterprise_id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "open_call_tenant_time" ON "open_platform_call" ("enterprise_id", "created_at");
--> statement-breakpoint
CREATE INDEX "open_call_connection_time" ON "open_platform_call" ("connection_id", "created_at");
