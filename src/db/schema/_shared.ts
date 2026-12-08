import { pgEnum } from "drizzle-orm/pg-core"

/**
 * 共享枚举定义（手册 §4）
 *
 * 多租户、角色、状态、积分流水等枚举集中定义，供各域 schema 复用。
 */

/** 业务模块名（手册 D22：企业级模块开关；temu_* 为 TEMU 页各 tab 子权限，依赖 temu 总开关） */
export const MODULE_NAMES = [
  "create", // 统一创作页
  "chat", // AI 对话
  "assets", // 资产管理
  "workspace", // 批量生图工作台
  "product", // 商品主图
  "weartry", // 穿戴图片（服装组图/模特穿戴/AI万戴/AI换色）
  "mockup", // 样机渲染
  "inventory", // 库存管理（生产规划/库存数据；单权限 key，tab 不分级）
  "open_platform", // 企业对外 API / MCP，默认关闭，由超管逐企业开通
  "video", // 视频生成、视频复刻、营销工具与作品共用的模块权限
  "selection", // 选品工具（占位阶段总开关；子页 coming soon，后续落地再评估子项分级）
  "temu", // TEMU 数据与运营工作台（总开关：入口/刊登模板）
  "temu_overview", // TEMU tab：销售概览
  "temu_products", // TEMU tab：商品信息
  "temu_publish", // TEMU tab：商品发布
  "temu_ads", // TEMU tab：广告推广
  "temu_price", // TEMU tab：核价调价
  "temu_purchase", // TEMU tab：备货
  "temu_qc", // TEMU tab：质检
  "temu_ship", // TEMU tab：发货（发货台→创建发货单→装箱发货→打印→跟踪/统计）
  "temu_return", // TEMU tab：退货（退供包裹三件套，实时查询）
  "settings", // 用户个人设置（默认开通）
] as const
export type ModuleName = (typeof MODULE_NAMES)[number]

/** TEMU 页 tab → 子权限模块 key（店铺 tab 不设权限项，仅企业管理员可见） */
export const TEMU_TAB_MODULES = {
  overview: "temu_overview",
  products: "temu_products",
  publish: "temu_publish",
  ads: "temu_ads",
  price: "temu_price",
  purchase: "temu_purchase",
  qc: "temu_qc",
  ship: "temu_ship",
  return: "temu_return",
} as const
export type TemuTabModule = (typeof TEMU_TAB_MODULES)[keyof typeof TEMU_TAB_MODULES]

/** 企业状态 */
export const enterpriseStatusEnum = pgEnum("enterprise_status", [
  "active", // 正常
  "suspended", // 停用（成员可登录但操作全部 403，§R9）
])

/** 企业内角色（手册 D19：owner/admin/member） */
export const enterpriseRoleEnum = pgEnum("enterprise_role", [
  "owner", // 企业管理员（企业最高管理员，创建企业时自动赋予首位）
  "admin", // 企业管理员（管本企业成员、权限组、模型）
  "member", // 企业成员（使用积分生图，只看自己任务）
])
export type EnterpriseRole = (typeof enterpriseRoleEnum.enumValues)[number]

/** 用户状态 */
export const userStatusEnum = pgEnum("user_status", ["active", "disabled"])

/** 积分流水类型 */
export const creditTxTypeEnum = pgEnum("credit_tx_type", [
  "recharge", // 充值（正，超管充值企业池）
  "consumption", // 消费（负，企业池直接扣减，保留兼容）
  "refund", // 退款（正，任务失败退还企业池）
  "adjustment", // 人工调整（可正可负）
  "allocation", // 分配（负，企业管理员从企业池下发到成员个人配额）
  "allocation_deduct", // 个人配额消费（负，成员生图扣个人配额）
  "allocation_refund", // 个人配额退还（正，任务失败退还到成员个人配额）
  "plan_grant", // 套餐周期发放（正，订阅套餐每周期自动发放到企业池）
  "selection_deduct", // 选品抓取预扣（负，成员发起选品任务扣个人配额；0104）
  "selection_refund", // 选品按实际条数结算退还（正，预估-实际差额/失败全退；0104）
  "video_deduct",
  "video_refund",
])
export type CreditTxType = (typeof creditTxTypeEnum.enumValues)[number]

/**
 * AI 模型 API 格式（六格式，2026-11 规范化）：
 * - openai = Images 协议（OpenAI 标准：无参考图走 /v1/images/generations，
 *   带参考图走 /v1/images/edits multipart）
 * - chat = Chat 协议（OpenAI 兼容对话接口生图：参考图走多模态消息，从回复解析图片）
 * - gemini = Gemini 协议（官方原生 :generateContent + responseModalities IMAGE，
 *   imageConfig.aspectRatio 比例生图；旧「Gemini 系中转」行已迁移为 openai，见 0102）
 * - midjourney = Midjourney（MJ Proxy 协议，aipaiai：提交 + 轮询，一任务 4 张）
 * - jimeng = 即梦（jimeng-free-api 反代）
 * - grsai = Grsai（统一端点 /v1/api/generate：比例 + 清晰度档位）
 */
export const apiFormatEnum = pgEnum("api_format", [
  "openai",
  "jimeng",
  "gemini",
  "grsai",
  "chat",
  "midjourney",
])

/** 任务状态 */
export const taskStatusEnum = pgEnum("task_status", [
  "queued", // 排队中
  "processing", // 处理中
  "completed", // 完成
  "failed", // 失败
])

/** 任务类型（统一来源，手册 D13） */
export const taskTypeEnum = pgEnum("task_type", [
  "normal", // 普通创作
  "workspace_single", // 工作台单图
  "workspace_batch", // 工作台批量
  "product", // 商品主图
  "weartry", // 穿戴图片（服装组图/模特穿戴/AI万戴/AI换色）
  "mockup", // 样机渲染（外部 psd-render-api，无 AI 模型）
])

/** 任务来源（合并 creative/project → create，手册 D13；agent = 工作台 Agent 四阶段流水线） */
export const taskSourceEnum = pgEnum("task_source", [
  "create",
  "workspace",
  "product",
  "weartry",
  "mockup",
  "agent",
])

/** 选品任务类型：discover=选品发现（平台原生热门/榜单）market=市场分析（关键词搜索）monitor=竞品监控（P2 定时重跑）review=评论洞察（P3） */
export const selectionTaskTypeEnum = pgEnum("selection_task_type", [
  "discover",
  "market",
  "monitor",
  "review",
])

/**
 * 选品任务状态：对齐生图任务状态机（queued/processing/completed/failed）+
 * cancelled（用户可中途取消：worker 聚合 Apify 已产出的部分数据后按实际条数结算）。
 */
export const selectionTaskStatusEnum = pgEnum("selection_task_status", [
  "queued", // 已扣积分待 worker 认领
  "processing", // 已调用 Apify run，轮询中
  "completed", // 结算完成（结果已入库）
  "failed", // 失败（积分已全退或按实际条数结算）
  "cancelled", // 用户取消（部分数据入库 + 按实际条数结算）
])
