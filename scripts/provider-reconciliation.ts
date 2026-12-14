import { and, asc, eq, isNull, sql } from "drizzle-orm"
import { parseArgs } from "node:util"
import { z } from "zod"

// 由运维在已授权环境中执行。没有 --apply 时仅查账，整个脚本不修改用户余额和流水。
async function main() {
  const { values } = parseArgs({ options: {
    enterprise: { type: "string" }, request: { type: "string" }, "cost-micros": { type: "string" },
    currency: { type: "string" }, apply: { type: "boolean", default: false },
  } })
  const enterpriseId = z.uuid().parse(values.enterprise)
  const request = z.uuid().optional().parse(values.request)
  const cost = values["cost-micros"]
  if (values.apply && (!request || !cost || !/^(0|[1-9]\d*)$/.test(cost) ||
      Number(cost) > 2147483647 || !values.currency || !/^[A-Z]{3}$/.test(values.currency))) {
    throw new Error("请指定请求编号、非负整数成本（百万分之一货币单位）和三位大写币种")
  }
  if (!values.apply && (cost || values.currency)) throw new Error("登记成本需逐笔确认并显式指定 --apply")
  try { process.loadEnvFile() } catch { /* 容器通过环境变量注入 */ }
  const { db } = await import("@/db/client")
  const { providerRequests: records } = await import("@/db/schema")
  try {
    const pending = and(eq(records.enterpriseId, enterpriseId), eq(records.status, "refunded_pending_review"),
      isNull(records.reviewedAt), request ? eq(records.id, request) : undefined)
    if (values.apply) {
      const [updated] = await db.update(records).set({ status: "reviewed", reviewedAt: new Date(),
        supplierCostMicros: Number(cost), currency: values.currency }).where(pending)
        .returning({ id: records.id, currency: records.currency, supplierCostMicros: records.supplierCostMicros })
      if (!updated) throw new Error("未找到本企业待核账的请求或已完成登记")
      console.log(JSON.stringify(updated))
      return
    }
    const reviews = await db.select().from(records).where(pending)
      .orderBy(asc(records.submittedAt), asc(records.id)).limit(100)
    // 先将每个任务的多笔扣退合并，再按创建时的批次汇总，避免关联后放大费用。
    const mismatches = await db.execute(sql`
      with tasks as (
        select id, user_id, billing_batch_id, credits_charged from generation_task
        where enterprise_id = ${enterpriseId} and billing_batch_id is not null
      ), ledger as (
        select c.task_id, -sum(c.amount) as net
        from credit_transaction c join tasks t on t.id = c.task_id and t.user_id = c.user_id
        where c.enterprise_id = ${enterpriseId} and c.type in ('allocation_deduct', 'allocation_refund')
        group by c.task_id
      )
      select t.billing_batch_id, sum(t.credits_charged) as booked, sum(coalesce(l.net, 0)) as net
      from tasks t left join ledger l on l.task_id = t.id
      group by t.billing_batch_id having sum(t.credits_charged) <> sum(coalesce(l.net, 0))
      order by t.billing_batch_id limit 100`)
    console.log(JSON.stringify({ reviews, mismatches }))
  } finally {
    await db.$client.end()
  }
}
void main().catch((error) => {
  console.error(error instanceof Error && error.constructor === Error && /^(请指定|未找到|登记成本)/.test(error.message)
    ? error.message : "核账失败，请核实 --enterprise、请求编号、环境变量和数据库迁移")
  process.exitCode = 1
})
