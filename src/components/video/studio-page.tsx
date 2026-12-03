import { desc, and, eq, isNull, sql } from "drizzle-orm"
import { z } from "zod"
import { requireUserContext } from "@/lib/auth/session"
import { isEnterpriseAdmin } from "@/lib/auth/permissions"
import { NoPermission } from "@/components/shared/no-permission"
import { accessibleVideoModels } from "@/server/services/video-models"
import { ownedVideoConversation } from "@/server/services/video-tasks"
import { listVideoConversationGroupsAction, listVideoWorksAction } from "@/server/actions/video"
import { db } from "@/db/client"
import { videoConversations, videoTasks } from "@/db/schema"
import { VideoStudio } from "./studio"
import type { Source, StudioPage } from "./common"

export async function VideoStudioPage({ page, batchId, conversationId, editId, toolHistory }: {
  page: StudioPage; batchId?: string; conversationId?: string; editId?: string; toolHistory?: boolean
}) {
  const ctx = await requireUserContext()
  if (!ctx.enterprise || !ctx.canAccess("video") || ctx.user.isSuperAdmin) return <NoPermission module="视频生成" />
  const sources: Source[] = []
  if (ctx.canAccess("assets")) sources.push("asset")
  if (ctx.canAccess("inventory")) sources.push("inventory")
  if (ctx.canAccess("temu") && ctx.canAccess("temu_products")) sources.push("temu")
  const edit = page !== "works" && z.uuid().safeParse(editId).data
  const batch = z.uuid().safeParse(batchId).data
  const [models, conversations, historyModels, editResult] = await Promise.all([
    accessibleVideoModels(ctx),
    page === "create" ? db.select({ id: videoConversations.id, title: videoConversations.title, lastImageThumb: videoConversations.lastImageThumb,
      pinnedAt: videoConversations.pinnedAt, updatedAt: videoConversations.updatedAt }).from(videoConversations)
      .where(ownedVideoConversation(ctx.enterprise.id, ctx.user.id))
      .orderBy(sql`${videoConversations.pinnedAt} desc nulls last`, desc(videoConversations.updatedAt), desc(videoConversations.id)) : [],
    page !== "create" ? db.select({ id: videoTasks.modelId, displayName: sql<string>`min(${videoTasks.modelName})` })
      .from(videoTasks).where(and(eq(videoTasks.enterpriseId, ctx.enterprise.id),
        eq(videoTasks.userId, ctx.user.id), isNull(videoTasks.deletedAt))).groupBy(videoTasks.modelId) : [],
    edit ? listVideoWorksAction({ taskId: edit }) : null,
  ])
  const selected = conversations.find((c) => c.id === conversationId)
  const groups = selected ? await listVideoConversationGroupsAction(selected.id) : null
  if (groups && !groups.ok) throw new Error(groups.error)
  const history = page === "works" ? await listVideoWorksAction({ batchId: batch, completedOnly: !batch }) : null
  if (history && !history.ok) throw new Error(history.error)
  return <VideoStudio key={[page, selected?.id, edit].join("/")} userId={ctx.user.id} page={page} models={models} sources={sources}
    conversations={conversations} selectedId={selected?.id ?? null} initialTimeline={history?.data ?? []}
    initialGroups={groups?.data}
    initialEdit={editResult?.ok ? editResult.data[0] : undefined} showModelSettings={isEnterpriseAdmin(ctx)}
    historyModels={historyModels} initialBatch={batch} toolHistory={toolHistory} />
}
