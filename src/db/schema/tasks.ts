import { relations, sql } from "drizzle-orm"
import {
  boolean,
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
import {
  taskSourceEnum,
  taskStatusEnum,
  taskTypeEnum,
} from "./_shared"
import { enterprises } from "./enterprise"
import { users } from "./auth"
import { models } from "./models"
import { conversations } from "./conversations"

/**
 * 生图任务（手册 §4.3）
 *
 * 全表 enterpriseId 租户隔离；source 统一为 create/workspace/product（D13）；
 * creditsCharged 统一积分（无 creative/project 区分）。
 */
export const generationTasks = pgTable(
  "generation_task",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    enterpriseId: uuid("enterprise_id")
      .notNull()
      .references(() => enterprises.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 样机渲染任务无 AI 模型（走外部 psd-render-api），其余任务必填 */
    modelId: uuid("model_id").references(() => models.id, {
      onDelete: "restrict",
    }),
    prompt: text("prompt").notNull(),
    billingBatchId: uuid("billing_batch_id"),
    openConnectionId: uuid("open_connection_id"),
    openLeaseToken: uuid("open_lease_token"),
    openLeaseUntil: timestamp("open_lease_until", { withTimezone: true }),
    openNextAttemptAt: timestamp("open_next_attempt_at", { withTimezone: true }),
    imageSize: varchar("image_size", { length: 30 }),
    imageCount: integer("image_count").default(1).notNull(),
    status: taskStatusEnum("status").default("queued").notNull(),
    taskType: taskTypeEnum("task_type").default("normal").notNull(),
    source: taskSourceEnum("source").default("create").notNull(),
    priority: integer("priority").default(0).notNull(),
    creditsCharged: integer("credits_charged").default(0).notNull(),
    /** 提交时的单张计费单价（部分失败按张退款用；旧行为 null → 回退模型现价） */
    costPerImage: integer("cost_per_image"),
    resultImages: jsonb("result_images").$type<string[]>(),
    /** 转存时探测的像素尺寸（与 resultImages 按位置一一对应；
     *  null=未探测到（本桶复用/未知格式/存量未回填），供过期占位与
     *  加载前骨架使用真实比例） */
    resultImageSizes: jsonb("result_image_sizes").$type<
      ({ width: number; height: number } | null)[]
    >(),
    /** 已成功生成的图片序号（与 resultImages 按位置一一对应；部分失败重试仅补缺失序号） */
    succeededIndexes: jsonb("succeeded_indexes").$type<number[]>(),
    referenceImages: jsonb("reference_images").$type<string[]>(),
    /** 所属创作会话（自由创作页 §6 重新设计）；旧数据为 null */
    conversationId: uuid("conversation_id").references(
      () => conversations.id,
      { onDelete: "cascade" },
    ),
    errorMessage: text("error_message"),
    retryCount: integer("retry_count").default(0).notNull(),
    retryErrors: jsonb("retry_errors").$type<string[]>(),
    templateInfo: jsonb("template_info"),
    taskUuid: varchar("task_uuid", { length: 64 }),
    /** 软删除时间（null = 未删）：用户删任务/会话只隐藏，管理端看板/生图日志/积分流水仍可见 */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** 仅影响企业管理端生图日志，不影响作品、任务恢复与积分对账。 */
    adminLogHiddenAt: timestamp("admin_log_hidden_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    // §4.5 索引：按企业+状态查队列、按企业+用户查历史、taskUuid 唯一
    index("image_attempt_due").on(t.openNextAttemptAt, t.id).where(sql`${t.openNextAttemptAt} is not null and ${t.deletedAt} is null`),
    index("image_billing_batch").on(t.billingBatchId).where(sql`${t.billingBatchId} is not null`),
    index("open_image_due").on(t.openNextAttemptAt).where(sql`${t.openConnectionId} is not null and ${t.status} in ('queued','processing')`),
    index("gt_ent_status").on(t.enterpriseId, t.status),
    index("gt_ent_user_created").on(t.enterpriseId, t.userId, t.createdAt),
    uniqueIndex("gt_uuid").on(t.taskUuid),
  ],
)

/** API 调用日志（沿用旧项目，+ enterpriseId） */
export const apiCallLogs = pgTable(
  "api_call_log",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    enterpriseId: uuid("enterprise_id")
      .notNull()
      .references(() => enterprises.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => generationTasks.id, {
      onDelete: "cascade",
    }),
    modelId: uuid("model_id"),
    requestSummary: text("request_summary"),
    responseSummary: text("response_summary"),
    errorMessage: text("error_message"),
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("acl_ent_created").on(t.enterpriseId, t.createdAt)],
)

/** 任务收藏（沿用旧项目，+ enterpriseId） */
export const pinnedTasks = pgTable(
  "pinned_task",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    enterpriseId: uuid("enterprise_id")
      .notNull()
      .references(() => enterprises.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => generationTasks.id, { onDelete: "cascade" }),
    source: taskSourceEnum("source").default("create").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("pt_ent_user_task").on(t.enterpriseId, t.userId, t.taskId),
    index("pt_ent_user").on(t.enterpriseId, t.userId),
  ],
)

export const generationTasksRelations = relations(
  generationTasks,
  ({ one }) => ({
    enterprise: one(enterprises, {
      fields: [generationTasks.enterpriseId],
      references: [enterprises.id],
    }),
    user: one(users, {
      fields: [generationTasks.userId],
      references: [users.id],
    }),
    model: one(models, {
      fields: [generationTasks.modelId],
      references: [models.id],
    }),
    conversation: one(conversations, {
      fields: [generationTasks.conversationId],
      references: [conversations.id],
    }),
  }),
)

// 预留 boolean/text 引用避免 tree-shake 误删（pinnedTasks.note 用了 text）
void boolean

/** 逐次付费请求凭据。保留退款前后的上游关联，供应商成本与用户积分独立。 */
export const providerRequests = pgTable("provider_request", {
  id: uuid("id").defaultRandom().primaryKey(),
  enterpriseId: uuid("enterprise_id").notNull().references(() => enterprises.id, { onDelete: "cascade" }),
  taskId: uuid("task_id").notNull(),
  kind: text("kind").$type<"image" | "video">().notNull(),
  modelId: uuid("model_id").notNull(),
  attempt: integer("attempt").notNull(),
  indexes: jsonb("indexes").$type<number[]>(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true }).defaultNow().notNull(),
  upstreamId: text("upstream_id"),
  status: text("status").$type<"submitted" | "settled" | "refunded_pending_review" | "reviewed">().default("submitted").notNull(),
  refundedCredits: integer("refunded_credits").default(0).notNull(),
  supplierCostMicros: integer("supplier_cost_micros"),
  currency: varchar("currency", { length: 8 }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
}, t => [
  index("provider_request_task").on(t.taskId, t.attempt),
  index("provider_request_review").on(t.enterpriseId, t.status, t.submittedAt),
])
