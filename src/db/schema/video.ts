import { sql } from "drizzle-orm"
import {
  boolean, doublePrecision, index, integer, jsonb, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid, varchar,
} from "drizzle-orm/pg-core"
import type { VideoPrices, VideoScenario, VideoTaskInput, VideoBrief } from "@/lib/video/model-types"
import type { VideoCapabilities } from "@/lib/video/capabilities"
import { users } from "./auth"
import { enterprises, permissionGroups } from "./enterprise"

export const videoProtocolEnum = pgEnum("video_protocol", ["grsai", "jimeng"])
export const videoStatusEnum = pgEnum("video_status", [
  "queued", "submitting", "processing", "transferring", "uncertain", "completed", "failed", "cancelled",
])

export const videoModels = pgTable("video_model", {
  id: uuid("id").defaultRandom().primaryKey(),
  enterpriseId: uuid("enterprise_id").references(() => enterprises.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 100 }).notNull(),
  displayName: varchar("display_name", { length: 200 }).notNull(),
  description: text("description"),
  badgeText: varchar("badge_text", { length: 30 }),
  badgeColor: varchar("badge_color", { length: 30 }),
  iconUrl: text("icon_url"),
  protocol: videoProtocolEnum("protocol").notNull(),
  apiEndpoint: text("api_endpoint").notNull(),
  apiKeyEncrypted: text("api_key_encrypted").notNull(),
  prices: jsonb("prices").$type<VideoPrices>().notNull(),
  capabilities: jsonb("capabilities").$type<VideoCapabilities>().notNull(),
  maxConcurrent: integer("max_concurrent").default(2).notNull(),
  isActive: boolean("is_active").default(false).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex("video_model_platform_unique").on(t.name, t.apiEndpoint).where(sql`${t.enterpriseId} IS NULL`),
  uniqueIndex("video_model_enterprise_unique").on(t.enterpriseId, t.name, t.apiEndpoint).where(sql`${t.enterpriseId} IS NOT NULL`),
  index("video_model_enterprise_sort").on(t.enterpriseId, t.sortOrder),
])

export const videoConversations = pgTable("video_conversation", {
  id: uuid("id").defaultRandom().primaryKey(),
  enterpriseId: uuid("enterprise_id").notNull().references(() => enterprises.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: varchar("title", { length: 60 }).notNull(),
  lastImageThumb: text("last_image_thumb"),
  pinnedAt: timestamp("pinned_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (t) => [
  index("video_conversation_owner_updated").on(t.enterpriseId, t.userId, t.updatedAt),
])

export const videoBatches = pgTable("video_batch", {
  id: uuid("id").defaultRandom().primaryKey(),
  enterpriseId: uuid("enterprise_id").notNull().references(() => enterprises.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  conversationId: uuid("conversation_id").references(() => videoConversations.id, { onDelete: "set null" }),
  openConnectionId: uuid("open_connection_id"),
  clientRequestId: uuid("client_request_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("video_batch_conversation").on(t.conversationId),
  uniqueIndex("video_batch_client_request").on(t.enterpriseId, t.userId, t.clientRequestId).where(sql`${t.openConnectionId} is null`),
  uniqueIndex("video_batch_open_request").on(t.enterpriseId, t.openConnectionId, t.clientRequestId).where(sql`${t.openConnectionId} is not null`),
])

export const videoTasks = pgTable("video_task", {
  id: uuid("id").defaultRandom().primaryKey(),
  batchId: uuid("batch_id").notNull().references(() => videoBatches.id, { onDelete: "cascade" }),
  enterpriseId: uuid("enterprise_id").notNull().references(() => enterprises.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  groupId: uuid("group_id").references(() => permissionGroups.id, { onDelete: "set null" }),
  modelId: uuid("model_id").notNull().references(() => videoModels.id, { onDelete: "restrict" }),
  modelName: text("model_name").notNull(),
  scenario: varchar("scenario", { length: 20 }).$type<VideoScenario>().notNull(),
  brief: jsonb("brief").$type<VideoBrief>(),
  publishCopy: text("publish_copy"),
  prompt: text("prompt").notNull(),
  requestedSeconds: integer("requested_seconds").notNull(),
  requestedResolution: text("requested_resolution").notNull(),
  aspectRatio: text("aspect_ratio").notNull(),
  input: jsonb("input").$type<VideoTaskInput>().notNull(),
  priceSnapshot: jsonb("price_snapshot").$type<VideoPrices>().notNull(),
  estimatedCredits: integer("estimated_credits").notNull(),
  actualCredits: integer("actual_credits").default(0).notNull(),
  resultUrl: text("result_url"),
  favoritedAt: timestamp("favorited_at", { withTimezone: true }),
  actualSeconds: doublePrecision("actual_seconds"),
  actualResolution: text("actual_resolution"),
  upstreamId: text("upstream_id"),
  downloadUrl: text("download_url"),
  error: text("error"),
  status: videoStatusEnum("status").default("queued").notNull(),
  progress: integer("progress").default(0).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  submittedAt: timestamp("submitted_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  nextPollAt: timestamp("next_poll_at", { withTimezone: true }).defaultNow().notNull(),
  leaseToken: uuid("lease_token"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (t) => [
  index("video_task_batch").on(t.batchId),
  index("video_task_queue").on(t.status, t.nextPollAt),
  index("video_task_enterprise_user_created").on(t.enterpriseId, t.userId, t.createdAt),
  index("video_task_enterprise_created").on(t.enterpriseId, t.createdAt),
  index("video_task_model_status").on(t.modelId, t.status),
  index("video_task_owner_favorites").on(t.enterpriseId, t.userId, t.createdAt)
    .where(sql`${t.favoritedAt} is not null`),
])
