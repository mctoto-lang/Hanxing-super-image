ALTER TABLE "selection_bookmark" ADD COLUMN "shared_at" timestamptz;
CREATE INDEX "sb_shared_created" ON "selection_bookmark" ("shared_at", "id") WHERE "shared_at" IS NOT NULL;
--> statement-breakpoint
DROP TABLE "selection_project_activity";
DROP TABLE "selection_project_item";
DROP TABLE "selection_project";
