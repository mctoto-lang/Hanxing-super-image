import { and, eq, inArray, isNotNull, isNull, lte, or } from "drizzle-orm"
import { db } from "@/db/client"
import { generationTasks as tasks, models } from "@/db/schema"
import { enqueue, enqueueMany, isTaskInQueue } from "./task-queue"

export function dispatchableOpenImage(now: Date) {
  return and(isNotNull(tasks.modelId), isNull(tasks.deletedAt), inArray(tasks.status, ["queued", "processing"]),
    or(isNull(tasks.openLeaseUntil), lte(tasks.openLeaseUntil, now)), lte(tasks.openNextAttemptAt, now))
}

export async function enqueueOpenImageTask(id: string) {
  const row = await db.transaction(async tx => {
    const [r] = await tx.select({ task: tasks, model: models }).from(tasks).innerJoin(models, eq(tasks.modelId, models.id))
      .where(and(eq(tasks.id, id), eq(tasks.status, "queued"), dispatchableOpenImage(new Date()))).for("update", { of: tasks, skipLocked: true })
    if (r) await tx.update(tasks).set({ openNextAttemptAt: new Date(Date.now() + 30_000) }).where(eq(tasks.id, id))
    return r
  })
  if (!row || await isTaskInQueue(row.task.enterpriseId, id)) return
  await enqueue(queueInput(row))
}

function queueInput({ task, model }: { task: typeof tasks.$inferSelect; model: typeof models.$inferSelect }) {
  return {
    taskId: task.id, enterpriseId: task.enterpriseId, modelId: model.id, prompt: task.prompt,
    imageCount: task.imageCount, imageSize: task.imageSize ?? "1024x1024", referenceImages: task.referenceImages ?? [],
    priority: task.priority, costPerImage: task.costPerImage ?? model.costPerImage,
    taskTimeout: model.taskTimeout, apiTimeout: model.apiTimeout, maxRetries: model.maxRetries,
    conversationId: task.conversationId ?? undefined,
  }
}

// 事务内已写入投递时间。提交后只尝试加速投递，未收到完整确认时由 Worker 复查。
export async function publishImages(ids: string[]) {
  if (!ids.length) return
  try {
    const rows = await db.transaction(async tx => {
      const claimed = await tx.select({ task: tasks, model: models }).from(tasks).innerJoin(models, eq(tasks.modelId, models.id))
        .where(and(inArray(tasks.id, ids), eq(tasks.status, "queued"), dispatchableOpenImage(new Date())))
        .for("update", { of: tasks, skipLocked: true })
      if (claimed.length) await tx.update(tasks).set({ openNextAttemptAt: new Date(Date.now() + 30_000) })
        .where(inArray(tasks.id, claimed.map(r => r.task.id)))
      return new Map(claimed.map(r => [r.task.id, queueInput(r)]))
    })
    const inputs = ids.flatMap(id => rows.get(id) ?? [])
    if (inputs.length === 1) await enqueue(inputs[0]!)
    else if (inputs.length) await enqueueMany(inputs)
  } catch {
    console.warn("[image] 投递待复查", ids[0], ids.length)
  }
}
