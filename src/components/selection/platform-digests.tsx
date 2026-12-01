"use client"

import { useEffect, useState } from "react"
import { CalendarDays } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet"
import { getSelectionPlatformDigestsAction } from "@/server/actions/selection-workspace"
import { AiSummaryBody } from "./ai-summary-card"
import { WorkspacePager } from "./workspace-shared"
import { platformLabel } from "./labels"

export function PlatformDigests({ platform }: { platform: string }) {
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState(1)
  const [data, setData] = useState<Awaited<
    ReturnType<typeof getSelectionPlatformDigestsAction>
  > | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    if (!open) return
    let live = true
    setData(null)
    setError("")
    getSelectionPlatformDigestsAction({ platform, page })
      .then((result) => {
        if (live) setData(result)
      })
      .catch(() => {
        if (live) setError("平台日报加载失败，请关闭后重试")
      })
    return () => {
      live = false
    }
  }, [platform, page, open])
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setPage(1)
          setOpen(true)
        }}
      >
        <CalendarDays className="size-4" />
        平台日报
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="overflow-y-auto data-[side=right]:sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>{platformLabel(platform)} 平台日报</SheetTitle>
            <SheetDescription>
              按日期保留的平台内容摘要；单个商品或帖子的评论报告请在评论洞察中查看。
            </SheetDescription>
          </SheetHeader>
          <div className="space-y-4 px-5 pb-5">
            <p className="text-xs text-muted-foreground">
              历史摘要保留原生成结果，未经过新版评论证据校验。
            </p>
            {error ? (
              <p className="text-destructive">{error}</p>
            ) : !data ? (
              <p className="text-muted-foreground">加载日报…</p>
            ) : (
              <>
                {data.items.map((item) => (
                  <article className="space-y-3 rounded-lg border p-4" key={item.id}>
                    <div className="flex items-center justify-between text-sm">
                      <h3 className="font-medium">{item.day}</h3>
                      <span className="text-xs text-muted-foreground">
                        {item.postCount} 条帖子 · {item.reviewCount} 条评论
                      </span>
                    </div>
                    <AiSummaryBody data={item.summary} />
                  </article>
                ))}
                {!data.items.length && (
                  <p className="py-8 text-center text-sm text-muted-foreground">当前平台暂无日报</p>
                )}
                <WorkspacePager page={page} size={10} total={data.total} onChange={setPage} />
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}
