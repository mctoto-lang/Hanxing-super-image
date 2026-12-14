import type { ModuleName } from "@/db/schema"
import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { temuStores } from "@/db/schema/temu"
import { changeLogistics } from "@/lib/open-platform/shipment-logistics"
import { actionNames, openActions } from "@/lib/open-platform/catalog"
import { generationToolNames, supportsGenerationTool } from "@/lib/open-platform/generation-catalog"
import { businessNames, businessTools } from "@/lib/open-platform/mcp-business"
import { effectiveScopes, resolveOpenAccess, type OpenActor } from "./access"
import { discoverGenerationKinds } from "./generation"

type Selected = {
  id: string; name: string; disabledAt: Date | null; revokedAt: Date | null
  scopes: string[]; generationUserId: string | null; generationKinds: string[]
}

export async function permissionSummary(row: Selected, enterpriseId: string, modules: ModuleName[]) {
  const inactive = Boolean(row.disabledAt || row.revokedAt)
  const actor: OpenActor = { enterpriseId, connectionId: row.id, name: row.name,
    scopes: inactive ? [] : effectiveScopes(modules, row.scopes, "mcp"), stores: [] }
  if (!inactive) await resolveOpenAccess(actor, { ...row, modules }, "mcp")
  const kinds = await discoverGenerationKinds({ requestId: "", action: "tools/list", actor, target: null })
  const visible = inactive ? [] : [
    ...actionNames.filter(name => { const p = openActions[name].permission; return !p || actor.scopes.includes(p) }),
    ...businessNames.filter(name => actor.scopes.includes(businessTools[name].permission)),
    ...generationToolNames.filter(name => supportsGenerationTool(name, kinds)),
  ]
  const ids = actor.stores.filter(s => s.actions.includes(changeLogistics)).map(s => s.id)
  const apps = ids.length ? await db.selectDistinct({ appId: temuStores.appId }).from(temuStores)
    .where(and(eq(temuStores.enterpriseId, enterpriseId), inArray(temuStores.id, ids))) : []
  return { visible, scopes: actor.scopes, kinds, modules, logisticsApps: apps.map(a => a.appId) }
}
