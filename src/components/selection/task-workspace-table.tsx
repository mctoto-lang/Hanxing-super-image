"use client"
import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import { useEffect, useState, useTransition } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet"
import { usePolling } from "@/hooks/use-polling"
import { platformLabel } from "./labels"
import { useWorkspaceQuery } from "./workspace-shared"
import { TASK_TYPE_LABELS, taskDataHref } from "@/lib/selection/task-links"
import {
  cancelSelectionTaskAction,
  retrySelectionTaskAction,
  type getSelectionTasksAction,
} from "@/server/actions/selection"
import {
  getSelectionTaskDetailAction,
  retrySelectionAnalysisAction,
  type getSelectionAnalysisQueueAction,
} from "@/server/actions/selection-workspace"

type Task = Extract<
  Awaited<ReturnType<typeof getSelectionTasksAction>>,
  { ok: true }
>["items"][number]
type Detail = Awaited<ReturnType<typeof getSelectionTaskDetailAction>>
const state: Record<string, string> = {
  queued: "等待采集",
  processing: "采集中",
  completed: "采集完成",
  failed: "采集失败",
  cancelled: "已取消",
  running: "AI 分析中",
  ready: "报告完成",
  partial: "部分完成",
}
const date = (d: Date | null) => (d ? new Date(d).toLocaleString("zh-CN") : "—")
function dataHref(task: Task | Detail["task"]) {
  const objectId = task.searchParams.objectId
  return task.taskType === "review"
    ? typeof objectId === "string"
      ? `/selection/reviews?object=${objectId}`
      : `/selection/reviews?target=${encodeURIComponent(String(task.searchParams.targetUrl ?? ""))}`
    : task.taskType === "monitor" && task.monitorId
      ? `/selection/competitor?monitor=${task.monitorId}`
      : (taskDataHref(task) ?? "/selection/discover")
}
const analysisStatusLabels: Record<string, string> = {
  queued: "等待分析",
  running: "AI 分析中",
  ready: "报告完成",
  failed: "分析失败",
  partial: "部分完成",
}

export function TaskAnalysisQueue({
  analyses,
}: {
  analyses: Awaited<ReturnType<typeof getSelectionAnalysisQueueAction>>
}) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const active = analyses.some(({ job }) => job.status === "queued" || job.status === "running")
  usePolling(active, 5000, () => router.refresh())

  const retryAnalysis = (id: string) => {
    start(async () => {
      try {
        await retrySelectionAnalysisAction(id)
        router.refresh()
      } catch {
        toast.error("重试失败")
      }
    })
  }

  return (
    <section aria-label="AI 分析队列" className="divide-y rounded-xl border bg-card px-4">
      {analyses.length ? analyses.map(({ job, title, platform }) => (
        <div key={job.id} className="flex flex-wrap items-center gap-3 py-3 text-xs">
          <span className="min-w-40 flex-1 truncate">{title || platformLabel(platform)}</span>
          <Badge variant="outline">{analysisStatusLabels[job.status] ?? job.status}</Badge>
          <span className="text-muted-foreground">{job.analyzedCount} / {job.reviewIds.length} 条</span>
          <Link
            className="text-primary"
            href={`/selection/reviews?object=${job.objectId}&report=${job.id}`}
          >
            查看报告
          </Link>
          {["failed", "partial"].includes(job.status) && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => retryAnalysis(job.id)}>
              仅重试 AI
            </Button>
          )}
        </div>
      )) : (
        <p className="p-12 text-center text-sm text-muted-foreground">暂无 AI 分析任务</p>
      )}
    </section>
  )
}

export function TaskWorkspaceTable({
  tasks,
  currentUserId,
  canCancelOthers,
}: {
  tasks: Task[]
  currentUserId: string
  canCancelOthers: boolean
}) {
  const router = useRouter(),
    sp = useSearchParams(),
    push = useWorkspaceQuery("/selection/tasks")
  const [detail, setDetail] = useState<Detail | null>(null),
    [error, setError] = useState(""),
    [pending, start] = useTransition()
  const id = sp.get("task")
  useEffect(() => {
    let live = true
    if (id)
      getSelectionTaskDetailAction(id)
        .then((r) => {
          if (live) {
            setDetail(r)
            setError("")
          }
        })
        .catch(() => {
          if (live) setError("任务详情不存在或加载失败")
        })
    return () => {
      live = false
    }
  }, [id])
  const active = tasks.some(
    (t) =>
      ["queued", "processing"].includes(t.status) ||
      ["queued", "running"].includes(t.analysisStatus ?? "") ||
      (t.actualCredits == null && t.status === "cancelled"),
  )
  usePolling(active, 5000, async () => {
    router.refresh()
    if (id) setDetail(await getSelectionTaskDetailAction(id))
  })
  const mutate = (action: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      try {
        const r = await action()
        if (!r.ok) toast.error(r.error)
        else {
          toast.success("已处理")
          router.refresh()
          if (id) setDetail(await getSelectionTaskDetailAction(id))
        }
      } catch {
        toast.error("操作失败，请稍后重试")
      }
    })
  return (
    <div className="space-y-4">
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full text-left text-sm">
          <thead className="border-b bg-muted/30 text-xs text-muted-foreground">
            <tr>
              <th className="p-4">对象 / 关键词</th>
              <th>任务类型</th>
              <th>执行阶段</th>
              <th>有效结果</th>
              <th>积分结算</th>
              <th>操作者 / 触发</th>
              <th>创建时间</th>
              <th className="pr-4">操作</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.id} className="border-b hover:bg-muted/20">
                <td className="max-w-xs p-4">
                  <button
                    onClick={() => push({ task: t.id })}
                    className="line-clamp-2 text-left font-medium hover:text-primary"
                  >
                    {t.keyword || "未命名任务"}
                  </button>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {platformLabel(t.platform)} {t.country || ""}
                  </p>
                </td>
                <td className="pr-4 text-xs">{TASK_TYPE_LABELS[t.taskType]}</td>
                <td className="pr-4">
                  <Badge variant={t.status === "failed" ? "destructive" : "outline"}>
                    {t.analysisStatus
                      ? t.analysisStatus === "queued"
                        ? "等待分析"
                        : state[t.analysisStatus]
                      : state[t.status]}
                  </Badge>
                  {t.status === "processing" && (
                    <div className="mt-2 h-1 w-24 overflow-hidden rounded bg-muted">
                      <div className="h-full bg-primary" style={{ width: `${t.progress}%` }} />
                    </div>
                  )}
                  {t.errorMessage && (
                    <p className="mt-1 max-w-44 truncate text-xs text-muted-foreground">
                      {t.errorMessage}
                    </p>
                  )}
                </td>
                <td className="pr-4 tabular-nums">
                  {t.fetchedCount}
                  <span className="text-xs text-muted-foreground"> / {t.maxResults}</span>
                  {["failed", "cancelled"].includes(t.status) && t.fetchedCount > 0 && (
                    <p className="mt-1 text-xs text-amber-600">已保留部分数据</p>
                  )}
                </td>
                <td className="pr-4 text-xs">
                  <p>
                    {t.actualCredits == null
                      ? `预扣 ${t.estimatedCredits}`
                      : `实扣 ${t.actualCredits}`}
                  </p>
                  {t.actualCredits != null && (
                    <p className="mt-1 text-muted-foreground">
                      已退 {Math.max(0, t.estimatedCredits - t.actualCredits)}
                    </p>
                  )}
                </td>
                <td className="pr-4 text-xs">
                  <p>{t.creatorName || "成员"}</p>
                  <p className="mt-1 text-muted-foreground">
                    {t.trigger === "schedule" ? "定时采集" : "手动提交"}
                  </p>
                </td>
                <td className="pr-4 text-xs text-muted-foreground">{date(t.createdAt)}</td>
                <td className="pr-4">
                  <Button variant="ghost" size="sm" onClick={() => push({ task: t.id })}>
                    详情
                  </Button>
                  {t.fetchedCount > 0 && (
                    <Link href={dataHref(t)} className="block text-center text-xs text-primary">
                      查看数据
                    </Link>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!tasks.length && (
          <p className="p-12 text-center text-muted-foreground">当前筛选下暂无采集任务</p>
        )}
      </div>
      <Sheet open={!!id} onOpenChange={(v) => !v && push({ task: undefined })}>
        <SheetContent className="overflow-y-auto data-[side=right]:sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>任务详情</SheetTitle>
            <SheetDescription>处理阶段、有效数据和积分结算</SheetDescription>
          </SheetHeader>
          {error ? (
            <p className="p-5 text-destructive">{error}</p>
          ) : !detail || detail.task.id !== id ? (
            <p className="p-5">加载中…</p>
          ) : (
            <div className="space-y-6 px-5 pb-6">
              <h3 className="font-medium">{detail.task.keyword}</h3>
              <div className="grid grid-cols-3 divide-x rounded-lg border p-3 text-center text-xs">
                {[
                  ["预扣", detail.task.estimatedCredits],
                  ["实扣", detail.task.actualCredits ?? "待结算"],
                  [
                    "退还",
                    detail.task.actualCredits == null
                      ? "待结算"
                      : Math.max(0, detail.task.estimatedCredits - detail.task.actualCredits),
                  ],
                ].map(([label, value]) => (
                  <div key={label}>
                    <p className="text-muted-foreground">{label}</p>
                    <p className="mt-2 text-lg font-semibold">{value}</p>
                  </div>
                ))}
              </div>
              <ol className="space-y-4 border-l pl-5 text-sm">
                <li>
                  <strong>提交排队</strong>
                  <p className="text-xs text-muted-foreground">{date(detail.task.createdAt)}</p>
                </li>
                <li>
                  <strong>采集数据</strong>
                  <p className="text-xs text-muted-foreground">
                    {detail.task.startedAt
                      ? `${date(detail.task.startedAt)} · ${state[detail.task.status]}`
                      : "等待 worker 认领"}
                  </p>
                </li>
                <li>
                  <strong>有效数据入库</strong>
                  <p className="text-xs text-muted-foreground">
                    对象快照 {detail.counts.results} 条 · 评论 {detail.counts.reviews} 条
                  </p>
                </li>
                <li>
                  <strong>AI 分析</strong>
                  <p className="text-xs text-muted-foreground">
                    {detail.jobs
                      .map((j) => `${state[j.status] ?? "等待分析"} · ${j.analyzedCount} 条`)
                      .join("；") ||
                      (detail.task.taskType === "review"
                        ? "采集有效评论后进入分析队列"
                        : "此任务无独立评论分析")}
                  </p>
                </li>
                <li>
                  <strong>结算</strong>
                  <p className="text-xs text-muted-foreground">
                    {detail.task.actualCredits == null
                      ? "待 worker 收割并结算"
                      : date(detail.task.completedAt)}
                  </p>
                </li>
              </ol>
              {detail.task.errorMessage && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs leading-6">
                  {detail.task.errorMessage}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                {detail.counts.results + detail.counts.reviews > 0 && (
                  <Button
                    render={<Link href={dataHref(detail.task)} />}
                    nativeButton={false}
                    size="sm"
                  >
                    查看已保留数据
                  </Button>
                )}
                {["failed", "cancelled"].includes(detail.task.status) && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending || detail.task.actualCredits == null}
                    onClick={() => mutate(() => retrySelectionTaskAction(detail.task.id))}
                  >
                    按原类型重试 · 预扣 {detail.task.estimatedCredits} 积分
                  </Button>
                )}
                {["queued", "processing"].includes(detail.task.status) &&
                  (canCancelOthers || detail.task.userId === currentUserId) && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      onClick={() => mutate(() => cancelSelectionTaskAction(detail.task.id))}
                    >
                      取消采集
                    </Button>
                  )}
              </div>
              <section className="space-y-2 text-xs">
                <h4 className="font-medium">采集参数</h4>
                {Object.entries(detail.task.searchParams)
                  .filter(([key]) => !["objectId"].includes(key))
                  .map(([key, value]) => (
                    <div key={key} className="flex gap-4 border-b py-2">
                      <span className="w-24 shrink-0 text-muted-foreground">
                        {(
                          {
                            targetUrl: "来源链接",
                            targetTitle: "对象标题",
                            country: "国家",
                            reviewMax: "评论上限",
                            reviewSort: "评论排序",
                            keyword: "关键词",
                            externalId: "平台对象 ID",
                          } as Record<string, string>
                        )[key] ?? key}
                      </span>
                      <span className="break-all">{String(value)}</span>
                    </div>
                  ))}
              </section>
              <details className="text-xs text-muted-foreground">
                <DisclosureSummary>高级运行信息</DisclosureSummary>
                <dl className="mt-3 space-y-2">
                  <div>Actor：{detail.task.actorId}</div>
                  <div>适配版本：{detail.task.adapterVersion}</div>
                  <div>Run ID：{detail.task.apifyRunId ?? "尚未启动"}</div>
                  <div>任务 ID：{detail.task.id}</div>
                </dl>
              </details>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}
