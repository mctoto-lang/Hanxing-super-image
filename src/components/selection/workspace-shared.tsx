"use client"
import { useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useForm, useWatch } from "react-hook-form"
import { toast } from "sonner"
import { Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Form,
  FormField,
  FormControl,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form"
import { collectSelectionObjectAction } from "@/server/actions/selection-workspace"
import { resolveMonitorTarget } from "@/lib/selection/monitor-target"
import { SELECTION_PLATFORM_CONFIGS, isSelectionPlatform } from "@/lib/selection/platforms"

export function useWorkspaceQuery(path: string) {
  const router = useRouter(),
    params = useSearchParams()
  return (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params.toString())
    next.delete("page")
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value)
      else next.delete(key)
    }
    router.push(`${path}?${next.toString()}`, { scroll: false })
  }
}
export function downloadWorkbook(file: { base64: string; filename: string }) {
  const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))
  const url = URL.createObjectURL(
    new Blob([bytes], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }),
  )
  const a = document.createElement("a")
  a.href = url
  a.download = file.filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export function WorkspacePager({
  page,
  total,
  size,
  onChange,
}: {
  page: number
  total: number
  size: number
  onChange: (page: number) => void
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-t px-4 py-3 text-xs text-muted-foreground">
      <span>
        共 {total} 项 · {page} / {Math.max(1, Math.ceil(total / size))} 页
      </span>
      <div className="flex gap-2">
        <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onChange(page - 1)}>
          上一页
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={page * size >= total}
          onClick={() => onChange(page + 1)}
        >
          下一页
        </Button>
      </div>
    </div>
  )
}
export function CollectReviewsDialog({
  objectId,
  platform,
  label = "新建分析",
}: {
  objectId?: string
  platform?: string
  label?: string
}) {
  const [open, setOpen] = useState(false),
    router = useRouter()
  const form = useForm({ defaultValues: { url: "", maxReviews: 200 } })
  const values = useWatch({ control: form.control })
  const resolved = resolveMonitorTarget(values.url ?? "")
  const detected = platform || (resolved.ok ? resolved.target.platform : "")
  const config = isSelectionPlatform(detected) ? SELECTION_PLATFORM_CONFIGS[detected] : null
  const cap = config?.monitor?.reviewMaxPerTask ?? 200
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus className="size-4" />
        {label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription>
              采集一个商品或帖子的评论，自动生成有原文证据的洞察报告。
            </DialogDescription>
          </DialogHeader>
          <Form {...form}>
            <form
              className="space-y-4"
              onSubmit={form.handleSubmit(async (v) => {
                try {
                  const r = await collectSelectionObjectAction({
                    ...v,
                    maxReviews: Math.min(v.maxReviews, cap),
                    objectId,
                  })
                  if (!r.ok) {
                    toast.error(r.error)
                    return
                  }
                  toast.success(`已提交，最多 ${r.maxReviews} 条，预扣 ${r.estimatedCredits} 积分`)
                  setOpen(false)
                  router.push(`/selection/reviews?object=${r.objectId}`)
                  router.refresh()
                } catch {
                  toast.error("提交失败，请稍后重试")
                }
              })}
            >
              {!objectId && (
                <FormField
                  control={form.control}
                  name="url"
                  rules={{ required: "请输入商品或帖子链接" }}
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>商品 / 帖子链接</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder="粘贴单个商品或帖子的链接" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              )}
              <FormField
                control={form.control}
                name="maxReviews"
                rules={{ min: 1, max: 500 }}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>目标评论数量</FormLabel>
                    <FormControl>
                      <Input
                        type="number"
                        min={1}
                        max={500}
                        {...field}
                        onChange={(e) => field.onChange(Number(e.target.value))}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="rounded-lg bg-muted p-3 text-xs leading-6 text-muted-foreground">
                {config
                  ? `${config.label} · ${config.monitor?.reviewActorId ? `当前通道最多 ${cap} 条，预扣 ${Math.min(values.maxReviews ?? 200, cap) * (config.monitor?.reviewCreditsPerResult ?? 0)} 积分` : "暂不支持评论采集"}`
                  : "识别平台后显示可采集数量和费用"}
                <br />
                按实际有效结果结算，多扣部分退还；从你的个人积分扣除。
              </div>
              <Button
                className="w-full"
                type="submit"
                disabled={
                  form.formState.isSubmitting || (!!config && !config.monitor?.reviewActorId)
                }
              >
                {form.formState.isSubmitting ? "提交中…" : "采集评论并分析"}
              </Button>
            </form>
          </Form>
        </DialogContent>
      </Dialog>
    </>
  )
}
