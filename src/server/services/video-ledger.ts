import { and, eq, inArray, sql } from "drizzle-orm"
import { db } from "@/db/client"
import { creditTransactions, videoTasks } from "@/db/schema"

type Rate = { input: number; output: number }

/** One batch query for the distinct video tasks on the ledger page. Media URLs and prompts never leave the database. */
export async function listVideoLedgerBills(enterpriseId: string, taskIds: string[]) {
  if (!taskIds.length) return []
  const refunds = db.select({
    taskId: creditTransactions.taskId,
    userId: creditTransactions.userId,
    total: sql<number>`sum(${creditTransactions.amount})`.mapWith(Number).as("total_refunded"),
  }).from(creditTransactions).where(and(eq(creditTransactions.enterpriseId, enterpriseId),
    inArray(creditTransactions.taskId, taskIds), eq(creditTransactions.type, "video_refund")))
    .groupBy(creditTransactions.taskId, creditTransactions.userId).as("video_refunds")

  return db.select({
    taskId: videoTasks.id,
    userId: videoTasks.userId,
    modelName: videoTasks.modelName,
    status: videoTasks.status,
    referenceSeconds: sql<number>`(
      select ceil(coalesce(sum((clip->>'seconds')::numeric),0))
      from jsonb_array_elements(coalesce(${videoTasks.input}->'videos','[]'::jsonb)) as clip
    )`.mapWith(Number),
    requestedSeconds: videoTasks.requestedSeconds,
    actualSeconds: videoTasks.actualSeconds,
    requestedResolution: videoTasks.requestedResolution,
    actualResolution: videoTasks.actualResolution,
    requestedRate: sql<Rate | null>`${videoTasks.priceSnapshot} -> ${videoTasks.requestedResolution}`,
    actualRate: sql<Rate | null>`${videoTasks.priceSnapshot} -> ${videoTasks.actualResolution}`,
    estimatedCredits: videoTasks.estimatedCredits,
    actualCredits: videoTasks.actualCredits,
    refundedCredits: sql<number>`coalesce(${refunds.total},0)`.mapWith(Number),
  }).from(videoTasks).leftJoin(refunds, and(eq(refunds.taskId, videoTasks.id), eq(refunds.userId, videoTasks.userId)))
    .where(and(eq(videoTasks.enterpriseId, enterpriseId), inArray(videoTasks.id, taskIds)))
}

export type VideoLedgerBill = Awaited<ReturnType<typeof listVideoLedgerBills>>[number]
