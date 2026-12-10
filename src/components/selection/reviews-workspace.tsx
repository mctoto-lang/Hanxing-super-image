"use client"

import { DateField } from "@/components/shared/date-field"
import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import { useEffect, useState, useTransition } from "react"
import Link from "next/link"
import Image from "next/image"
import { useRouter, useSearchParams } from "next/navigation"
import { useForm } from "react-hook-form"
import { toast } from "sonner"
import { Download, MessageSquareText, RefreshCw, Search, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet"
import { Form, FormField, FormControl, FormItem, FormLabel } from "@/components/ui/form"
import { usePolling } from "@/hooks/use-polling"
import { platformLabel } from "./labels"
import { FilterSelect } from "./filter-select"
import {
  CollectReviewsDialog,
  downloadWorkbook,
  useWorkspaceQuery,
  WorkspacePager,
} from "./workspace-shared"
import { THEME_KINDS, THEME_LABELS, type EvidenceTheme } from "@/lib/selection/workspace-types"
import { SELECTION_PLATFORMS } from "@/lib/selection/platforms"
import {
  analyzeSelectionObjectAction,
  exportReviewReportAction,
  getReviewEvidenceAction,
  retrySelectionAnalysisAction,
  type getReviewWorkspaceAction,
} from "@/server/actions/selection-workspace"

type Workspace = Awaited<ReturnType<typeof getReviewWorkspaceAction>>
const STATUS: Record<string, string> = {
  queued: "排队分析",
  running: "分析中",
  ready: "分析完成",
  partial: "部分完成",
  failed: "分析失败",
}
const date = (d: string | Date | null) =>
  d
    ? new Date(d).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—"

export function ReviewsWorkspace({ data }: { data: Workspace }) {
  const router = useRouter(),
    sp = useSearchParams(),
    push = useWorkspaceQuery("/selection/reviews")
  const [pending, start] = useTransition(),
    [theme, setTheme] = useState<EvidenceTheme | null>(null)
  const tab = sp.get("tab") ?? "overview",
    object = data.object,
    job = data.report,
    report = job?.report
  const active =
    data.jobs.some((j) => ["queued", "running"].includes(j.status)) ||
    data.tasks.some((t) => ["queued", "processing"].includes(t.status))
  usePolling(active, 5000, async () => router.refresh())
  const scope = useForm({
    values: {
      maxReviews: job?.scope.maxReviews ?? 200,
      dateFrom: job?.scope.dateFrom ?? "",
      dateTo: job?.scope.dateTo ?? "",
      rating: job?.scope.rating ? String(job.scope.rating) : "",
    },
  })
  const analyze = async (values: {
    maxReviews: number
    dateFrom?: string
    dateTo?: string
    rating?: string
  }) => {
    if (!object) return
    try {
      await analyzeSelectionObjectAction({
        objectId: object.id,
        scope: {
          maxReviews: Number(values.maxReviews),
          dateFrom: values.dateFrom || undefined,
          dateTo: values.dateTo || undefined,
          rating: values.rating ? Number(values.rating) : undefined,
        },
      })
      toast.success("分析已排队，不重复抓取")
      router.refresh()
    } catch {
      toast.error("分析提交失败，请检查范围")
    }
  }
  return (
    <div className="space-y-4 text-sm">
      <div className="grid min-h-[650px] overflow-hidden rounded-xl border bg-card lg:grid-cols-[260px_minmax(0,1fr)]">
        <aside className="border-b bg-muted/20 lg:border-r lg:border-b-0">
          <div className="space-y-3 border-b p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                分析对象 <span className="text-xs text-muted-foreground">{data.total}</span>
              </span>
              <CollectReviewsDialog label="采集评论" />
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                push({ q: new FormData(e.currentTarget).get("q") as string })
              }}
              className="flex gap-1"
            >
              <Input
                name="q"
                defaultValue={sp.get("q") ?? ""}
                placeholder="搜索商品 / 帖子"
                aria-label="搜索分析对象"
              />
              <Button type="submit" size="icon" variant="ghost" aria-label="搜索">
                <Search className="size-4" />
              </Button>
            </form>
            <FilterSelect
              ariaLabel="分析平台"
              placeholder="全部平台"
              value={sp.get("platform") ?? ""}
              onChange={(v) => push({ platform: v, object: undefined })}
              width="w-full"
              items={[
                { value: "", label: "全部平台" },
                ...SELECTION_PLATFORMS.map((p) => ({ value: p, label: platformLabel(p) })),
              ]}
            />
          </div>
          <div className="max-h-[640px] overflow-y-auto">
            {data.objects.map((o) => (
              <button
                key={o.id}
                className={`flex w-full gap-3 border-b p-4 text-left transition-colors hover:bg-muted ${o.id === object?.id ? "border-l-2 border-l-primary bg-primary/5" : "border-l-2 border-l-transparent"}`}
                onClick={() => push({ object: o.id, report: undefined })}
              >
                <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-background">
                  {o.imageUrl ? (
                    <Image
                      src={o.imageUrl}
                      alt=""
                      width={40}
                      height={40}
                      unoptimized
                      className="size-full object-cover"
                    />
                  ) : (
                    <MessageSquareText className="size-4 text-muted-foreground" />
                  )}
                </span>
                <span className="min-w-0">
                  <span className="line-clamp-2 font-medium">{o.title || o.canonicalUrl}</span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {platformLabel(o.platform)} · {date(o.updatedAt)}
                  </span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {o.analysisStatus ? STATUS[o.analysisStatus] : "待分析"} · {o.analyzedCount}{" "}
                    条已分析
                  </span>
                </span>
              </button>
            ))}
          </div>
          {data.total > 30 && (
            <WorkspacePager
              page={data.page}
              total={data.total}
              size={30}
              onChange={(p) => push({ page: String(p) })}
            />
          )}
        </aside>
        <main className="min-w-0">
          {!object ? (
            <div className="flex min-h-96 flex-col items-center justify-center gap-4 p-8 text-center">
              <MessageSquareText className="size-9 text-muted-foreground" />
              <h2 className="text-lg font-medium">先选择一个研究对象</h2>
              <p className="max-w-sm text-muted-foreground">
                粘贴商品或帖子链接，采集评论并生成痛点、需求和机会分析。
              </p>
            </div>
          ) : (
            <>
              <div className="space-y-4 border-b p-5">
                <div className="flex flex-wrap justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="mb-2 flex gap-2">
                      <Badge variant="secondary">{platformLabel(object.platform)}</Badge>
                      {job && (
                        <Badge variant={job.status === "failed" ? "destructive" : "outline"}>
                          {STATUS[job.status]}
                        </Badge>
                      )}
                    </div>
                    <h2 className="line-clamp-2 text-lg font-semibold">
                      {object.title || "待研究对象"}
                    </h2>
                    <a
                      className="mt-1 block truncate text-xs text-muted-foreground hover:text-primary"
                      href={object.canonicalUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {object.canonicalUrl} ↗
                    </a>
                  </div>
                  <div className="flex flex-wrap items-start gap-2">
                    <CollectReviewsDialog
                      objectId={object.id}
                      platform={object.platform}
                      label="更新评论"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-3 divide-x rounded-lg border bg-muted/20">
                  {[
                    [
                      "历史采集记录",
                      job?.reviewIds.length ? job.acquiredCount : (data.sample?.acquired ?? 0),
                    ],
                    [
                      "去重评论",
                      job?.reviewIds.length ? job.dedupedCount : (data.sample?.unique ?? 0),
                    ],
                    ["本次已分析", job?.analyzedCount ?? 0],
                  ].map(([label, value]) => (
                    <div key={label} className="p-3">
                      <div className="text-xs text-muted-foreground">{label}</div>
                      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
                    </div>
                  ))}
                </div>
                <details className="text-xs text-muted-foreground">
                  <DisclosureSummary>
                    分析范围 ·{" "}
                    {job
                      ? `最多 ${job.scope.maxReviews} 条 · ${job.scope.dateFrom || "不限开始日期"} 至 ${job.scope.dateTo || "最新"}${job.scope.rating ? ` · ${job.scope.rating} 星` : ""}`
                      : "尚未生成报告"}
                  </DisclosureSummary>
                  <Form {...scope}>
                    <form
                      className="mt-3 flex flex-wrap items-end gap-3"
                      onSubmit={scope.handleSubmit(analyze)}
                    >
                      <FormField
                        control={scope.control}
                        name="maxReviews"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>样本上限</FormLabel>
                            <FormControl>
                              <Input type="number" className="w-24" min={1} max={500} {...field} />
                            </FormControl>
                          </FormItem>
                        )}
                      />
                      {(["dateFrom", "dateTo"] as const).map((name, i) => (
                        <FormField
                          key={name}
                          control={scope.control}
                          name={name}
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>评论发布{i ? "结束" : "开始"}日期</FormLabel>
                              <FormControl>
                                <DateField name={field.name} value={field.value} onValueChange={field.onChange} onBlur={field.onBlur} ref={field.ref} />
                              </FormControl>
                            </FormItem>
                          )}
                        />
                      ))}
                      {["amazon", "etsy"].includes(object.platform) && (
                        <FormField
                          control={scope.control}
                          name="rating"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>星级</FormLabel>
                              <FilterSelect
                                value={field.value}
                                onChange={field.onChange}
                                ariaLabel="分析星级"
                                placeholder="全部星级"
                                items={[
                                  { value: "", label: "全部星级" },
                                  ...[1, 2, 3, 4, 5].map((n) => ({
                                    value: String(n),
                                    label: `${n} 星`,
                                  })),
                                ]}
                              />
                            </FormItem>
                          )}
                        />
                      )}
                      <Button size="sm" type="submit" disabled={scope.formState.isSubmitting}>
                        <Sparkles className="size-4" />
                        生成新版本
                      </Button>
                    </form>
                  </Form>
                  <p className="mt-2">
                    改变范围生成独立报告；原文筛选只用于查证。无发布日期的评论不计入日期范围。
                  </p>
                </details>
              </div>
              <nav
                aria-label="报告视图"
                className="flex items-center gap-5 overflow-x-auto border-b px-5"
              >
                {[
                  ["overview", "洞察概览"],
                  ["themes", "主题与机会"],
                  ["raw", "原文"],
                  ["history", "记录"],
                ].map(([value, label]) => (
                  <button
                    key={value}
                    onClick={() => push({ tab: value })}
                    className={`whitespace-nowrap border-b-2 py-3 text-sm ${tab === value ? "border-primary font-medium text-primary" : "border-transparent text-muted-foreground"}`}
                  >
                    {label}
                  </button>
                ))}
                {report && (
                  <Button
                    className="ml-auto"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      start(async () => {
                        try {
                          downloadWorkbook(await exportReviewReportAction(job!.id))
                        } catch {
                          toast.error("导出失败")
                        }
                      })
                    }
                    disabled={pending}
                  >
                    <Download className="size-4" />
                    导出
                  </Button>
                )}
              </nav>
              <div className="p-5">
                {tab === "raw" ? (
                  <EvidenceList
                    key={`${object.id}:${job?.id}`}
                    objectId={object.id}
                    reportId={job?.id}
                  />
                ) : tab === "history" ? (
                  <div className="space-y-5">
                    <h3 className="font-medium">报告版本</h3>
                    {data.jobs.map((j) => (
                      <button
                        key={j.id}
                        onClick={() => push({ report: j.id, tab: "overview" })}
                        className="flex w-full items-center justify-between border-b py-3 text-left"
                      >
                        <span>
                          版本 {j.id.slice(0, 8)} · {date(j.createdAt)}
                          <span className="ml-3 text-xs text-muted-foreground">
                            {j.analyzedCount} / {j.reviewIds.length} 条
                          </span>
                        </span>
                        <Badge variant="outline">{STATUS[j.status]}</Badge>
                      </button>
                    ))}
                    <h3 className="font-medium">采集记录</h3>
                    {data.tasks.map((t) => (
                      <Link
                        key={t.id}
                        href={`/selection/tasks?task=${t.id}&status=all`}
                        className="flex justify-between border-b py-3 text-xs"
                      >
                        <span>
                          {date(t.createdAt)} · {t.trigger === "schedule" ? "定时" : "手动"}
                        </span>
                        <span>
                          {t.fetchedCount} 条 · {t.actualCredits ?? t.estimatedCredits} 积分 ·{" "}
                          {t.status}
                        </span>
                      </Link>
                    ))}
                    {data.legacy.length > 0 && (
                      <details>
                        <DisclosureSummary className="text-muted-foreground">
                          历史旧版摘要（{data.legacy.length}）
                        </DisclosureSummary>
                        {data.legacy.map((l) => (
                          <div key={l.id} className="mt-3 rounded-lg bg-muted p-4">
                            <Badge variant="secondary">旧版摘要 · 无逐条证据映射</Badge>
                            <p className="mt-2">{l.summary.suggestion}</p>
                          </div>
                        ))}
                      </details>
                    )}
                  </div>
                ) : (
                  <>
                    {job && ["failed", "partial"].includes(job.status) && (
                      <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
                        <p className="text-xs">{job.error || "部分分析未完成"}</p>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={pending}
                          onClick={() =>
                            start(async () => {
                              try {
                                await retrySelectionAnalysisAction(job.id)
                                router.refresh()
                              } catch {
                                toast.error("重试失败")
                              }
                            })
                          }
                        >
                          <RefreshCw className="size-3" />
                          仅重试 AI
                        </Button>
                      </div>
                    )}
                    {!report ? (
                      <div className="py-16 text-center">
                        <Sparkles className="mx-auto mb-3 size-7 text-muted-foreground" />
                        <p className="font-medium">
                          {active ? "数据正在处理，完成后自动显示报告" : "已有评论可直接分析"}
                        </p>
                        <p className="mt-2 text-xs text-muted-foreground">报告只分析当前对象。</p>
                        {!active && (
                          <Button
                            className="mt-5"
                            size="sm"
                            disabled={pending}
                            onClick={() => start(() => analyze({ maxReviews: 200 }))}
                          >
                            分析已有评论
                          </Button>
                        )}
                      </div>
                    ) : tab === "themes" ? (
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                          <thead className="border-b text-left text-xs text-muted-foreground">
                            <tr>
                              <th className="py-3">主题 / 机会</th>
                              <th>类型</th>
                              <th>频次</th>
                              <th>占样本</th>
                              <th>证据</th>
                            </tr>
                          </thead>
                          <tbody>
                            {report.themes.map((t) => (
                              <tr key={t.id} className="border-b">
                                <td className="max-w-xs py-4 pr-4">
                                  <div className="font-medium">{t.title}</div>
                                  <p className="mt-1 text-xs text-muted-foreground">
                                    {t.suggestion || t.explanation}
                                  </p>
                                </td>
                                <td className="text-xs">{THEME_LABELS[t.kind]}</td>
                                <td>{t.count}</td>
                                <td>{t.percent}%</td>
                                <td>
                                  <Button size="sm" variant="ghost" onClick={() => setTheme(t)}>
                                    查看
                                  </Button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        <p className="mt-3 text-xs text-muted-foreground">
                          主题可重叠，分母为已分析的 {job?.analyzedCount} 条评论。
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-6">
                        <div className="rounded-lg border bg-primary/5 p-4">
                          <div className="mb-2 flex items-center gap-2 font-medium">
                            <Sparkles className="size-4 text-primary" />
                            研究结论
                          </div>
                          <p className="leading-7">
                            {report.headline || "请查看下方主题的原文证据。"}
                          </p>
                          <div className="mt-3 flex flex-wrap gap-4 text-xs text-muted-foreground">
                            <span>
                              模型情绪：正面 {report.sentiment.positive} / 中性{" "}
                              {report.sentiment.neutral} / 负面 {report.sentiment.negative}
                            </span>
                            {!["amazon", "etsy"].includes(object.platform) && (
                              <>
                                <span>模型识别购买意图 {report.purchaseIntentCount}</span>
                                <span>提问 {report.questionCount}</span>
                              </>
                            )}
                          </div>
                        </div>
                        {["amazon", "etsy"].includes(object.platform) && data.ratings && (
                          <section className="rounded-lg border p-4">
                            <h3 className="mb-3 font-medium">
                              分析样本评分{" "}
                              <span className="text-xs font-normal text-muted-foreground">
                                {data.ratings.count} 条有星级 · 平均{" "}
                                {data.ratings.average?.toFixed(1) ?? "—"}
                              </span>
                            </h3>
                            {[5, 4, 3, 2, 1].map((n) => (
                              <div key={n} className="my-2 flex items-center gap-3 text-xs">
                                <span>{n} 星</span>
                                <div className="h-2 flex-1 rounded bg-muted">
                                  <div
                                    className="h-full rounded bg-amber-400"
                                    style={{
                                      width: `${data.ratings!.count ? (data.ratings!.counts[n - 1]! / data.ratings!.count) * 100 : 0}%`,
                                    }}
                                  />
                                </div>
                                <span className="w-8 text-right">
                                  {data.ratings!.counts[n - 1]}
                                </span>
                              </div>
                            ))}
                          </section>
                        )}
                        <div className="grid gap-5 xl:grid-cols-2">
                          {THEME_KINDS.map((kind) => (
                            <section
                              key={kind}
                              className={kind === "opportunity" ? "xl:col-span-2" : ""}
                            >
                              <h3 className="mb-2 flex justify-between font-semibold">
                                {THEME_LABELS[kind]}
                                <span className="font-normal text-xs text-muted-foreground">
                                  {kind === "opportunity" ? "建议需进一步验证" : "基于评论证据"}
                                </span>
                              </h3>
                              {report.themes
                                .filter((t) => t.kind === kind)
                                .slice(0, 4)
                                .map((t) => (
                                  <button
                                    key={t.id}
                                    onClick={() => setTheme(t)}
                                    className="mb-2 block w-full rounded-lg border p-3 text-left hover:bg-muted/50"
                                  >
                                    <div className="flex justify-between gap-3 font-medium">
                                      <span>{t.title}</span>
                                      <span className="shrink-0 text-xs text-primary">
                                        {t.count} 条 · {t.percent}%
                                      </span>
                                    </div>
                                    <p className="mt-1 text-xs leading-6 text-muted-foreground">
                                      {t.suggestion || t.explanation}
                                    </p>
                                  </button>
                                ))}
                              {!report.themes.some((t) => t.kind === kind) && (
                                <p className="py-3 text-xs text-muted-foreground">
                                  当前样本尚无充分证据
                                </p>
                              )}
                            </section>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </main>
      </div>
      <Sheet open={!!theme} onOpenChange={(v) => !v && setTheme(null)}>
        <SheetContent className="overflow-y-auto data-[side=right]:sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>{theme?.title}</SheetTitle>
            <SheetDescription>
              {theme?.explanation} · {theme?.count} 条原文证据
            </SheetDescription>
          </SheetHeader>
          <div className="px-5 pb-5">
            {object && theme && (
              <EvidenceList
                key={`${job?.id}:${theme.id}`}
                objectId={object.id}
                reportId={job?.id}
                themeId={theme.id}
              />
            )}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}

function EvidenceList({
  objectId,
  reportId,
  themeId,
}: {
  objectId: string
  reportId?: string
  themeId?: string
}) {
  const [data, setData] = useState<Awaited<ReturnType<typeof getReviewEvidenceAction>> | null>(
      null,
    ),
    [page, setPage] = useState(1),
    [query, setQuery] = useState(""),
    [error, setError] = useState(false)
  useEffect(() => {
    let live = true
    getReviewEvidenceAction({ objectId, reportId, themeId, page, q: query })
      .then((r) => {
        if (live) {
          setData(r)
          setError(false)
        }
      })
      .catch(() => {
        if (live) setError(true)
      })
    return () => {
      live = false
    }
  }, [objectId, reportId, themeId, page, query])
  return (
    <div>
      <form
        className="mb-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          setPage(1)
          setQuery(new FormData(e.currentTarget).get("q") as string)
        }}
      >
        <Input name="q" placeholder="搜索本报告原文证据" aria-label="搜索原文" />
        <Button variant="outline" type="submit" size="sm">
          搜索
        </Button>
      </form>
      {error ? (
        <p className="text-destructive">证据加载失败，请重新打开</p>
      ) : !data ? (
        <p className="text-muted-foreground">加载原文…</p>
      ) : (
        <>
          {!data.total && (
            <p className="py-10 text-center text-muted-foreground">当前范围没有评论</p>
          )}
          {data.items.map((r) => (
            <article key={r.id} className="border-b py-4">
              <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {r.authorName || "匿名用户"}
                  {r.rating
                    ? ` · ${r.rating} 星`
                    : r.likesCount != null
                      ? ` · ${r.likesCount} 赞`
                      : ""}
                </span>
                <span>{r.publishedAt ? `发布 ${date(r.publishedAt)}` : "发布日期未知"}</span>
              </div>
              <p className="my-3 whitespace-pre-wrap break-words text-sm leading-7">{r.content}</p>
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>采集 {date(r.scrapedAt)}</span>
                {r.targetUrl && (
                  <a
                    href={reviewUrl(r.rawData, r.targetUrl)}
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary"
                  >
                    查看来源 ↗
                  </a>
                )}
              </div>
            </article>
          ))}
          <WorkspacePager page={page} total={data.total} size={25} onChange={setPage} />
        </>
      )}
    </div>
  )
}
function reviewUrl(raw: unknown, fallback: string) {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  for (const key of ["reviewUrl", "commentUrl", "permalink", "url"])
    if (typeof r[key] === "string" && /^https?:\/\//.test(r[key])) return r[key]
  return fallback
}
