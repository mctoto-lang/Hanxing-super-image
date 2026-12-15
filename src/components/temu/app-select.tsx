"use client"

import { useRouter } from "next/navigation"
import { ShipSubjectSelect } from "./ship-store-picker"

/**
 * TEMU 应用（主体）切换下拉（URL 驱动：选值跳转 /temu?tab=&app=，清 store 参数
 * 防跨应用残留；「全部主体」= 不筛选，店铺下拉与数据覆盖全部应用的店铺）。
 * 应用数 ≤1 时由页面隐藏本组件。
 */
export function TemuAppSelect({
  tab,
  current,
  apps,
}: {
  tab: string
  current?: string
  apps: { id: string; name: string; storeCount: number }[]
}) {
  const router = useRouter()
  return (
    <ShipSubjectSelect apps={apps} app={current} onChange={id => {
      const params = new URLSearchParams({ tab })
      if (id) params.set("app", id)
      router.push(`/temu?${params.toString()}`)
    }} />
  )
}
