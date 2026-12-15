import { DisclosureSummary } from "@/components/ui/disclosure-summary"
import Link from "next/link"
import { ArrowDownToLine, ArrowLeft, ArrowRight, ArrowUpRight, BookOpen, Braces, FileText, ListChecks, Terminal } from "lucide-react"
import { z } from "zod"
import { MarketingPageLayout } from "@/components/marketing/marketing-page-layout"
import { CodeSamples, type CodeSample } from "@/components/open-platform/code-samples"
import { HttpMethodLabel, ToolDirectory } from "@/components/open-platform/tool-directory"
import { actionNames, connectionLimit, isOpenAction, mcpSharedActions, openActions, platformPaths, stdioClientConfig, type OpenAction } from "@/lib/open-platform/catalog"
import { generationTools, generationToolNames, isGenerationTool, type GenerationTool } from "@/lib/open-platform/generation-catalog"
import { directoryHref, readDirectoryFilters, type DirectoryEntry } from "@/lib/open-platform/docs-directory"
import { businessTools, businessNames, isBusinessTool, type BusinessTool } from "@/lib/open-platform/mcp-business"
import { businessGuide, documentedFields, errorDescriptions, exampleInputs, exampleResponse, openApiVersion } from "@/lib/open-platform/documentation"
import { isTemuWriteAction } from "@/lib/open-platform/temu-write-catalog"

export const metadata = { title: "开发文档 — StarChart 瀚星星图", description: "企业开放平台的 MCP 工具、HTTP 接口、权限与调用回执" }

const featured: OpenAction[] = [
  "inventory_get_stock", "temu_list_products", "inventory_inbound",
  "temu_get_overview", "access_get_scope", "operations_get_receipt",
]
const entries: DirectoryEntry[] = [...featured, ...actionNames.filter(name => !featured.includes(name))].map(name => {
  const { title, group, method, path, description } = mcpSharedActions[name]
  return { name, title, group, method, path: platformPaths.rest + path, description }
})
for (const name of businessNames) {
  const { title, description, group } = businessTools[name]
  entries.push({ name, title, description, group, method: "MCP", path: platformPaths.mcp })
}
for (const name of generationToolNames) {
  const { title, description } = generationTools[name]
  entries.push({ name, title, description, group: "成员生成", method: "MCP", path: platformPaths.mcp })
}
const resourceLinks = [
  { href: platformPaths.agent, label: "Agent 指南", description: "为 Agent 配置 MCP 连接和企业授权。", Icon: FileText },
  { href: platformPaths.schema, label: "OpenAPI JSON", description: "查看 HTTP 接口的参数和回执结构。", Icon: Braces },
  { href: platformPaths.connector, label: "stdio 连接器", description: "下载适用于本地 MCP 客户端的连接脚本。", Icon: Terminal },
]
const navItem = "inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium text-neutral-400 hover:bg-neutral-900 hover:text-white aria-[current=page]:bg-neutral-800 aria-[current=page]:text-white"

function actionSamples(name: OpenAction): CodeSample[] {
  const action = openActions[name]
  const input = exampleInputs[name]
  const query = new URLSearchParams(Object.entries(input).map(([key, value]) => [key, String(value)])).toString()
  const url = platformPaths.rest + action.path
  const http = action.method === "GET"
    ? `GET ${url}${query ? "?" + query : ""}\nAuthorization: Bearer <ENTERPRISE_KEY>`
    : `POST ${url}\nAuthorization: Bearer <ENTERPRISE_KEY>\nContent-Type: application/json\n\n${JSON.stringify(input, null, 2)}`
  return [
    { label: "MCP", filename: "tools/call · params", code: JSON.stringify({ name, arguments: input }, null, 2) },
    { label: "HTTP", filename: "HTTP 请求", code: http },
    { label: "回执", filename: (isTemuWriteAction(name) ? "202" : "200") + " · application/json", code: JSON.stringify(exampleResponse(name), null, 2) },
  ]
}

function fieldType(schema: z.core.JSONSchema.JSONSchema) {
  if (Array.isArray(schema.type)) return schema.type.join(" / ")
  if (schema.type) return schema.type
  if (schema.anyOf) return schema.anyOf.map(item => (
    typeof item === "object" && "const" in item ? String(item.const) : typeof item === "object" ? item.type : undefined
  )).filter(Boolean).join(" / ")
  return "见 OpenAPI"
}

function ActionArticle({ name, backHref }: { name: OpenAction | GenerationTool | BusinessTool; backHref: string }) {
  const media = isGenerationTool(name)
  const business = isBusinessTool(name)
  const guide = business ? businessGuide(name) : null
  const action = business ? { ...businessTools[name], method: "MCP" as const, path: platformPaths.mcp } : media ? { ...generationTools[name], group: "成员生成", method: "MCP" as const, path: platformPaths.mcp,
    permission: name === "generation_submit_image" ? "generation.image" : name === "generation_submit_video" ? "generation.video" : "图片或视频生成权限" } : mcpSharedActions[name]
  const input = z.toJSONSchema(action.input, { io: "input" })
  const fields = Object.entries(input.properties ?? {})
  const resultFields = documentedFields(z.toJSONSchema(action.output))

  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Link href={backHref} className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground underline-offset-4 hover:underline">
        <ArrowLeft className="size-4" aria-hidden="true" />返回工具目录
      </Link>
      <span className="text-sm text-muted-foreground">{action.group}</span>
    </div>
    <div className="space-y-2">
      <h2 className="text-3xl font-semibold tracking-tight">{action.title}</h2>
      <p className="text-sm leading-7 text-muted-foreground">{action.description}</p>
      {guide && <p className="text-sm leading-7 text-muted-foreground">仅 MCP · {guide.confirmation}。{guide.retry}</p>}
      {isTemuWriteAction(name) && <p className="text-sm leading-7 text-muted-foreground">
        登记后使用原操作号<Link href={platformPaths.docs + "?tool=operations_get_receipt"} className="mx-1 font-medium text-foreground underline underline-offset-4">查询操作回执</Link>。待核实状态请先核对官方结果。
      </p>}
    </div>
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg bg-muted/50 px-3 py-2.5">
      <HttpMethodLabel method={action.method} />
      <code className="text-sm [overflow-wrap:anywhere]">{action.method === "MCP" ? "" : platformPaths.rest}{action.path}</code>
    </div>
    <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,1fr)] lg:gap-9">
      <article className="min-w-0 space-y-4">
        <dl className="divide-y border-y text-sm">
          {[["MCP 工具", name], ["所需权限", name === "temu_reconcile_shipment_inventory" ? "inventory.outbound + " + action.permission : guide?.permission ?? action.permission ?? "有效企业密钥"]].map(([label, value]) =>
            <div key={label} className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2 py-3">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="font-mono text-xs leading-5 [overflow-wrap:anywhere]">{value}</dd>
            </div>)}
        </dl>
        <section aria-labelledby="parameters-heading">
          <h3 id="parameters-heading" className="mb-2 font-semibold">请求参数</h3>
          {fields.length > 0 ? <dl className="divide-y">{fields.map(([key, schema]) =>
            <div className="py-2 text-sm" key={key}>
              <dt className="flex flex-wrap items-baseline gap-2">
                <code className="font-medium [overflow-wrap:anywhere]">{key}</code>
                <span className="text-xs text-muted-foreground">
                  {typeof schema === "object" ? fieldType(schema) : "见 OpenAPI"} · {input.required?.includes(key) ? "必填" : "可选"}
                </span>
              </dt>
              {typeof schema === "object" && schema.description && <dd className="mt-1 text-muted-foreground">{schema.description}</dd>}
            </div>)}</dl> : <p className="text-sm text-muted-foreground">无需传入参数。</p>}
        </section>
        <details className="border-t pt-3 text-sm">
          <DisclosureSummary className="font-semibold">返回字段</DisclosureSummary>
          <p className="my-3 leading-6 text-muted-foreground"><code>requestId</code> 用于核对调用记录。业务结果位于 <code>data</code>。</p>
          <dl className="divide-y">{resultFields.map(([key, field]) =>
            <div key={key} className="grid gap-1 py-2">
              <dt className="font-mono [overflow-wrap:anywhere]">{key}</dt>
              <dd className="text-xs leading-5 text-muted-foreground">{field.description ?? fieldType(field)}</dd>
            </div>)}</dl>
        </details>
      </article>
      <CodeSamples key={name} samples={guide ? [
        { label: "MCP", filename: "tools/call · params", code: JSON.stringify(guide.params, null, 2) },
        { label: "结果", filename: "structuredContent", code: JSON.stringify(guide.response, null, 2) },
        { label: "参数结构", filename: name, code: JSON.stringify(input, null, 2) },
      ] : isOpenAction(name) ? actionSamples(name) : [{ label: "参数", filename: name, code: JSON.stringify(input, null, 2) }]} />
    </div>
  </section>
}

export default async function OpenDocs({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = await searchParams
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") params.set(key, value)
  }
  const filters = readDirectoryFilters(params)
  const tool = params.get("tool")
  const selected = tool && (isOpenAction(tool) || isGenerationTool(tool) || isBusinessTool(tool)) ? tool : null
  const showGuide = tool === "start"
  const showErrors = tool === "errors"
  const directory = directoryHref(platformPaths.docs, filters)
  const guide = directoryHref(platformPaths.docs, filters, "start")
  const errors = directoryHref(platformPaths.docs, filters, "errors")
  const resources = [...resourceLinks, { href: errors, label: "错误与审计", description: "查看错误码、限流和调用记录的核对方法。", Icon: ListChecks }]

  return <main>
    <MarketingPageLayout
      className="dark min-h-screen"
      heroTone="neutral"
      icon={<BookOpen className="size-4" aria-hidden="true" />}
      label="开发文档"
      title={<>MCP 工具<br />与开放接口</>}
    >
      <nav aria-label="文档资源" className="grid gap-3 border-b border-neutral-800 py-6 min-[360px]:grid-cols-2 lg:grid-cols-4">
        {resources.map(({ href, label, description, Icon }) => {
          const ResourceLink = href === errors ? Link : "a"
          const download = href === platformPaths.connector
          const ActionIcon = download ? ArrowDownToLine : ArrowUpRight
          return (
            <ResourceLink key={href} href={href} download={download || undefined} aria-current={showErrors && href === errors ? "page" : undefined}
              className="group min-w-0 space-y-2 rounded-lg border border-neutral-800 bg-neutral-900/60 p-4 transition-colors hover:border-neutral-500 hover:bg-neutral-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white aria-[current=page]:border-neutral-500">
              <div className="flex items-center justify-between gap-3 text-neutral-400">
                <Icon className="size-5" aria-hidden="true" />
                <ActionIcon className="size-4 group-hover:text-white" aria-hidden="true" />
              </div>
              <p className="font-semibold text-white">{label}</p>
              <p className="text-sm leading-6 text-neutral-400">{description}</p>
            </ResourceLink>
          )
        })}
      </nav>
      <div id="reference" className="min-w-0 space-y-5 py-6 sm:pb-12">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-neutral-800 pb-3">
          <nav aria-label="开发文档" className="flex flex-wrap gap-1">
            <Link href={directory} aria-current={!showGuide && !showErrors ? "page" : undefined} className={navItem}>工具目录</Link>
            <Link href={guide} aria-current={showGuide ? "page" : undefined} className={navItem}>接入指南</Link>
          </nav>
          <nav aria-label="站点导航" className="flex flex-wrap gap-1">
            <Link href="/" className={navItem}>瀚星星图</Link>
            <Link href={platformPaths.admin} className={navItem}>企业后台 <ArrowUpRight className="size-3.5" aria-hidden="true" /></Link>
          </nav>
        </div>
        {selected ? <ActionArticle name={selected} backHref={directory} /> : showGuide
          ? <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,1fr)] lg:gap-9">
            <article className="min-w-0 space-y-4">
              <h2 className="text-2xl font-semibold tracking-tight">快速接入</h2>
              <ol className="list-decimal space-y-3 pl-5 text-sm leading-7">
                <li>请企业管理员在「开放平台 → MCP 工具」创建连接，选择主仓或 TEMU 自研应用的动作权限。具备该连接全部业务权限的管理员可在「接入配置」查看、更新和重新启用密钥。</li>
                <li>支持远程 MCP 的客户端配置本站的 <code>{platformPaths.mcp}</code> 地址和 Bearer 密钥。使用 stdio 时，下载连接器，交给 Node.js 22.18 或更高版本运行。</li>
                <li>生成连接固定绑定企业成员。按「发现模型 → 上传或导入参考图 → 报价 → 提交 → 查任务」调用，图片进入该成员的资产管理，成片进入我的作品。</li>
                <li>用 <code>tools/list</code> 发现可用工具，再用 <code>access_get_scope</code> 核对授权。管理员可凭 <code>requestId</code> 查到调用记录。</li>
                <li>写入前生成唯一的 <code>operationId</code>。同一笔操作重试时沿用原编号和原参数，也可用该编号查询回执。</li>
                <li>运营可分别查「今日预约取货」和「今日发货统计」。仓管可凭「查询库存」查看企业库存、历史流水和分析，凭「查询生产单」查看批次明细并按单刷新物流。</li>
                <li>发货库存补扣在主仓本地记账。连接须同时获授主仓「登记出库」及目标店铺「发货库存补扣」。回执列出各单的库存流水或跳过原因。</li>
                <li>提交到 TEMU 的写入登记后返回待处理。回执提供业务状态和官方编号。备货单加入发货台并创建发货单后，先在站内打印箱唛，再确认装箱发货。</li>
              </ol>
              <Link className="inline-flex text-sm font-medium text-foreground underline-offset-4 hover:underline"
                href={directoryHref(platformPaths.docs, filters, "access_get_scope")}>查看连接授权接口 <ArrowRight className="ml-1 size-4" aria-hidden="true" /></Link>
            </article>
            <CodeSamples title="连接示例" samples={[
              { label: "远程 MCP", filename: "连接地址与请求头", code: "https://example.com" + platformPaths.mcp + "\nAuthorization: Bearer <ENTERPRISE_KEY>" },
              { label: "本地 stdio", filename: "mcpServers · 替换示例域名和路径", code: stdioClientConfig("https://example.com" + platformPaths.mcp) },
            ]} />
          </div> : showErrors
            ? <article className="max-w-3xl space-y-4">
              <h2 className="text-2xl font-semibold tracking-tight">错误与审计</h2>
              <p className="text-sm leading-7">每把密钥每分钟可请求 {connectionLimit} 次。遇到 429 时，请按 Retry-After 重试。管理员可用请求编号在「调用记录」中查看结果。</p>
              <p className="text-sm leading-7">盘点遇到 <code>balance_changed</code> 时，请重新核对账面余额。确认需要新的调整后，再使用新的操作编号提交。</p>
              <dl className="divide-y border-y">{Object.entries(errorDescriptions).map(([code, description]) =>
                <div key={code} className="flex gap-4 py-2 text-sm"><dt className="font-mono">{code}</dt><dd>{description}</dd></div>)}</dl>
            </article>
            : <ToolDirectory entries={entries} version={openApiVersion} docsPath={platformPaths.docs} />}
      </div>
    </MarketingPageLayout>
  </main>
}
