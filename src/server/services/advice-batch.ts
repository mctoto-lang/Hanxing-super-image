import { createHash } from "node:crypto"
import { and, eq, inArray, asc } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { adviceBatches, inventoryFactories, inventoryProducts, inventoryProductionOrders } from "@/db/schema"
import { toBjDay } from "@/lib/temu-bj-day"
import { readReplenishmentAdvice } from "./replenishment-advice"

const schema = z.object({
  batchId: z.uuid(), factoryId: z.uuid(), bufferDays: z.int().min(0).max(60),
  items: z.array(z.object({
    productId: z.uuid(), qty: z.int32().positive(), confirmed: z.array(z.string()),
  })).min(1),
})
export type AdviceBatch = z.infer<typeof schema>

export async function placeAdviceBatch(enterpriseId: string, userId: string, input: AdviceBatch) {
  const parsed = schema.safeParse(input)
  const fail = (error: string) => ({ ok: false as const, error })
  if (!parsed.success) return fail("请刷新补货建议并核对工厂、数量和勾选项")
  const { batchId, factoryId, bufferDays, items } = parsed.data
  const ids = items.map(i => i.productId)
  if (new Set(ids).size !== ids.length) return fail("存在重复货号，整批未创建")
  const fingerprint = createHash("sha256").update(JSON.stringify(parsed.data)).digest("hex")
  const identity = and(eq(adviceBatches.enterpriseId, enterpriseId), eq(adviceBatches.userId, userId), eq(adviceBatches.batchId, batchId))
  function replay(row: typeof adviceBatches.$inferSelect) {
    if (row.fingerprint !== fingerprint) return fail("同一批次的内容已改变，请重新确认")
    return { ok: true as const, created: row.receipt.length, receipt: row.receipt }
  }
  try {
    return await db.transaction(async tx => {
      const [prior] = await tx.select().from(adviceBatches).where(identity)
      if (prior) return replay(prior)
      const [factory] = await tx.select({ id: inventoryFactories.id }).from(inventoryFactories)
        .where(and(eq(inventoryFactories.enterpriseId, enterpriseId), eq(inventoryFactories.id, factoryId),
          eq(inventoryFactories.enabled, true))).for("share")
      if (!factory) return fail("工厂不存在或已停用，整批未创建")
      const products = await tx.select({ id: inventoryProducts.id, state: inventoryProducts.productionState })
        .from(inventoryProducts).where(and(eq(inventoryProducts.enterpriseId, enterpriseId), inArray(inventoryProducts.id, ids)))
        .orderBy(asc(inventoryProducts.id)).for("update")
      const states = new Map(products.map(p => [p.id, p.state]))
      const productionDate = toBjDay(new Date())
      const { rows } = await readReplenishmentAdvice(enterpriseId, bufferDays, { ids }, tx, productionDate)
      const current = new Map(rows.map(row => [row.productId, row]))
      const changes = items.flatMap(({ productId, qty, confirmed }) => {
        const row = current.get(productId)
        const reason = !states.has(productId) ? "货号已失效" : states.get(productId) !== "active" ? "已停产"
          : !row?.suggestQty ? "暂无可补数量" : row.suggestQty !== qty ? "建议量已改变"
          : JSON.stringify(confirmed) !== JSON.stringify(row.confirmationReasons) ? "须重新确认标记" : ""
        return reason ? [{ productId, qty, now: row?.suggestQty ?? 0, reason }] : []
      })
      if (changes.length) return { ok: false as const, error: "整批暂停，未创建生产单", changes }
      const receipt: (typeof adviceBatches.$inferSelect)["receipt"] = []
      for (let i = 0; i < items.length; i += 500) {
        const inserted = await tx.insert(inventoryProductionOrders).values(items.slice(i, i + 500).map(item => ({
          enterpriseId, factoryId, productId: item.productId, quantity: item.qty, productionDate,
          expectedDate: current.get(item.productId)!.expectedDate, createdBy: userId, note: "补货建议生成",
        }))).returning({ orderId: inventoryProductionOrders.id, productId: inventoryProductionOrders.productId, qty: inventoryProductionOrders.quantity })
        receipt.push(...inserted.map(row => ({ ...row, code: current.get(row.productId)!.productCode })))
      }
      if (receipt.length !== items.length) throw new Error("生产单数量与所选行数不符")
      await tx.insert(adviceBatches).values({ enterpriseId, userId, batchId, fingerprint, receipt })
      return { ok: true as const, created: receipt.length, receipt }
    }, { isolationLevel: "serializable" })
  } catch (error) {
    const [saved] = await db.select().from(adviceBatches).where(identity)
    if (saved) return replay(saved)
    console.error("[advice-batch] 批次未提交", batchId, error instanceof Error ? error.name : "unknown")
    return fail("提交未完成，请保留本批次重试或刷新后核对")
  }
}
