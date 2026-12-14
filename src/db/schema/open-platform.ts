import { sql } from "drizzle-orm"
import { foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core"
import { generationTasks } from "./tasks"
import { users } from "./auth"
import { enterprises } from "./enterprise"
import { temuApps, temuStores } from "./temu"

export const openConnections = pgTable("open_platform_connection", {
  id: uuid("id").defaultRandom().primaryKey(),
  enterpriseId: uuid("enterprise_id").notNull().references(() => enterprises.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 80 }).notNull(),
  keyHash: varchar("key_hash", { length: 64 }).notNull().unique(),
  encryptedKey: text("encrypted_key"),
  scopes: text("scopes").array().notNull(),
  generationUserId: uuid("generation_user_id"),
  generationKinds: text("generation_kinds").array().notNull().default(sql`'{}'::text[]`),
  createdBy: uuid("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  disabledAt: timestamp("disabled_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (t) => [
  unique("open_connection_tenant_key").on(t.id, t.enterpriseId),
  index("open_connection_tenant_time").on(t.enterpriseId, t.createdAt),
])

export const openCalls = pgTable("open_platform_call", {
  requestId: uuid("request_id").primaryKey(),
  enterpriseId: uuid("enterprise_id").notNull(),
  connectionId: uuid("connection_id").notNull(),
  transport: varchar("transport", { length: 8 }).notNull(),
  action: varchar("action", { length: 80 }).notNull(),
  target: varchar("target", { length: 128 }),
  status: integer("status").notNull(),
  errorCode: varchar("error_code", { length: 64 }),
  operationId: uuid("operation_id"),
  storeId: uuid("store_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ columns: [t.connectionId, t.enterpriseId], foreignColumns: [openConnections.id, openConnections.enterpriseId] }).onDelete("cascade"),
  index("open_call_tenant_time").on(t.enterpriseId, t.createdAt),
  index("open_call_connection_time").on(t.connectionId, t.createdAt),
  index("open_call_operation").on(t.enterpriseId, t.connectionId, t.operationId).where(sql`${t.operationId} is not null`),
  index("open_call_store_time").on(t.enterpriseId, t.storeId, t.createdAt).where(sql`${t.storeId} is not null`),
])

export const openStoreGrants = pgTable("open_platform_store_grant", {
  enterpriseId: uuid("enterprise_id").notNull(),
  connectionId: uuid("connection_id").notNull(),
  storeId: uuid("store_id").notNull(),
  action: varchar("action", { length: 80 }).notNull(),
}, t => [
  primaryKey({ columns: [t.connectionId, t.storeId, t.action] }),
  foreignKey({ name: "open_store_grant_connection", columns: [t.connectionId, t.enterpriseId], foreignColumns: [openConnections.id, openConnections.enterpriseId] }).onDelete("cascade"),
  foreignKey({ name: "open_store_grant_store", columns: [t.storeId, t.enterpriseId], foreignColumns: [temuStores.id, temuStores.enterpriseId] }).onDelete("cascade"),
])

export const openTemuAppGrants = pgTable("open_platform_temu_app_grant", {
  enterpriseId: uuid("enterprise_id").notNull(),
  connectionId: uuid("connection_id").notNull(),
  appId: uuid("app_id").notNull(),
  action: varchar("action", { length: 80 }).notNull(),
}, t => [
  primaryKey({ columns: [t.connectionId, t.appId, t.action] }),
  foreignKey({ name: "open_temu_app_grant_connection", columns: [t.connectionId, t.enterpriseId], foreignColumns: [openConnections.id, openConnections.enterpriseId] }).onDelete("cascade"),
  foreignKey({ name: "open_temu_app_grant_app", columns: [t.appId, t.enterpriseId], foreignColumns: [temuApps.id, temuApps.enterpriseId] }).onDelete("cascade"),
  index("open_temu_app_grant_tenant_app").on(t.enterpriseId, t.appId),
])

export const openOperations = pgTable("open_platform_operation", {
  id: uuid("id").defaultRandom().primaryKey(),
  enterpriseId: uuid("enterprise_id").notNull(),
  connectionId: uuid("connection_id").notNull(),
  operationId: uuid("operation_id").notNull(),
  storeId: uuid("store_id"),
  action: varchar("action", { length: 80 }).notNull(),
  parameterHash: varchar("parameter_hash", { length: 64 }).notNull(),
  state: varchar("state", { length: 16 }).$type<"pending" | "succeeded" | "rejected" | "uncertain">().notNull(),
  receipt: jsonb("receipt").$type<Record<string, unknown>>(),
  error: jsonb("error").$type<{ status: number; code: string; message: string }>(),
  payload: jsonb("payload").$type<Record<string, unknown>>(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  foreignKey({ name: "open_operation_connection", columns: [t.connectionId, t.enterpriseId], foreignColumns: [openConnections.id, openConnections.enterpriseId] }).onDelete("cascade"),
  unique("open_operation_identity").on(t.enterpriseId, t.connectionId, t.operationId),
  index("open_op_temu_queue").on(t.createdAt, t.id).where(sql`${t.storeId} is not null and ${t.state} = 'pending' and ${t.startedAt} is null`),
  uniqueIndex("open_op_temu_running_store").on(t.storeId).where(sql`${t.storeId} is not null and ${t.state} = 'pending' and ${t.startedAt} is not null`),
])

export const receiptApprovers = pgTable("open_production_receipt_approver", {
  enterpriseId: uuid("enterprise_id").notNull(),
  connectionId: uuid("connection_id").notNull(),
  kind: varchar("kind", { length: 8 }).$type<"member" | "group">().notNull(),
  subjectId: uuid("subject_id").notNull(),
  createdBy: uuid("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  primaryKey({ columns: [t.enterpriseId, t.connectionId, t.kind, t.subjectId] }),
  foreignKey({ columns: [t.connectionId, t.enterpriseId], foreignColumns: [openConnections.id, openConnections.enterpriseId] }).onDelete("cascade"),
])

// Keep the snapshot and decision when a production order is deleted and reversed.
export const receiptRequests = pgTable("open_production_receipt_request", {
  id: uuid("id").defaultRandom().primaryKey(),
  enterpriseId: uuid("enterprise_id").notNull(),
  connectionId: uuid("connection_id").notNull(),
  operationId: uuid("operation_id").notNull(),
  orderId: uuid("order_id").notNull(),
  productId: uuid("product_id").notNull(),
  productCode: varchar("product_code", { length: 32 }).notNull(),
  warehouseId: uuid("warehouse_id").notNull(),
  qty: integer("qty").notNull(),
  boxQty: integer("box_qty"),
  reason: varchar("reason", { length: 255 }).notNull(),
  initialStock: integer("initial_stock").notNull(),
  initialRemaining: integer("initial_remaining").notNull(),
  status: varchar("status", { length: 24 }).$type<"awaiting_site_review" | "received" | "refused" | "invalidated">().default("awaiting_site_review").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  reviewedBy: uuid("reviewed_by"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  decisionReason: text("decision_reason"),
  movementId: uuid("movement_id"),
}, t => [
  unique().on(t.enterpriseId, t.connectionId, t.operationId),
  foreignKey({ columns: [t.enterpriseId, t.connectionId, t.operationId], foreignColumns: [openOperations.enterpriseId, openOperations.connectionId, openOperations.operationId] }).onDelete("cascade"),
  index("open_receipt_pending").on(t.enterpriseId, t.status, t.createdAt),
  index("open_receipt_order").on(t.enterpriseId, t.orderId),
])

export const generationReferences = pgTable("open_generation_reference", {
  id: uuid("id").defaultRandom().primaryKey(),
  enterpriseId: uuid("enterprise_id").notNull().references(() => enterprises.id, { onDelete: "cascade" }),
  connectionId: uuid("connection_id"),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  contentType: text("content_type").notNull(),
  byteSize: integer("byte_size").notNull(),
  objectUrl: text("object_url").notNull(),
  readyAt: timestamp("ready_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  foreignKey({ columns: [t.connectionId, t.enterpriseId], foreignColumns: [openConnections.id, openConnections.enterpriseId] }).onDelete("cascade"),
])

export type ImageDeliveryState = "waiting" | "submitting" | "polling" | "transferring" | "uncertain" | "completed" | "failed"

export const imageDeliveries = pgTable("open_image_delivery", {
  taskId: uuid("task_id").notNull().references(() => generationTasks.id, { onDelete: "cascade" }),
  index: integer("image_index").notNull(),
  state: text("state").$type<ImageDeliveryState>().notNull().default("waiting"),
  upstreamId: text("upstream_id"),
  sourceUrl: text("source_url"),
  resultUrl: text("result_url"),
  width: integer("width"),
  height: integer("height"),
  error: text("error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, t => [
  primaryKey({ columns: [t.taskId, t.index] }),
])
