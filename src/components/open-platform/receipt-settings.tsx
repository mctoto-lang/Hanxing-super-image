"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { UsersRound } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { setReceiptApprovers, type getReceiptSettings } from "@/server/actions/open-platform"

export type ReceiptSettings = NonNullable<Awaited<ReturnType<typeof getReceiptSettings>>>
type Selection = ReceiptSettings["selected"]
function count(settings: ReceiptSettings, selected: Selection) {
  return settings.members.filter(m => selected.some(s => s.kind === "member" ? s.subjectId === m.id : s.subjectId === m.groupId)).length
}

export function ReviewSettings({ id, name, settings, enabled }: {
  id: string; name: string; settings: ReceiptSettings; enabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState(settings.selected)
  const [query, setQuery] = useState("")
  const [pending, start] = useTransition()
  const router = useRouter()
  const valid = settings.selected.filter(s =>
    (s.kind === "group" ? settings.groups : settings.members).some(item => item.id === s.subjectId))
  const active = count(settings, settings.selected)
  const total = count(settings, selected)

  function save() {
    start(async () => {
      try {
        const result = await setReceiptApprovers(id, selected)
        if (!result.ok) return void toast.error(result.error)
        router.refresh()
        setOpen(false)
        toast.success("收货确认人已更新")
      } catch { toast.error("保存失败，请刷新后重试") }
    })
  }
  return <>
    <Button variant="outline" size="sm" onClick={() => { setQuery(""); setSelected(valid); setOpen(true) }}>
      <UsersRound />收货确认人 · {active}
    </Button>
    {enabled && active === 0 && <span className="text-xs text-amber-700 dark:text-amber-300">暂无有效确认人，无法申请收货</span>}
    <Dialog open={open} onOpenChange={value => { if (!pending) setOpen(value) }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>收货确认人</DialogTitle>
          <DialogDescription className="break-all">{name} · 仅选中的成员和权限组内当前具有库存权限的成员可处理申请。</DialogDescription>
        </DialogHeader>
        {valid.length !== settings.selected.length && <p className="text-xs text-amber-700 dark:text-amber-300">
          {settings.selected.length - valid.length} 项原授权已不可用，保存时将移除。
        </p>}
        <Input placeholder="搜索成员或权限组" aria-label="搜索成员或权限组" type="search" value={query} onChange={e => setQuery(e.target.value)} />
        <div className="max-h-72 space-y-3 overflow-y-auto">
          {(["group", "member"] as const).map(kind => {
            const subjects = kind === "group" ? settings.groups : settings.members.map(m => ({ id: m.id, name: m.name ? m.name + " · " + m.username : m.username }))
            const rows = subjects.filter(s => s.name.toLowerCase().includes(query.trim().toLowerCase()))
            return <fieldset key={kind}>
              <legend className="pb-1 text-xs font-medium text-muted-foreground">{kind === "member" ? "企业成员" : "权限组"}</legend>
              {!rows.length && <p className="py-2 text-sm text-muted-foreground">没有匹配项</p>}
              {rows.map(s => <label key={s.id} className="flex min-h-10 items-center gap-2 rounded-md px-2 text-sm hover:bg-muted">
                <Checkbox checked={selected.some(t => t.kind === kind && t.subjectId === s.id)} disabled={pending}
                  onCheckedChange={checked => setSelected(rows => checked ? [...rows, { kind, subjectId: s.id }]
                    : rows.filter(t => t.kind !== kind || t.subjectId !== s.id))} />{s.name}
              </label>)}
            </fieldset>
          })}
        </div>
        <p className="text-xs text-muted-foreground">{total ? "去重后共 " + total + " 人可确认" : "无人可确认时将暂停新申请"}。失去库存权限的成员不再可选。</p>
        <div className="flex justify-end gap-2"><Button variant="outline" disabled={pending} onClick={() => setOpen(false)}>取消</Button>
          <Button disabled={pending} onClick={save}>保存确认人</Button></div>
      </DialogContent>
    </Dialog>
  </>
}
