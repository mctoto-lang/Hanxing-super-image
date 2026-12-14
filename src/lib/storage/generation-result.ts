import { UPLOAD_ROOT } from "@/lib/storage/upload-root"
import { opendir, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { and, eq, isNotNull, isNull } from "drizzle-orm"
import { db } from "@/db/client"
import { generationTasks, imageDeliveries } from "@/db/schema"
import { readGenerationImage } from "./generation-reference"

export const generationTransferDirectory = path.resolve(UPLOAD_ROOT, ".mcp-transfer")

/** The download route can supply a signed ticket. Website callers pass the current owner. */
export async function readImageResult(taskId: string, index: number, head: boolean, owner?: { enterpriseId: string; userId: string }) {
  const [row] = await db.select({ url: imageDeliveries.resultUrl })
    .from(imageDeliveries).innerJoin(generationTasks, eq(generationTasks.id, imageDeliveries.taskId))
    .where(and(eq(imageDeliveries.taskId, taskId), eq(imageDeliveries.index, index), eq(imageDeliveries.state, "completed"),
      eq(generationTasks.status, "completed"), isNotNull(generationTasks.openConnectionId), isNull(generationTasks.deletedAt),
      owner && eq(generationTasks.userId, owner.userId), owner && eq(generationTasks.enterpriseId, owner.enterpriseId)))
  if (!row) return new Response(null, { status: 404 })
  if (!row.url) return new Response(null, { status: 410 })
  return readGenerationImage(row.url, head)
}

// An interrupted inline-result write can leave a temporary file before its checkpoint commits.
// One day exceeds the two-hour delivery deadline. Never scan the website's general uploads tree.
export async function cleanAbandonedImageTransfers(limit = 64) {
  let removed = 0
  const cutoff = Date.now() - 86_400_000
  try {
    const directory = await opendir(generationTransferDirectory)
    for await (const entry of directory) {
      if (!entry.isFile() || !/^[a-f0-9-]{36}-\d{1,2}\.bin(?:\.[a-f0-9-]{36})?$/.test(entry.name)) continue
      const file = path.join(generationTransferDirectory, entry.name)
      try {
        if ((await stat(file)).mtimeMs < cutoff) {
          await unlink(file)
          if (++removed >= limit) break
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
}
