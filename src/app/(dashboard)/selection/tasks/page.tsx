import { requireUserContext } from "@/lib/auth/session"
import { hasSelectionToken } from "@/lib/selection/provider-config"
import { NoPermission } from "@/components/shared/no-permission"
import { TablePagination, parsePageParam } from "@/components/shared/table-pagination"
import { PageTabs } from "@/components/shared/page-tabs"
import { TaskCreateDialog } from "@/components/selection/task-create-dialog"
import { TaskToolbar } from "@/components/selection/task-toolbar"
import { TaskAnalysisQueue, TaskWorkspaceTable } from "@/components/selection/task-workspace-table"
import { getSelectionAnalysisQueueAction } from "@/server/actions/selection-workspace"
import { isSelectionPlatform } from "@/lib/selection/platforms"
import { TASK_STATUS_TABS, TASK_TYPE_OPTIONS, buildTaskQuery, isTaskStatusKey } from "@/lib/selection/task-links"
import { getSelectionTaskOverviewAction, getSelectionTasksAction } from "@/server/actions/selection"

export const dynamic = "force-dynamic"

const PAGE_SIZE_OPTIONS = [10, 20, 50]

function first(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? ""
}

export default async function SelectionTasksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireUserContext()
  if (!ctx.canAccess("selection")) return <NoPermission module="选品工具" />

  const sp = await searchParams
  const showAnalysis = first(sp.view) === "analysis"
  const statusRaw = first(sp.status)
  const status = isTaskStatusKey(statusRaw) ? statusRaw : "active"
  const platformRaw = first(sp.platform)
  const platform = isSelectionPlatform(platformRaw) ? platformRaw : ""
  const taskTypeRaw = first(sp.type)
  const taskType = TASK_TYPE_OPTIONS.some((t) => t.value === taskTypeRaw) ? taskTypeRaw : ""
  const autoOpenCreate = first(sp.new) === "1" && isSelectionPlatform(platformRaw)
  const q = first(sp.q).slice(0, 120)
  const triggerRaw = first(sp.trigger)
  const trigger = triggerRaw === "manual" || triggerRaw === "schedule" ? triggerRaw : ""
  const page = parsePageParam(sp)
  const pageSizeRaw = Number(first(sp.pageSize))
  const pageSize = PAGE_SIZE_OPTIONS.includes(pageSizeRaw) ? pageSizeRaw : PAGE_SIZE_OPTIONS[0]
  const filter = { platform, taskType, q, trigger }

  const [overview, tasks, apifyReady, analyses] = await Promise.all([
    getSelectionTaskOverviewAction(),
    showAnalysis ? null : getSelectionTasksAction({
      status,
      trigger: trigger || undefined,
      platform: platform || undefined,
      taskType: taskType || undefined,
      q: q || undefined,
      page,
      pageSize,
    }),
    showAnalysis ? false : hasSelectionToken(ctx.user.enterpriseId!),
    showAnalysis ? getSelectionAnalysisQueueAction().catch(() => null) : null,
  ])

  const analysisParams = new URLSearchParams({ view: "analysis" })
  if (platform) analysisParams.set("platform", platform)
  if (taskType) analysisParams.set("type", taskType)
  if (trigger) analysisParams.set("trigger", trigger)
  const tabs = [
    ...TASK_STATUS_TABS.map((tab) => ({
      value: tab.key,
      label: tab.label + " " + (overview.counts[tab.key] ?? 0),
      href: buildTaskQuery(tab.key, filter, { q: "" }),
    })),
    { value: "analysis", label: "AI 分析队列", href: "/selection/tasks?" + analysisParams.toString() },
  ]

  let content: React.ReactNode
  if (showAnalysis) {
    content = analyses
      ? <TaskAnalysisQueue analyses={analyses} />
      : <p className="text-sm text-destructive">AI 分析队列加载失败，请刷新重试</p>
  } else if (!tasks?.ok) {
    content = <p className="text-sm text-destructive">{tasks?.error ?? "采集任务加载失败"}</p>
  } else {
    content = (
      <>
        <TaskToolbar status={status} filter={filter}>
          <TaskCreateDialog
            key={autoOpenCreate ? `${platformRaw}:${taskTypeRaw}` : "create-task"}
            userCredits={overview.creditsBalance}
            apifyReady={apifyReady}
            initialPlatform={autoOpenCreate ? platformRaw : undefined}
            initialTaskType={autoOpenCreate ? taskTypeRaw : undefined}
            autoOpen={autoOpenCreate}
            todayUsed={overview.todayUsed}
          />
        </TaskToolbar>
        <TaskWorkspaceTable
          tasks={tasks.items}
          currentUserId={ctx.user.id}
          canCancelOthers={ctx.user.enterpriseRole === "owner" || ctx.user.enterpriseRole === "admin"}
        />
        <TablePagination
          page={page}
          pageSize={pageSize}
          total={tasks.total}
          basePath="/selection/tasks"
          query={{
            status: status !== "active" ? status : undefined,
            platform: platform || undefined,
            type: taskType || undefined,
            q: q || undefined,
            trigger: trigger || undefined,
          }}
          pageSizeOptions={PAGE_SIZE_OPTIONS}
        />
      </>
    )
  }

  return (
    <div className="space-y-4">
      <PageTabs tabs={tabs} value={showAnalysis ? "analysis" : status} />
      {content}
    </div>
  )
}
