import { and, asc, eq, inArray, isNull, or } from "drizzle-orm"
import { db } from "@/db/client"
import { videoModels } from "@/db/schema"
import type { UserContext } from "@/lib/auth/session"

type Model = typeof videoModels.$inferSelect
type AccessModel = Pick<Model, "id" | "enterpriseId" | "isActive">

export function checkVideoModelAccess(ctx: UserContext, model: AccessModel): string | null {
  if (!ctx.enterprise || !ctx.canAccess("video")) return "当前账户未开通视频生成"
  if (!model.isActive) return "视频模型已停用"
  if (model.enterpriseId && model.enterpriseId !== ctx.enterprise.id) return "视频模型不属于本企业"
  const presets = ctx.enterprise.visiblePresetVideoModels
  if (!model.enterpriseId && presets.length && !presets.includes(model.id)) return "该平台视频模型未对企业开放"
  const group = ctx.group?.allowedVideoModels ?? []
  if (group.length && !group.includes(model.id)) return "当前权限组未开放该视频模型"
  return null
}

export function enterpriseVideoModelCondition(enterpriseId: string, presets: string[]) {
  const platform = isNull(videoModels.enterpriseId)
  return or(eq(videoModels.enterpriseId, enterpriseId), presets.length
    ? and(platform, inArray(videoModels.id, presets)) : platform)
}

/** 仅向创作界面返回展示和计价字段。 */
export async function accessibleVideoModels(ctx: UserContext) {
  if (!ctx.enterprise || !ctx.canAccess("video")) return []
  const allowed = ctx.group?.allowedVideoModels ?? []
  return db.select({
    id: videoModels.id, name: videoModels.name, displayName: videoModels.displayName,
    description: videoModels.description, badgeText: videoModels.badgeText,
    badgeColor: videoModels.badgeColor, iconUrl: videoModels.iconUrl,
    protocol: videoModels.protocol, capabilities: videoModels.capabilities, prices: videoModels.prices,
  }).from(videoModels).where(and(
    eq(videoModels.isActive, true),
    enterpriseVideoModelCondition(ctx.enterprise.id, ctx.enterprise.visiblePresetVideoModels),
    allowed.length ? inArray(videoModels.id, allowed) : undefined,
  )).orderBy(asc(videoModels.sortOrder), asc(videoModels.createdAt), asc(videoModels.id))
}
