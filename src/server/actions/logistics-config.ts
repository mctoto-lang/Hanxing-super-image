"use server"

import { eq } from "drizzle-orm"
import { z } from "zod"
import { db } from "@/db/client"
import { enterprises, systemSettings } from "@/db/schema"
import { requireSuperAdmin } from "@/lib/auth/session"
import { encrypt } from "@/lib/crypto"
import { logisticsSettingSchema } from "@/lib/logistics"
import { logisticsSettingKey, readLogisticsConfig } from "@/server/services/logistics-config"

export async function getLogisticsSettingAction(enterpriseId: string) {
  await requireSuperAdmin()
  const config = await readLogisticsConfig(z.uuid().parse(enterpriseId))
  return { enabled: config.enabled, hasKey: Boolean(config.encryptedKey) }
}

export async function saveLogisticsSettingAction(input: FormData) {
  await requireSuperAdmin()
  if (!(input instanceof FormData)) return { ok: false as const, error: "配置表单无效" }
  const result = logisticsSettingSchema.extend({
    enterpriseId: z.uuid(),
    enabled: z.enum(["true", "false"]).transform(v => v === "true"),
  }).safeParse(Object.fromEntries(input))
  if (!result.success) return { ok: false as const, error: result.error.issues[0].message }
  const { enterpriseId, apiKey, enabled } = result.data
  return db.transaction(async (tx) => {
    const [enterprise] = await tx.select({ id: enterprises.id }).from(enterprises)
      .where(eq(enterprises.id, enterpriseId)).for("update")
    if (!enterprise) return { ok: false as const, error: "企业不存在" }
    const existing = await readLogisticsConfig(enterpriseId, tx)
    const encryptedKey = apiKey ? encrypt(apiKey) : existing.encryptedKey
    if (enabled && !encryptedKey) return { ok: false as const, error: "请先填写本企业的聚合 API Key" }
    const value = { enabled, value: encryptedKey }
    await tx.insert(systemSettings).values({ enterpriseId, key: logisticsSettingKey, value })
      .onConflictDoUpdate({ target: [systemSettings.key, systemSettings.enterpriseId], set: { value, updatedAt: new Date() } })
    return { ok: true as const }
  })
}
