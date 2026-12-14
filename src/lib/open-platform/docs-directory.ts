import type { OpenAction } from "./catalog"

export const directoryModules = [
  { id: "all", label: "全部模块" },
  { id: "stock", label: "主仓库存" },
  { id: "production", label: "生产管理" },
  { id: "generation", label: "图片与视频生成" },
  { id: "temu", label: "TEMU" },
  { id: "access", label: "授权与回执" },
] as const

import type { BusinessTool } from "./mcp-business"
import type { GenerationTool } from "./generation-catalog"

type DirectoryModule = typeof directoryModules[number]["id"]

export type DirectoryEntry = {
  name: OpenAction | GenerationTool | BusinessTool
  title: string
  group: string
  method: "GET" | "POST" | "MCP"
  path: string
  description: string
}

export type DirectoryFilters = { q: string; module: DirectoryModule; page: number }

export function readDirectoryFilters(params: Pick<URLSearchParams, "get">): DirectoryFilters {
  const category = directoryModules.find(option => option.id === params.get("module"))?.id ?? "all"
  const page = Number(params.get("page"))
  return { q: (params.get("q") ?? "").slice(0, 160), module: category, page: Number.isSafeInteger(page) && page > 0 ? page : 1 }
}

export function directoryHref(base: string, filters: DirectoryFilters, tool?: string, anchor = true) {
  const query = new URLSearchParams()
  if (filters.q.trim()) query.set("q", filters.q)
  if (filters.module !== "all") query.set("module", filters.module)
  if (filters.page > 1) query.set("page", String(filters.page))
  if (tool) query.set("tool", tool)
  return base + (query.size ? "?" + query : "") + (anchor ? "#reference" : "")
}

export function searchDirectory(entries: DirectoryEntry[], { q, module: category }: DirectoryFilters) {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return entries.filter(entry => {
    const group = entry.name.startsWith("generation_") ? "generation"
      : entry.group === "生产管理" || entry.name.includes("_production_") ? "production"
      : entry.group.startsWith("TEMU") ? "temu" : entry.group === "主仓库存" ? "stock" : "access"
    if (category !== "all" && category !== group) return false
    const text = [entry.title, entry.name, entry.path, entry.group, entry.method, entry.description].join(" ").toLowerCase()
    return terms.every(term => text.includes(term))
  })
}
