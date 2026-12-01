import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { parseMemberFilters } from "@/lib/admin/member-filters"

export function MemberFilters({ path, filters, groups, tab }: {
  path: string
  filters: ReturnType<typeof parseMemberFilters>
  groups: { id: string; name: string }[]
  tab?: string
}) {
  const style = "h-8 max-w-48 rounded-md border border-input bg-background px-2 text-sm"
  return (
    <form action={path} className="flex flex-wrap items-center gap-2">
      {tab && <input type="hidden" name="tab" value={tab} />}
      <Input className="w-48" name="q" aria-label="成员关键词" defaultValue={filters.q} placeholder="账号、昵称或邮箱" />
      <select aria-label="成员角色" className={style} name="role" defaultValue={filters.role}>
        <option value="">全部角色</option><option value="owner">企业管理员</option><option value="admin">成员管理员</option><option value="member">普通成员</option>
      </select>
      <select aria-label="成员状态" className={style} name="status" defaultValue={filters.status}>
        <option value="">全部状态</option><option value="active">正常</option><option value="disabled">停用</option>
      </select>
      <select aria-label="权限组" className={style} name="groupId" defaultValue={filters.groupId}>
        <option value="">全部权限组</option>{groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
      </select>
      <Button variant="outline" type="submit">筛选</Button>
    </form>
  )
}
