import { and, eq } from "drizzle-orm"
import { db } from "@/db/client"
import { TEMU_TAB_MODULES, temuStores, type TemuTabModule } from "@/db/schema"
import { getCurrentEnterpriseScope, requireEnterpriseContext, type UserContext } from "@/lib/auth/session"
import { MODULE_LABELS } from "@/lib/modules"
import { currentOpenTemuQuery } from "./temu-query-scope"
import { authorizedTemuMutation } from "./temu-mutation-scope"
import type { QueuedTemuAction } from "@/lib/open-platform/temu-write-catalog"

export async function temuReportScope(storeId: string | undefined, tab: TemuTabModule) {
  const query = currentOpenTemuQuery(storeId, tab)
  if (query) return { enterpriseId: query.store.enterpriseId, warehouseRead: query.warehouseRead, demo: query.store.isDemo }
  const ctx = await requireTemuContext(tab)
  return { enterpriseId: getCurrentEnterpriseScope(ctx).enterpriseId, warehouseRead: ctx.canAccess("inventory"), demo: undefined }
}

/** 共用查询可由任一对应标签使用，每个标签都需要 TEMU 入口权限。 */
export function temuAccessError(ctx: UserContext, ...tabs: TemuTabModule[]): string | null {
  if (!ctx.canAccess("temu")) return "当前账号没有「TEMU」页面权限，无法执行该操作"
  if (tabs.length && !tabs.some((tab) => ctx.canAccess(tab))) {
    return `当前账号没有「${tabs.map((tab) => MODULE_LABELS[tab]).join(" / ")}」页面权限，无法执行该操作`
  }
  return null
}

export async function requireTemuContext(...tabs: TemuTabModule[]) {
  const ctx = await requireEnterpriseContext()
  const error = temuAccessError(ctx, ...tabs)
  if (error) throw new Error(error)
  if (!tabs.length && !Object.values(TEMU_TAB_MODULES).some(ctx.canAccess)
    && ctx.user.enterpriseRole !== "owner" && ctx.user.enterpriseRole !== "admin") {
    throw new Error("当前账号没有可访问的 TEMU 标签页")
  }
  return ctx
}

export async function requireTemuStore(storeId: string, tab: TemuTabModule) {
  const query = currentOpenTemuQuery(storeId, tab)
  if (query) return { ok: true as const, store: query.store }
  return requireTemuStoreForUser(storeId, tab)
}

export async function requireTemuWriteStore(storeId: string, tab: TemuTabModule, action: QueuedTemuAction) {
  const mutation = authorizedTemuMutation(action, storeId)
  if (mutation) return { ok: true as const, store: mutation.store }
  return requireTemuStoreForUser(storeId, tab)
}

async function requireTemuStoreForUser(storeId: string, tab: TemuTabModule) {
  let ctx: UserContext
  try {
    ctx = await requireTemuContext(tab)
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message.replace(/^FORBIDDEN: /, "") : "登录状态失效" }
  }
  const { enterpriseId } = getCurrentEnterpriseScope(ctx)
  const [store] = await db.select().from(temuStores)
    .where(and(eq(temuStores.id, storeId), eq(temuStores.enterpriseId, enterpriseId)))
    .limit(1)
  if (!store) return { ok: false as const, error: "店铺不存在或不属于当前企业" }
  if (!store.enabled) return { ok: false as const, error: "店铺已停用" }
  return { ok: true as const, store }
}
