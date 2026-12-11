import { lookup } from "node:dns/promises"
import { get } from "node:https"
import { BlockList, isIP } from "node:net"
import type { IncomingMessage } from "node:http"
import { MAX_IMAGE_UPLOAD_BYTES } from "./limits"

export class ReferenceImportError extends Error {}

const reserved = new BlockList()
for (const [address, bits] of [
  ["0.0.0.0",8], ["10.0.0.0",8], ["100.64.0.0",10], ["127.0.0.0",8], ["169.254.0.0",16], ["172.16.0.0",12],
  ["192.0.0.0",24], ["192.0.2.0",24], ["192.88.99.0",24], ["192.168.0.0",16], ["198.18.0.0",15],
  ["198.51.100.0",24], ["203.0.113.0",24], ["224.0.0.0",4], ["240.0.0.0",4],
] as const) reserved.addSubnet(address, bits, "ipv4")
const globalV6 = new BlockList()
globalV6.addSubnet("2000::", 3, "ipv6")
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const)
  reserved.addSubnet(address, bits, "ipv6")

export function isPublicImageAddress(address: string) {
  if (isIP(address) === 4) return !reserved.check(address, "ipv4")
  return isIP(address) === 6 && globalV6.check(address, "ipv6") && !reserved.check(address, "ipv6")
}

export async function boundedImageBytes(stream: AsyncIterable<Uint8Array>, limit = MAX_IMAGE_UPLOAD_BYTES) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > limit) throw new ReferenceImportError("图片大小超过限制")
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  if (!size) throw new ReferenceImportError("图片内容为空")
  return Buffer.concat(chunks, size)
}

export async function downloadExternalReference(raw: string, siteHosts: string[]) {
  const signal = AbortSignal.timeout(30_000)
  let url = new URL(raw)
  for (let hop = 0; hop <= 4; hop++) {
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "")
    if (siteHosts.includes(hostname)) throw new ReferenceImportError("请选择外部公开图片，站内素材不能用作参考图")
    if (url.protocol !== "https:" || url.port || url.username || url.password)
      throw new ReferenceImportError("请选择没有登录凭据、使用标准端口的公开 HTTPS 图片链接")
    const addresses = await lookup(hostname, { all: true })
    if (!addresses.length || addresses.some(a => !isPublicImageAddress(a.address))) throw new ReferenceImportError("图片地址不属于公网")
    const pinned = addresses[0]!
    // Connect to the vetted DNS answer, retaining the URL hostname for TLS verification.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(url, { agent: false, family: pinned.family, signal,
        lookup: (_host, _opts, cb) => cb(null, pinned.address, pinned.family),
        headers: { Accept: "image/*" } }, resolve).on("error", reject)
    })
    try {
      if ([301,302,303,307,308].includes(response.statusCode ?? 0) && response.headers.location) {
        url = new URL(response.headers.location, url)
        continue
      }
      if (response.statusCode !== 200) throw new ReferenceImportError("外部图片源未返回有效图片")
      if (Number(response.headers["content-length"]) > MAX_IMAGE_UPLOAD_BYTES) throw new ReferenceImportError("图片大小超过限制")
      return await boundedImageBytes(response)
    } finally { response.destroy() }
  }
  throw new ReferenceImportError("外部图片跳转次数过多")
}
