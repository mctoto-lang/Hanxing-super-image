CREATE TABLE "video_conversation" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "enterprise_id" uuid NOT NULL REFERENCES "enterprise"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "title" varchar(60) NOT NULL,
  "last_image_thumb" text,
  "pinned_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "deleted_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX "video_conversation_owner_updated" ON "video_conversation" ("enterprise_id", "user_id", "updated_at");
--> statement-breakpoint
ALTER TABLE "video_batch" ADD COLUMN "conversation_id" uuid REFERENCES "video_conversation"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX "video_batch_conversation" ON "video_batch" ("conversation_id");
--> statement-breakpoint
ALTER TABLE "video_task" ADD COLUMN "brief" jsonb, ADD COLUMN "publish_copy" text;
