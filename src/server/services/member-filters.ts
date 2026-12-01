import { and, eq, ilike, or } from "drizzle-orm"
import { users } from "@/db/schema"
import { parseMemberFilters } from "@/lib/admin/member-filters"

export function memberListWhere(enterpriseId: string, input: { q?: string; role?: string; status?: string; groupId?: string }) {
  const { q, role, status, groupId } = parseMemberFilters({ ...input })
  return and(eq(users.enterpriseId, enterpriseId),
    q ? or(ilike(users.username, `%${q}%`), ilike(users.name, `%${q}%`), ilike(users.email, `%${q}%`)) : undefined,
    role ? eq(users.enterpriseRole, role) : undefined,
    status ? eq(users.status, status) : undefined,
    groupId ? eq(users.groupId, groupId) : undefined,
  )
}
