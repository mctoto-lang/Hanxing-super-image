import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Socket } from "node:net"
import { afterAll } from "vitest"

if (existsSync(".env.test")) process.loadEnvFile(".env.test")
function target(name: string, protocol: string) {
  const url = new URL(process.env[name] || "about:blank")
  if (url.protocol !== protocol || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error(`请在 .env.test 或测试进程中为 ${name} 指定独立的本机测试服务`)
  }
  return url
}
const pg = target("TEST_DATABASE_URL", "postgresql:")
const kv = target("TEST_REDIS_URL", "redis:")
if (!/(^|_)test(_|$)/i.test(pg.pathname.slice(1)) || !/^\/[1-9]\d*$/.test(kv.pathname)) {
  throw new Error("测试库名须含独立的 test 段，Redis 须指定独立的非零库号")
}
process.env.DATABASE_URL = pg.href
process.env.REDIS_URL = kv.href
const uploadDir = mkdtempSync(join(tmpdir(), "hanxing-test-"))
process.env.TEST_UPLOAD_ROOT = uploadDir

// 即便业务代码捕获连接错误并降级，仍在测试结束时报告。
const unexpected = new Set<string>()
const original = Socket.prototype.connect
Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  const params = Array.isArray(args[0]) ? args[0] : args
  const options = typeof params[0] === "object" ? params[0] : { port: params[0], host: params[1] }
  if (options?.port != null) {
    const host = String(options.host || "localhost").replace(/^\[|\]$/g, "")
    const port = Number(options.port)
    const allowed = [pg, kv].some(u =>
      (u.hostname.replace(/^\[|\]$/g, "") === host ||
        (u.hostname === "localhost" && ["::1", "127.0.0.1"].includes(host))) &&
      Number(u.port || (u === pg ? 5432 : 6379)) === port)
    if (!allowed) {
      unexpected.add(`${host}:${port}`)
      this.destroy(new Error("测试禁止访问未声明的服务"))
      return this
    }
  }
  return Reflect.apply(original, this, args)
} as typeof original
afterAll(() => {
  Socket.prototype.connect = original
  rmSync(uploadDir, { recursive: true, force: true })
  if (unexpected.size) throw new Error(`测试出现未声明的连接：${[...unexpected].join(", ")}`)
})
