import { describe, it, expect, vi } from "vitest"
import { createCosAdapter, isOwnCosObjectUrl } from "@/lib/storage/cos"
import {
  toInternalCosFetchUrl,
  type StorageConfig,
} from "@/lib/storage/config"

/**
 * 中转服务器预转存跳过单测：
 * - isOwnCosObjectUrl：本桶域名 + key 含本企业段才命中（host 精确匹配、
 *   企业段防跨租户/伪造、https 限定）；
 * - saveFromUrl：命中时原样返回 URL（零网络请求）；外域仍被白名单拒绝；
 * - 本地适配器：同源 /uploads/<entId>/ 对称跳过。
 */

vi.mock("@/lib/env", () => ({
  env: { NEXT_PUBLIC_APP_URL: "https://app.example.com" },
}))

// 测试专用占位值（不是任何真实环境的凭据；本套测试从不发起 COS 请求）
const FIXTURE_COS_ID = "dummy-id"
const FIXTURE_COS_SECRET = "dummy-token"

const cfg = {
  provider: "cos",
  cosSecretId: FIXTURE_COS_ID,
  cosSecretKey: FIXTURE_COS_SECRET,
  cosRegion: "ap-guangzhou",
  cosBucket: "hanxing-test",
  cosBaseUrl: "",
  refPrefix: "ref/",
  configPrefix: "config/",
  generatePrefix: "gen/",
  temuPrefix: "temu/",
  inventoryPrefix: "inventory/",
  cosForceInternalEndpoint: false,
  localImagePrefix: "image/",
  allowedDownloadHosts: [],
} satisfies StorageConfig

const ENT = "ent-123"
const BUCKET_HOST = "hanxing-test.cos.ap-guangzhou.myqcloud.com"

it("通用图片签名与清理跳过视频工作台的私有目录", async () => {
  const adapter = createCosAdapter(cfg)
  const urls = [`https://${BUCKET_HOST}/video/${ENT}/member/input/image.jpg`,
    `https://${BUCKET_HOST}/${cfg.configPrefix}video-templates/example.mp4`]
  for (const url of urls) expect(await adapter.presignGet!(url)).toBeNull()
  expect(await adapter.deleteObjects(urls)).toBe(0)
})

describe("isOwnCosObjectUrl 中转预转存识别", () => {
  it("本桶域名 + key 含本企业段 → 命中", () => {
    expect(
      isOwnCosObjectUrl(
        new URL(`https://${BUCKET_HOST}/gen/${ENT}/2026/09/u.png`),
        cfg,
        ENT,
      ),
    ).toBe(true)
  })

  it("cosBaseUrl 域名（如 CDN）同样识别", () => {
    expect(
      isOwnCosObjectUrl(
        new URL(`https://img.example.com/gen/${ENT}/2026/09/u.png`),
        { ...cfg, cosBaseUrl: "https://img.example.com" },
        ENT,
      ),
    ).toBe(true)
  })

  it("他企业段 / 无企业段 / http / 外域 → 不命中", () => {
    // 跨租户：桶内对象但 key 是别的企业段，不得复用
    expect(
      isOwnCosObjectUrl(
        new URL(`https://${BUCKET_HOST}/gen/other-ent/2026/09/u.png`),
        cfg,
        ENT,
      ),
    ).toBe(false)
    expect(
      isOwnCosObjectUrl(new URL(`https://${BUCKET_HOST}/gen/2026/09/u.png`), cfg, ENT),
    ).toBe(false)
    expect(
      isOwnCosObjectUrl(new URL(`http://${BUCKET_HOST}/gen/${ENT}/u.png`), cfg, ENT),
    ).toBe(false)
    expect(
      isOwnCosObjectUrl(new URL(`https://evil.com/gen/${ENT}/u.png`), cfg, ENT),
    ).toBe(false)
  })
})

describe("saveFromUrl 中转预转存跳过", () => {
  const adapter = createCosAdapter(cfg)

  it("本桶对象 URL 原样返回（零网络请求；尺寸无从探测为 null）", async () => {
    const url = `https://${BUCKET_HOST}/gen/${ENT}/2026/09/u.png`
    await expect(adapter.saveFromUrl(url, ENT, "generate")).resolves.toEqual({
      url,
      width: null,
      height: null,
    })
  })

  it("外域 URL 仍被下载白名单拒绝", async () => {
    await expect(
      adapter.saveFromUrl(`https://evil.com/gen/${ENT}/u.png`, ENT, "generate"),
    ).rejects.toThrow("白名单")
  })
})

describe("本地适配器同源跳过", () => {
  it("同源 /uploads/<entId>/ 原样返回", async () => {
    const { saveFromUrl } = await import("@/lib/storage/local")
    const url = `https://app.example.com/uploads/${ENT}/image/2026/09/u.png`
    await expect(saveFromUrl(url, ENT)).resolves.toEqual({
      url,
      width: null,
      height: null,
    })
  })
})

describe("toInternalCosFetchUrl 内网拉取改写", () => {
  const ownUrl = new URL(`https://${BUCKET_HOST}/gen/${ENT}/2026/09/u.png`)

  it("开关开启 + 本桶公网域名 → 改写为 tencentcos.cn 内网域名", () => {
    const rewritten = toInternalCosFetchUrl(ownUrl, {
      ...cfg,
      cosForceInternalEndpoint: true,
    })
    expect(rewritten.hostname).toBe("hanxing-test.cos.ap-guangzhou.tencentcos.cn")
    // 路径与查询参数保持不变
    expect(rewritten.pathname).toBe(ownUrl.pathname)
    expect(rewritten.protocol).toBe("https:")
  })

  it("开关关闭 / 其它 host（cosBaseUrl、外部桶）→ 原样返回", () => {
    expect(toInternalCosFetchUrl(ownUrl, cfg).href).toBe(ownUrl.href)
    const cdnUrl = new URL("https://img.example.com/gen/x.png")
    expect(
      toInternalCosFetchUrl(cdnUrl, { ...cfg, cosForceInternalEndpoint: true }).href,
    ).toBe(cdnUrl.href)
    const otherBucket = new URL(
      "https://other-1250000000.cos.ap-guangzhou.myqcloud.com/gen/x.png",
    )
    expect(
      toInternalCosFetchUrl(otherBucket, { ...cfg, cosForceInternalEndpoint: true })
        .href,
    ).toBe(otherBucket.href)
  })
})
