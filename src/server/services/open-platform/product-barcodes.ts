import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { temuProducts, temuSkuMaps, temuStores } from "@/db/schema/temu"
import { callTemuApi } from "@/lib/temu-api/client"
import { getTemuCallContext } from "@/server/services/temu-sync"
import { OpenApiError, type OpenActor } from "./access"

type Label = { skuId: string; spec: string | null; labelCode: string }
type LabelRow = { productSkuDTO?: { productSkuId?: number | string; specList?: Array<{ specName?: string; specValue?: string } | string> }
  productSkuLabelCodeDTO?: { labelCode?: string } }
type LabelPage = { labelCodePageResult?: { data?: LabelRow[]; totalCount?: number } }

async function readLabels(store: typeof temuStores.$inferSelect, productCode: string) {
  const labels = new Map<string, Label>()
  let reason: string | null = null
  try {
    const catalog = await db.select({ skc: temuProducts.productSkcId, sku: temuSkuMaps.skuId }).from(temuProducts)
      .leftJoin(temuSkuMaps, and(eq(temuSkuMaps.storeId, store.id), eq(temuSkuMaps.skcId, temuProducts.productSkcId)))
      .where(and(eq(temuProducts.storeId, store.id), eq(temuProducts.productSn, productCode)))
    if (catalog.length) {
      const context = await getTemuCallContext(store)
      if ("error" in context) throw new Error("store_unavailable")
      const ctx = context
      async function fetchPages(filter: "productSkcIdList" | "productSkuIdList", ids: string[]) {
        for (let index = 0; index < ids.length; index += 50) {
          const chunk = ids.slice(index, index + 50)
          const keys = chunk.map(Number)
          if (keys.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error("invalid_platform_id")
          const seenPages = new Set<string>()
          for (let page = 1; ; page++) {
            const res = await callTemuApi<LabelPage>("bg.glo.goods.labelv2.get", { [filter]: keys, page, pageSize: 100 }, ctx)
            const result = res.result?.labelCodePageResult
            if (!Array.isArray(result?.data)) throw new Error("invalid_label_page")
            for (const row of result.data) {
              const sku = row.productSkuDTO, code = row.productSkuLabelCodeDTO?.labelCode
              if (!sku?.productSkuId || typeof code !== "string" || !code.trim()) {
                reason = "部分规格未返回可核实的商品码"
                continue
              }
              const skuId = String(sku.productSkuId)
              if (filter === "productSkuIdList" && !chunk.includes(skuId)) continue
              const spec = sku.specList?.map(value => typeof value === "string" ? value : value.specValue || value.specName)
                .filter(Boolean).join(" / ") || null
              labels.set(JSON.stringify([skuId, code]), { skuId, spec, labelCode: code })
            }
            if (result.totalCount != null ? page * 100 >= result.totalCount : result.data.length < 100) break
            const signature = JSON.stringify(result.data)
            if (!result.data.length || seenPages.has(signature)) throw new Error("incomplete_label_page")
            seenPages.add(signature)
          }
        }
      }
      // Exact store SKCs cover newly listed variants even before their first local SKU snapshot.
      await fetchPages("productSkcIdList", [...new Set(catalog.map(r => r.skc))])
      const found = new Set([...labels.values()].map(label => label.skuId))
      const unmatched = catalog.flatMap(r => r.sku && !found.has(r.sku) ? [r.sku] : [])
      if (unmatched.length) await fetchPages("productSkuIdList", [...new Set(unmatched)])
    }
  } catch {
    reason = "该店铺的商品码查询未完成，请核对商品条码接口授权后重试"
  }
  const items = [...labels.values()]
  return { storeId: store.id, storeName: store.name, items, reason,
    status: reason ? (items.length ? "partial" : "unavailable") : (items.length ? "found" : "no_match") }
}

export async function productBarcodes(actor: OpenActor, productCode: string, storeIds: string[]) {
  const ids = [...new Set(storeIds)]
  if (!ids.length) return []
  const permitted = new Set(actor.stores.filter(store => store.actions.includes("temu_list_products")).map(store => store.id))
  if (ids.some(id => !permitted.has(id))) throw new OpenApiError(403, "store_permission_denied", "所选店铺缺少商品查询授权")
  const stores = await db.select().from(temuStores).where(and(eq(temuStores.enterpriseId, actor.enterpriseId),
    eq(temuStores.enabled, true), eq(temuStores.isDemo, false), inArray(temuStores.id, ids)))
  if (stores.length !== ids.length) throw new OpenApiError(403, "store_permission_denied", "所选店铺不可用")
  const results = []
  for (const store of stores) results.push(await readLabels(store, productCode))
  return results
}
