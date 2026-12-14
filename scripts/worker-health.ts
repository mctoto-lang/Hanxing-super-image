import { hostname } from "node:os"

async function check() {
  try { process.loadEnvFile() } catch { /* 容器直接注入环境变量 */ }
  const { redis } = await import("@/lib/redis")
  const all = process.argv.includes("--all")
  let cursor = "0"
  let found = false
  let healthy = true
  try {
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", "hanxing:worker:" + (all ? "*" : hostname() + ":*"), "COUNT", 250)
      cursor = next
      for (const key of keys) {
        const value = await redis.get(key)
        if (!value) continue
        const report = JSON.parse(value) as { at: number; queues: { fresh: boolean }[] }
        found = true
        if (!report.queues.length || !report.queues.every(row => row.fresh) || Date.now() - report.at > 40_000) healthy = false
        console.log(value)
      }
    } while (cursor !== "0")
    if (!found || !healthy) process.exitCode = 1
  } finally { redis.disconnect() }
}
void check().catch(() => { console.error("无法读取 Worker 心跳"); process.exitCode = 1 })
