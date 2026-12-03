ALTER TABLE "video_task" ADD COLUMN "favorited_at" timestamptz;
--> statement-breakpoint
CREATE INDEX "video_task_owner_favorites" ON "video_task" ("enterprise_id", "user_id", "created_at") WHERE "favorited_at" IS NOT NULL;
