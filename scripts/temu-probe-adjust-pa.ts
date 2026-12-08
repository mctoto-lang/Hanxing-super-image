/** 全托调价 PA 只读探针。默认查询一页，加 --filters 可验证单号、货号和商品名过滤。
 * pnpm tsx scripts/temu-probe-adjust-pa.ts --enterprise "企业名称" --store "店铺名称" [--filters]
 */
import { parseArgs } from "node:util"

try { process.loadEnvFile() } catch {}

const api = "bg.glo.full.adjust.price.page.query"
type ProbeRow = { priceOrderSn?: string; skcExtCode?: string; productName?: string }

async function main() {
  const { values } = parseArgs({ options: { enterprise: { type: "string" }, store: { type: "string" }, filters: { type: "boolean" } } })
  if (!values.enterprise?.trim() || !values.store?.trim()) {
    console.error("请用 --enterprise 和 --store 指定需要核对的企业和店铺")
    return 2
  }
  const { and, eq, sql } = await import("drizzle-orm")
  const { db } = await import("../src/db/client")
  const { enterprises, temuStores } = await import("../src/db/schema")
  const { callTemuApi, TemuApiError } = await import("../src/lib/temu-api/client")
  const { getTemuCallContext } = await import("../src/server/services/temu-sync")
  const shops = await db.select({ name: enterprises.name, store: temuStores }).from(temuStores)
    .innerJoin(enterprises, eq(enterprises.id, temuStores.enterpriseId)).where(and(eq(enterprises.name, values.enterprise.trim()),
      sql`lower(btrim(${temuStores.name})) = lower(${values.store.trim()})`)).limit(2)
  if (shops.length !== 1) { console.error("无法在指定企业唯一匹配该店铺"); return 2 }
  const { name, store } = shops[0]!
  if (!store.enabled || store.isDemo || store.mallType !== "full") { console.error("请选择已启用的真实全托店"); return 2 }
  const ctx = await getTemuCallContext(store)
  if ("error" in ctx) { console.error("网站无法加载此店铺的凭证"); return 2 }
  console.log("企业 %s · 店铺 %s · %s", name, store.name, api)
  async function query(label: string, status: number, filter: object = {}) {
    const response = await callTemuApi<{ list?: ProbeRow[]; total?: number }>(api, { status, pageNo: 1, pageSize: 10, ...filter }, ctx as Exclude<typeof ctx, { error: string }>)
    if (!response.success || !Array.isArray(response.result?.list)) throw new Error("invalid_result")
    const rows = response.result.list
    console.log(JSON.stringify({ query: label, pageRows: rows.length, total: response.result.total, requestId: response.requestId }))
    return rows
  }
  try {
    let status = 1
    let rows = await query("基础查询", status)
    if (!values.filters) return 0
    if (!rows.length) { status = 2; rows = await query("已成功调价", status) }
    const first = rows[0]
    if (!first) console.log("未取得样本，后续仅检查参数能否被受理")
    await query("单号过滤", status, { priceOrderSn: [first?.priceOrderSn ?? "PROBE-FAKE-SN"] })
    await query("货号过滤", status, { extCodes: [first?.skcExtCode ?? "PROBE-FAKE-EXT"], extCodeType: 1 })
    await query("商品名过滤", status, { productName: first?.productName?.slice(0, 12) ?? "PROBE" })
    return 0
  } catch (err) {
    if (err instanceof TemuApiError) console.error(JSON.stringify({ code: err.errorCode, requestId: err.requestId, gateway: err.gateway }))
    else console.error("未取得可解析的 PA 响应")
    return 1
  }
}

main().then(code => process.exit(code)).catch(() => { console.error("探针未完成，请检查参数与本机项目配置"); process.exit(1) })
