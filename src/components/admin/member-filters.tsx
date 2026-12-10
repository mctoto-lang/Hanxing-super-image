import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SelectField } from "@/components/ui/select"
import type { parseMemberFilters } from "@/lib/admin/member-filters"

const roleItems = [
  { value: "", label: "全部角色" },
  { value: "owner", label: "企业管理员" },
  { value: "admin", label: "成员管理员" },
  { value: "member", label: "普通成员" },
]

const statusItems = [
  { value: "", label: "全部状态" },
  { value: "active", label: "正常" },
  { value: "disabled", label: "停用" },
]

export function MemberFilters({ path, filters, groups, tab }: {
  path: string
  filters: ReturnType<typeof parseMemberFilters>
  groups: { id: string; name: string }[]
  tab?: string
}) {
  const groupItems = [{ value: "", label: "全部权限组" }, ...groups.map(group => ({ value: group.id, label: group.name }))]
  return (
    <form action={path} className="flex flex-wrap items-center gap-2">
      {tab && <input type="hidden" name="tab" value={tab} />}
      <Input className="w-48" name="q" aria-label="成员关键词" defaultValue={filters.q} placeholder="账号、昵称或邮箱" />
      <SelectField name="role" label="成员角色" defaultValue={filters.role} items={roleItems} className="max-w-48" />
      <SelectField name="status" label="成员状态" defaultValue={filters.status} items={statusItems} className="max-w-48" />
      <SelectField name="groupId" label="权限组" defaultValue={filters.groupId} items={groupItems} className="max-w-48" />
      <Button variant="outline" type="submit">筛选</Button>
    </form>
  )
}
