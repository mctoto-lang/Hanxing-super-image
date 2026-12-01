import { sql } from "drizzle-orm"
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core"
import { enterprises } from "./enterprise"
import { users } from "./auth"
import type { ReportScope, ReviewReportData } from "@/lib/selection/workspace-types"

/** Stable identity; snapshots and private bookmarks remain in the original tables. */
export const selectionObjects = pgTable(
  "selection_object",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    enterpriseId: uuid("enterprise_id")
      .notNull()
      .references(() => enterprises.id, { onDelete: "cascade" }),
    platform: varchar("platform", { length: 32 }).notNull(),
    canonicalUrl: text("canonical_url").notNull(),
    externalId: text("external_id"),
    title: text("title"),
    imageUrl: text("image_url"),
    country: varchar("country", { length: 16 }),
    latestResultId: uuid("latest_result_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("so_identity").on(t.enterpriseId, t.platform, t.canonicalUrl)],
)

/** A persisted analysis job also owns its immutable report version and sample IDs. */
export const selectionAnalysisJobs = pgTable(
  "selection_analysis_job",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    enterpriseId: uuid("enterprise_id")
      .notNull()
      .references(() => enterprises.id, { onDelete: "cascade" }),
    objectId: uuid("object_id")
      .notNull()
      .references(() => selectionObjects.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    sourceTaskId: uuid("source_task_id"),
    status: varchar("status", { length: 16 }).default("queued").notNull(),
    scope: jsonb("scope").$type<ReportScope>().notNull(),
    reviewIds: jsonb("review_ids").$type<string[]>().default([]).notNull(),
    acquiredCount: integer("acquired_count").default(0).notNull(),
    dedupedCount: integer("deduped_count").default(0).notNull(),
    analyzedCount: integer("analyzed_count").default(0).notNull(),
    report: jsonb("report").$type<ReviewReportData>(),
    error: text("error"),
    attempts: integer("attempts").default(0).notNull(),
    leaseToken: uuid("lease_token"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    index("saj_queue").on(t.status, t.createdAt),
    index("saj_object").on(t.enterpriseId, t.objectId, t.createdAt),
    uniqueIndex("saj_source_task")
      .on(t.sourceTaskId)
      .where(sql`${t.sourceTaskId} is not null`),
  ],
)
