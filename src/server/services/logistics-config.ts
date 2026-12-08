import { and, eq } from "drizzle-orm"
import { db } from "@/db/client"
import { systemSettings } from "@/db/schema/system"
import type { InventoryTx } from "./inventory-core"

export const logisticsSettingKey = "logistics_query"

export async function readLogisticsConfig(enterpriseId: string, reader: typeof db | InventoryTx = db) {
  const [row] = await reader.select({ setting: systemSettings.value })
    .from(systemSettings)
    .where(and(eq(systemSettings.enterpriseId, enterpriseId), eq(systemSettings.key, logisticsSettingKey)))
  const setting = row?.setting
  const encryptedKey = typeof setting?.value === "string" ? setting.value : ""
  return { enabled: setting?.enabled === true && Boolean(encryptedKey), encryptedKey }
}
