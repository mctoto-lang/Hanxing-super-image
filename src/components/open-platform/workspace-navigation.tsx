"use client"

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { PageTabs } from "@/components/shared/page-tabs"
import { platformPaths } from "@/lib/open-platform/catalog"

const tabs = [
  { value: "matrix", label: "授权管理", href: platformPaths.admin },
  { value: "connections", label: "连接与密钥", href: platformPaths.admin + "?tab=connections" },
  { value: "calls", label: "调用记录", href: platformPaths.admin + "?tab=calls" },
]

export type PlatformTab = "matrix" | "connections" | "calls"
type NavigateGuard = (href: string, event: { preventDefault: () => void }) => void
const NavigationGuard = createContext<RefObject<NavigateGuard | null> | null>(null)

export function PlatformWorkspace({ tab, children }: { tab: PlatformTab; children: ReactNode }) {
  const guard = useRef<NavigateGuard | null>(null)
  return <NavigationGuard.Provider value={guard}>
    <div className="min-w-0 space-y-5">
      <nav aria-label="开放平台">
        <PageTabs tabs={tabs} value={tab} onNavigate={(href, event) => guard.current?.(href, event)} />
      </nav>
      {children}
    </div>
  </NavigationGuard.Provider>
}

export function useGrantNavigation(dirty: boolean, saving: boolean) {
  const guardRef = useContext(NavigationGuard)
  const [destination, setDestination] = useState<string | null>(null)
  const onNavigate = useCallback<NavigateGuard>((href, event) => {
    if (!dirty || new URL(href, window.location.href).href === window.location.href) return
    event.preventDefault()
    if (!saving) setDestination(href)
  }, [dirty, saving])

  useEffect(() => {
    if (!guardRef || !dirty) return
    guardRef.current = onNavigate
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => {
      guardRef.current = null
      window.removeEventListener("beforeunload", warn)
    }
  }, [dirty, guardRef, onNavigate])

  return { onNavigate, destination, setDestination }
}
