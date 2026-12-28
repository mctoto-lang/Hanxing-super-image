import { randomUUID } from "node:crypto"
import { crc32, deflateSync } from "node:zlib"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { and, eq, inArray } from "drizzle-orm"
import { db } from "@/db/client"
import { enterprises, inventoryMovements, inventoryProducts, inventoryStocks, inventoryWarehouses, openCalls, openConnections, openOperations, permissionGroups, users, type ModuleName } from "@/db/schema"
import { GET as restGet, POST as restPost } from "@/app/api/open/v1/[...path]/route"
import { GET as mcpGet, POST as mcpPost } from "@/app/api/open/mcp/route"
import { updateModulesAction } from "@/server/actions/platform"
import {
  createOpenConnection, deleteOpenConnection, listOpenCallConnections, listOpenCalls, listOpenConnections,
  listOpenStoreOptions, listOpenTemuAppOptions, revealOpenConnectionKey, revokeOpenConnection, rotateOpenConnectionKey,
  setOpenConnectionEnabled, setOpenConnectionScopes, updateOpenGrantMatrix, type OpenGrantChange,
} from "@/server/actions/open-platform"
import { keyDigest } from "@/server/services/open-platform/access"
import { redis } from "@/lib/redis"
import { actionNames, connectionLimit, inventoryScopeOptions, openActions, outputSchema, stockReadScope } from "@/lib/open-platform/catalog"
import { makeOpenApi, agentGuide, documentedFields, exampleInputs, exampleResponse } from "@/lib/open-platform/documentation"
import { z } from "zod"
import { saveFromBuffer, deleteObjects } from "@/lib/storage/local"
import { verifyUploadToken } from "@/lib/storage/upload-token"
import { GET as getUpload } from "@/app/uploads/[...path]/route"
import { BJ_DAY_MS, toBjDay } from "@/lib/temu-bj-day"
import { invalidateTemuCache } from "@/server/services/temu-cache"
import { getProductDetailAction, manualMovementAction } from "@/server/actions/inventory"
import { temuApps, temuProducts, temuSalesOverviews, temuShipOrders, temuSkuMaps, temuStores } from "@/db/schema/temu"
import { temuActions, temuActionNames } from "@/lib/open-platform/temu-catalog"
import { temuWriteActions, type TemuWriteAction } from "@/lib/open-platform/temu-write-catalog"
import { encrypt } from "@/lib/crypto"
import { encryptTemuSecret } from "@/lib/temu-api/app-config"
import { createPublishTemplateAction } from "@/server/actions/temu-publish"
import { sendPackingAction } from "@/server/actions/temu-ship"
import { processOpenTemuQueueOnce } from "@/server/services/open-platform/temu-write-worker"

const session = vi.hoisted(() => ({ id: "" }))
vi.mock("@/lib/auth/config", () => ({ auth: async () => session.id ? { user: { id: session.id } } : null }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))

function read(path: string, key?: string) {
  const req = new Request("http://localhost:3000/api/open/v1/" + path,
    { headers: key ? { Authorization: "Bearer " + key } : {} })
  return restGet(req, { params: Promise.resolve({ path: path.split("?")[0]!.split("/") }) })
}
async function mcp(key: string, method: string, params: object = {}, origin?: string) {
  const req = new Request("http://localhost:3000/api/open/mcp", { method: "POST", headers: {
    Authorization: "Bearer " + key, Accept: "application/json, text/event-stream",
    "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}),
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
  const res = await mcpPost(req)
  const body = await res.text()
  const data = res.headers.get("content-type")?.includes("text/event-stream")
    ? body.split(/\r?\n/).filter(line => line.startsWith("data:")).at(-1)?.slice(5) : body
  return { status: res.status, payload: JSON.parse(data || "{}"), requestId: res.headers.get("x-request-id") }
}

function post(path: string, key: string, body: unknown, contentType = "application/json") {
  const route = path.split("?")[0]!.split("/")
  const request = new Request("http://localhost:3000/api/open/v1/" + path, { method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": contentType }, body: JSON.stringify(body) })
  return restPost(request, { params: Promise.resolve({ path: route }) })
}

function testPng() {
  const side = 800
  const info = Buffer.alloc(13)
  info.writeUInt32BE(side, 0)
  info.writeUInt32BE(side, 4)
  info[8] = 8
  const chunk = (name: string, data: Buffer) => {
    const content = Buffer.concat([Buffer.from(name), data])
    const result = Buffer.alloc(content.length + 8)
    result.writeUInt32BE(data.length, 0)
    content.copy(result, 4)
    result.writeUInt32BE(crc32(content), result.length - 4)
    return result
  }
  return new Uint8Array(Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", info),
    chunk("IDAT", deflateSync(Buffer.alloc(side * (side + 1)))), chunk("IEND", Buffer.alloc(0)),
  ]))
}

const tenantIds: string[] = []
const userIds: string[] = []
let own: string, other: string, owner: string, otherOwner: string, member: string, admin: string
let key: string, id: string, warehouseId: string
async function makeUser(enterpriseId: string | null, role: "owner" | "admin" | "member", superAdmin = false) {
  const username = "open-" + randomUUID()
  const [u] = await db.insert(users).values({ enterpriseId, enterpriseRole: role, isSuperAdmin: superAdmin,
    username, email: username + "@example.invalid", name: "测试", passwordHash: "test" }).returning({ id: users.id })
  userIds.push(u!.id)
  return u!.id
}

beforeAll(async () => {
  for (const [i, qty] of [7, 98].entries()) {
    const [e] = await db.insert(enterprises).values({ name: "开放平台验收", slug: "open-" + randomUUID(),
      enabledModules: ["inventory"] }).returning({ id: enterprises.id })
    tenantIds.push(e!.id)
    const [w] = await db.insert(inventoryWarehouses).values({ enterpriseId: e!.id, code: "main", name: "主仓" }).returning()
    if (!i) warehouseId = w!.id
    const [p] = await db.insert(inventoryProducts).values({ enterpriseId: e!.id, productCode: "SAME", name: "测试货号" }).returning()
    await db.insert(inventoryStocks).values({ enterpriseId: e!.id, productId: p!.id, warehouseId: w!.id, qty })
    await db.insert(inventoryProducts).values({ enterpriseId: e!.id, productCode: i ? "OTHER" : "ZERO", name: "零库存" })
  }
  ;[own, other] = tenantIds as [string, string]
  owner = await makeUser(own, "owner"); otherOwner = await makeUser(other, "owner"); member = await makeUser(own, "member")
  admin = await makeUser(null, "member", true)
  session.id = admin
  for (const enterpriseId of tenantIds) {
    expect((await updateModulesAction({ enterpriseId, modules: ["inventory", "open_platform"] })).ok).toBe(true)
  }
  session.id = owner
  const created = await createOpenConnection({ name: "仓库助手", scopes: [stockReadScope] })
  if (!created.ok) throw Error(created.error)
  key = created.key; id = created.id
})

afterAll(async () => {
  if (id) await redis.del("hanxing:open:" + id + ":rate")
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds))
  if (tenantIds.length) await db.delete(enterprises).where(inArray(enterprises.id, tenantIds))
})

describe("企业开放平台", () => {
  it("网页规范、工具目录和运行时使用同一动作定义", () => {
    const spec = makeOpenApi()
    const guide = agentGuide()
    const specJson = JSON.stringify(spec)
    for (const match of specJson.matchAll(/"\$ref":"#\/([^"]+)"/g)) {
      const path = match[1]!.split("/").map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      expect(spec, match[0]).toHaveProperty(path)
    }
    expect(Object.values(spec.paths).flatMap(p => Object.values(p).map(a => a.operationId)).sort()).toEqual([...actionNames].sort())
    for (const name of actionNames) {
      expect(guide).toContain(name)
      expect(openActions[name].input.safeParse(exampleInputs[name]).success).toBe(true)
      expect(outputSchema(name).safeParse(exampleResponse(name)).success).toBe(true)
      if (openActions[name].method === "GET") {
        for (const schema of [openActions[name].input, outputSchema(name)]) {
          const undocumented = documentedFields(z.toJSONSchema(schema)).filter(([, field]) => !field.description?.trim())
          expect(undocumented.map(([path]) => path), name).toEqual([])
        }
      }
    }
    expect(specJson).not.toContain(key)
  })
  it("仅凭授权库存目录可翻页取参考图，图片可用返回的 URL 独立读取", async () => {
    const png = testPng()
    const image = await saveFromBuffer(Buffer.from(png), own, "png")
    const inserted = await db.insert(inventoryProducts).values([
      { enterpriseId: own, productCode: "PHOTO-A", name: "样品", imageUrl: image.url },
      { enterpriseId: own, productCode: "PHOTO-B", name: "样品", imageUrl: image.url },
      { enterpriseId: own, productCode: "PHOTO-C", name: "无图样品" },
    ]).returning({ id: inventoryProducts.id })
    try {
      const params = { name: "inventory_list_stock", arguments: { image: "present", limit: 1 } }
      const first = (await mcp(key, "tools/call", params)).payload.result.structuredContent.data
      expect(first.items).toMatchObject([{ productCode: "PHOTO-A", quantity: 0 }])
      const url = new URL(first.items[0].imageUrl)
      expect(verifyUploadToken(url.pathname, url.searchParams)).toBe(true)
      const response = await getUpload(new Request(url), { params: Promise.resolve({ path: url.pathname.slice("/uploads/".length).split("/") }) })
      expect(response.headers.get("Content-Type")).toBe("image/png")
      expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(png))).toBe(true)
      const second = (await (await read("inventory/stocks?image=present&limit=1&cursor=" + first.nextCursor, key)).json()).data
      expect(second).toMatchObject({ items: [{ productCode: "PHOTO-B" }], nextCursor: null })
      const exact = (await (await read("inventory/stock?productCode=PHOTO-C", key)).json()).data
      expect(exact.item.imageUrl).toBeNull()
      const extra = await db.insert(inventoryProducts).values([
        { enterpriseId: own, productCode: "OWN-A", name: "归属测试", imageUrl: image.url.replace(own, other) },
        { enterpriseId: own, productCode: "OWN-B", name: "归属测试", imageUrl: image.url },
      ]).returning({ id: inventoryProducts.id })
      inserted.push(...extra)
      const withImages = "inventory/stocks?image=present&limit=1&search=" + encodeURIComponent("归属")
      const omitted = (await (await read(withImages, key)).json()).data
      expect(omitted).toMatchObject({ items: [], nextCursor: "OWN-A" })
      expect((await (await read(withImages + "&cursor=OWN-A", key)).json()).data).toMatchObject({ items: [{ productCode: "OWN-B" }], nextCursor: null })
    } finally {
      await db.delete(inventoryProducts).where(inArray(inventoryProducts.id, inserted.map(i => i.id)))
      await deleteObjects([image.url])
    }
  })
  it("有效密钥的摘要入库，列表不包含密钥材料，匿名及未知密钥无业务数据", async () => {
    session.id = owner
    const [stored] = await db.select().from(openConnections).where(eq(openConnections.id, id))
    expect(stored!.keyHash).toBe(keyDigest(key))
    const connections = await listOpenConnections()
    expect(connections[0]).not.toHaveProperty("keyHash")
    expect(connections[0]).not.toHaveProperty("encryptedKey")
    expect(stored!.encryptedKey).toBeTruthy()
    expect(stored!.encryptedKey).not.toContain(key)
    expect((await read("access")).status).toBe(401)
    expect((await read("access", "invalid")).status).toBe(401)
  })
  it("重复查看、即时换钥、启停与删除保留原连接的审计关联", async () => {
    session.id = owner
    const created = await createOpenConnection({ name: "密钥管理验收", scopes: [stockReadScope, "inventory.outbound"] })
    if (!created.ok) throw Error(created.error)
    const connectionId = created.id
    try {
      expect(await revealOpenConnectionKey(connectionId)).toEqual({ ok: true, key: created.key })
      await db.update(openConnections).set({ encryptedKey: null }).where(eq(openConnections.id, connectionId))
      expect(await revealOpenConnectionKey(connectionId)).toMatchObject({ ok: false })

      const operationId = randomUUID()
      const call = await post("inventory/outbound", created.key, {
        operationId, productCode: "SAME", quantity: 1000, reason: "库存不足验收",
      })
      expect((await call.json()).error.code).toBe("insufficient_stock")
      const requestId = call.headers.get("x-request-id")!

      session.id = member
      await expect(revealOpenConnectionKey(connectionId)).rejects.toThrow()
      session.id = otherOwner
      expect(await revealOpenConnectionKey(connectionId)).toMatchObject({ ok: false })
      expect(await rotateOpenConnectionKey(connectionId)).toMatchObject({ ok: false })
      expect(await setOpenConnectionEnabled(connectionId, false)).toMatchObject({ ok: false })
      expect(await deleteOpenConnection(connectionId)).toMatchObject({ ok: false })
      session.id = owner

      const rotated = await rotateOpenConnectionKey(connectionId)
      if (!rotated.ok) throw Error(rotated.error)
      expect(rotated.key).not.toBe(created.key)
      expect((await listOpenConnections()).find(row => row.id === connectionId)?.scopes)
        .toEqual([stockReadScope, "inventory.outbound"])
      for (let n = 0; n < 2; n++) {
        expect(await revealOpenConnectionKey(connectionId)).toEqual({ ok: true, key: rotated.key })
      }
      expect((await read("access", created.key)).status).toBe(401)
      expect((await mcp(created.key, "tools/list")).status).toBe(401)
      expect((await read("operations/receipt?operationId=" + operationId, rotated.key)).status).toBe(200)

      expect(await setOpenConnectionEnabled(connectionId, false)).toEqual({ ok: true })
      expect((await read("access", rotated.key)).status).toBe(401)
      expect((await mcp(rotated.key, "tools/list")).status).toBe(401)
      expect(await setOpenConnectionEnabled(connectionId, true)).toEqual({ ok: true })
      expect((await read("access", rotated.key)).status).toBe(200)
      expect((await mcp(rotated.key, "tools/list")).status).toBe(200)

      expect(await deleteOpenConnection(connectionId)).toEqual({ ok: true })
      expect((await read("access", rotated.key)).status).toBe(401)
      expect((await mcp(rotated.key, "tools/list")).status).toBe(401)
      expect(await revealOpenConnectionKey(connectionId)).toMatchObject({ ok: false })
      expect(await setOpenConnectionEnabled(connectionId, true)).toMatchObject({ ok: false })
      expect(await updateOpenGrantMatrix([{ kind: "stock", connectionId, scope: stockReadScope, granted: false }]))
        .toMatchObject({ ok: false })
      expect((await listOpenConnections()).some(row => row.id === connectionId)).toBe(false)
      expect(await listOpenCallConnections()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: connectionId, deletedAt: expect.any(Date) }),
      ]))
      const [stored] = await db.select({ encryptedKey: openConnections.encryptedKey }).from(openConnections)
        .where(eq(openConnections.id, connectionId))
      expect(stored?.encryptedKey).toBeNull()
      expect((await listOpenCalls({ connectionId, requestId })).rows).toMatchObject([
        { operationId, operationState: "rejected", operationError: { code: "insufficient_stock" } },
      ])
    } finally {
      session.id = owner
      await redis.del("hanxing:open:" + connectionId + ":rate")
    }
  })
  it("查看、换钥和重新启用须覆盖主仓、应用以及旧逐店授权", async () => {
    const modules: ModuleName[] = ["open_platform", "inventory", "temu", "temu_products", "temu_ship"]
    const [tenant] = await db.insert(enterprises).values({ name: "密钥权限验收", slug: "open-" + randomUUID(),
      enabledModules: modules }).returning({ id: enterprises.id })
    const enterpriseId = tenant!.id
    tenantIds.push(enterpriseId)
    const manager = await makeUser(enterpriseId, "admin")
    const [group] = await db.insert(permissionGroups).values({ enterpriseId, name: "连接管理员", allowedPages: modules }).returning()
    await db.update(users).set({ groupId: group!.id }).where(eq(users.id, manager))
    const [app] = await db.insert(temuApps).values({ enterpriseId, name: "授权应用" }).returning()
    const [store] = await db.insert(temuStores).values({ enterpriseId, name: "历史授权店铺" }).returning()
    session.id = manager
    try {
      const created = await createOpenConnection({ name: "组合授权", scopes: [stockReadScope],
        appGrants: [{ appId: app!.id, action: "temu_list_products" }],
        storeGrants: [{ storeId: store!.id, action: "temu_list_shipments" }] })
      if (!created.ok) throw Error(created.error)
      expect((await setOpenConnectionEnabled(created.id, false)).ok).toBe(true)

      for (const missing of ["inventory", "temu_products", "temu_ship", "temu"]) {
        await db.update(permissionGroups).set({ allowedPages: modules.filter(page => page !== missing) })
          .where(eq(permissionGroups.id, group!.id))
        expect((await listOpenConnections())[0]?.canManageKey).toBe(false)
        expect((await revealOpenConnectionKey(created.id)).ok).toBe(false)
        expect((await rotateOpenConnectionKey(created.id)).ok).toBe(false)
        expect((await setOpenConnectionEnabled(created.id, true)).ok).toBe(false)
      }
      const [stored] = await db.select({ hash: openConnections.keyHash, disabledAt: openConnections.disabledAt })
        .from(openConnections).where(eq(openConnections.id, created.id))
      expect(stored).toMatchObject({ hash: keyDigest(created.key), disabledAt: expect.any(Date) })
      await db.update(permissionGroups).set({ allowedPages: modules }).where(eq(permissionGroups.id, group!.id))
      expect((await listOpenConnections())[0]?.canManageKey).toBe(true)
      expect(await revealOpenConnectionKey(created.id)).toEqual({ ok: true, key: created.key })
      expect((await rotateOpenConnectionKey(created.id)).ok).toBe(true)
      expect((await setOpenConnectionEnabled(created.id, true)).ok).toBe(true)
    } finally {
      session.id = owner
    }
  })
  it("同货号只读本企业主仓，缺记录为零，另一企业专有货号不可见", async () => {
    const result = await read("inventory/stock?productCode=SAME", key)
    const body = await result.json()
    expect(body.data).toMatchObject({ warehouse: { id: warehouseId }, item: { productCode: "SAME", quantity: 7 } })
    expect(result.headers.get("x-request-id")).toBe(body.requestId)
    const [log] = await db.select().from(openCalls).where(eq(openCalls.requestId, body.requestId))
    expect(log).toMatchObject({ connectionId: id, enterpriseId: own, target: "SAME", transport: "rest", status: 200 })
    expect((await (await read("inventory/stock?productCode=ZERO", key)).json()).data.item.quantity).toBe(0)
    expect((await read("inventory/stock?productCode=OTHER", key)).status).toBe(404)
    expect((await read("inventory/stock?productCode=SAME&enterpriseId=" + other, key)).status).toBe(400)
    expect((await read("inventory/stock?productCode=SAME&productCode=ZERO", key)).status).toBe(400)
  })
  it("分页只枚举已授权主仓的货号", async () => {
    const first = (await (await read("inventory/stocks?limit=1", key)).json()).data
    expect(first.items.map((r: {productCode: string}) => r.productCode)).toEqual(["SAME"])
    const second = (await (await read("inventory/stocks?limit=1&cursor=" + first.nextCursor, key)).json()).data
    expect(second.items).toMatchObject([{ productCode: "ZERO", quantity: 0 }])
    expect(second.nextCursor).toBeNull()
  })
  it("MCP 工具发现、调用和审计共用业务授权", async () => {
    const list = await mcp(key, "tools/list")
    expect(list.payload.result.tools.map((tool: {name: string}) => tool.name).sort()).toEqual(
      actionNames.filter(name => !openActions[name].permission || openActions[name].permission === stockReadScope).sort())
    const call = await mcp(key, "tools/call", { name: "inventory_get_stock", arguments: { productCode: "SAME" } })
    expect(call.payload.result.structuredContent).toMatchObject({ requestId: call.requestId, data: { item: { quantity: 7 } } })
    const [log] = await db.select().from(openCalls).where(eq(openCalls.requestId, call.requestId!))
    expect(log).toMatchObject({ transport: "mcp", action: "inventory_get_stock", status: 200 })
    expect((await mcp(key, "tools/list", {}, "https://other.example")).status).toBe(403)
  })
  it("不支持的 HTTP 方法和 MCP 协议错误可按失败结果追溯", async () => {
    const req = new Request("http://localhost:3000/api/open/v1/inventory/stocks", {
      method: "POST", headers: { Authorization: "Bearer " + key },
    })
    const res = await restPost(req, { params: Promise.resolve({ path: ["inventory", "stocks"] }) })
    expect(res.status).toBe(405)
    expect(res.headers.get("Allow")).toContain("GET")
    const unknown = await mcp(key, "unknown/method")
    expect(unknown.payload.error).toBeDefined()
    const logs = await listOpenCalls({ result: "failed" })
    expect(logs.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: res.headers.get("x-request-id"), errorCode: "method_not_allowed" }),
      expect.objectContaining({ requestId: unknown.requestId, errorCode: "protocol_error" }),
    ]))
  })
  it("授权变更立即影响发现、直接调用和审计", async () => {
    session.id = owner
    try {
      expect((await setOpenConnectionScopes(id, [])).ok).toBe(true)
      expect((await read("inventory/stock?productCode=SAME", key)).status).toBe(403)
      const list = await mcp(key, "tools/list")
      expect(list.payload.result.tools.map((r: {name: string}) => r.name)).toEqual(["access_get_scope"])
      const denied = await mcp(key, "tools/call", { name: "inventory_get_stock", arguments: { productCode: "SAME" } })
      expect(denied.payload.result.isError).toBe(true)
      const logs = await listOpenCalls({ requestId: denied.requestId, result: "denied" })
      expect(logs.rows).toHaveLength(1)
      expect(logs.rows[0]).toMatchObject({ status: 403, errorCode: "permission_denied" })
    } finally { await setOpenConnectionScopes(id, [stockReadScope]) }
  })
  it("官方 MCP 客户端可协商协议、发现工具并取得结构化业务结果", async () => {
    const client = new Client({ name: "integration-check", version: "1" })
    const url = new URL("http://localhost:3000/api/open/mcp")
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: "Bearer " + key } },
      fetch: async (url, init) => {
        const req = new Request(url, init)
        return req.method === "POST" ? mcpPost(req) : mcpGet(req)
      },
    })
    try {
      await client.connect(transport)
      const { tools } = await client.listTools()
      expect(tools.map(t => t.name)).toContain("inventory_get_stock")
      const result = await client.callTool({ name: "inventory_get_stock", arguments: { productCode: "SAME" } })
      expect(result.structuredContent).toMatchObject({ data: { item: { quantity: 7 } } })
    } finally { await client.close() }
  })
  it("普通成员、异企业管理员和未开通业务模块的连接各自受限", async () => {
    session.id = member
    await expect(createOpenConnection({ name: "x", scopes: [] })).rejects.toThrow()
    await expect(updateOpenGrantMatrix([{ kind: "stock", connectionId: id, scope: "inventory.inbound", granted: true }])).rejects.toThrow()
    await expect(listOpenCalls({})).rejects.toThrow()
    session.id = otherOwner
    expect((await revokeOpenConnection(id)).ok).toBe(false)
    expect((await listOpenCalls({ connectionId: id })).rows).toEqual([])
    session.id = admin
    try {
      await updateModulesAction({ enterpriseId: own, modules: ["open_platform"] })
      expect((await read("inventory/stocks", key)).status).toBe(403)
      await updateModulesAction({ enterpriseId: own, modules: ["inventory"] })
      expect((await read("access", key)).status).toBe(403)
    } finally { await updateModulesAction({ enterpriseId: own, modules: ["open_platform", "inventory"] }) }
  })
  it("双入口重放、拒绝回执和并发盘点沿用同一主仓流水与业务身份", async () => {
    session.id = owner
    const writer = await createOpenConnection({ name: "盘点助手", scopes: inventoryScopeOptions.map(x => x.value) })
    if (!writer.ok) throw Error(writer.error)
    const stock = "AGENT-WRITE"
    const [product] = await db.insert(inventoryProducts).values({ enterpriseId: own, productCode: stock, name: "写入验收" }).returning()
    const inbound = { operationId: randomUUID(), productCode: stock, quantity: 3, reason: "到货" }
    const resultOf = async (path: string, data: object) => (await post("inventory/" + path, writer.key, data)).json()
    const receiptOf = async (operationId: string, secret = writer.key) => read("operations/receipt?operationId=" + operationId, secret)
    try {
      expect((await post("inventory/inbound", key, inbound)).status).toBe(403)
      expect((await read("inventory/inbound", writer.key)).status).toBe(405)
      expect((await post("inventory/inbound", writer.key, inbound, "text/plain")).status).toBe(415)
      expect((await post("inventory/inbound", writer.key, { ...inbound, warehouseId })).status).toBe(400)
      expect((await post("inventory/inbound?a=1", writer.key, inbound)).status).toBe(400)
      expect((await post("inventory/inbound", writer.key, { ...inbound, reason: "a".repeat(65536) })).status).toBe(413)
      const [rest, tool] = await Promise.all([resultOf("inbound", inbound),
        mcp(writer.key, "tools/call", { name: "inventory_inbound", arguments: inbound })])
      expect(rest.data).toMatchObject({ before: 0, after: 3, change: 3, warehouseId })
      expect(tool.payload.result.structuredContent.data).toEqual(rest.data)
      expect(tool.requestId).not.toBe(rest.requestId)
      const detail = await getProductDetailAction(product!.id)
      expect(detail.ok && detail.movements).toMatchObject([{ id: rest.data.movementId, connectionName: "盘点助手", operationId: inbound.operationId }])
      expect((await listOpenCalls({ connectionId: writer.id, requestId: rest.requestId })).rows[0]).toMatchObject({ operationId: inbound.operationId })
      expect((await (await receiptOf(inbound.operationId)).json()).data).toMatchObject({ state: "succeeded", receipt: rest.data })
      expect((await resultOf("inbound", { ...inbound, reason: "新原因" })).error.code).toBe("operation_conflict")
      expect((await resultOf("outbound", inbound)).error.code).toBe("operation_conflict")
      const tooMany = { ...inbound, operationId: randomUUID(), quantity: 4 }
      expect((await resultOf("outbound", tooMany)).error.code).toBe("insufficient_stock")
      expect((await resultOf("inbound", { ...inbound, operationId: randomUUID(), quantity: 2147483647 })).error.code).toBe("quantity_overflow")
      const count = { operationId: randomUUID(), productCode: stock, expectedQuantity: 3, countedQuantity: 3, reason: "盘点" }
      expect((await resultOf("stocktake", count)).data).toMatchObject({ before: 3, after: 3, change: 0, movementId: null })
      const concurrent = await Promise.all([4, 5].map(countedQuantity => resultOf("stocktake", { ...count, operationId: randomUUID(), countedQuantity })))
      expect(concurrent.filter(x => x.data)).toHaveLength(1)
      expect(concurrent.find(x => x.error)?.error.code).toBe("balance_changed")
      expect((await resultOf("outbound", tooMany)).error.code).toBe("insufficient_stock")
      expect((await (await receiptOf(tooMany.operationId)).json()).data).toMatchObject({ state: "rejected", error: { code: "insufficient_stock" } })
      const sent = await resultOf("outbound", { ...inbound, operationId: randomUUID(), quantity: 1 })
      expect(sent.data).toMatchObject({ change: -1, before: concurrent.find(x => x.data)?.data.after })
      const ledger = await db.select().from(inventoryMovements).where(eq(inventoryMovements.productId, product!.id))
      expect(ledger).toHaveLength(3)
      expect(ledger.every(x => x.createdBy === null && x.refType === "open_platform")).toBe(true)
      session.id = otherOwner
      const foreign = await createOpenConnection({ name: "同编号另一企业", scopes: ["inventory.inbound"] })
      if (!foreign.ok) throw Error(foreign.error)
      expect((await receiptOf(inbound.operationId, foreign.key)).status).toBe(404)
      expect((await post("inventory/inbound", foreign.key, inbound)).status).toBe(404)
      expect((await (await receiptOf(inbound.operationId, foreign.key)).json()).data.state).toBe("rejected")
      await redis.del("hanxing:open:" + foreign.id + ":rate")
      session.id = owner
      const second = await createOpenConnection({ name: "本企业另一连接", scopes: ["inventory.inbound"] })
      if (!second.ok) throw Error(second.error)
      expect((await receiptOf(inbound.operationId, second.key)).status).toBe(404)
      await redis.del("hanxing:open:" + second.id + ":rate")
      await setOpenConnectionScopes(writer.id, ["inventory.outbound"])
      expect((await receiptOf(inbound.operationId)).status).toBe(403)
      expect((await (await receiptOf(tooMany.operationId)).json()).data.state).toBe("rejected")
      expect((await mcp(writer.key, "tools/list")).payload.result.tools.map((x: {name: string}) => x.name).sort())
        .toEqual(["access_get_scope", "inventory_batch_outbound", "inventory_outbound", "operations_get_receipt"])
    } finally {
      session.id = owner
      await redis.del("hanxing:open:" + writer.id + ":rate")
    }
  })
  it("网页和两笔独立 Agent 请求同时首次入库时保留全部变动", async () => {
    session.id = owner
    const writer = await createOpenConnection({ name: "共同入库", scopes: ["inventory.inbound"] })
    if (!writer.ok) throw Error(writer.error)
    const [product] = await db.insert(inventoryProducts).values({ enterpriseId: own, productCode: "FIRST", name: "共同首次入库" }).returning()
    try {
      const [manual, ...agent] = await Promise.all([
        manualMovementAction({ productId: product!.id, type: "manual_in", qty: 2, reason: "网页到货" }),
        ...[3, 4].map(quantity => post("inventory/inbound", writer.key, { operationId: randomUUID(), productCode: "FIRST", quantity, reason: "到货" })),
      ] as const)
      expect(manual.ok).toBe(true)
      expect(agent.map(x => x.status)).toEqual([200, 200])
      const detail = await getProductDetailAction(product!.id)
      expect(detail.ok && detail.totalQty).toBe(9)
      expect(detail.ok && detail.movements).toHaveLength(3)
    } finally { await redis.del("hanxing:open:" + writer.id + ":rate") }
  })
  it("店铺和动作分别授权，工作台销量时间、主仓字段与审计随当前权限生效", async () => {
    session.id = admin
    await updateModulesAction({ enterpriseId: own, modules: ["open_platform", "inventory", "temu", ...new Set(temuActionNames.map(n => temuActions[n].tab))] })
    session.id = owner
    const [shopA, shopB, foreign] = await db.insert(temuStores).values([
      { enterpriseId: own, name: "开放实测 A", mallType: "full" }, { enterpriseId: own, name: "开放实测 B", isDemo: true, mallType: "full" },
      { enterpriseId: other, name: "隔离测试店" },
    ]).returning()
    const stockCode = "SAME"
    const captured = new Date()
    const capturedDay = captured.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" })
    await db.insert(temuShipOrders).values({ storeId: shopB!.id, deliveryOrderSn: "DEMO-SHIP-B", supplierId: 12345, status: 0, contentHash: randomUUID(), capturedAt: captured })
    for (const [shop, qty] of [[shopA!, 3], [shopB!, 20]] as const) {
      await db.insert(temuProducts).values({ storeId: shop.id, productSkcId: "1001", productId: "100", productSn: stockCode, productName: shop.name,
        goodsId: shop.id === shopA!.id ? "601234567890123" : null, skcStatus: shop.id === shopA!.id ? 11 : null,
        mainImageUrl: "https://img.example.invalid/product.jpg" })
      await db.insert(temuSalesOverviews).values({ storeId: shop.id, skcId: "1001", capturedAt: captured, capturedDay, todaySalesVolume: qty,
        last7DaysSalesVolume: 12, last30DaysSalesVolume: null,
        warehouseAvailableStock: qty, contentHash: randomUUID(), priceDetail: [{ productSkuId: "9001", todaySaleVolume: qty }] })
    }
    const grants = [{ storeId: shopA!.id, action: "temu_list_products" as const }, ...temuActionNames.map(action => ({ storeId: shopB!.id, action }))]
    const invalid = await createOpenConnection({ name: "跨企业无效", scopes: [], storeGrants: [{ storeId: foreign!.id, action: "temu_list_products" }] })
    expect(invalid.ok).toBe(false)
    expect((await listOpenConnections()).some(c => c.name === "跨企业无效")).toBe(false)
    const scoped = await createOpenConnection({ name: "测试店助手", scopes: [], storeGrants: grants })
    if (!scoped.ok) throw Error(scoped.error)
    const referenceBytes = Buffer.from(testPng())
    const referenceImage = await saveFromBuffer(referenceBytes, own, "png")
    try {
      const access = (await (await read("access", scoped.key)).json()).data
      expect(access.stores.map((s: {id: string}) => s.id).sort()).toEqual([shopA!.id, shopB!.id].sort())
      expect(access.stores.find((s: {id: string}) => s.id === shopA!.id).actions).toEqual(["temu_list_products"])
      const products = async (storeId: string) => (await (await read("temu/products?storeId=" + storeId, scoped.key)).json()).data
      const a = await products(shopA!.id)
      expect(a.items[0]).toMatchObject({ sevenDaySales: 12, thirtyDaySales: null })
      const find = async (shop: string, query: string) => (await (await read("temu/products?storeId=" + shop + "&" + query, scoped.key)).json()).data
      expect(await find(shopA!.id, "saleStatus=on&skuId=9001&spuId=100&skcId=1001&productCode=SAME")).toMatchObject({
        total: 1, items: [{ saleStatus: "on", productUrl: "https://www.temu.com/goods.html?goods_id=601234567890123",
          imageUrl: "https://img.example.invalid/product.jpg" }] })
      expect(await find(shopA!.id, "saleStatus=on&skuId=9002")).toMatchObject({ total: 0, items: [] })
      expect(await find(shopB!.id, "saleStatus=off")).toMatchObject({ total: 0, items: [] })
      expect(await find(shopB!.id, "saleStatus=unknown")).toMatchObject({ total: 1, items: [{ saleStatus: "unknown", productUrl: null }] })
      expect(a.items[0]).toMatchObject({ name: shopA!.name, todaySales: 3, temuAvailable: 3, salesThrough: captured.toISOString(), skus: [{ skuId: "9001", todaySales: 3 }] })
      expect(a.items[0]).not.toHaveProperty("warehouseStockQty")
      expect((await products(shopB!.id)).items[0].todaySales).toBe(20)
      expect((await read("temu/overview?storeId=" + shopA!.id, scoped.key)).status).toBe(403)
      expect((await read("temu/products?storeId=" + foreign!.id, scoped.key)).status).toBe(403)
      expect((await read("temu/products", scoped.key)).status).toBe(400)
      expect((await read("temu/products?storeId=" + shopB!.id + "&enterpriseId=" + other, scoped.key)).status).toBe(400)
      const forbiddenGrant = await setOpenConnectionScopes(scoped.id, [stockReadScope], [{ storeId: foreign!.id, action: "temu_list_products" }])
      expect(forbiddenGrant.ok).toBe(false)
      expect((await products(shopA!.id)).items[0]).not.toHaveProperty("warehouseStockQty")
      expect((await setOpenConnectionScopes(scoped.id, [stockReadScope], grants)).ok).toBe(true)
      expect((await products(shopA!.id)).items[0].warehouseStockQty).toBe(7)
      const catalog = makeOpenApi()
      const discovered = (await mcp(scoped.key, "tools/list")).payload.result.tools
      for (const clientTool of discovered.filter((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint)) {
        const name = clientTool.name as keyof typeof openActions
        const http = catalog.paths[openActions[name].path]!.get!
        const sharedInputs = Object.fromEntries(http.parameters!.map(p => [p.name, p.schema]))
        if (name === "temu_list_shipments") {
          expect(sharedInputs).not.toHaveProperty("expressDeliverySnSuffix")
          expect(clientTool.inputSchema.properties).toEqual({ ...sharedInputs, expressDeliverySnSuffix: expect.objectContaining({ type: "string" }) })
        } else expect(clientTool.inputSchema.properties).toEqual(sharedInputs)
        if (name === "temu_list_shipments" || name === "operations_get_receipt") {
          expect(clientTool.outputSchema).toEqual(z.toJSONSchema(outputSchema(name, "mcp")))
          expect(JSON.stringify(clientTool.outputSchema)).toContain(name === "temu_list_shipments" ? "expressBatchSn" : "logisticsSnapshots")
          continue
        }
        expect(clientTool.outputSchema).toEqual(http.responses["200"].content["application/json"].schema)
      }
      for (const action of temuActionNames) {
        if (openActions[action].method !== "GET") continue
        const input = { ...exampleInputs[action], storeId: shopB!.id }
        const url = openActions[action].path.slice(1) + "?" + new URLSearchParams(Object.entries(input).map(([key,value]) => [key, String(value)]))
        const response = await read(url, scoped.key)
        expect(response.status, action).toBe(200)
        expect(outputSchema(action).safeParse(await response.json()).success, action).toBe(true)
      }
      const call = await mcp(scoped.key, "tools/call", { name: "temu_get_overview", arguments: { storeId: shopB!.id } })
      expect(call.payload.result.structuredContent.data).toMatchObject({ productCount: 1, storeId: shopB!.id })
      const overview = async () => (await (await read("temu/overview", scoped.key)).json()).data
      expect(await overview()).toMatchObject({ storeId: null, storeIds: [shopB!.id], productCount: 1 })
      await setOpenConnectionScopes(scoped.id, [stockReadScope], [...grants, { storeId: shopA!.id, action: "temu_get_overview" }])
      const combined = await overview()
      expect(combined.storeIds.sort()).toEqual([shopA!.id, shopB!.id].sort())
      // Mirrored SKCs retain the same deduplication and aggregation semantics as the workbench.
      expect(combined.cards.todaySales.value).toBeGreaterThan(0)
      await setOpenConnectionScopes(scoped.id, [stockReadScope], grants)
      expect((await overview()).storeIds).toEqual([shopB!.id])
      expect((await listOpenCalls({ requestId: call.requestId, storeId: shopB!.id })).rows[0]).toMatchObject({ storeName: shopB!.name, action: "temu_get_overview" })
      expect((await listOpenCalls({ requestId: call.requestId, storeId: shopA!.id })).rows).toEqual([])
      await db.insert(temuProducts).values([
        { storeId: shopA!.id, productSkcId: "1002", productId: "200", skcStatus: 0, mainImageCosUrl: referenceImage.url },
        { storeId: shopA!.id, productSkcId: "1003", productId: "300", skcStatus: 1, removeStatus: 1 },
        { storeId: shopA!.id, productSkcId: "1004", productId: "400", skcStatus: 32 },
      ])
      await db.insert(temuSkuMaps).values({ storeId: shopA!.id, skcId: "1002", skuId: "9003" })
      const offSale = await find(shopA!.id, "saleStatus=off&skuId=9003")
      expect(offSale).toMatchObject({ total: 1, items: [{ skcId: "1002", mappedSkuIds: ["9003"], skus: [] }] })
      const image = new URL(offSale.items[0].imageUrl)
      const response = await getUpload(new Request(image), { params: Promise.resolve({ path: image.pathname.slice("/uploads/".length).split("/") }) })
      expect(response.status).toBe(200)
      expect(Buffer.from(await response.arrayBuffer()).equals(referenceBytes)).toBe(true)
      const imageFilter = and(eq(temuProducts.storeId, shopA!.id), eq(temuProducts.productSkcId, "1002"))
      await db.update(temuProducts).set({ mainImageCosSource: "https://img.example.invalid/old.jpg",
        mainImageUrl: "https://img.example.invalid/new.jpg" }).where(imageFilter)
      invalidateTemuCache(own, shopA!.id)
      const queryBySku = () => find(shopA!.id, "saleStatus=off&skuId=9003")
      expect(await queryBySku()).toMatchObject({ items: [{ imageUrl: "https://img.example.invalid/new.jpg" }] })
      await db.update(temuProducts).set({ mainImageUrl: null }).where(imageFilter)
      invalidateTemuCache(own, shopA!.id)
      expect(await queryBySku()).toMatchObject({ items: [{ imageUrl: null }] })
      for (const skcId of ["1003", "1004"]) {
        expect(await find(shopA!.id, "saleStatus=unknown&skcId=" + skcId)).toMatchObject({ total: 1 })
        expect(await find(shopA!.id, "saleStatus=off&skcId=" + skcId)).toMatchObject({ total: 0 })
      }
      await db.update(temuStores).set({ enabled: false }).where(eq(temuStores.id, shopB!.id))
      expect((await read("temu/products?storeId=" + shopB!.id, scoped.key)).status).toBe(403)
      expect((await mcp(scoped.key, "tools/list")).payload.result.tools.map((t: {name: string}) => t.name)).not.toContain("temu_get_overview")
    } finally {
      await deleteObjects([referenceImage.url])
      await redis.del("hanxing:open:" + scoped.id + ":rate")
      session.id = admin
      await updateModulesAction({ enterpriseId: own, modules: ["inventory", "open_platform"] })
      session.id = owner
    }
  })
  it("两种客户端按明确今日标记跨页筛单，按北京时间和业务单号取质检及退供详情", { timeout: 45_000 }, async () => {
    session.id = admin
    await updateModulesAction({ enterpriseId: own, modules: ["open_platform", "inventory", "temu", "temu_purchase", "temu_qc", "temu_return", "temu_ship"] })
    session.id = owner
    const [app] = await db.insert(temuApps).values({ enterpriseId: own, name: "只读查询验收", appKey: "open-query-fixture",
      appSecretEncrypted: encryptTemuSecret("fixture-secret") }).returning()
    const token = "fixture-" + randomUUID()
    const [shop] = await db.insert(temuStores).values({ enterpriseId: own, name: "查询验收店", mallType: "full",
      appId: app!.id, tokenState: "active", accessTokenEncrypted: encrypt(token) }).returning()
    const storeId = shop!.id
    await db.insert(temuProducts).values({ storeId, productSkcId: "111", productId: "333", productSn: "TEST-CODE" })
    await db.insert(temuSkuMaps).values({ storeId, skcId: "111", skuId: "222" })
    await db.insert(temuShipOrders).values({ storeId, supplierId: 12345, deliveryOrderSn: "SHIP-1", expressDeliverySn: "TRACK-1",
      status: 0, contentHash: randomUUID(), capturedAt: new Date() })
    const tools = ["temu_list_purchase_orders", "temu_list_inspections", "temu_list_returns", "temu_list_shipments"] as const
    const connection = await createOpenConnection({ name: "只读履约", scopes: [], storeGrants: tools.map(action => ({ storeId, action })) })
    if (!connection.ok) throw Error(connection.error)
    const purchaseRows = Array.from({ length: 201 }, (_, i) => ({
      subPurchaseOrderSn: "P-" + i, status: 1, stockingType: i === 2 ? undefined : 0,
      todayCanDeliver: i === 0 ? false : i === 200 ? true : undefined,
      productSkcId: "111", skuQuantityDetailList: [{ productSkuId: "222" }],
    }))
    const requests: Record<string, unknown>[] = []
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (body.access_token !== token) throw Error("测试仅接受本例虚构凭证")
      requests.push(body)
      const page = Number(body.pageNo ?? 1)
      const exceptionList = Array.isArray(body.purchaseNo) && body.purchaseNo.includes("EXCEPTIONS")
      const qcDetail = (result: number, time?: number, qcType = 1) => ({ qcType, qcDetail: { qcResult: result, qcEndTime: time } })
      if (body.type === "bg.goods.qualityinspectiondetail.get" && body.qcBillId === 84) {
        return Response.json({ success: false, errorCode: 4000000, errorMsg: "fixture unavailable" })
      }
      const expandedReturn = body.returnSupplierPackageNo === "PKG-TEST" ||
        [body.expressDeLiverySns, body.returnSupplierPackageNos].some(v => Array.isArray(v) && (v.includes("TRACK-TEST") || v.includes("PKG-TEST")))
      const replies: Record<string, unknown> = {
        "bg.glo.purchaseorder.get": Array.isArray(body.statusList) && body.statusList.includes(2) ? { subOrderForSupplierList: [purchaseRows[0]] }
          : Array.isArray(body.statusList) && body.statusList.includes(4) ? { total: 51, subOrderForSupplierList: page === 6 ? [purchaseRows[200]] : [] }
          : { total: 201, subOrderForSupplierList: purchaseRows.slice((page - 1) * 10, page * 10) },
        "bg.goods.qualityinspection.get": exceptionList ? { total: 21, skuList: [81,81,82,83,84,null].map((qcBillId, i) =>
          ({ qcBillId, productSkuId: String(801 + i), productSkcId: "111", purchaseNo: "EXCEPTIONS" })) } : { total: 1, skuList: [{ qcBillId: 8, productSkcId: "111", productSkuId: "222", spuId: "333", spec: "蓝色" }] },
        "bg.goods.qualityinspectiondetail.get": body.qcBillId === 81 ? { historyVOS: [qcDetail(2, 1000)] } :
          body.qcBillId === 82 ? { historyVOS: [qcDetail(1,2000,3),qcDetail(2,1000)] } :
          body.qcBillId === 83 ? { historyVOS: [qcDetail(1,1000),qcDetail(2,1000)] } : { historyVOS: [{ qcBillNo: "QC-1", qcDetail: { flawDTOList: [{ flawDesc: "色差", attachments: ["https://example.invalid/qc.jpg"] }] } }] },
        "bg.refund.returnpackage.get": expandedReturn ? { total: 2, openReturnPackageDTOS: [
          { returnSupplierPackageNo: "PKG-TEST", expressDeLiverySn: "TRACK-TEST", purchaseSubOrderSn: "PURCHASE-TEST", returnSupplierQuantity: 5 },
          { returnSupplierPackageNo: "PKG-OTHER", expressDeLiverySn: "TRACK-OTHER" },
        ] } : { total: 1, openReturnPackageDTOS: [{ returnSupplierPackageNo: "PKG-1", expressDeLiverySn: "TRACK-1", returnSupplierReasonDesc: "质量问题" }] },
        "bg.refund.returnpackagedetail.get": expandedReturn ? { returnPackageInfos: [
          { productSkcId: "111", mainSaleSpec: "S", returnSupplierQuantity: 3 }, { productSkcId: "111", mainSaleSpec: "M", returnSupplierQuantity: 2 },
        ] } : { returnPackageInfos: [{ productSkcId: "111", mainSaleSpec: "蓝色" }] },
        "bg.refund.returnpackagelist.get": Array.isArray(body.returnSupplierPackageNos) && body.returnSupplierPackageNos.includes("MULTI")
          ? { total: 21, packageDetailDTOList: page === 1 ? Array.from({ length: 20 }, () => ({ productSkuId: "444" })) : [{ productSkuId: "222", productSpuId: "333" }] }
          : { total: 1, packageDetailDTOList: [{ productSkuId: "222", productSpuId: "333", packageSn: "PKG-1" }] },
      }
      return Response.json({ success: true, errorCode: 1000000, result: replies[String(body.type)] })
    })
    const query = async (path: string, params: string) => {
      const response = await read("temu/" + path + "?storeId=" + storeId + "&" + params, connection.key)
      expect(response.status).toBe(200)
      return (await response.json()).data
    }
    try {
      const yes = "stockingType=0&deliveryToday=yes&skuId=222"
      expect(await query("purchase-orders", yes)).toMatchObject({ total: 201, sourceTotal: 201, items: [], scannedCount: 200, nextPage: 2 })
      const next = await mcp(connection.key, "tools/call", { name: "temu_list_purchase_orders",
        arguments: { storeId, page: 2, stockingType: 0, deliveryToday: "yes", skuId: "222" } })
      expect(next.payload.result.structuredContent.data).toMatchObject({ nextPage: null, items: [{
        subPurchaseOrderSn: "P-200", stockingTypeLabel: "常规备货", todayCanDeliver: true }] })
      expect(await query("purchase-orders", "deliveryToday=no")).toMatchObject({ items: [{ subPurchaseOrderSn: "P-0", todayCanDeliver: false }] })
      expect(await query("purchase-orders", "deliveryToday=unknown&subPurchaseOrderSn=P-2")).toMatchObject({
        items: [{ stockingTypeRaw: null, stockingTypeLabel: null, todayCanDeliver: null }] })
      expect(await query("purchase-orders", "stockingType=0&subPurchaseOrderSn=P-2")).toMatchObject({ items: [] })
      expect(await query("purchase-orders", "status=shipped")).toMatchObject({ sourceTotal: null, scannedCount: 1, nextPage: null })
      expect(await query("purchase-orders", "status=closed&deliveryToday=yes")).toMatchObject({ sourceTotal: 51, nextPage: null,
        items: [{ subPurchaseOrderSn: "P-200" }] })
      const discovered = (await mcp(connection.key, "tools/list")).payload.result.tools
      const purchase = discovered.find((tool: { name: string }) => tool.name === "temu_list_purchase_orders")
      expect(purchase.inputSchema.properties.deliveryToday.description).toContain("明确 true")
      expect(purchase.outputSchema.properties.data.properties.items.items.properties.todayCanDeliver.description).toContain("null 未知")
      for (const days of [1, 7, 30]) {
        const q = await query("inspections", "days=" + days + "&skuId=222&skcId=111&purchaseNo=P-1&result=2")
        const ret = await query("returns", "days=" + days + "&expressDeliverySn=TRACK-1&returnSupplierPackageNo=PKG-1&expand=products")
        const today = toBjDay(new Date()), start = Date.parse(today + "T00:00:00+08:00") - (days - 1) * BJ_DAY_MS
        expect(q).toMatchObject({ dateRange: { dateFrom: toBjDay(new Date(start)), dateTo: today }, items: [{ spuId: "333", spec: "蓝色" }] })
        expect(q).toMatchObject({ sourceTotal: 1, resultFilter: 2, items: [{ skuQcResult: null }] })
        expect(ret).toMatchObject({ dateRange: { dateFrom: q.dateRange.dateFrom, dateTo: q.dateRange.dateTo, startAt: q.dateRange.startAt },
          items: [{ expressDeliverySn: "TRACK-1", returnSupplierReasonDesc: "质量问题",
          products: [{ productSkcId: "111", mainSaleSpec: "蓝色" }] }] })
        const qc = requests.findLast(x => x.type === "bg.goods.qualityinspection.get")
        expect(qc).toMatchObject({ qcResultUpdateTimeBegin: start, skuIdList: [222], skcIdList: [111], purchaseNo: ["P-1"], skuQcResult: 2 })
        expect(Number(qc?.qcResultUpdateTimeEnd)).toBeLessThanOrEqual(Date.now())
        expect(Date.parse(q.dateRange.endAt)).toBe(qc?.qcResultUpdateTimeEnd)
        expect(requests.findLast(x => x.type === "bg.refund.returnpackage.get")).toMatchObject({ outboundTimeStart: start,
          outboundTimeEnd: Date.parse(ret.dateRange.endAt), expressDeLiverySns: ["TRACK-1"] })
      }
      const beforeDetails = requests.length
      const anomalies = await query("inspections", "view=exceptions&purchaseNo=EXCEPTIONS")
      expect(anomalies.nextPage).toBe(2)
      expect(anomalies.items.map((row: { verification: { status: string } }) => row.verification.status))
        .toEqual(["failed","failed","passed","pending_verification","pending_verification","pending_verification"])
      expect(anomalies.items[0]).toMatchObject({ skuQcResult: null, verification: { level: "bill", evidenceAt: 1000 } })
      expect(requests.slice(beforeDetails).filter(call => call.type === "bg.goods.qualityinspectiondetail.get" && call.qcBillId === 81)).toHaveLength(1)
      for (const search of ["expressDeliverySn=TRACK-TEST","returnSupplierPackageNo=PKG-TEST"]) {
        expect(await query("returns", "expand=products&" + search)).toMatchObject({ items: [{ returnSupplierPackageNo: "PKG-TEST", purchaseSubOrderSn: "PURCHASE-TEST",
          products: [{ mainSaleSpec: "S", returnSupplierQuantity: 3 },{ mainSaleSpec: "M", returnSupplierQuantity: 2 }] }] })
      }
      expect(requests.some(call => call.type === "bg.refund.returnpackagedetail.get" && call.returnSupplierPackageNo === "PKG-OTHER")).toBe(false)
      expect(await query("inspections", "qcBillId=8")).toMatchObject({ detail: { qcBillId: 8,
        histories: [{ flaws: [{ desc: "色差", images: ["https://example.invalid/qc.jpg"] }] }] } })
      expect(await query("returns", "view=skus&days=30&returnSupplierPackageNo=PKG-1")).toMatchObject({ view: "skus", items: [{ productSkuId: "222", productSpuId: "333" }] })
      const stockRowQuery = "view=skus&days=7&skuId=222&skcId=111&spuId=333&productCode=TEST-CODE&returnSupplierPackageNo=MULTI"
      expect(await query("returns", stockRowQuery)).toMatchObject({ sourceTotal: 21, scannedCount: 20, nextPage: 2, items: [] })
      expect(await query("returns", stockRowQuery + "&page=2")).toMatchObject({ nextPage: null, items: [{ productSn: "TEST-CODE", productSkcId: "111" }] })
      expect(await query("inspections", "days=1&spuId=333&productCode=TEST-CODE")).toMatchObject({ nextPage: null, items: [{ spuId: "333", productSn: "TEST-CODE" }] })
      expect(await query("inspections", "days=1&spuId=999")).toMatchObject({ sourceTotal: 1, scannedCount: 1, items: [] })
      expect((await read("temu/returns?storeId=" + storeId + "&view=skus&expressDeliverySn=TRACK-1", connection.key)).status).toBe(400)
      expect((await read("temu/returns?storeId=" + storeId + "&expressDeliverySn=A,B", connection.key)).status).toBe(400)
      await query("returns", "days=7")
      await query("returns", "days=7&expressDeliverySn=-")
      expect(requests.findLast(r => r.type === "bg.refund.returnpackage.get")).toMatchObject({ expressDeLiverySns: ["-"] })
      expect(await query("shipments", "expressDeliverySn=TRACK-1")).toMatchObject({ total: 1, items: [{ deliveryOrderSn: "SHIP-1", expressDeliverySn: "TRACK-1" }] })
    } finally {
      vi.unstubAllGlobals()
      await redis.del("hanxing:open:" + connection.id + ":rate")
      session.id = admin
      await updateModulesAction({ enterpriseId: own, modules: ["inventory", "open_platform"] })
      session.id = owner
    }
  })
  it("TEMU 写入经过真实工具入口和队列，回执、库存与授权保持一致", async () => {
    session.id = admin
    await updateModulesAction({ enterpriseId: own, modules: ["inventory", "open_platform", "temu", "temu_products", "temu_ship", "temu_purchase", "temu_publish"] })
    session.id = owner
    const [app, mirrorApp] = await db.insert(temuApps).values([
      { enterpriseId: own, name: "MCP 模拟 TEMU 网关", appKey: "open-write-fixture", appSecretEncrypted: encryptTemuSecret("test-secret") },
      { enterpriseId: own, name: "镜像店铺应用", appKey: "open-write-mirror", appSecretEncrypted: encryptTemuSecret("test-secret") },
    ]).returning()
    const token = "only-test-" + randomUUID()
    const [store, ungranted, foreign] = await db.insert(temuStores).values([
      { enterpriseId: own, name: "MCP 写入店", mallType: "full", appId: app!.id, tokenState: "active", accessTokenEncrypted: encrypt(token) },
      { enterpriseId: own, name: "无写入授权店", mallType: "full", appId: mirrorApp!.id, tokenState: "active", accessTokenEncrypted: encrypt(token) },
      { enterpriseId: other, name: "他企业店" },
    ]).returning()
    const storeId = store!.id
    const stockCode = "MCP-WRITE"
    const [product] = await db.insert(inventoryProducts).values({ enterpriseId: own, productCode: stockCode, name: "MCP 履约测试品" }).returning()
    await db.insert(inventoryStocks).values({ enterpriseId: own, warehouseId, productId: product!.id, qty: 10 })
    await db.insert(temuProducts).values({ storeId, productSkcId: "100100", productId: "1001", productSn: stockCode, productName: "测试货品" })
    await db.insert(temuSkuMaps).values({ storeId, skcId: "100100", skuId: "100101" })

    const imageUrls = exampleInputs.temu_update_carousel.imageUrls
    const template = await createPublishTemplateAction({
      name: "测试用品模板",
      categoryChain: [{ catId: 1464, catName: "宠物用品", isLeaf: false }, { catId: 1466, catName: "鸟笼", isLeaf: true }],
      attributes: [{ templatePid: 937018, pid: 1, refPid: 12, propName: "材质", vid: 410, propValue: "木材", valueUnit: "" }],
      specConfig: { parentSpecId: 1001, parentSpecName: "颜色", specName: "灰色" },
      defaults: {
        title: "测试新品", imageUrls, declaredPriceFen: 1999, extCode: stockCode, countryShortName: "CN", region2Id: 43000000000006,
        weightMg: 2_000_000, volumeMm: { len: 400, width: 300, height: 200 }, isSensitive: 0, sensitiveTypes: [],
      },
    })
    if (!template.ok) throw Error(template.error)

    const actions = Object.keys(temuWriteActions) as TemuWriteAction[]
    const appGrants = [...actions, "temu_list_shipments" as const].map(action => ({ appId: app!.id, action }))
    const writer = await createOpenConnection({ name: "TEMU 写入助手", scopes: [], appGrants })
    if (!writer.ok) throw Error(writer.error)
    const png = testPng()
    const purchaseSn = "WB-OPEN-WRITE"
    const shipmentSn = "FH-OPEN-WRITE"
    const batchSn = "EB-OPEN-WRITE"
    const upstream = "TEMU-TEST-REQUEST"
    const video = { vid: "open-video", coverUrl: imageUrls[0], videoUrl: "https://video.temu.com/example.mp4", width: 800, height: 800 }
    let shipmentStatus = 0
    let loseCreateReceipt = false
    let packingFailure: "timeout" | "temporary" | "rejected" | undefined
    const calls: Array<Record<string, unknown>> = []
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!init?.body && imageUrls.includes(url)) return new Response(png, { headers: { "Content-Type": "image/png" } })
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (body.access_token !== token) throw Error("测试禁止发送任何真实凭证")
      calls.push(body)
      if (body.type === "bg.shiporderv3.create" && loseCreateReceipt) throw new DOMException("模拟建单超时", "AbortError")
      if (body.type === "bg.shiporder.packing.send") {
        if (packingFailure === "timeout") throw new DOMException("模拟连接中断", "AbortError")
        if (packingFailure === "temporary" || packingFailure === "rejected") {
          return Response.json({ success: false, errorCode: packingFailure === "temporary" ? 1000001 : 2000000, requestId: upstream, errorMsg: "模拟错误" })
        }
        shipmentStatus = 2
      }
      const requestedShipments = Array.isArray(body.deliveryOrderSnList) ? body.deliveryOrderSnList : []
      const responses: Record<string, unknown> = {
        "bg.glo.purchaseorder.apply": { purchaseOrderSn: purchaseSn },
        "bg.glo.shiporder.staging.add": { joinErrorList: [] },
        "bg.mall.address.get": [{ id: 101, addressLabel: "测试发货地址", isDefault: true }],
        "bg.shiporder.receiveaddressv2.get": { subPurchaseReceiveAddressGroups: [{
          subWarehouseId: 601, subPurchaseOrderSnList: [purchaseSn],
          receiveAddressInfo: { receiverName: "模拟收货仓", phone: "00000000000", provinceName: "浙江", cityName: "义乌",
            districtName: "测试区", detailAddress: "模拟地址", provinceCode: 33, cityCode: 3301, districtCode: 330101 },
        }] },
        "bg.shiporderv3.create": { deliveryOrders: [{ deliveryOrderSn: shipmentSn }] },
        "bg.shiporderv2.get": { list: requestedShipments.filter(sn => sn === shipmentSn).map(() => ({
          deliveryOrderSn: shipmentSn, subPurchaseOrderSn: purchaseSn, supplierId: 401, productSkcId: 100100, skcExtCode: stockCode,
          status: shipmentStatus, deliveryAddressId: 101, subWarehouseId: 601, deliverPackageNum: 1, deliverSkcNum: 6,
          packageDetailList: [{ productSkuId: 100101, skuNum: 6 }], deliveryOrderCreateTime: Date.now(), isPrintBoxMark: true,
          ...(shipmentStatus === 2 ? { expressBatchSn: batchSn, deliverTime: Date.now() } : {}),
        })) },
        "bg.shiporder.packing.send": { expressBatchSn: batchSn },
        "bg.glo.goods.spec.create": { specId: 201 },
        "bg.goods.image.upload.global": { imageUrl: imageUrls[0] },
        "bg.glo.goods.add": { productId: 22002, productSkcList: [], productSkuList: [] },
        "bg.glo.goods.edit.pictures.submit": {},
        "bg.goods.big.video.upload.result.get.global": video,
      }
      const result = responses[String(body.type)]
      if (result === undefined) throw Error("模拟网关未配置 " + String(body.type))
      return Response.json({ success: true, requestId: upstream, result })
    })

    const submit = (action: TemuWriteAction, args: object) => post(temuWriteActions[action].path.slice(1), writer.key, args)
    const drain = async (workers = 1) => {
      session.id = ""
      try {
        await Promise.all(Array.from({ length: workers }, () => processOpenTemuQueueOnce(own)))
      } finally {
        session.id = owner
      }
    }
    const input = (action: TemuWriteAction, overrides: object = {}) => ({ ...exampleInputs[action], storeId, operationId: randomUUID(), ...overrides })
    const receipt = async (operationId: string) => {
      const response = await read("operations/receipt?operationId=" + operationId, writer.key)
      expect(response.status).toBe(200)
      return (await response.json()).data
    }
    const complete = async (action: TemuWriteAction, overrides?: object) => {
      const args = input(action, overrides)
      expect((await submit(action, args)).status, action).toBe(202)
      await drain()
      const done = await receipt(args.operationId)
      expect(done, action).toMatchObject({ storeId, state: "succeeded", action, receipt: { upstreamRequestId: upstream, phase: "accepted" } })
      return done.receipt
    }
    const writeCount = (type: string) => calls.filter(body => body.type === type).length

    try {
      const stock = input("temu_apply_stocking")
      expect((await submit("temu_apply_stocking", { ...stock, storeId: ungranted!.id })).status).toBe(403)
      expect((await submit("temu_apply_stocking", { ...stock, storeId: foreign!.id })).status).toBe(403)
      const started = await mcp(writer.key, "tools/call", { name: "temu_apply_stocking", arguments: stock })
      expect(started.payload.result.structuredContent.data).toMatchObject({ operationId: stock.operationId, state: "pending" })
      expect((await receipt(stock.operationId)).receipt.phase).toBe("queued")
      expect((await submit("temu_apply_stocking", stock)).status).toBe(202)
      expect((await submit("temu_apply_stocking", { ...stock, quantity: 99 })).status).toBe(409)
      await drain(2)
      expect(writeCount("bg.glo.purchaseorder.apply")).toBe(1)
      expect((await receipt(stock.operationId)).receipt).toMatchObject({ purchaseOrderSn: purchaseSn, upstreamRequestId: upstream })
      expect((await submit("temu_apply_stocking", stock)).status).toBe(200)
      const logs = await listOpenCalls({ operationId: stock.operationId, requestId: started.requestId })
      expect(logs.rows[0]).toMatchObject({ operationId: stock.operationId, storeId, status: 202, operationState: "succeeded", operationReceipt: { purchaseOrderSn: purchaseSn } })
      const [saved] = await db.select().from(openOperations).where(eq(openOperations.operationId, stock.operationId))
      expect(saved?.payload).toBeNull()

      expect(await complete("temu_stage_purchase_orders", { subPurchaseOrderSns: [purchaseSn] })).toMatchObject({ joined: [purchaseSn] })
      expect(await complete("temu_create_ship_order", {
        order: { ...exampleInputs.temu_create_ship_order.order, subPurchaseOrderSn: purchaseSn },
      })).toMatchObject({ deliveryOrderSns: [shipmentSn] })
      expect(await complete("temu_confirm_shipment", { deliveryOrderSns: [shipmentSn] })).toMatchObject({
        expressBatchSn: batchSn, shipmentSnapshots: [{ deliveryOrderSn: shipmentSn, status: 2, confirmed: true }],
      })
      const [balance] = await db.select().from(inventoryStocks).where(eq(inventoryStocks.productId, product!.id))
      expect(balance?.qty).toBe(4)
      const again = input("temu_confirm_shipment", { deliveryOrderSns: [shipmentSn] })
      expect((await submit("temu_confirm_shipment", again)).status).toBe(202)
      await drain()
      expect(await receipt(again.operationId)).toMatchObject({ state: "rejected", error: { code: "shipment_already_submitted" } })
      expect(writeCount("bg.shiporder.packing.send")).toBe(1)

      // 明确成功后可继续拆单。下一次丢失回执后，即使换 operationId 也不能重发。
      loseCreateReceipt = true
      const splitOrder = { order: { ...exampleInputs.temu_create_ship_order.order, subPurchaseOrderSn: purchaseSn } }
      const split = input("temu_create_ship_order", splitOrder)
      expect((await submit("temu_create_ship_order", split)).status).toBe(202)
      await drain()
      expect(await receipt(split.operationId)).toMatchObject({ state: "uncertain" })
      const retry = input("temu_create_ship_order", splitOrder)
      expect((await submit("temu_create_ship_order", retry)).status).toBe(202)
      await drain()
      expect(await receipt(retry.operationId)).toMatchObject({ state: "rejected", error: { code: "shipment_creation_in_progress" } })
      expect(writeCount("bg.shiporderv3.create")).toBe(2)

      expect(await complete("temu_publish_from_template", { templateId: template.id })).toMatchObject({ productId: "22002" })
      expect(calls.find(body => body.type === "bg.glo.goods.add")).toMatchObject({ productName: "模板示例新品" })
      expect(await complete("temu_update_carousel")).toMatchObject({ productId: "1001", imageCount: 5, mediaStatus: "submitted" })
      expect(await complete("temu_update_video", { vid: video.vid })).toMatchObject({ productId: "1001", vid: video.vid, slot: "detail" })
      expect(calls.filter(body => body.type === "bg.glo.goods.edit.pictures.submit")[1]).toMatchObject({
        productId: "1001", productDetailVideoReqList: [video],
      })

      for (const [index, mode] of (["rejected", "temporary", "timeout"] as const).entries()) {
        const deliveryOrderSn = "FH-UNCONFIRMED-" + index
        await db.insert(temuShipOrders).values({ storeId, deliveryOrderSn, supplierId: 401, status: 0,
          contentHash: randomUUID(), capturedAt: new Date(), deliveryAddressId: 101, factoryDirect: true })
        const args = input("temu_confirm_shipment", { deliveryOrderSns: [deliveryOrderSn] })
        packingFailure = mode
        expect((await submit("temu_confirm_shipment", args)).status).toBe(202)
        await drain()
        const observed = await receipt(args.operationId)
        expect(observed).toMatchObject({ state: mode === "rejected" ? "rejected" : "uncertain", receipt: { deliveryOrderSns: [deliveryOrderSn] } })
        expect((await submit("temu_confirm_shipment", args)).status).toBe(200)
        if (mode !== "rejected") {
          const duplicate = input("temu_confirm_shipment", { deliveryOrderSns: [deliveryOrderSn] })
          expect((await submit("temu_confirm_shipment", duplicate)).status).toBe(202)
          await drain()
          expect(await receipt(duplicate.operationId)).toMatchObject({ state: "rejected", error: { code: "shipment_already_submitted" } })
          await db.insert(temuShipOrders).values({ storeId: ungranted!.id, deliveryOrderSn, status: 0,
            contentHash: randomUUID(), capturedAt: new Date(), deliveryAddressId: 101, factoryDirect: true })
          expect(await sendPackingAction({ store: ungranted!.id, deliveryOrderSns: [deliveryOrderSn], deliveryAddressId: 101,
            payload: exampleInputs.temu_confirm_shipment.payload, factoryDirect: true }))
            .toMatchObject({ ok: false, code: "shipment_already_submitted" })
        }
        expect(writeCount("bg.shiporder.packing.send")).toBe(index + 2)
      }

      const disabledJob = input("temu_apply_stocking")
      expect((await submit("temu_apply_stocking", disabledJob)).status).toBe(202)
      expect(await setOpenConnectionEnabled(writer.id, false)).toEqual({ ok: true })
      await drain()
      expect(writeCount("bg.glo.purchaseorder.apply")).toBe(1)
      expect(await setOpenConnectionEnabled(writer.id, true)).toEqual({ ok: true })
      expect(await receipt(disabledJob.operationId)).toMatchObject({ state: "rejected", error: { code: "store_permission_denied" } })

      const pending = input("temu_apply_stocking")
      expect((await submit("temu_apply_stocking", pending)).status).toBe(202)
      expect((await updateOpenGrantMatrix([{
        kind: "temu-app", connectionId: writer.id, appId: app!.id, action: "temu_apply_stocking", granted: false,
      }])).ok).toBe(true)
      await drain()
      expect(writeCount("bg.glo.purchaseorder.apply")).toBe(1)
      expect((await read("operations/receipt?operationId=" + stock.operationId, writer.key)).status).toBe(403)
      const [denied] = await db.select().from(openOperations).where(eq(openOperations.operationId, pending.operationId))
      expect(denied).toMatchObject({ state: "rejected", payload: null, error: { code: "store_permission_denied" } })
      expect(JSON.stringify(logs)).not.toContain(token)

      expect(await updateOpenGrantMatrix([{
        kind: "temu-app", connectionId: writer.id, appId: app!.id, action: "temu_apply_stocking", granted: true,
      }])).toEqual({ ok: true })
      const deletedJob = input("temu_apply_stocking")
      expect((await submit("temu_apply_stocking", deletedJob)).status).toBe(202)
      expect(await deleteOpenConnection(writer.id)).toEqual({ ok: true })
      await drain()
      expect(writeCount("bg.glo.purchaseorder.apply")).toBe(1)
      const removedLogs = await listOpenCalls({ connectionId: writer.id, operationId: deletedJob.operationId })
      expect(removedLogs.rows[0]).toMatchObject({ operationState: "rejected", operationError: { code: "store_permission_denied" } })
    } finally {
      vi.unstubAllGlobals()
      await redis.del("hanxing:open:" + writer.id + ":rate")
      session.id = admin
      await updateModulesAction({ enterpriseId: own, modules: ["inventory", "open_platform"] })
      session.id = owner
    }
  }, 75_000)
  it("自研应用授权随启用店铺生效，旧授权在明确调整前维持原范围", async () => {
    session.id = admin
    await updateModulesAction({ enterpriseId: own, modules: ["open_platform", "temu", "temu_products"] })
    session.id = owner
    const [app, separateApp, foreignApp, disabledApp] = await db.insert(temuApps).values([
      { enterpriseId: own, name: "应用授权主体" }, { enterpriseId: own, name: "独立主体" },
      { enterpriseId: other, name: "他企业应用" }, { enterpriseId: own, name: "已停用应用", enabled: false },
    ]).returning({ id: temuApps.id })
    const [legacyStore, peer, separateStore, demo, inactive] = await db.insert(temuStores).values([
      { enterpriseId: own, appId: app!.id, name: "已有授权店" },
      { enterpriseId: own, appId: app!.id, name: "同应用店" },
      { enterpriseId: own, appId: separateApp!.id, name: "独立应用店" },
      { enterpriseId: own, name: "演示店", isDemo: true },
      { enterpriseId: own, appId: app!.id, name: "停用店", enabled: false },
    ]).returning({ id: temuStores.id })
    const action = "temu_list_products" as const
    const legacy = [legacyStore!, demo!].map(store => ({ storeId: store.id, action }))
    const created = await createOpenConnection({ name: "兼容旧授权", scopes: [], storeGrants: legacy })
    if (!created.ok) throw Error(created.error)
    const change = { kind: "temu-app", connectionId: created.id, appId: app!.id, action, granted: true } satisfies OpenGrantChange
    const connection = async () => (await listOpenConnections()).find(row => row.id === created.id)!
    const status = async (storeId: string) => (await read("temu/products?storeId=" + storeId, created.key)).status
    try {
      const options = await listOpenTemuAppOptions()
      expect(options.apps.find(option => option.id === app!.id)).toMatchObject({ storeCount: 2 })
      expect(options.apps.map(option => option.id)).not.toContain(foreignApp!.id)
      expect((await connection()).legacyAppGrants).toEqual(expect.arrayContaining([
        { appId: app!.id, action, storeCount: 1 }, { appId: null, action, storeCount: 1 },
      ]))
      expect(await status(legacyStore!.id)).toBe(200)
      expect(await status(peer!.id)).toBe(403)

      expect((await updateOpenGrantMatrix([change, { ...change, appId: foreignApp!.id }])).ok).toBe(false)
      expect((await updateOpenGrantMatrix([{ ...change, appId: disabledApp!.id }])).ok).toBe(false)
      expect((await updateOpenGrantMatrix([{ ...change, appId: null }])).ok).toBe(false)
      expect((await connection()).appGrants).toEqual([])
      expect((await updateOpenGrantMatrix([{ ...change, granted: false }])).ok).toBe(true)
      expect(await status(legacyStore!.id)).toBe(403)
      expect(await status(demo!.id)).toBe(200)
      expect((await updateOpenGrantMatrix([{ ...change, appId: null, granted: false }])).ok).toBe(true)
      expect(await status(demo!.id)).toBe(403)

      expect((await updateOpenGrantMatrix([change])).ok).toBe(true)
      const [addedLater] = await db.insert(temuStores).values({ enterpriseId: own, appId: app!.id, name: "后绑定的店" }).returning({ id: temuStores.id })
      const scope = await mcp(created.key, "tools/call", { name: "access_get_scope", arguments: {} })
      expect(scope.payload.result.structuredContent.data.stores.map((store: { id: string }) => store.id).sort())
        .toEqual([legacyStore!.id, peer!.id, addedLater!.id].sort())
      expect(await status(separateStore!.id)).toBe(403)
      expect(await status(inactive!.id)).toBe(403)
      expect(await status(addedLater!.id)).toBe(200)

      await db.update(temuApps).set({ enabled: false }).where(eq(temuApps.id, app!.id))
      expect(await status(addedLater!.id)).toBe(403)
      session.id = admin
      await updateModulesAction({ enterpriseId: own, modules: ["open_platform"] })
      session.id = owner
      expect((await listOpenTemuAppOptions()).apps.map(option => option.id)).toContain(app!.id)
      expect((await listOpenStoreOptions()).stores.map(store => store.id)).toContain(addedLater!.id)
      expect((await updateOpenGrantMatrix([{ ...change, granted: false }])).ok).toBe(true)
      expect((await connection()).appGrants).toEqual([])
    } finally {
      await redis.del("hanxing:open:" + created.id + ":rate")
      session.id = admin
      await updateModulesAction({ enterpriseId: own, modules: ["inventory", "open_platform"] })
      session.id = owner
    }
  }, 15_000)
  it("权限矩阵只修改提交的格子，并串行保存同一连接的并发授权", async () => {
    session.id = admin
    await updateModulesAction({ enterpriseId: own, modules: ["inventory", "open_platform", "temu", "temu_products"] })
    session.id = owner
    const [firstStore, secondStore, foreignStore] = await db.insert(temuStores).values([
      { enterpriseId: own, name: "矩阵旗舰店" }, { enterpriseId: own, name: "矩阵海外店" }, { enterpriseId: other, name: "其他企业矩阵店" },
    ]).returning({ id: temuStores.id })
    const first = await createOpenConnection({ name: "矩阵库存助手", scopes: [stockReadScope],
      storeGrants: [{ storeId: secondStore!.id, action: "temu_list_products" }] })
    const second = await createOpenConnection({ name: "矩阵经营日报", scopes: [] })
    if (!first.ok || !second.ok) throw Error("矩阵测试连接签发失败")

    const inbound = { kind: "stock", connectionId: first.id, scope: "inventory.inbound", granted: true } satisfies OpenGrantChange
    const firstQuery = { kind: "temu", connectionId: second.id, storeId: firstStore!.id, action: "temu_list_products", granted: true } satisfies OpenGrantChange
    const list = async (connectionId: string) => (await listOpenConnections()).find(connection => connection.id === connectionId)!

    try {
      expect((await updateOpenGrantMatrix([inbound, { ...inbound, connectionId: inbound.connectionId.toUpperCase() }])).ok).toBe(false)
      expect((await updateOpenGrantMatrix([inbound, { ...firstQuery, storeId: foreignStore!.id }])).ok).toBe(false)
      expect((await updateOpenGrantMatrix([inbound, { ...firstQuery, action: "temu_list_purchase_orders" }])).ok).toBe(false)
      expect((await list(first.id)).scopes).toEqual([stockReadScope])
      session.id = otherOwner
      expect((await updateOpenGrantMatrix([inbound])).ok).toBe(false)
      session.id = owner

      const outbound = { ...inbound, scope: "inventory.outbound" } satisfies OpenGrantChange
      const saved = await Promise.all([
        updateOpenGrantMatrix([inbound, { ...firstQuery, storeId: firstQuery.storeId.toUpperCase() }]),
        updateOpenGrantMatrix([outbound]),
      ])
      expect(saved.every(entry => entry.ok)).toBe(true)
      expect((await list(first.id)).scopes.sort()).toEqual([stockReadScope, "inventory.inbound", "inventory.outbound"].sort())
      expect((await list(first.id)).storeGrants).toEqual([{ storeId: secondStore!.id, action: "temu_list_products" }])
      expect((await list(second.id)).storeGrants).toEqual([{ storeId: firstStore!.id, action: "temu_list_products" }])
      expect((await read("temu/products?storeId=" + firstStore!.id, second.key)).status).toBe(200)
      expect((await read("temu/products?storeId=" + secondStore!.id, second.key)).status).toBe(403)

      await db.update(temuStores).set({ enabled: false }).where(eq(temuStores.id, firstStore!.id))
      expect((await updateOpenGrantMatrix([{ ...firstQuery, connectionId: first.id }])).ok).toBe(false)
      session.id = admin
      await updateModulesAction({ enterpriseId: own, modules: ["open_platform"] })
      session.id = owner
      expect((await listOpenStoreOptions()).stores.map(store => store.id)).toContain(firstStore!.id)
      expect((await updateOpenGrantMatrix([{ ...firstQuery, granted: false }, { ...inbound, granted: false }])).ok).toBe(true)
      expect((await updateOpenGrantMatrix([inbound])).ok).toBe(false)
      expect((await list(second.id)).storeGrants).toEqual([])
      expect((await list(first.id)).scopes).not.toContain("inventory.inbound")

      await revokeOpenConnection(second.id)
      expect((await updateOpenGrantMatrix([{ ...outbound, granted: false }, { ...firstQuery, granted: false }])).ok).toBe(false)
      expect((await list(first.id)).scopes).toContain("inventory.outbound")
    } finally {
      await redis.del("hanxing:open:" + second.id + ":rate")
      session.id = admin
      await updateModulesAction({ enterpriseId: own, modules: ["inventory", "open_platform"] })
      session.id = owner
    }
  })
  it("两种入口共享连接额度，超额请求会记入本企业日志", async () => {
    const bucket = "hanxing:open:" + id + ":rate"
    try {
      await redis.set(bucket, connectionLimit, "EX", 60)
      const result = await read("access", key)
      expect(result.status).toBe(429)
      expect(result.headers.get("retry-after")).toBe("60")
      expect((await mcp(key, "tools/list")).status).toBe(429)
    } finally { await redis.del(bucket) }
  })
  it("撤销后两种入口立即拒绝，历史和拒绝记录仍可追踪", async () => {
    session.id = owner
    expect((await revokeOpenConnection(id)).ok).toBe(true)
    expect((await read("access", key)).status).toBe(401)
    expect((await mcp(key, "tools/list")).status).toBe(401)
    const logs = await db.select().from(openCalls).where(and(eq(openCalls.connectionId, id), eq(openCalls.errorCode, "invalid_key")))
    expect(logs.length).toBeGreaterThanOrEqual(2)
  })
})
