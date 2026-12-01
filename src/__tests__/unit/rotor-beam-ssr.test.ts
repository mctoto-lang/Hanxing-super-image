import { describe, it, expect } from "vitest"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { RotorBeam } from "@/components/ui/rotor-beam"

/**
 * 转盘式流光边框（ui/rotor-beam.tsx）SSR 契约
 *
 * 边框全靠 globals.css 的属性/类名选择器生效，改错一个名字样式就静默失效，
 * 这里把「CSS 依赖的 DOM 结构」钉成回归测试。激活/淡出/屏外暂停依赖
 * IntersectionObserver 与定时器，只能在浏览器里跑，不在此覆盖。
 */
type BeamProps = Partial<React.ComponentProps<typeof RotorBeam>>

function render(props: BeamProps = {}) {
  // children 走 createElement 的剩余参数（react/no-children-prop），断言补齐必填的 children 类型
  return renderToStaticMarkup(
    React.createElement(
      RotorBeam,
      props as React.ComponentProps<typeof RotorBeam>,
      React.createElement("div", { className: "card" }, "卡片内容"),
    ),
  )
}

function count(html: string, needle: string) {
  return html.split(needle).length - 1
}

describe("RotorBeam SSR 输出", () => {
  it("node 环境模块求值与渲染不依赖 IntersectionObserver", () => {
    expect(typeof IntersectionObserver).toBe("undefined")
    expect(() => render({ active: true })).not.toThrow()
  })

  it("服务端输出不含激活态属性（挂载后由客户端打开，保证 hydration 一致）", () => {
    const html = render({ active: true })
    expect(html).toContain('data-rotor-beam=""')
    expect(html).not.toContain("data-active")
    expect(html).not.toContain("data-leaving")
    expect(html).not.toContain("data-paused")
  })

  it("渲染四个静态层（阴影/描边/内带/光晕），每层恰有一个转盘", () => {
    const html = render()
    for (const layer of ["shadow", "stroke", "inner", "bloom"]) {
      expect(count(html, `class="rotor-beam-layer rotor-beam-${layer}"`)).toBe(1)
    }
    expect(count(html, 'class="rotor-beam-rotor"')).toBe(4)
    expect(count(html, "rotor-beam-layer ")).toBe(4)
  })

  it("子内容原样渲染且排在所有层之后", () => {
    const html = render()
    const cardAt = html.indexOf('class="card"')
    expect(cardAt).toBeGreaterThan(-1)
    expect(html.indexOf("卡片内容")).toBeGreaterThan(cardAt)
    expect(cardAt).toBeGreaterThan(html.lastIndexOf("rotor-beam-bloom"))
  })

  it("根节点只带 rotor-beam 类，不带内联样式（圆角等由样式表统一管）", () => {
    expect(render()).toContain('class="rotor-beam"')
    expect(render()).not.toContain('style="')
  })
})
