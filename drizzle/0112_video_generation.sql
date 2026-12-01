ALTER TYPE "credit_tx_type" ADD VALUE IF NOT EXISTS 'video_deduct';
--> statement-breakpoint
ALTER TYPE "credit_tx_type" ADD VALUE IF NOT EXISTS 'video_refund';
--> statement-breakpoint
ALTER TABLE "enterprise"
  ADD COLUMN "video_max_concurrent" integer NOT NULL DEFAULT 2,
  ADD COLUMN "visible_preset_video_models" jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
ALTER TABLE "permission_group" ADD COLUMN "allowed_video_models" jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
CREATE TYPE "video_protocol" AS ENUM ('grsai', 'jimeng');
--> statement-breakpoint
CREATE TYPE "video_status" AS ENUM (
  'queued', 'submitting', 'processing', 'transferring', 'uncertain', 'completed', 'failed', 'cancelled'
);
--> statement-breakpoint
CREATE TABLE "video_model" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "enterprise_id" uuid REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "name" varchar(100) NOT NULL,
  "display_name" varchar(200) NOT NULL,
  "protocol" video_protocol NOT NULL,
  "api_endpoint" text NOT NULL,
  "api_key_encrypted" text NOT NULL,
  "prices" jsonb NOT NULL,
  "capabilities" jsonb NOT NULL,
  "max_concurrent" integer NOT NULL DEFAULT 2,
  "is_active" boolean NOT NULL DEFAULT false,
  "sort_order" integer NOT NULL DEFAULT 0,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX "video_model_platform_unique" ON "video_model" ("name", "api_endpoint") WHERE "enterprise_id" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "video_model_enterprise_unique" ON "video_model" ("enterprise_id", "name", "api_endpoint") WHERE "enterprise_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "video_model_enterprise_sort" ON "video_model" ("enterprise_id", "sort_order");
--> statement-breakpoint
CREATE TABLE "video_batch" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "enterprise_id" uuid NOT NULL REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "client_request_id" uuid NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX "video_batch_client_request" ON "video_batch" ("enterprise_id", "user_id", "client_request_id");
--> statement-breakpoint
CREATE TABLE "video_task" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "batch_id" uuid NOT NULL REFERENCES "video_batch"("id") ON DELETE CASCADE,
  "enterprise_id" uuid NOT NULL REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "group_id" uuid REFERENCES "permission_group"("id") ON DELETE SET NULL,
  "model_id" uuid NOT NULL REFERENCES "video_model"("id") ON DELETE RESTRICT,
  "model_name" text NOT NULL,
  "scenario" varchar(20) NOT NULL,
  "prompt" text NOT NULL,
  "requested_seconds" integer NOT NULL,
  "requested_resolution" text NOT NULL,
  "aspect_ratio" text NOT NULL,
  "input" jsonb NOT NULL,
  "price_snapshot" jsonb NOT NULL,
  "estimated_credits" integer NOT NULL,
  "actual_credits" integer NOT NULL DEFAULT 0,
  "result_url" text,
  "actual_seconds" double precision,
  "actual_resolution" text,
  "upstream_id" text,
  "download_url" text,
  "error" text,
  "status" video_status NOT NULL DEFAULT 'queued',
  "progress" integer NOT NULL DEFAULT 0,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "started_at" timestamptz,
  "submitted_at" timestamptz,
  "completed_at" timestamptz,
  "next_poll_at" timestamptz NOT NULL DEFAULT now(),
  "lease_token" uuid,
  "lease_until" timestamptz,
  "deleted_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX "video_task_batch" ON "video_task" ("batch_id");
--> statement-breakpoint
CREATE INDEX "video_task_queue" ON "video_task" ("status", "next_poll_at");
--> statement-breakpoint
CREATE INDEX "video_task_enterprise_user_created" ON "video_task" ("enterprise_id", "user_id", "created_at");
--> statement-breakpoint
CREATE INDEX "video_task_enterprise_created" ON "video_task" ("enterprise_id", "created_at");
--> statement-breakpoint
CREATE INDEX "video_task_model_status" ON "video_task" ("model_id", "status");
