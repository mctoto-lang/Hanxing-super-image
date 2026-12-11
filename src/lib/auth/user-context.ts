import type { DbTx } from "@/server/services/credits-service"
import { eq } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises, permissionGroups, users, type ModuleName, type EnterpriseRole } from "@/db/schema"

/** 企业行的推断类型 */
type Enterprise = typeof enterprises.$inferSelect
/** 权限组行的推断类型 */
type PermissionGroup = typeof permissionGroups.$inferSelect
/** 用户行的推断类型 */
type User = typeof users.$inferSelect

/**
 * 用户上下文三元组（手册 §5.1、§10.2）
 *
 * 每个服务端请求通过 getCurrentUserContext() 拿到 (user, enterprise, group)，
 * 后续所有业务查询必须基于此作用域注入 enterpriseId（多租户铁律）。
 */
export interface UserContext {
  user: Pick<
    User,
    | "id"
    | "username"
    | "name"
    | "email"
    | "image"
    | "isSuperAdmin"
    | "enterpriseId"
    | "enterpriseRole"
    | "groupId"
    | "creditsBalance"
  >
  enterprise: Enterprise | null // 超管为 null
  group: PermissionGroup | null // 超管或未分配组时为 null
  /** 模块访问校验：企业已开通模块 ∩ 权限组允许页面（手册 D22+D21） */
  accessibleModules: ModuleName[]
  /** 是否可访问某模块 */
  canAccess: (module: ModuleName) => boolean
}

export type { EnterpriseRole }

export async function loadUserContext(userId: string, executor: DbTx | typeof db = db): Promise<UserContext | null> {
  const [user] = await executor
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  if (!user || user.status !== "active") return null

  let enterprise: Enterprise | null = null
  let group: PermissionGroup | null = null

  if (user.enterpriseId) {
    ;[enterprise] = await executor
      .select()
      .from(enterprises)
      .where(eq(enterprises.id, user.enterpriseId))
      .limit(1)
    // 企业已停用则视为无有效企业作用域（§R9：操作全部 403）
    if (enterprise?.status !== "active") enterprise = null
  }

  if (user.groupId) {
    ;[group] = await executor
      .select()
      .from(permissionGroups)
      .where(eq(permissionGroups.id, user.groupId))
      .limit(1)
    // 防御纵深：权限组必须属于用户所在企业（正常流程分配组时已校验；
    // DB 直写/脏数据会让 allowedModels/allowedPages 跨企业生效，按无组处理）
    if (group && group.enterpriseId !== user.enterpriseId) {
      console.warn(
        `[auth] 权限组归属异常，已忽略：group=${group.id} 属企业 ${group.enterpriseId}，` +
          `用户=${user.id} 属企业 ${user.enterpriseId ?? "无"}`,
      )
      group = null
    }
  }

  const accessibleModules = computeAccessibleModules(
    user.isSuperAdmin,
    enterprise?.enabledModules ?? [],
    group?.allowedPages ?? [],
  )

  return {
    user: {
      id: user.id,
      username: user.username,
      name: user.name,
      email: user.email,
      image: user.image,
      isSuperAdmin: user.isSuperAdmin,
      enterpriseId: user.enterpriseId,
      enterpriseRole: user.enterpriseRole,
      groupId: user.groupId,
      creditsBalance: user.creditsBalance,
    },
    enterprise,
    group,
    accessibleModules,
    canAccess: (module) => accessibleModules.includes(module),
  }
}

/**
 * 模块访问校验链（手册 §5.1）：
 *   企业 enabledModules 是否含目标模块？ → 否：403
 *     └ 是 → 权限组 allowedPages 是否含目标页？ → 否：403
 *             └ 是 → 放行
 *
 * 超管无企业归属，不进入业务页（创作/资产/批量/商品），仅保留个人设置。
 */
export function computeAccessibleModules(
  isSuperAdmin: boolean,
  enterpriseModules: ModuleName[],
  groupAllowedPages: ModuleName[],
): ModuleName[] {
  if (isSuperAdmin) {
    // 超管：仅个人设置（平台管理入口走二级导航，不走业务模块）
    return ["settings"]
  }
  if (groupAllowedPages.length === 0) {
    return enterpriseModules
  }
  return enterpriseModules.filter((m) => groupAllowedPages.includes(m))
}
