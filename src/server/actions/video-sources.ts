"use server"

import { and, desc, eq, ilike, isNull, or, sql } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { generationTasks, inventoryProducts, temuProducts, temuStores } from "@/db/schema"
import { requireEnterpriseContext } from "@/lib/auth/session"
import { requireVideoAccess } from "@/server/services/video-tasks"
import { importVideoImage } from "@/lib/video/media"

type Source = "asset" | "inventory" | "temu"
type Option = { id: string; name: string; detail: string; image: string | null; index: number }

async function options(source: Source, search: string, id?: string) {
  const ctx = await requireEnterpriseContext()
  const enterpriseId = requireVideoAccess(ctx)
  const q = "%" + search.slice(0, 100) + "%"
  let rows: Option[]
  if (source === "asset" && ctx.canAccess("assets")) {
    const own = await db
      .select({
        id: generationTasks.id,
        name: generationTasks.prompt,
        images: generationTasks.resultImages,
      })
      .from(generationTasks)
      .where(
        and(
          eq(generationTasks.enterpriseId, enterpriseId),
          eq(generationTasks.userId, ctx.user.id),
          isNull(generationTasks.deletedAt),
          eq(generationTasks.status, "completed"),
          id ? eq(generationTasks.id, id) : ilike(generationTasks.prompt, q),
        ),
      )
      .orderBy(desc(generationTasks.createdAt))
      .limit(40)
    rows = own.flatMap((r) =>
      (r.images ?? []).map((image, index) => ({
        id: r.id,
        name: r.name || "我的图片",
        detail: "个人作品",
        image,
        index,
      })),
    )
  } else if (source === "inventory" && ctx.canAccess("inventory")) {
    const products = await db
      .select({
        id: inventoryProducts.id,
        name: inventoryProducts.name,
        detail: inventoryProducts.productCode,
        image: inventoryProducts.imageUrl,
      })
      .from(inventoryProducts)
      .where(
        and(
          eq(inventoryProducts.enterpriseId, enterpriseId),
          id
            ? eq(inventoryProducts.id, id)
            : or(ilike(inventoryProducts.name, q), ilike(inventoryProducts.productCode, q)),
        ),
      )
      .orderBy(desc(inventoryProducts.updatedAt))
      .limit(40)
    rows = products.map((r) => ({ ...r, index: 0 }))
  } else if (source === "temu" && ctx.canAccess("temu") && ctx.canAccess("temu_products")) {
    const products = await db
      .select({
        id: temuProducts.id,
        name: temuProducts.productName,
        detail: temuStores.name,
        image: sql<string | null>`coalesce(nullif(${temuProducts.mainImageCosUrl}, ''), ${temuProducts.mainImageUrl})`,
        skc: temuProducts.productSkcId,
      })
      .from(temuProducts)
      .innerJoin(temuStores, eq(temuProducts.storeId, temuStores.id))
      .where(
        and(
          eq(temuStores.enterpriseId, enterpriseId),
          eq(temuStores.isDemo, false),
          id
            ? eq(temuProducts.id, id)
            : or(ilike(temuProducts.productName, q), ilike(temuProducts.productSkcId, q)),
        ),
      )
      .orderBy(temuProducts.productSkcId)
      .limit(40)
    rows = products.map((r) => ({ ...r, name: r.name || r.skc, index: 0 }))
  } else throw new Error("没有此素材来源的访问权限")
  return { ctx, enterpriseId, rows }
}

export async function findVideoSourcesAction(source: Source, q: string) {
  const { rows } = await options(source, q)
  return rows.map((r) => ({ ...r, name: r.name.slice(0, 140) }))
}

export async function selectVideoTemplateAction(id: string) {
  const ctx = await requireEnterpriseContext()
  const enterprise = requireVideoAccess(ctx)
  const { importTemplate } = await import("@/lib/video/template-media")
  try { return { ok: true as const, data: await importTemplate(z.string().max(120).parse(id), enterprise, ctx.user.id) } }
  catch { return { ok: false as const, error: "原片导入失败，请重新选择模板或上传视频" } }
}

export async function selectVideoSourceAction(source: Source, id: string, index: number) {
  const { ctx, enterpriseId, rows } = await options(source, "", z.uuid().parse(id))
  const item = rows.find((r) => r.index === index && r.id === id)
  if (!item) throw new Error("找不到可用素材")
  if (!item.image) return { name: item.name, url: null }
  const media = await importVideoImage(item.image, enterpriseId, ctx.user.id, source === "asset" ? id : undefined)
  return { name: item.name, url: media.url }
}
