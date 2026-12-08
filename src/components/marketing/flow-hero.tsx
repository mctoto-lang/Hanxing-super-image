"use client"

import { useSyncExternalStore, type ReactNode } from "react"
import { Dithering, MeshGradient } from "@paper-design/shaders-react"
import styles from "./flow-hero.module.css"

const tones = {
  blue: { colors: ["#5b00ff", "#00ffa3", "#ff9a00", "#ea00ff"], colorBack: undefined, colorFront: undefined },
  violet: { colors: ["#28104d", "#7134a5", "#a64ce0", "#4c1c83"], colorBack: "#17092bea", colorFront: "#c283ff" },
  neutral: { colors: ["#101010", "#484848", "#343434", "#191919"], colorBack: "#090909e0", colorFront: "#9a9a9a" },
}
const fill = { position: "absolute", inset: 0, width: "100%", height: "100%" } as const
const motionQuery = "(prefers-reduced-motion: reduce)"
let webglAvailable: boolean | undefined

function subscribeMotion(change: () => void) {
  const media = window.matchMedia(motionQuery)
  media.addEventListener("change", change)
  return () => media.removeEventListener("change", change)
}

function canRunShader() {
  if (window.matchMedia(motionQuery).matches) return false
  if (webglAvailable === undefined) {
    const gl = document.createElement("canvas").getContext("webgl2")
    webglAvailable = !!gl
    gl?.getExtension("WEBGL_lose_context")?.loseContext()
  }
  return webglAvailable
}

export function FlowHero({ tone = "blue", children }: { tone?: keyof typeof tones; children: ReactNode }) {
  const animate = useSyncExternalStore(subscribeMotion, canRunShader, () => false)
  const { colors, colorBack, colorFront } = tones[tone]
  return (
    <div className={styles.hero} data-tone={tone}>
      <div aria-hidden="true" className={styles.background} data-animated={animate}>
        {animate && <>
          <MeshGradient colors={colors} swirl={0.55} distortion={0.85} speed={0.1} style={fill} />
          <Dithering shape="simplex" colorBack={colorBack} colorFront={colorFront} speed={1} style={fill} />
        </>}
      </div>
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-gradient-to-b from-transparent via-black/20 to-black/30" />
      {children}
    </div>
  )
}
