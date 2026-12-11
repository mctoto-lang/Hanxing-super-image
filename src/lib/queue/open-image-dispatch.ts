import { and, eq, inArray, isNotNull, isNull, lte, or } from "drizzle-orm"
import { db } from "@/db/client"
import { generationTasks as tasks, models } from "@/db/schema"
import { enqueue, isTaskInQueue } from "./task-queue"

export function dispatchableOpenImage(now: Date) {
  return and(isNotNull(tasks.openConnectionId), isNull(tasks.deletedAt), inArray(tasks.status, ["queued", "processing"]),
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
  const { task, model } = row
  await enqueue({ taskId: id, enterpriseId: task.enterpriseId, modelId: model.id, prompt: task.prompt,
    imageCount: task.imageCount, imageSize: task.imageSize ?? "1024x1024", referenceImages: task.referenceImages ?? [],
    priority: task.priority, costPerImage: task.costPerImage ?? model.costPerImage,
    taskTimeout: model.taskTimeout, apiTimeout: model.apiTimeout, maxRetries: 0 })
}
