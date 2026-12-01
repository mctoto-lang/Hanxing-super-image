import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"

const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8")
const section = css.slice(css.lastIndexOf("/* ===== 工作台卡片转盘式流光"))
const tsx = readFileSync(new URL("../../components/ui/rotor-beam.tsx", import.meta.url), "utf8")

/**
 * 转盘式流光：组件（ui/rotor-beam.tsx）与样式（globals.css 的 rotor-beam 段）分居两处，
 * 这里的 Node 环境又没有 DOM，只能把两者之间的约定钉成文本契约。
 */
function rule(selector: string) {
  const at = section.indexOf(`\n${selector} {`)
  expect(at, `globals.css 缺少规则 ${selector}`).toBeGreaterThan(-1)
  return section.slice(at, section.indexOf("}", at))
}

describe("RotorBeam 样式契约", () => {
  it("淡出时长与组件的 FADE_OUT_MS 一致", () => {
    const ms = Number(/FADE_OUT_MS = (\d+)/.exec(tsx)?.[1])
    const sec = Number(/rotor-beam-out ([\d.]+)s/.exec(section)?.[1])
    expect(ms).toBeGreaterThan(0)
    expect(sec * 1000).toBe(ms)
  })

  it("激活 / 淡出 / 屏外暂停三个状态都有对应规则", () => {
    expect(rule(".rotor-beam[data-active] .rotor-beam-layer")).toContain("display: block")
    expect(rule(".rotor-beam[data-leaving] .rotor-beam-layer")).toContain("rotor-beam-out")
    expect(rule(".rotor-beam[data-paused] .rotor-beam-rotor")).toContain("paused")
  })

  it.each(["shadow", "stroke", "inner", "bloom"])(
    "%s 层有自己的遮罩规则与转盘渐变",
    (layer) => {
      expect(rule(`.rotor-beam-${layer}`)).toContain("mask")
      expect(rule(`.rotor-beam-${layer} .rotor-beam-rotor`)).toContain("conic-gradient")
    },
  )

  it("描边与光晕两层跟随外层圆角（否则四个圆角处会缺一段）", () => {
    expect(rule(".rotor-beam-stroke")).toContain("border-radius: inherit")
    expect(rule(".rotor-beam-bloom")).toContain("border-radius: inherit")
  })
})
