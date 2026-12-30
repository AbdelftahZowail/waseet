#!/usr/bin/env node
/**
 * MCP bridge smoke — the gateway's remote MCP surface, no engine needed.
 *
 * Builds the real `McpServer` with a fake `toolCall` dep and drives it over a
 * throwaway HTTP listener, so every check is the actual wire behaviour the
 * engine sees: bearer auth, JSON-RPC envelope, tool catalogue and the
 * `_meta["ai.opencode/sessionID"]` → `toolCall` mapping.
 *
 *   npx tsc -p tsconfig.json && node scripts/mcp-smoke.mjs
 *
 * Exits non-zero on any failure.
 */

import { createServer } from "node:http"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const MCP_DIST = join(REPO_ROOT, "dist/core/mcp.js")

if (!existsSync(MCP_DIST)) {
  console.error(`FAIL  dist not built — missing ${MCP_DIST}`)
  console.error("      run: npx tsc -p tsconfig.json")
  process.exit(2)
}

const { McpServer } = await import(new URL(`file://${MCP_DIST}`).href)

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0

function pass(label, detail = "") {
  console.log(`PASS  ${label}${detail ? `  [${detail}]` : ""}`)
}

function fail(label, detail = "") {
  failures += 1
  console.log(`FAIL  ${label}${detail ? `  — ${detail}` : ""}`)
}

function check(ok, label, detail = "") {
  if (ok) pass(label, detail)
  else fail(label, detail)
  return ok
}

const TOKEN = "smoke-token-0123456789abcdef"

/** Every dep call the bridge made, in order. */
const calls = []

const server = new McpServer({
  toolCall: async (name, input) => {
    calls.push({ name, input })
    if (name === "channel_send") return { ok: true, ref: "msg_1", bot: "ada", room: "tg:1" }
    return { ok: false, error: "no bot is bound to this session" }
  },
  token: () => TOKEN,
})

const http = createServer((req, res) => {
  void server.handle(req, res)
})
await new Promise((done) => http.listen(0, "127.0.0.1", done))
const base = `http://127.0.0.1:${http.address().port}/mcp`

async function post(body, { token = TOKEN, raw = false, method = "POST" } = {}) {
  const headers = { "content-type": "application/json" }
  if (token !== null) headers.authorization = `Bearer ${token}`
  const res = await fetch(base, {
    method,
    headers,
    body: method === "GET" ? undefined : raw ? body : JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  if (text !== "") {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return { status: res.status, text, json }
}

const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })

// ---------------------------------------------------------------------------
// a) initialize
// ---------------------------------------------------------------------------

const init = await post(rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } }))
check(init.status === 200, "initialize → 200", String(init.status))
const initResult = init.json?.result ?? {}
check(initResult.protocolVersion === "2025-06-18", "initialize.protocolVersion", String(initResult.protocolVersion))
check(initResult.capabilities?.tools !== undefined, "initialize.capabilities.tools", JSON.stringify(initResult.capabilities))
check(initResult.serverInfo?.name === "waseet", "initialize.serverInfo.name", String(initResult.serverInfo?.name))
check(initResult.serverInfo?.version === "0.1.0", "initialize.serverInfo.version", String(initResult.serverInfo?.version))
check(init.json?.id === 1 && init.json?.jsonrpc === "2.0", "initialize echoes id + jsonrpc")

// ---------------------------------------------------------------------------
// b) notifications/initialized → 204, no body
// ---------------------------------------------------------------------------

const initialized = await post({ jsonrpc: "2.0", method: "notifications/initialized" })
check(initialized.status === 204, "notifications/initialized → 204", String(initialized.status))
check(initialized.text === "", "notifications/initialized has no body", JSON.stringify(initialized.text))

// ---------------------------------------------------------------------------
// c) tools/list — the five names + schemas
// ---------------------------------------------------------------------------

const list = await post(rpc(2, "tools/list", {}))
const tools = list.json?.result?.tools
check(Array.isArray(tools), "tools/list returns an array")
const byName = new Map((tools ?? []).map((tool) => [tool.name, tool]))
const names = (tools ?? []).map((tool) => tool.name)
const expected = [
  "channel_send",
  "bot_message",
  "remember",
  "room_info",
  "gateway_config",
  "sessions_list",
  "resume_session",
  "run_session",
  "runs_list",
  "send_file",
  "usage",
]
check(
  expected.every((name) => byName.has(name)) && names.length === expected.length,
  "tools/list advertises the full gateway tool set",
  names.join(","),
)

const send = byName.get("channel_send")
check(send?.inputSchema?.type === "object", "channel_send schema type")
check(send?.inputSchema?.required?.includes("text") === true, "channel_send requires text")
check(
  send?.inputSchema?.properties?.roomId === undefined,
  "channel_send has no roomId — the channel picks the lane",
)
check(send?.inputSchema?.additionalProperties === false, "channel_send closes its object")
check(send?.inputSchema?.properties?.stay?.type === "boolean", "channel_send has optional stay")

const runSession = byName.get("run_session")
check(
  JSON.stringify(runSession?.inputSchema?.required) === JSON.stringify(["prompt"]),
  "run_session requires prompt",
  JSON.stringify(runSession?.inputSchema?.required),
)
check(
  JSON.stringify(runSession?.inputSchema?.properties?.deliver?.enum) === JSON.stringify(["chat", "none"]),
  "run_session deliver enum is chat|none",
)
check(
  ["title", "model", "key"].every((field) => runSession?.inputSchema?.properties?.[field]?.type === "string"),
  "run_session has title, model and key",
)
check(runSession?.inputSchema?.additionalProperties === false, "run_session closes its object")
check(
  byName.get("runs_list")?.inputSchema?.additionalProperties === false,
  "runs_list closes its object",
)

const bot = byName.get("bot_message")
check(
  JSON.stringify(bot?.inputSchema?.required) === JSON.stringify(["to", "text", "mode"]),
  "bot_message requires to,text,mode",
  JSON.stringify(bot?.inputSchema?.required),
)
check(
  JSON.stringify(bot?.inputSchema?.properties?.mode?.enum) === JSON.stringify(["tell", "ask", "context"]),
  "bot_message mode enum is tell|ask|context",
)

const remember = byName.get("remember")
check(
  JSON.stringify(remember?.inputSchema?.properties?.scope?.enum) === JSON.stringify(["memory", "journal"]),
  "remember scope enum is memory|journal",
)

const room = byName.get("room_info")
check(
  JSON.stringify(room?.inputSchema?.properties) === "{}" &&
    JSON.stringify(room?.inputSchema?.required) === "[]",
  "room_info takes no arguments",
)

const config = byName.get("gateway_config")
check(
  JSON.stringify(config?.inputSchema?.required) === JSON.stringify(["path"]),
  "gateway_config requires only path",
)

const sendFile = byName.get("send_file")
check(
  JSON.stringify(sendFile?.inputSchema?.required) === JSON.stringify(["path"]),
  "send_file requires path",
  JSON.stringify(sendFile?.inputSchema?.required),
)
check(sendFile?.inputSchema?.properties?.caption?.type === "string", "send_file has caption")
check(Object.keys(sendFile?.inputSchema?.properties ?? {}).sort().join(",") === "caption,path", "send_file exposes only path and caption")
check(sendFile?.inputSchema?.additionalProperties === false, "send_file closes its object")

for (const name of expected) {
  const description = byName.get(name)?.description ?? ""
  check(
    /chat|gateway|bot/i.test(description) && description.length > 20,
    `${name} has a model-facing description`,
  )
}

// ---------------------------------------------------------------------------
// c2) tools/list with a session-aware listTools dep
// ---------------------------------------------------------------------------

const gated = new McpServer({
  toolCall: async () => ({ ok: false, error: "unused" }),
  token: () => TOKEN,
  listTools: async (sessionID) =>
    sessionID === "ses_fileout" ? tools : tools.filter((tool) => tool.name !== "send_file"),
})
const gateHttp = createServer((req, res) => {
  void gated.handle(req, res)
})
await new Promise((done) => gateHttp.listen(0, "127.0.0.1", done))
const gateBase = `http://127.0.0.1:${gateHttp.address().port}/mcp`
const gatedPost = (body) =>
  fetch(gateBase, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  }).then((res) => res.json())

const withFiles = await gatedPost(rpc(10, "tools/list", { _meta: { "ai.opencode/sessionID": "ses_fileout" } }))
check(
  (withFiles?.result?.tools ?? []).some((tool) => tool.name === "send_file"),
  "listTools dep can include send_file",
)
const withoutFiles = await gatedPost(rpc(11, "tools/list", { _meta: { "ai.opencode/sessionID": "ses_plain" } }))
check(
  (withoutFiles?.result?.tools ?? []).every((tool) => tool.name !== "send_file"),
  "listTools dep can exclude send_file",
)
const noMeta = await gatedPost(rpc(12, "tools/list", {}))
check(
  (noMeta?.result?.tools ?? []).every((tool) => tool.name !== "send_file"),
  "tools/list without _meta passes null to the dep",
)
await new Promise((done) => gateHttp.close(done))

// ---------------------------------------------------------------------------
// d) tools/call → dep mapping + JSON text content
// ---------------------------------------------------------------------------

calls.length = 0
const call = await post(
  rpc(3, "tools/call", {
    name: "channel_send",
    arguments: { text: "hello from smoke" },
    _meta: { "ai.opencode/sessionID": "ses_smoke_123" },
  }),
)
const callResult = call.json?.result ?? {}
const content = Array.isArray(callResult.content) ? callResult.content : []
check(content[0]?.type === "text", "tools/call content[0].type is text", JSON.stringify(content[0]))
let parsed = null
try {
  parsed = JSON.parse(content[0]?.text ?? "")
} catch {
  parsed = null
}
check(parsed?.ok === true && parsed?.ref === "msg_1", "tools/call returns the dep result as JSON", content[0]?.text)
check(callResult.isError === false, "tools/call ok result → isError:false", String(callResult.isError))
check(
  calls.length === 1 && calls[0].name === "channel_send",
  "tools/call forwards the tool name",
  JSON.stringify(calls.map((entry) => entry.name)),
)
check(
  calls[0]?.input?.sessionID === "ses_smoke_123",
  "tools/call reads _meta sessionID",
  JSON.stringify(calls[0]?.input),
)
check(
  calls[0]?.input?.text === "hello from smoke",
  "tools/call forwards the arguments",
  JSON.stringify(calls[0]?.input),
)

// _meta wins over an arguments.sessionID.
calls.length = 0
await post(
  rpc(4, "tools/call", {
    name: "channel_send",
    arguments: { text: "x", sessionID: "ses_from_args" },
    _meta: { "ai.opencode/sessionID": "ses_from_meta" },
  }),
)
check(calls[0]?.input?.sessionID === "ses_from_meta", "_meta sessionID is preferred", String(calls[0]?.input?.sessionID))

// arguments.sessionID is the fallback when _meta is absent.
calls.length = 0
await post(
  rpc(5, "tools/call", {
    name: "room_info",
    arguments: { sessionID: "ses_from_args" },
  }),
)
check(calls[0]?.input?.sessionID === "ses_from_args", "arguments.sessionID is the fallback", String(calls[0]?.input?.sessionID))

// ---------------------------------------------------------------------------
// e) isError for {ok:false}
// ---------------------------------------------------------------------------

const failed = await post(rpc(6, "tools/call", { name: "room_info", arguments: {} }))
const failedResult = failed.json?.result ?? {}
let failedJSON = null
try {
  failedJSON = JSON.parse(failedResult.content?.[0]?.text ?? "")
} catch {
  failedJSON = null
}
check(failedResult.isError === true, "tools/call {ok:false} → isError:true", String(failedResult.isError))
check(failedJSON?.ok === false, "failure body keeps ok:false", failedResult.content?.[0]?.text)

// ---------------------------------------------------------------------------
// f) auth — 401 without / with a wrong token
// ---------------------------------------------------------------------------

const noAuth = await post(rpc(7, "tools/list", {}), { token: null })
check(noAuth.status === 401, "no bearer → 401", String(noAuth.status))
check(noAuth.json?.error?.code === -32001, "no bearer JSON-RPC error", JSON.stringify(noAuth.json?.error))

const wrongAuth = await post(rpc(8, "tools/list", {}), { token: "wrong-token" })
check(wrongAuth.status === 401, "wrong bearer → 401", String(wrongAuth.status))
check(wrongAuth.json?.error !== undefined, "wrong bearer JSON-RPC error", JSON.stringify(wrongAuth.json?.error))

// ---------------------------------------------------------------------------
// g) protocol errors
// ---------------------------------------------------------------------------

const unknown = await post(rpc(9, "does/not/exist", {}))
check(unknown.json?.error?.code === -32601, "unknown method → -32601", JSON.stringify(unknown.json?.error))

const malformed = await post("{ this is not json", { raw: true })
check(malformed.json?.error?.code === -32700, "malformed JSON → -32700", JSON.stringify(malformed.json?.error))

const getResponse = await post("", { method: "GET" })
check(getResponse.status === 405, "GET /mcp → 405", String(getResponse.status))

// ---------------------------------------------------------------------------
// g2) the Telegram tools are defined but only offered when the router adds them
// ---------------------------------------------------------------------------

const { TELEGRAM_TOOLS, toolsWithSendFile } = await import(new URL(`file://${MCP_DIST}`).href)
check(
  TELEGRAM_TOOLS.map((tool) => tool.name).join() === "telegram_api,telegram_report",
  "the Telegram tools are exported",
)
check(
  toolsWithSendFile(true).every((tool) => !tool.name.startsWith("telegram_")),
  "they are not in the default catalogue",
)
check(
  TELEGRAM_TOOLS[0].inputSchema.required.join() === "method" && /real people/.test(TELEGRAM_TOOLS[0].description),
  "telegram_api requires method and warns about other chats",
)

// ---------------------------------------------------------------------------
// h) dispose is a no-op
// ---------------------------------------------------------------------------

server.dispose()
pass("dispose() is callable")

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

await new Promise((done) => http.close(done))

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log("\nall mcp checks passed")
