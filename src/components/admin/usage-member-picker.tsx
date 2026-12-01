"use client"

import { useEffect, useState } from "react"
import { Users } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { searchPlatformUsageMembersAction, searchUsageMembersAction } from "@/server/actions/admin-stats"
import type { UsageMember } from "@/server/services/member-stats-service"

export function UsageMemberPicker({ value, onChange, platformEnterpriseId }: {
  value: UsageMember | null
  onChange: (value: UsageMember | null) => void
  platformEnterpriseId?: string
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState("")
  const [rows, setRows] = useState<UsageMember[]>([])
  const [message, setMessage] = useState("")
  useEffect(() => {
    if (!open) return
    let active = true
    setRows([])
    setMessage("正在查询…")
    const timer = setTimeout(async () => {
      try {
        const result = platformEnterpriseId
          ? await searchPlatformUsageMembersAction(platformEnterpriseId, q)
          : await searchUsageMembersAction(q)
        if (!active) return
        setRows(result)
        setMessage(result.length === 0 ? "未找到成员" : "")
      } catch {
        if (active) setMessage("成员加载失败，请重新搜索")
      }
    }, 180)
    return () => { active = false; clearTimeout(timer) }
  }, [open, platformEnterpriseId, q])

  function select(member: UsageMember | null) {
    onChange(member)
    setOpen(false)
    setQ("")
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="outline" size="sm" aria-label={`按用户筛选：${value?.username ?? "全部成员"}`} />}>
        <Users /><span className="max-w-44 truncate">{value ? (value.name && value.name !== value.username ? `${value.name} · ${value.username}` : value.username) : "全部成员"}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-2">
        <Input aria-label="搜索成员" placeholder="搜索账号或昵称" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="mt-2 max-h-64 overflow-y-auto">
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => select(null)}>全部成员</Button>
          {rows.map((m) => (
            <Button key={m.id} variant="ghost" size="sm" className="w-full justify-start truncate" onClick={() => select(m)}>
              {m.name || m.username}{m.name && <span className="text-muted-foreground">{m.username}</span>}{m.status === "disabled" && "（停用）"}
            </Button>
          ))}
          {message && <p role="status" className="p-2 text-xs text-muted-foreground">{message}</p>}
        </div>
      </PopoverContent>
    </Popover>
  )
}
