#!/usr/bin/env node
import { createInterface } from "node:readline"

const endpoint = new URL(process.env.STARCHART_MCP_URL ?? "")
const key = process.env.STARCHART_API_KEY
const local = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))) {
  throw new Error("STARCHART_MCP_URL must be an HTTPS endpoint or a local loopback HTTP endpoint")
}
if (!key) throw new Error("Set STARCHART_API_KEY in the client environment")

function write(message: unknown) {
  process.stdout.write(JSON.stringify(message) + "\n")
}

async function forward(line: string) {
  let message
  try {
    message = JSON.parse(line)
    const headers: Record<string, string> = {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + key,
    }
    const meta = message.params?._meta
    if (meta?.["io.modelcontextprotocol/protocolVersion"]) {
      headers["MCP-Protocol-Version"] = meta["io.modelcontextprotocol/protocolVersion"]
      headers["Mcp-Method"] = message.method
      if (message.method === "tools/call") headers["Mcp-Name"] = message.params.name
    }
    const res = await fetch(endpoint, { method: "POST", headers, body: line, redirect: "error" })
    if (res.status === 202 || res.status === 204) return
    const body = await res.text()
    if (res.headers.get("content-type")?.startsWith("text/event-stream")) {
      for (const frame of body.split(/\r?\n\r?\n/)) {
        const data = frame.split(/\r?\n/).filter(s => s.startsWith("data:")).map(s => s.slice(5).trimStart()).join("\n")
        if (data) write(JSON.parse(data))
      }
    } else {
      const response = JSON.parse(body)
      if (response.jsonrpc === "2.0") write(response)
      else throw new Error("HTTP " + res.status + " " + (response.error?.code ?? "request_failed"))
    }
  } catch (err) {
    if (message && !Object.hasOwn(message, "id")) return
    write({ jsonrpc: "2.0", id: message?.id ?? null, error: {
      code: -32603, message: err instanceof Error ? err.message : "MCP request failed",
    } })
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line.trim()) await forward(line)
}
