import { cache } from "react"
import { auth } from "@/lib/auth/config"
import { loadUserContext, type UserContext } from "./user-context"
export { computeAccessibleModules, type UserContext, type EnterpriseRole } from "./user-context"

export const getCurrentUserContext = cache(async (): Promise<UserContext | null> => {
  const session = await auth()
  return session?.user?.id ? loadUserContext(session.user.id) : null
})

/**
 * 要求当前用户必须登录且属于某企业，否则抛错（供 Server Action 入口校验）。
 */
export async function requireUserContext(): Promise<UserContext> {
  const ctx = await getCurrentUserContext()
  if (!ctx) throw new Error("UNAUTHORIZED: 未登录")
  return ctx
}

/**
 * 要求当前用户必须属于某企业（普通成员/管理员），超管和企业为空则拒绝。
 */
export async function requireEnterpriseContext(): Promise<UserContext> {
  const ctx = await requireUserContext()
  if (!ctx.enterprise || !ctx.user.enterpriseId) {
    throw new Error("FORBIDDEN: 当前用户无企业归属")
  }
  return ctx
}

/**
 * 要求当前用户必须是企业管理员（owner/admin）。
 */
export async function requireEnterpriseAdmin(): Promise<UserContext> {
  const ctx = await requireEnterpriseContext()
  if (ctx.user.enterpriseRole !== "owner" && ctx.user.enterpriseRole !== "admin") {
    throw new Error("FORBIDDEN: 需要企业管理员权限")
  }
  return ctx
}

/**
 * 要求当前用户必须是平台超管。
 */
export async function requireSuperAdmin(): Promise<UserContext> {
  const ctx = await requireUserContext()
  if (!ctx.user.isSuperAdmin) {
    throw new Error("FORBIDDEN: 需要平台超管权限")
  }
  return ctx
}

/**
 * 多租户数据隔离作用域注入器（手册 §10.2 铁律）。
 *
 * 所有业务查询强制带 WHERE enterprise_id = $user.enterpriseId。
 * 超管场景需显式声明（不应通过此函数）。
 */
export function getCurrentEnterpriseScope(ctx: UserContext): {
  enterpriseId: string
} {
  if (!ctx.user.enterpriseId) {
    throw new Error("FORBIDDEN: 当前用户无企业作用域")
  }
  return { enterpriseId: ctx.user.enterpriseId }
}
