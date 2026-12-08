"use client"

import {
  Image as ImageIcon,
  ImagePlus,
  Images,
  LayoutGrid,
  LibraryBig,
  MessageSquareText,
  Package,
  Plug,
  Box,
  Bot,
  Clapperboard,
  Crosshair,
  Settings,
  ShieldCheck,
  Shirt,
  Store,
  Building2,
  Warehouse,
  type LucideIcon,
} from "lucide-react"

/**
 * 图标名 → 组件映射（客户端侧）
 *
 * 服务端只传字符串图标名，客户端在此查表，避免函数跨 RSC 边界。
 */
export const lucideIconMap: Record<string, LucideIcon> = {
  image: ImageIcon,
  create: ImagePlus,
  chat: MessageSquareText,
  assets: Images,
  workspace: LayoutGrid,
  product: Package,
  weartry: Shirt,
  mockup: Box,
  temu: Store,
  store: Store,
  inventory: Warehouse,
  video: Clapperboard,
  selection: Crosshair,
  bot: Bot,
  settings: Settings,
  shield: ShieldCheck,
  building: Building2,
  library: LibraryBig,
  plug: Plug,
}

export function NavIcon({ name }: { name?: string }) {
  if (!name) return null
  const Icon = lucideIconMap[name]
  return Icon ? <Icon /> : null
}
