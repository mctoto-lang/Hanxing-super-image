"use client"

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react"

export type PlatformTab = "permissions" | "connections" | "calls"
type NavigateGuard = (href: string, event: { preventDefault: () => void }) => void
const NavigationGuard = createContext<RefObject<NavigateGuard | null> | null>(null)

export function useWorkspaceGuard() {
  const guard = useContext(NavigationGuard)
  return (href: string, event: { preventDefault: () => void }) => guard?.current?.(href, event)
}

export function PlatformWorkspace({ children }: { children: ReactNode }) {
  const guard = useRef<NavigateGuard | null>(null)
  return <NavigationGuard.Provider value={guard}>{children}</NavigationGuard.Provider>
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

  return { destination, setDestination }
}
