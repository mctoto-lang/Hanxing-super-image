"use client"

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { cn } from "@/lib/utils"

interface RotorBeamProps {
  /** 流光开启；关闭时先播淡出，再次开启从头转起 */
  active?: boolean
  children: React.ReactNode
}

/** 须与 globals.css 的 rotor-beam-out 动画时长一致 */
const FADE_OUT_MS = 500
/** 屏外暂停余量，沿用原 border-beam 补丁的口径 */
const PAUSE_MARGIN = "64px"

const LAYERS = ["shadow", "stroke", "inner", "bloom"] as const

// 转盘式流光边框：动画跑在合成器线程，结构与样式契约见 globals.css 的 rotor-beam 段
export function RotorBeam({ active = false, children }: RotorBeamProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [mounted, setMounted] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [inView, setInView] = useState(true)
  const wasActiveRef = useRef(active)

  // 服务端输出不带激活态（hydration 一致），挂载后再打开以触发淡入
  useEffect(() => {
    setMounted(true)
  }, [])

  // 关闭须在同一帧挂上 data-leaving 让淡出先播完，所以用 layout effect
  useLayoutEffect(() => {
    const was = wasActiveRef.current
    wasActiveRef.current = active
    if (active) {
      setLeaving(false)
      return
    }
    if (!was) return
    setLeaving(true)
    const timer = setTimeout(() => setLeaving(false), FADE_OUT_MS)
    return () => clearTimeout(timer)
  }, [active])

  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof IntersectionObserver === "undefined") return
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setInView(entry.isIntersecting)
      },
      { rootMargin: PAUSE_MARGIN },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const on = mounted && active

  return (
    <div
      ref={rootRef}
      data-rotor-beam=""
      data-active={on ? "" : undefined}
      data-leaving={leaving ? "" : undefined}
      data-paused={on && !inView ? "" : undefined}
      className="rotor-beam"
    >
      {LAYERS.map((layer) => (
        <div
          key={layer}
          aria-hidden="true"
          className={cn("rotor-beam-layer", `rotor-beam-${layer}`)}
        >
          <div className="rotor-beam-rotor" />
        </div>
      ))}
      {children}
    </div>
  )
}
