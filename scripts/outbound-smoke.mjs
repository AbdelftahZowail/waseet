/**
 * Outbound resilience smoke — the Telegram adapter's per-chat queue.
 *
 *   npm run build && node scripts/outbound-smoke.mjs
 *
 * A local mock Bot API (127.0.0.1 only, zero external network) injects 429s,
 * transient failures and slow answers. The checks pin D1:
 *   a) a 429 + retry_after never fails the turn: the send waits and lands
 *   b) pending edits coalesce (a newer edit supersedes an older one)
 *   c) sends are capped per chat per second; another chat is not blocked
 *   d) a throttled final edit rejects; the renderer's fallback send lands it
 *   e) draft streaming falls back under pressure (throws; renderer switches)
 *   f) a transient network failure is retried
 */

import http from "node:http"

import TelegramAdapter from "../dist/adapters/telegram/index.js"

let failures = 0

function check(name, ok, detail) {
  if (ok) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `expected ${e}, got ${a}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Mock Bot API with failure injection
// ---------------------------------------------------------------------------

const sent = []
const edits = []
const drafts = []
const calls = []
let sendFailures = [] // { match?: (body) => boolean, status, retryAfter, once }
let nextMessageId = 100

function json(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) })
  res.end(data)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  const method = url.pathname.slice(url.pathname.lastIndexOf("/") + 1)
  if (method === "getUpdates") {
    await sleep(20)
    json(res, 200, { ok: true, result: [] })
    return
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  let body = {}
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    body = {}
  }
  calls.push({ method, body, at: Date.now() })

  const failure = sendFailures.find((entry) => entry.match === undefined || entry.match(body))
  if (failure !== undefined) {
    if (failure.once) sendFailures = sendFailures.filter((entry) => entry !== failure)
    if (failure.network) {
      req.socket.destroy()
      return
    }
    const description =
      failure.status === 429
        ? `Too Many Requests: retry after ${failure.retryAfter ?? 1}`
        : "Internal Server Error"
    json(res, failure.status, { ok: false, error_code: failure.status, description })
    return
  }

  if (method === "sendMessage") {
    sent.push(body)
    json(res, 200, { ok: true, result: { message_id: ++nextMessageId } })
    return
  }
  if (method === "editMessageText") {
    edits.push(body)
    json(res, 200, { ok: true, result: true })
    return
  }
  if (method === "sendMessageDraft") {
    drafts.push(body)
    json(res, 200, { ok: true, result: true })
    return
  }
  if (method === "getMe") {
    json(res, 200, { ok: true, result: { id: 1, username: "smoke_bot" } })
    return
  }
  json(res, 200, { ok: true, result: true })
})

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
const port = typeof address === "object" && address !== null ? address.port : 0

const logs = []
const adapter = new TelegramAdapter()
await adapter.start({
  onInbound: () => {},
  cfg: {
    token: "SMOKE",
    apiBase: `http://127.0.0.1:${port}`,
    outbound: {
      messagesPerSec: 20,
      editsPerSec: 20,
      filesPerSec: 20,
      maxSendRetries: 4,
      maxEditRetries: 1,
      retryBudgetMs: 20_000,
    },
  },
  log: {
    info: (message) => logs.push({ level: "info", message }),
    warn: (message) => logs.push({ level: "warn", message }),
    error: (message) => logs.push({ level: "error", message }),
  },
  fetch: globalThis.fetch,
})

const room = { adapter: "telegram", channelRef: "chat-a", kind: "dm" }
const other = { adapter: "telegram", channelRef: "chat-b", kind: "dm" }

try {
  // =========================================================================
  // a) 429 + retry_after on a send: waits, retries, delivers once
  // =========================================================================
  sendFailures = [
    { status: 429, retryAfter: 1, match: (body) => body.text === "survived", once: true },
  ]
  const startedAt = Date.now()
  const result = await adapter.send(room, { text: "survived" })
  const elapsed = Date.now() - startedAt
  check("a) a 429 send still lands", result.ok, result.error)
  eq("a) the message was delivered exactly once", sent.filter((body) => body.text === "survived").length, 1)
  check("a) the retry honoured retry_after", elapsed >= 900, `${elapsed}ms`)
  check(
    "a) the retry was logged",
    logs.some((line) => /429|retry/i.test(line.message)),
    JSON.stringify(logs.slice(-3)),
  )

  // =========================================================================
  // b) pending edits coalesce to the newest text
  // =========================================================================
  const editsBefore = edits.length
  const ref = result.ref
  await Promise.all([
    adapter.edit(room, ref, "one"),
    adapter.edit(room, ref, "two"),
    adapter.edit(room, ref, "three"),
    adapter.edit(room, ref, "four"),
    adapter.edit(room, ref, "five"),
  ])
  const editBodies = edits.slice(editsBefore)
  check("b) five pending edits coalesce", editBodies.length <= 2, `${editBodies.length} edit(s)`)
  eq("b) the newest text wins", editBodies.at(-1)?.text, "five")

  // =========================================================================
  // c) per-chat send cap; a second chat is independent
  // =========================================================================
  const sendsBefore = sent.length
  const t0 = Date.now()
  await Promise.all([
    adapter.send(room, { text: "cap-1" }),
    adapter.send(room, { text: "cap-2" }),
    adapter.send(room, { text: "cap-3" }),
  ])
  const capElapsed = Date.now() - t0
  eq("c) all three sends landed", sent.length - sendsBefore, 3)
  check(
    "c) sends to one chat are spaced",
    capElapsed >= 80,
    `${capElapsed}ms for 3 sends at 20/s`,
  )

  const t1 = Date.now()
  await adapter.send(other, { text: "other-chat" })
  check("c) another chat is not blocked by the first", Date.now() - t1 < 80, `${Date.now() - t1}ms`)

  // =========================================================================
  // d) a persistently throttled edit is OBSERVABLE: the adapter rejects after
  //    its bounded budget, and the renderer's fallback send lands the text
  // =========================================================================
  sendFailures = []
  let editThrew = false
  try {
    await adapter.edit(
      { adapter: "telegram", channelRef: "room-429", kind: "dm" },
      { id: "7", chat: "room-429" },
      "first",
    )
  } catch {
    editThrew = true
  }
  check("d) an edit on a healthy chat resolves", !editThrew)

  sendFailures = [
    { status: 429, retryAfter: 0, match: (body) => body.message_id === 99 },
  ]
  let rejected = false
  try {
    await adapter.edit(
      { adapter: "telegram", channelRef: "room-429", kind: "dm" },
      { id: "99", chat: "room-429" },
      "final text",
    )
  } catch {
    rejected = true
  }
  check("d) a final edit that exhausts 429s rejects (never silent)", rejected)

  sendFailures = []
  const fallback = await adapter.send(
    { adapter: "telegram", channelRef: "room-429", kind: "dm" },
    { text: "final text" },
  )
  check(
    "d) the fallback send lands the full text",
    fallback.ok && sent.at(-1)?.text === "final text",
    fallback.error,
  )

  await sleep(50)

  // =========================================================================
  // e) draft falls back under pressure (429 → pressure error, then a send
  //    waits out the cooldown and still lands)
  // =========================================================================
  sendFailures = [
    { status: 429, retryAfter: 1, match: (body) => body.draft_id !== undefined, once: true },
  ]
  let draftError = null
  try {
    await adapter.draft(
      { adapter: "telegram", channelRef: "chat-c", kind: "dm" },
      42,
      "streaming…",
    )
  } catch (error) {
    draftError = error
  }
  check("e) a throttled draft raises pressure (renderer falls back)", draftError instanceof Error, String(draftError))
  const afterPressure = await adapter.send(
    { adapter: "telegram", channelRef: "chat-c", kind: "dm" },
    { text: "persisted after pressure" },
  )
  check("e) the send after a draft 429 still lands", afterPressure.ok, afterPressure.error)

  // =========================================================================
  // f) a transient network failure is retried
  // =========================================================================
  sendFailures = [
    { network: true, match: (body) => body.text === "transient", once: true },
  ]
  const transient = await adapter.send(room, { text: "transient" })
  check("f) a dropped connection is retried", transient.ok, transient.error)
  eq(
    "f) the retried message landed once",
    sent.filter((body) => body.text === "transient").length,
    1,
  )
} finally {
  await adapter.stop()
  server.close()
}

console.log("")
if (failures === 0) {
  console.log("PASS all outbound checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
