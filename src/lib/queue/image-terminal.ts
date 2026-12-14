import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import { cardImages, conversations, type generationTasks, promptCards } from "@/db/schema"
import type { DbTx } from "@/server/services/credits-service"
import { maybeEnqueueWorkspaceAgentReview, maybeCompleteWorkspaceAgentPreview } from "@/server/services/workspace-agent/production"

/** 正常结算和旧任务恢复都要同步用户看到的卡片与会话。 */
export async function syncImageResultOnTerminal(
  tx: DbTx,
  task: Pick<typeof generationTasks.$inferSelect, "id" | "source" | "enterpriseId" | "conversationId" | "openConnectionId">,
  status: "completed" | "failed",
  imageUrls: string[],
  errorMessage: string | null,
) {
  if (!task.openConnectionId && (task.source === "workspace" || task.source === "agent")) {
    await syncCardImagesOnTerminal(tx, { generationTaskId: task.id, status, imageUrls, errorMessage })
  }
  if (task.conversationId && imageUrls.length) {
    await tx.update(conversations).set({ lastImageThumb: imageUrls[0], updatedAt: new Date() })
      .where(and(eq(conversations.id, task.conversationId), eq(conversations.enterpriseId, task.enterpriseId),
        isNull(conversations.deletedAt)))
  }
}

/**
 * 工作台生图回写：任务终态时同步关联的 card_image 行（status/imageUrl/errorMessage）。
 * 翻卡轮询（getTaskCardImagesAction）读的是 card_image.status，不回写则卡片
 * 永久显示加载中。按 generationTaskId 反查；非工作台任务无关联行，更新 0 行即空操作。
 *
 * 一次生成可能返回多张图（如即梦固定出 4 张）：首张写回原 pending 行，
 * 其余追加为新的 completed 行（按 generationTaskId+imageUrl 去重，重试幂等）。
 */
export async function syncCardImagesOnTerminal(tx: DbTx, opts: {
  generationTaskId: string
  status: "completed" | "failed"
  imageUrls?: string[]
  errorMessage?: string | null
}): Promise<void> {
  const rows = await tx
    .select()
    .from(cardImages)
    .where(eq(cardImages.generationTaskId, opts.generationTaskId))
  if (rows.length === 0) return

  const urls = (opts.imageUrls ?? []).filter(Boolean)
  if (opts.status === "failed" || urls.length === 0) {
    await tx
      .update(cardImages)
      .set({
        status: opts.status,
        errorMessage: opts.errorMessage ?? null,
        updatedAt: new Date(),
      })
      .where(eq(cardImages.generationTaskId, opts.generationTaskId))
    return
  }

  // 成功：首张写回首个关联行（保持 pending 行 -> completed），其余按需追加
  const first = rows[0]!
  await tx
    .update(cardImages)
    .set({
      status: "completed",
      imageUrl: urls[0]!,
      errorMessage: opts.errorMessage ?? null,
      updatedAt: new Date(),
    })
    .where(eq(cardImages.id, first.id))

  const existingUrls = new Set(rows.map((r) => r.imageUrl))
  const toInsert = urls.slice(1).filter((u) => !existingUrls.has(u))
  if (toInsert.length > 0) {
    await tx.insert(cardImages).values(
      toInsert.map((url) => ({
        enterpriseId: first.enterpriseId,
        cardId: first.cardId,
        generationTaskId: opts.generationTaskId,
        imageApiId: first.imageApiId,
        imageUrl: url,
        size: first.size,
        status: "completed" as const,
        isSelected: false,
        generationPrompt: first.generationPrompt,
        source: first.source,
      })),
    )
  }

  // 兜底选图：卡片从未显式选图时自动指向一张已完成图，保证 selImgUrl /
  // 导出（ZIP/逐张）始终可用（不覆盖用户显式选择）
  await ensureCardSelection(
    tx,
    first.enterpriseId,
    [...new Set(rows.map((r) => r.cardId))],
  )
}

/**
 * 卡片选图兜底（终态自动选中）：selectedImageId 为空的卡片按
 * 「isSelected 命中 → 最新已完成（createdAt 降序）」自动指向一张图，
 * 并维护 isSelected 互斥（与 selectCardImageAction 语义一致）。
 */
async function ensureCardSelection(
  tx: DbTx,
  enterpriseId: string,
  cardIds: string[],
): Promise<void> {
  if (cardIds.length === 0) return
  const cards = await tx
    .select({ id: promptCards.id, selectedImageId: promptCards.selectedImageId })
    .from(promptCards)
    .where(
      and(
        eq(promptCards.enterpriseId, enterpriseId),
        inArray(promptCards.id, cardIds),
      ),
    )
    .for("update")
  const unresolved = cards.filter((c) => !c.selectedImageId).map((c) => c.id)
  if (unresolved.length === 0) return

  const imgs = await tx
    .select({
      id: cardImages.id,
      cardId: cardImages.cardId,
      isSelected: cardImages.isSelected,
    })
    .from(cardImages)
    .where(
      and(
        eq(cardImages.enterpriseId, enterpriseId),
        inArray(cardImages.cardId, unresolved),
        eq(cardImages.status, "completed"),
      ),
    )
    .orderBy(desc(cardImages.createdAt))

  // 每卡取一张：isSelected 命中优先，否则首个（最新）
  const pickByCard = new Map<string, { id: string; isSelected: boolean }>()
  for (const img of imgs) {
    const cur = pickByCard.get(img.cardId)
    if (!cur || (img.isSelected && !cur.isSelected)) {
      pickByCard.set(img.cardId, { id: img.id, isSelected: img.isSelected })
    }
  }

  // 批量落库（原实现每卡 3 次串行往返，批任务完成时按卡数放大）：
  // ① 清全部相关卡的 isSelected → ② 选中各卡挑选图（与①顺序保证）+ ③ 回填
  // promptCards.selectedImageId（VALUES 关联单语句），共 3 次往返
  const now = new Date()
  const cardIdList = [...pickByCard.keys()]
  if (!cardIdList.length) return
  await tx
    .update(cardImages)
    .set({ isSelected: false, updatedAt: now })
    .where(
      and(
        eq(cardImages.enterpriseId, enterpriseId),
        inArray(cardImages.cardId, cardIdList),
        eq(cardImages.isSelected, true),
      ),
    )
  const values = sql.join(
    [...pickByCard.entries()].map(
      ([cardId, pick]) => sql`(${cardId}::uuid, ${pick.id}::uuid)`,
    ),
    sql`, `,
  )
  await Promise.all([
    tx
      .update(cardImages)
      .set({ isSelected: true, updatedAt: now })
      .where(inArray(cardImages.id, [...pickByCard.values()].map((p) => p.id))),
    tx.execute(sql`
      UPDATE ${promptCards}
      SET selected_image_id = data.img, updated_at = now()
      FROM (VALUES ${values}) AS data(card, img)
      WHERE ${promptCards}.id = data.card AND ${promptCards}.enterprise_id = ${enterpriseId}
    `),
  ])
}

/** 终态事务落库后才执行附带动作，失败不得重发已计费的图片。 */
export async function runAgentTerminalHooksSafely(generationTaskId: string): Promise<void> {
  try {
    await maybeCompleteWorkspaceAgentPreview(generationTaskId)
    await maybeEnqueueWorkspaceAgentReview(generationTaskId)
  } catch (err) {
    console.error(
      `[queue] 任务 ${generationTaskId} Agent 终态钩子异常（不影响任务终态）:`,
      err instanceof Error ? err.message : err,
    )
  }
}
