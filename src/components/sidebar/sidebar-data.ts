import type { UserContext } from "@/lib/auth/session"
import { roleLabel } from "@/lib/auth/permissions"
import type { ModuleName } from "@/db/schema"
import { NAV_DEFAULT_TITLES, resolveNavTitle } from "@/lib/modules"
import type { PlanBadgeInfo } from "@/lib/plans/badge"
import type { NavItem, SidebarUser } from "./types"

/**
 * 根据当前用户上下文构建侧边栏数据（手册 §7.1、§5.1、§5.2）
 *
 * 主导航：AI 对话（独立顶级项）、图片生成（按 enabledModules ∩ allowedPages 过滤）、
 * 模板管理（生图提示词模板，跟随 workspace 模块）、企业管理（owner/admin）、
 * 平台管理（仅超管，位于工作台分组内，与企业管理同构）。
 *
 * icon 只传字符串名（在客户端 lucideIconMap 内查表），
 * 避免函数从服务端组件跨边界传到客户端组件。
 */

/** 模块 → 菜单项配置（temu_* 子权限不进侧边栏——TEMU 保持单入口，tab 按权限过滤；
 *  条目仍需穷举以满足 Record<ModuleName>，url 指向对应 tab 供跳转复用；
 *  可自定义名称的 12 键标题与超管自定义弹窗共用 NAV_DEFAULT_TITLES 单一来源） */
const MODULE_NAV: Record<ModuleName, { title: string; url: string; icon: string }> = {
  create: { title: NAV_DEFAULT_TITLES.create, url: "/create", icon: "create" },
  chat: { title: NAV_DEFAULT_TITLES.chat, url: "/chat", icon: "chat" },
  assets: { title: NAV_DEFAULT_TITLES.assets, url: "/assets", icon: "assets" },
  workspace: { title: NAV_DEFAULT_TITLES.workspace, url: "/workspace", icon: "workspace" },
  product: { title: NAV_DEFAULT_TITLES.product, url: "/product", icon: "product" },
  weartry: { title: NAV_DEFAULT_TITLES.weartry, url: "/weartry", icon: "shirt" },
  mockup: { title: NAV_DEFAULT_TITLES.mockup, url: "/mockup", icon: "mockup" },
  inventory: { title: NAV_DEFAULT_TITLES.inventory, url: "/inventory", icon: "inventory" },
  open_platform: { title: "开放平台", url: "/open-platform/mcp", icon: "plug" },
  video: { title: NAV_DEFAULT_TITLES.video, url: "/video", icon: "video" },
  selection: { title: NAV_DEFAULT_TITLES.selection, url: "/selection", icon: "selection" },
  temu: { title: NAV_DEFAULT_TITLES.temu, url: "/temu", icon: "temu" },
  temu_overview: { title: "TEMU-销售概览", url: "/temu?tab=overview", icon: "temu" },
  temu_products: { title: "TEMU-商品信息", url: "/temu?tab=products", icon: "temu" },
  temu_publish: { title: "TEMU-商品发布", url: "/temu?tab=publish", icon: "temu" },
  temu_ads: { title: "TEMU-广告推广", url: "/temu?tab=ads", icon: "temu" },
  temu_price: { title: "TEMU-核价调价", url: "/temu?tab=price", icon: "temu" },
  temu_purchase: { title: "TEMU-备货", url: "/temu?tab=purchase", icon: "temu" },
  temu_qc: { title: "TEMU-质检", url: "/temu?tab=qc", icon: "temu" },
  temu_ship: { title: "TEMU-发货", url: "/temu?tab=ship", icon: "temu" },
  temu_return: { title: "TEMU-退货", url: "/temu?tab=return", icon: "temu" },
  settings: { title: "个人设置", url: "/settings", icon: "settings" },
}

/**
 * 「图片生成」分组下子项的固定展示顺序（业务模块，不含 settings）。
 * 与 MODULE_NAMES 的顺序无关，专门控制侧边栏内子菜单呈现；
 * as const 收窄字面量类型（元素同时是可自定义导航名的 NavTitleKey）。
 */
const IMAGE_GEN_ORDER = [
  "create",
  "workspace",
  "product",
  "weartry",
  "mockup",
  "assets",
] as const

/**
 * 视频生成/选品工具首个子页 URL（父页 redirect 目标与侧边栏首子项共用，避免双处硬编码）。
 */
export const VIDEO_LANDING_URL = "/video/create"
export const SELECTION_LANDING_URL = "/selection/discover"

/**
 * 「企业管理」分组下子项（页面均在 /admin/* 下，与聚合页卡片一致）。
 */
const ADMIN_NAV: { title: string; url: string }[] = [
  { title: "数据看板", url: "/admin/stats" },
  { title: "成员管理", url: "/admin/users" },
  { title: "生图模型", url: "/admin/models" },
  { title: "对话模型", url: "/admin/chat-models" },
  { title: "视频模型", url: "/admin/video-models" },
  { title: "权限组", url: "/admin/groups" },
  { title: "积分流水", url: "/admin/credits" },
  { title: "操作日志", url: "/admin/logs" },
]

/**
 * 「平台管理」分组下子项（仅超管可见，页面均在 /platform/* 下，
 * 与 /platform 聚合页快捷入口卡片一致）。
 */
const PLATFORM_NAV: { title: string; url: string }[] = [
  { title: "数据看板", url: "/platform" },
  { title: "企业管理", url: "/platform/enterprises" },
  { title: "订阅套餐", url: "/platform/plans" },
  { title: "平台用户", url: "/platform/users" },
  { title: "平台日志", url: "/platform/logs" },
  { title: "生图模型", url: "/platform/models" },
  { title: "对话模型", url: "/platform/chat-models" },
  { title: "视频模型", url: "/platform/video-models" },
  { title: "商品图片配置", url: "/platform/product-config" },
  { title: "穿戴图片管理", url: "/platform/weartry-config" },
  { title: "样机提示词", url: "/platform/mockup-config" },
  { title: "广告横幅", url: "/platform/banners" },
  { title: "系统设置", url: "/platform/system" },
]

/**
 * 构建主导航：AI 对话 / 图片生成 / 模板管理 / 企业管理 / 平台管理。
 *
 * - AI 对话：独立顶级导航项（无子项，直链渲染），位于图片生成上方。
 * - 图片生成：按可访问业务模块过滤子项；settings 不进入主导航（仅保留
 *   在底部用户卡下拉），超管无业务模块时整组隐藏。
 * - 模板管理：子项各随业务模块权限（生图提示词模板→workspace；TEMU刊登模板→temu）。
 * - 企业管理：owner/admin 专属。
 * - 平台管理：超管专属（原顶部徽章/用户卡下拉入口迁入主导航分组）。
 */
export function buildNavMain(ctx: UserContext): NavItem[] {
  const groups: NavItem[] = []
  const accessible = new Set(ctx.accessibleModules)
  // 导航名称自定义映射（超管配置；显式映射 > 测试开关 TEMU 预设「数据中心」> 默认名）
  const ov = ctx.enterprise?.navTitleOverrides
  const isTest = ctx.enterprise?.isTest ?? false
  const t = (key: Parameters<typeof resolveNavTitle>[2]) =>
    resolveNavTitle(ov, isTest, key)

  // AI 对话：独立顶级导航项（无子项，直链渲染）
  if (accessible.has("chat")) {
    groups.push({
      title: t("chat"),
      url: MODULE_NAV.chat.url,
      icon: MODULE_NAV.chat.icon,
    })
  }

  // 店铺管理：AI 对话下方的数据面板分组（TEMU 为第一个子项，后续平台按需追加）
  if (accessible.has("temu")) {
    groups.push({
      title: t("storeGroup"),
      url: MODULE_NAV.temu.url,
      icon: "store",
      items: [{ title: t("temu"), url: MODULE_NAV.temu.url }],
    })
  }

  // 库存管理：折叠分组（生产规划/库存数据两页；全渠道一套库存，非店铺域）。
  // 父组 url 用 /inventory（重定向到生产规划），前缀命中任一子页时父组保持高亮
  if (accessible.has("inventory")) {
    groups.push({
      title: t("inventory"),
      url: MODULE_NAV.inventory.url,
      icon: MODULE_NAV.inventory.icon,
      items: [
        { title: "生产规划", url: "/inventory/production" },
        { title: "库存数据", url: "/inventory/stock" },
      ],
    })
  }

  const subItems = IMAGE_GEN_ORDER.filter((m) => accessible.has(m)).map((m) => ({
    title: t(m),
    url: MODULE_NAV[m].url,
  }))
  if (subItems.length > 0) {
    // 父组点击兜底跳转到第一个可访问子项（IMAGE_GEN_ORDER 优先级）
    const parentUrl = MODULE_NAV[
      IMAGE_GEN_ORDER.find((m) => accessible.has(m)) ?? "create"
    ].url
    groups.push({
      title: "图片生成",
      url: parentUrl,
      icon: "image",
      items: subItems,
    })
  }

  // 视频工作台共享企业视频模块权限。
  if (accessible.has("video")) {
    groups.push({
      title: t("video"),
      url: MODULE_NAV.video.url,
      icon: MODULE_NAV.video.icon,
      items: [
        { title: "视频创作", url: VIDEO_LANDING_URL },
        { title: "视频复刻", url: "/video/replicate" },
        { title: "营销工具", url: "/video/commerce" },
        { title: "我的作品", url: "/video/works" },
      ],
    })
  }

  // 选品工具：折叠分组（占位阶段，子页均为 coming soon；单权限 key 不分级）
  if (accessible.has("selection")) {
    groups.push({
      title: t("selection"),
      url: MODULE_NAV.selection.url,
      icon: MODULE_NAV.selection.icon,
      items: [
        { title: "选品发现", url: SELECTION_LANDING_URL },
        { title: "市场分析", url: "/selection/market" },
        { title: "竞品监控", url: "/selection/competitor" },
        { title: "评论洞察", url: "/selection/reviews" },
        { title: "数据任务", url: "/selection/tasks" },
        { title: "我的选品", url: "/selection/mine" },
      ],
    })
  }

  // 模板管理：子项各随其业务模块权限——生图提示词模板（workspace，批量生图消费）
  // 与 TEMU 刊登模板（temu，模板化发品，名称随 TEMU 自定义名同步）；
  // 父组兜底跳第一个可见子项
  {
    const templateItems: { title: string; url: string }[] = [
      ...(accessible.has("workspace")
        ? [{ title: "生图提示词模板", url: "/templates" }]
        : []),
      ...(accessible.has("temu") && accessible.has("temu_publish")
        ? [{ title: `${t("temu")}刊登模板`, url: "/templates/temu" }]
        : []),
    ]
    if (templateItems.length > 0) {
      groups.push({
        title: "模板管理",
        url: templateItems[0]!.url,
        icon: "library",
        items: templateItems,
      })
    }
  }

  const isAdmin = ctx.user.enterpriseRole === "owner" || ctx.user.enterpriseRole === "admin"
  if (isAdmin && accessible.has("open_platform")) {
    groups.push({
      ...MODULE_NAV.open_platform,
      items: [
        { title: "MCP 工具", url: "/open-platform/mcp" },
        { title: "开放文档", url: "/open/docs" },
      ],
    })
  }

  if (isAdmin) {
    groups.push({
      title: "企业管理",
      url: "/admin",
      icon: "building",
      items: ADMIN_NAV,
    })
  }

  if (ctx.user.isSuperAdmin) {
    groups.push({
      title: "平台管理",
      url: "/platform",
      icon: "shield",
      items: PLATFORM_NAV,
    })
  }

  return groups
}

/** 构建用户卡数据（角色文案统一取 roleLabel，全项目唯一来源） */
export function buildSidebarUser(
  ctx: UserContext,
  plan: PlanBadgeInfo | null = null,
): SidebarUser {
  return {
    name: ctx.user.name || ctx.user.username,
    username: ctx.user.username,
    email: ctx.user.email,
    avatar: ctx.user.image ?? null,
    roleLabel: ctx.user.isSuperAdmin ? "超管" : roleLabel(ctx.user.enterpriseRole),
    groupName: ctx.group?.name ?? null,
    isSuperAdmin: ctx.user.isSuperAdmin,
    enterpriseName: ctx.enterprise?.name ?? null,
    plan,
  }
}
