#!/usr/bin/env node
/**
 * Restart / reattach / activity / mirror smoke.
 *
 * Real Store, Config, Router and TelegramAdapter; a fake engine and a mock
 * Bot API on 127.0.0.1. A second Router over the same database stands for the
 * new gateway process after a restart. No live engine or gateway is touched.
 *
 *   node scripts/restart-smoke.mjs     (after npm run build)
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const load = (path) => import(new URL(`file://${join(REPO_ROOT, "dist", path)}`).href)
const { Router } = await load("core/router.js")
const { Store } = await load("core/store.js")
const { Config } = await load("core/config.js")
const { default: TelegramAdapter } = await load("adapters/telegram/index.js")
const { restartCommand } = await load("core/cli.js")

let failures = 0
function check(name, ok, detail = "") {
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function waitFor(predicate, timeoutMs = 4000, label = "condition") {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await sleep(15)
  }
  return false
}

// ---------------------------------------------------------------------------
// Fake engine
// ---------------------------------------------------------------------------

class FakeEngine {
  sessions = new Map()
  transcripts = new Map()
  waiters = new Map()
  subs = new Set()
  prompts = []
  replies = []
  pendingAsks = new Map()
  seq = 0
  busy = new Set()
  home

  constructor(home) {
    this.home = home
  }

  addSession(id, extra = {}) {
    const row = {
      id,
      title: "t",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), updated: Date.now() },
      location: { directory: this.home },
      ...extra,
    }
    this.sessions.set(id, row)
    if (!this.transcripts.has(id)) this.transcripts.set(id, [])
    return row
  }

  async sessionCreate(input = {}) {
    const id = `ses_fake_${++this.seq}`
    return this.addSession(id, { title: input.title ?? "t", ...(input.parentID ? { parentID: input.parentID } : {}) })
  }
  async sessionGet(id) {
    const row = this.sessions.get(id)
    if (row === undefined) throw new Error("no such session")
    return row
  }
  async sessionList() {
    return [...this.sessions.values()]
  }
  async sessionListAll() {
    return [...this.sessions.values()]
  }
  async defaultModel() {
    return { id: "fake", providerID: "fake" }
  }
  async models() {
    return []
  }
  async setModel() {}
  async sessionArchive() {}
  async contextUsage() {
    return null
  }
  async interrupt() {
    return true
  }
  async info() {
    return { version: "smoke" }
  }
  async commands() {
    return []
  }
  async instructionPut() {}
  async instructionDelete() {}
  async instructionEntries() {
    return []
  }
  async permissionReply(sessionID, askID, decision) {
    this.replies.push({ sessionID, askID, decision })
    this.pendingAsks.delete(askID)
  }
  async permissions(sessionID) {
    return [...this.pendingAsks.values()].filter((ask) => ask.sessionID === sessionID)
  }
  async prompt(sessionID, text, delivery, files) {
    this.prompts.push({ sessionID, text, delivery, files })
    // Ensure a session exists if the gateway asked to prompt one directly.
    if (!this.sessions.has(sessionID)) this.addSession(sessionID)
    return { id: `inbox_${this.prompts.length}` }
  }
  async waitForIdle(sessionID, timeoutMs = 30_000) {
    if (!this.busy.has(sessionID)) return
    await new Promise((resolveWait, rejectWait) => {
      const list = this.waiters.get(sessionID) ?? []
      const timer = setTimeout(() => {
        const error = new Error(`session ${sessionID} did not go idle within ${timeoutMs} ms`)
        error.name = "EngineTimeoutError"
        rejectWait(error)
      }, timeoutMs)
      timer.unref?.()
      list.push(() => {
        clearTimeout(timer)
        resolveWait()
      })
      this.waiters.set(sessionID, list)
    })
  }
  setIdle(sessionID) {
    this.busy.delete(sessionID)
    for (const resolveWait of this.waiters.get(sessionID) ?? []) resolveWait()
    this.waiters.delete(sessionID)
  }
  async messages(sessionID, query = {}) {
    let rows = [...(this.transcripts.get(sessionID) ?? [])]
    if (query.type !== undefined) rows = rows.filter((row) => row.type === query.type)
    rows.sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
    if (query.order === "desc") rows.reverse()
    if (typeof query.limit === "number") rows = rows.slice(0, query.limit)
    return rows
  }
  async messagesAll(sessionID) {
    return await this.messages(sessionID)
  }

  appendAssistant(sessionID, id, text, extra = {}) {
    const rows = this.transcripts.get(sessionID) ?? []
    const existing = rows.find((row) => row.id === id)
    const message = {
      id,
      type: "assistant",
      time: { created: Date.now() },
      content: [{ type: "text", text }],
      ...extra,
    }
    if (existing) Object.assign(existing, message)
    else rows.push(message)
    this.transcripts.set(sessionID, rows)
    return message
  }
  appendUser(sessionID, id, text) {
    const rows = this.transcripts.get(sessionID) ?? []
    rows.push({ id, type: "user", text, time: { created: Date.now() } })
    this.transcripts.set(sessionID, rows)
  }
  appendIdle(sessionID, id, outcome = "succeeded") {
    const rows = this.transcripts.get(sessionID) ?? []
    rows.push({ id, type: "idle", outcome, time: { created: Date.now() } })
    this.transcripts.set(sessionID, rows)
  }

  events(types) {
    const filter = Array.isArray(types) ? new Set(types) : null
    const queue = []
    let wake = null
    let closed = false
    const sub = { push: (event) => { queue.push(event); if (wake) { const w = wake; wake = null; w() } } }
    const entry = { sub, filter }
    this.subs.add(entry)
    return (async function* () {
      try {
        yield { type: "server.connected", id: "srv", data: {} }
        for (;;) {
          if (queue.length > 0) {
            const event = queue.shift()
            if (filter === null || event.type === "unhandled" || filter.has(event.type) || event.type === "server.connected") {
              yield event
            }
            continue
          }
          if (closed) return
          await new Promise((resolveWait) => {
            wake = resolveWait
          })
        }
      } finally {
        closed = true
        this.subs.delete(entry)
      }
    }).bind(this)()
  }
  emit(event) {
    for (const entry of this.subs) {
      if (entry.filter === null || event.type === "unhandled" || entry.filter.has(event.type)) {
        entry.sub.push(event)
      }
    }
  }
  connectedCount() {
    return this.subs.size
  }
}

// ---------------------------------------------------------------------------
// Mock Telegram Bot API
// ---------------------------------------------------------------------------

class MockTelegram {
  updates = []
  nextUpdate = 1
  nextMessage = 1000
  messages = new Map()
  deleted = new Set()
  edits = []
  reactions = []
  sendCalls = []
  offsets = []
  confirmed = 0
  waiters = []
  server = null
  port = 0

  async start() {
    this.server = http.createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => this.handle(req, res, body))
    })
    await new Promise((resolveStart) => this.server.listen(0, "127.0.0.1", resolveStart))
    this.port = this.server.address().port
  }
  async close() {
    for (const wake of this.waiters.splice(0)) wake()
    await new Promise((resolveClose) => this.server.close(resolveClose))
  }
  json(res, result) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, result }))
  }
  next() {
    for (const wake of this.waiters.splice(0)) wake()
  }
  pushMessage(text, chatId = 42, fromId = 777001) {
    const update = {
      update_id: this.nextUpdate++,
      message: {
        message_id: this.nextUpdate * 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private" },
        from: { id: fromId, first_name: "Owner" },
        text,
      },
    }
    this.updates.push(update)
    this.next()
    return update
  }
  pushCallback(data, chatId = 42, messageId = 1) {
    const update = {
      update_id: this.nextUpdate++,
      callback_query: {
        id: `cbq_${this.nextUpdate}`,
        from: { id: 777001, first_name: "Owner" },
        data,
        message: {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: "private" },
          text: "card",
        },
      },
    }
    this.updates.push(update)
    this.next()
    return update
  }
  liveMessages(chatId = "42") {
    return [...this.messages.values()].filter(
      (m) => m.chatId === String(chatId) && !this.deleted.has(m.id),
    )
  }
  message(id) {
    return this.messages.get(id)
  }
  handle(req, res, body) {
    const url = new URL(req.url, "http://127.0.0.1")
    const method = url.pathname.split("/").pop()
    if (method === "getUpdates") {
      const offset = Number(url.searchParams.get("offset") ?? "0")
      this.offsets.push(offset)
      if (offset > 0) {
        this.confirmed = Math.max(this.confirmed, offset)
        this.updates = this.updates.filter((u) => u.update_id >= offset)
      }
      const answer = () => {
        if (res.writableEnded) return
        this.json(res, this.updates.filter((u) => u.update_id >= offset))
      }
      if (this.updates.some((u) => u.update_id >= offset)) {
        setTimeout(answer, 10)
      } else {
        const timer = setTimeout(answer, 120)
        timer.unref?.()
        this.waiters.push(() => {
          clearTimeout(timer)
          setTimeout(answer, 5)
        })
      }
      return
    }
    if (method === "getMe") return this.json(res, { id: 1, username: "smoke_bot" })
    let params = {}
    try {
      params = JSON.parse(body || "{}")
    } catch {
      // non-JSON
    }
    if (method === "sendMessage") {
      const id = ++this.nextMessage
      const message = {
        id: String(id),
        chatId: String(params.chat_id),
        text: params.text ?? "",
        silent: params.disable_notification === true,
        buttons: params.reply_markup?.inline_keyboard ?? [],
        at: Date.now(),
      }
      this.messages.set(message.id, message)
      this.sendCalls.push({ id: message.id, ...message })
      return this.json(res, { message_id: id })
    }
    if (method === "editMessageText") {
      const id = String(params.message_id)
      const existing = this.messages.get(id)
      if (existing === undefined) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: false, error_code: 400, description: "message to edit not found" }))
        return
      }
      existing.text = params.text ?? ""
      existing.buttons = params.reply_markup?.inline_keyboard ?? []
      this.edits.push({ id, text: existing.text, buttons: existing.buttons })
      return this.json(res, { message_id: Number(id), text: existing.text })
    }
    if (method === "setMessageReaction") {
      this.reactions.push({ id: String(params.message_id), emoji: params.reaction?.[0]?.emoji ?? "" })
      return this.json(res, true)
    }
    if (method === "deleteMessage") {
      const id = String(params.message_id)
      this.deleted.add(id)
      return this.json(res, true)
    }
    if (method === "answerCallbackQuery") return this.json(res, true)
    if (method === "setMyCommands" || method === "sendChatAction" || method === "editForumTopic") {
      return this.json(res, true)
    }
    if (method === "createForumTopic") return this.json(res, { message_thread_id: 9001, name: params.name })
    return this.json(res, true)
  }
}

// ---------------------------------------------------------------------------
// Environment / gateway instance helpers
// ---------------------------------------------------------------------------

function makeRoot(name) {
  mkdirSync("/tmp/opencode", { recursive: true })
  const root = mkdtempSync(`/tmp/opencode/waseet-restart-${name}-`)
  const home = join(root, "bots", "ada")
  for (const dir of [join(root, "config"), join(root, "data"), home]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, "SOUL.md"), "# ada\n\nTest bot.\n")
  writeFileSync(join(home, "bot.json"), JSON.stringify({ model: null, channels: [] }))
  return { root, home, db: join(root, "data", "waseet.db"), configPath: join(root, "config", "waseet.json") }
}

async function createEnv(name, { verbose = "off" } = {}) {
  const paths = makeRoot(name)
  writeFileSync(
    paths.configPath,
    JSON.stringify({
      channels: { telegram: { defaultBot: "ada", allow: ["777001"], token: "123:smoke", apiBase: "" }, },
      packs: {},
      bots: {},
      behavior: { proactive: false },
      typing: { enabled: false },
      verbose: { level: verbose },
      permissions: { timeoutMin: 10 },
    }),
  )
  const mock = new MockTelegram()
  await mock.start()
  const cfg = JSON.parse(readFileSync(paths.configPath, "utf8"))
  cfg.channels.telegram.apiBase = `http://127.0.0.1:${mock.port}`
  writeFileSync(paths.configPath, JSON.stringify(cfg))
  const engine = new FakeEngine(paths.home)
  const env = { ...paths, mock, engine, started: [], logs: [] }
  env.boot = async () => {
    const store = Store.open(paths.db)
    const config = new Config(paths.configPath)
    let adapterHolder = null
    const log = (level, msg, extra = {}) => {
      env.logs.push({ level, msg, ...extra })
    }
    const router = new Router({
      engine,
      store,
      config,
      adapters: () => new Map([["telegram", adapterHolder]]),
      log,
      startedAt: `boot-${Date.now()}-${Math.random()}`,
    })
    const adapter = new TelegramAdapter()
    adapterHolder = adapter
    await adapter.start({
      cfg: config,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      fetch: globalThis.fetch,
      observations: store,
      onInbound: (inbound) =>
        new Promise((resolveAccepted) => {
          void router.inboundResult(inbound, resolveAccepted)
        }),
    })
    router.prepareRecovery()
    const recovery = router.startRecovery()
    router.startMirroring()
    const instance = { store, config, router, adapter, recovery, closed: false }
    env.started.push(instance)
    env.current = instance
    return instance
  }
  env.restart = async () => {
    const old = env.current
    if (old && !old.closed) {
      old.closed = true
      try { await old.router.stop() } catch {}
      try { await old.adapter.stop() } catch {}
      try { old.store.close() } catch {}
    }
    const next = await env.boot()
    return next
  }
  env.close = async () => {
    for (const inst of env.started.reverse()) {
      if (inst.closed) continue
      inst.closed = true
      try { await inst.router.stop() } catch {}
      try { await inst.adapter.stop() } catch {}
      try { inst.store.close() } catch {}
    }
    await mock.close()
  }
  return env
}

function emitEvent(engine, type, data, id = `${type}-${Date.now()}-${Math.random()}`) {
  engine.emit({ type, id, created: Date.now(), data })
}

async function waitForPrompt(env, count = 1) {
  return await waitFor(() => env.engine.prompts.length >= count, 3000, "engine prompt")
}

async function waitForSession(env) {
  await waitForPrompt(env, 1)
  const sid = env.engine.prompts[0].sessionID
  return sid
}

// ===========================================================================
// (a) restart mid-turn, turn finishes later: final answer once
// ===========================================================================
{
  const env = await createEnv("mid-turn")
  await env.boot()
  env.mock.pushMessage("hello")
  const sid = await waitForSession(env)
  env.engine.appendUser(sid, "msg_user_1", "hello")
  env.engine.busy.add(sid)
  emitEvent(env.engine, "session.execution.started", { sessionID: sid })
  await sleep(30)
  // Message sent while the new gateway is reattaching must steer into the turn.
  await env.restart()
  env.mock.pushMessage("mid-turn steer")
  await waitFor(() => env.engine.prompts.length >= 2, 3000)
  const steer = env.engine.prompts[1]
  check("a) mid-turn message during reattach steers once", steer?.delivery === "steer" && steer?.text === "mid-turn steer")
  await sleep(220) // recovery probe sees the session still running
  emitEvent(env.engine, "session.text.started", { sessionID: sid })
  emitEvent(env.engine, "session.text.delta", { sessionID: sid, delta: "Final answer" })
  emitEvent(env.engine, "session.text.ended", { sessionID: sid, text: "Final answer" })
  env.engine.appendAssistant(sid, "msg_a_1", "Final answer")
  env.engine.setIdle(sid)
  emitEvent(env.engine, "session.execution.succeeded", { sessionID: sid })
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("Final answer")), 3000)
  const finals = env.mock.liveMessages().filter((m) => m.text.includes("Final answer"))
  const allText = env.mock.liveMessages().map((m) => m.text).join("\n").concat(env.mock.sendCalls.map((m) => m.text).join("\n"))
  check("a) final answer delivered once after restart", finals.length === 1, JSON.stringify(env.mock.liveMessages()))
  check("a) no [recovered] marker", !allText.includes("[recovered]"))
  const obligations = env.current.store.obligationList("delivered")
  check("a) obligations settled delivered", obligations.length >= 1)
  await env.close()
}

// ===========================================================================
// (b) restart after partial answer text was sent: only the rest arrives
// ===========================================================================
{
  const env = await createEnv("partial")
  await env.boot()
  env.mock.pushMessage("partial please")
  const sid = await waitForSession(env)
  env.engine.appendUser(sid, "msg_user_b", "partial please")
  env.engine.busy.add(sid)
  emitEvent(env.engine, "session.execution.started", { sessionID: sid })
  await sleep(30)
  emitEvent(env.engine, "session.text.started", { sessionID: sid })
  emitEvent(env.engine, "session.text.delta", { sessionID: sid, delta: "Hello " })
  emitEvent(env.engine, "session.text.ended", { sessionID: sid, text: "Hello " })
  env.engine.appendAssistant(sid, "msg_a_b", "Hello ")
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("Hello")), 3000)
  const before = env.mock.liveMessages().find((m) => m.text.includes("Hello"))
  check("b) partial text sent before restart", before !== undefined)
  await waitFor(
    () =>
      env.current.store
        .obligationList("attempting")
        .some((row) => typeof row.delivery_json === "string" && row.delivery_json.includes('"closed":true')),
    2000,
  )
  // The turn grows while the gateway is down; recovery edits the same message.
  env.engine.appendAssistant(sid, "msg_a_b", "Hello world")
  await env.restart()
  await sleep(260)
  env.engine.setIdle(sid)
  emitEvent(env.engine, "session.execution.succeeded", { sessionID: sid })
  await waitFor(() => env.mock.messages.get(before?.id)?.text.includes("Hello world"), 3000)
  const after = env.mock.liveMessages().filter((m) => m.text.includes("Hello"))
  check("b) existing message edited with the full answer", env.mock.messages.get(before?.id)?.text.includes("Hello world"))
  check("b) only one answer message remains", after.length === 1, JSON.stringify(after))
  await env.close()
}

// ===========================================================================
// (c) turn finished while the gateway was down
// ===========================================================================
{
  const env = await createEnv("finished-down")
  await env.boot()
  env.mock.pushMessage("finish down")
  const sid = await waitForSession(env)
  env.engine.appendUser(sid, "msg_user_c", "finish down")
  env.engine.busy.add(sid)
  emitEvent(env.engine, "session.execution.started", { sessionID: sid })
  await sleep(30)
  const old = env.current
  old.closed = true
  await old.router.stop()
  await old.adapter.stop()
  old.store.close()
  // Engine finishes while no gateway process is running.
  env.engine.appendAssistant(sid, "msg_a_c", "Done while away")
  env.engine.appendIdle(sid, "idle_c")
  env.engine.setIdle(sid)
  await env.boot()
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("Done while away")), 4000)
  const finals = env.mock.liveMessages().filter((m) => m.text.includes("Done while away"))
  check("c) finished turn delivered once from transcript", finals.length === 1, JSON.stringify(env.mock.liveMessages()))
  await env.close()
}

// ===========================================================================
// (d) message sent while gateway is down arrives once
// ===========================================================================
{
  const env = await createEnv("down-time")
  env.mock.pushMessage("sent while down")
  await env.boot()
  await waitForPrompt(env, 1)
  const sid = env.engine.prompts[0].sessionID
  env.engine.appendUser(sid, "msg_user_d", "sent while down")
  emitEvent(env.engine, "session.execution.started", { sessionID: sid })
  emitEvent(env.engine, "session.text.started", { sessionID: sid })
  emitEvent(env.engine, "session.text.ended", { sessionID: sid, text: "Got it" })
  env.engine.appendAssistant(sid, "msg_a_d", "Got it")
  emitEvent(env.engine, "session.execution.succeeded", { sessionID: sid })
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("Got it")), 3000)
  check("d) downtime message prompted engine once", env.engine.prompts.length === 1 && env.engine.prompts[0].text === "sent while down")
  check("d) downtime message answered once", env.mock.liveMessages().filter((m) => m.text.includes("Got it")).length === 1)
  // Redelivery of the same update id is dropped by the persisted dedupe.
  const old = env.current
  old.closed = true
  await old.router.stop()
  await old.adapter.stop()
  old.store.close()
  await env.boot()
  emitEvent(env.engine, "session.execution.succeeded", { sessionID: sid })
  await sleep(80)
  check("d) redelivery cannot prompt twice", env.engine.prompts.length === 1)
  await env.close()
}

// ===========================================================================
// (e) pending approval survives a restart and can still be approved
// ===========================================================================
{
  const env = await createEnv("approval")
  await env.boot()
  env.mock.pushMessage("run something")
  const sid = await waitForSession(env)
  env.engine.appendUser(sid, "msg_user_e", "run something")
  env.engine.busy.add(sid)
  emitEvent(env.engine, "session.execution.started", { sessionID: sid })
  await sleep(30)
  const ask = { id: "prq_1", sessionID: sid, action: "bash", resources: ["echo hi"], message: "Allow?" }
  env.engine.pendingAsks.set(ask.id, ask)
  emitEvent(env.engine, "permission.asked", ask)
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("Approval needed")), 3000)
  check("e) approval card shown before restart", env.mock.liveMessages().some((m) => m.text.includes("Approval needed")))
  await env.restart()
  await sleep(250)
  await waitFor(() => env.mock.liveMessages().filter((m) => m.text.includes("Approval needed")).length >= 2, 4000)
  const cards = env.mock.liveMessages().filter((m) => m.text.includes("Approval needed"))
  check("e) approval card re-shown after restart", cards.length >= 2)
  check("e) pending ask was not denied on boot", env.engine.replies.filter((r) => r.decision === "reject").length === 0)
  env.mock.pushCallback("approve:prq_1", 42, Number(cards[cards.length - 1].id))
  await waitFor(() => env.engine.replies.length >= 1, 3000)
  check("e) re-shown card can be approved", env.engine.replies[0]?.askID === "prq_1" && env.engine.replies[0]?.decision === "once")
  await env.close()
}

// ===========================================================================
// A) one activity message, mid-turn owner reply kept, failed turn keeps it
// ===========================================================================
{
  const env = await createEnv("activity", { verbose: "thoughts" })
  await env.boot()
  env.mock.pushMessage("many steps")
  const sid = await waitForSession(env)
  env.engine.appendUser(sid, "msg_user_act", "many steps")
  env.engine.busy.add(sid)
  emitEvent(env.engine, "session.execution.started", { sessionID: sid })
  env.engine.emit({
    type: "unhandled",
    id: "inbox_opening",
    raw: { type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "inbox_1" } },
  })
  await sleep(20)
  emitEvent(env.engine, "session.reasoning.started", { sessionID: sid, assistantMessageID: "m1", ordinal: 0 })
  emitEvent(env.engine, "session.reasoning.delta", { sessionID: sid, assistantMessageID: "m1", ordinal: 0, delta: "thinking about it" })
  emitEvent(env.engine, "session.reasoning.ended", { sessionID: sid, assistantMessageID: "m1", ordinal: 0, text: "thinking about it" })
  emitEvent(env.engine, "session.tool.input.started", { sessionID: sid, id: "t1", name: "bash" })
  emitEvent(env.engine, "session.tool.called", { sessionID: sid, id: "t1", input: { command: "ls" } })
  emitEvent(env.engine, "session.tool.success", { sessionID: sid, id: "t1", content: [], metadata: {} })
  emitEvent(env.engine, "session.text.started", { sessionID: sid })
  emitEvent(env.engine, "session.text.delta", { sessionID: sid, delta: "working on it" })
  emitEvent(env.engine, "session.text.ended", { sessionID: sid, text: "working on it" })
  // Short in-between text stays in the activity, not its own message.
  emitEvent(env.engine, "session.tool.called", { sessionID: sid, id: "t2", input: { command: "pwd" } })
  emitEvent(env.engine, "session.tool.success", { sessionID: sid, id: "t2", content: [], metadata: {} })
  // Owner sends a mid-turn message; the next assistant text is kept in full.
  env.mock.pushMessage("also this")
  await waitFor(() => env.engine.prompts.length >= 2, 3000)
  await waitFor(() => env.mock.reactions.length >= 1, 1500)
  check("A) a waiting message gets a reaction", env.mock.reactions.length === 1 && env.mock.reactions[0].emoji === "👀", JSON.stringify(env.mock.reactions))
  await waitFor(() => env.mock.liveMessages().some((m) => m.silent && m.text.includes("pwd")), 2000)
  const above = env.mock.liveMessages().find((m) => m.silent && m.text.includes("pwd"))
  env.engine.emit({
    type: "unhandled",
    id: "inbox_delivered",
    raw: { type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "inbox_2" } },
  })
  await waitFor(() => env.mock.reactions.length >= 2 && env.mock.deleted.has(above?.id), 1500)
  check("A) the reaction clears once the message is picked up", env.mock.reactions[1]?.emoji === "" && env.mock.reactions[1]?.id === env.mock.reactions[0]?.id, JSON.stringify(env.mock.reactions))
  check("A) progress above the message is removed", above !== undefined && env.mock.deleted.has(above.id))
  emitEvent(env.engine, "session.tool.called", { sessionID: sid, id: "r1", input: { command: "one" } })
  emitEvent(env.engine, "session.tool.success", { sessionID: sid, id: "r1", content: [], metadata: {} })
  emitEvent(env.engine, "session.tool.called", { sessionID: sid, id: "r2", input: { command: "two" } })
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("two")), 2000)
  const below = env.mock.liveMessages().find((m) => m.text.includes("two"))
  check("A) progress restarts below with only new steps", below !== undefined && !below.text.includes("pwd") && Number(below.id) > Number(above?.id), JSON.stringify(below))
  check("A) calls in a row share one code block, the running one is marked", (below?.text.match(/<pre>/g) ?? []).length === 1 && /✓ .*one.*\n⏳ .*two · running/.test(below?.text ?? ""), below?.text)
  emitEvent(env.engine, "session.tool.success", { sessionID: sid, id: "r2", content: [], metadata: {} })
  emitEvent(env.engine, "session.text.started", { sessionID: sid })
  emitEvent(env.engine, "session.text.delta", { sessionID: sid, delta: "reply to steer" })
  emitEvent(env.engine, "session.text.ended", { sessionID: sid, text: "reply to steer" })
  emitEvent(env.engine, "session.tool.called", { sessionID: sid, id: "t3", input: { command: "date" } })
  emitEvent(env.engine, "session.tool.failed", { sessionID: sid, id: "t3", error: { type: "err", message: "no" } })
  emitEvent(env.engine, "session.text.started", { sessionID: sid })
  emitEvent(env.engine, "session.text.delta", { sessionID: sid, delta: "FINAL ANSWER" })
  emitEvent(env.engine, "session.text.ended", { sessionID: sid, text: "FINAL ANSWER" })
  env.engine.appendAssistant(sid, "msg_a_act", "FINAL ANSWER")
  env.engine.setIdle(sid)
  emitEvent(env.engine, "session.execution.succeeded", { sessionID: sid })
  await waitFor(
    () => env.mock.liveMessages().some((m) => m.text.includes("FINAL ANSWER") && m.silent === false),
    4000,
  )
  await waitFor(
    () => !env.mock.liveMessages().some((m) => m.silent === true && m.buttons.length > 0),
    2000,
  )
  await sleep(60)
  const live = env.mock.liveMessages()
  const finalMsg = live.filter((m) => m.text.includes("FINAL ANSWER"))
  const steerReply = live.filter((m) => m.text.includes("reply to steer"))
  check("A) exactly one notifying final answer", finalMsg.length === 1 && finalMsg[0].silent === false, JSON.stringify(live))
  check("A) mid-turn owner reply kept as its own notifying message", steerReply.length === 1 && steerReply[0].silent === false, JSON.stringify(steerReply))
  // Activity message was sent silently and deleted after final delivery.
  const activitySends = env.mock.sendCalls.filter((m) => m.silent === true)
  check("A) the opening line is not its own message", !env.mock.sendCalls.some((m) => m.silent !== true && String(m.text).includes("working on it")))
  check("A) activity was sent silently", activitySends.length >= 1)
  const orphanActivity = activitySends.filter((m) => !env.mock.deleted.has(m.id))
  check("A) activity message deleted after delivery", orphanActivity.length === 0, JSON.stringify(orphanActivity.map((m) => m.text)))

  // Failed turn keeps the activity without its Stop button.
  const sentBefore = env.mock.sendCalls.length
  env.mock.pushMessage("fail this")
  await waitFor(() => env.engine.prompts.length >= 3, 3000)
  const sid2 = env.engine.prompts[2].sessionID
  env.engine.busy.add(sid2)
  emitEvent(env.engine, "session.execution.started", { sessionID: sid2 })
  emitEvent(env.engine, "session.reasoning.delta", { sessionID: sid2, assistantMessageID: "f1", ordinal: 0, delta: "will fail" })
  await sleep(80)
  env.engine.setIdle(sid2)
  emitEvent(env.engine, "session.execution.failed", { sessionID: sid2, error: { type: "err", message: "boom" } })
  await sleep(150)
  const failedActivity = env.mock.sendCalls.slice(sentBefore).filter((m) => m.silent === true && !env.mock.deleted.has(m.id))
  check("A) failed turn keeps activity message", failedActivity.length >= 1)
  const kept = failedActivity[failedActivity.length - 1]
  await waitFor(() => (env.mock.messages.get(kept?.id)?.buttons?.flat?.()?.length ?? 0) === 0, 1500)
  check("A) kept activity has no Stop button", kept !== undefined && (env.mock.messages.get(kept.id)?.buttons?.flat?.()?.length ?? 0) === 0)
  await env.close()
}

// ===========================================================================
// B) turn started elsewhere is delivered once; gateway prompt not doubled;
//    groups are never mirrored
// ===========================================================================
{
  const env = await createEnv("mirror", { verbose: "thoughts" })
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42",
    adapter: "telegram",
    channel_ref: "42",
    kind: "dm",
    bot_name: "ada",
    thread_id: null,
    thread_kind: null,
  })
  const ext = env.engine.addSession("ses_external", { title: "external" })
  store.roomSetActive("telegram:42", ext.id)
  env.engine.appendUser(ext.id, "u_ext", "from the webui\nsecond line")
  env.engine.busy.add(ext.id)
  emitEvent(env.engine, "session.execution.started", { sessionID: ext.id })
  await sleep(220)
  emitEvent(env.engine, "session.text.started", { sessionID: ext.id })
  emitEvent(env.engine, "session.text.delta", { sessionID: ext.id, delta: "External answer" })
  emitEvent(env.engine, "session.text.ended", { sessionID: ext.id, text: "External answer" })
  env.engine.appendAssistant(ext.id, "a_ext", "External answer")
  env.engine.setIdle(ext.id)
  emitEvent(env.engine, "session.execution.succeeded", { sessionID: ext.id })
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("External answer")), 4000)
  await sleep(100)
  const extFinals = env.mock.liveMessages().filter((m) => m.text.includes("External answer"))
  check("B) external turn delivered once", extFinals.length === 1, JSON.stringify(env.mock.liveMessages()))
  const quoted = env.mock.sendCalls.concat(env.mock.edits).some((m) => String(m.text).includes("from the webui"))
  check("B) quoted first line appears in activity", quoted)
  await sleep(300)

  // Gateway-prompted turn on the same lane is not mirrored a second time.
  env.mock.pushMessage("gateway turn")
  await waitFor(() => env.engine.prompts.length >= 1, 3000)
  const sid = env.engine.prompts[0].sessionID
  env.engine.appendUser(sid, "u_gw", "gateway turn")
  env.engine.busy.add(sid)
  emitEvent(env.engine, "session.execution.started", { sessionID: sid })
  await sleep(50)
  emitEvent(env.engine, "session.text.started", { sessionID: sid })
  emitEvent(env.engine, "session.text.ended", { sessionID: sid, text: "Gateway answer" })
  env.engine.setIdle(sid)
  emitEvent(env.engine, "session.execution.succeeded", { sessionID: sid })
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("Gateway answer")), 4000)
  await sleep(120)
  check("B) gateway-prompted turn delivered once", env.mock.liveMessages().filter((m) => m.text.includes("Gateway answer")).length === 1, JSON.stringify(env.mock.liveMessages()))

  // Group lane is never mirrored into.
  store.roomUpsert({
    id: "telegram:-100:g",
    adapter: "telegram",
    channel_ref: "-100",
    kind: "group",
    bot_name: "ada",
    thread_id: null,
    thread_kind: null,
  })
  const groupSid = env.engine.addSession("ses_group", { title: "group" })
  store.roomSetActive("telegram:-100:g", groupSid.id)
  emitEvent(env.engine, "session.execution.started", { sessionID: groupSid.id })
  await sleep(80)
  emitEvent(env.engine, "session.text.started", { sessionID: groupSid.id })
  emitEvent(env.engine, "session.text.ended", { sessionID: groupSid.id, text: "Group answer" })
  env.engine.appendAssistant(groupSid.id, "a_grp", "Group answer")
  env.engine.setIdle(groupSid.id)
  emitEvent(env.engine, "session.execution.succeeded", { sessionID: groupSid.id })
  await sleep(200)
  check("B) group session never mirrored", !env.mock.sendCalls.some((m) => m.chatId === "-100"))
  await env.close()
}

// ===========================================================================
// C) CLI build-swap + rollback with fake systemctl and health
// ===========================================================================
{
  mkdirSync("/tmp/opencode", { recursive: true })
  const repo = mkdtempSync("/tmp/opencode/waseet-restart-cli-")
  const mkDist = (text) => {
    mkdirSync(join(repo, "dist"), { recursive: true })
    writeFileSync(join(repo, "dist", "marker.txt"), text)
  }
  mkDist("old")
  let clock = 0
  let unitRestarts = 0
  let phase = "old"
  const depsBase = {
    repoRoot: repo,
    gatewayUrl: "http://127.0.0.1:1",
    now: () => clock,
    sleep: async (ms) => { clock += Math.max(1, ms) },
    systemctl: () => {
      unitRestarts += 1
      phase = unitRestarts === 1 ? "new" : "rolled"
    },
    probeHealth: async () => {
      if (phase === "old") return { ok: true, pid: 100, engineOk: true, modules: [{ id: "telegram", status: "ok" }] }
      if (phase === "new") return { ok: true, pid: 200, engineOk: true, modules: [{ id: "telegram", status: "ok" }] }
      return { ok: true, pid: 300, engineOk: true, modules: [{ id: "telegram", status: "ok" }] }
    },
    build: (root, tmp) => {
      mkdirSync(tmp, { recursive: true })
      writeFileSync(join(tmp, "marker.txt"), "new")
      return true
    },
  }
  const okCode = await restartCommand(["--build", "--timeout", "2"], depsBase)
  check("C) healthy build restart exits 0", okCode === 0, `code=${okCode}`)
  check("C) new dist swapped in and previous kept", readFileSync(join(repo, "dist", "marker.txt"), "utf8") === "new" && readFileSync(join(repo, "dist.prev", "marker.txt"), "utf8") === "old")
  check("C) one unit restart", unitRestarts === 1)

  // Failing rollback: new build never becomes healthy, rollback restores old.
  mkDist("old2")
  rmSync(join(repo, "dist.prev"), { recursive: true, force: true })
  clock = 0
  unitRestarts = 0
  phase = "old"
  const failingDeps = {
    ...depsBase,
    build: (root, tmp) => {
      mkdirSync(tmp, { recursive: true })
      writeFileSync(join(tmp, "marker.txt"), "bad")
      return true
    },
    systemctl: () => {
      unitRestarts += 1
      phase = unitRestarts === 1 ? "bad" : "rolled"
    },
    probeHealth: async () => {
      if (phase === "old") return { ok: true, pid: 100, engineOk: true, modules: [{ id: "telegram", status: "ok" }] }
      if (phase === "bad") return { ok: true, pid: 200, engineOk: true, modules: [{ id: "telegram", status: "failed" }] }
      return { ok: true, pid: 300, engineOk: true, modules: [{ id: "telegram", status: "ok" }] }
    },
  }
  const badCode = await restartCommand(["--build", "--timeout", "1"], failingDeps)
  check("C) unhealthy new build exits non-zero", badCode === 1, `code=${badCode}`)
  check("C) rollback restores previous dist", readFileSync(join(repo, "dist", "marker.txt"), "utf8") === "old2")
  check("C) rollback restarts the unit again", unitRestarts === 2)

  // Build failure changes nothing and does not restart.
  unitRestarts = 0
  const before = readFileSync(join(repo, "dist", "marker.txt"), "utf8")
  const failBuild = await restartCommand(
    ["--build"],
    { ...depsBase, build: () => false },
  )
  check("C) failed build exits non-zero without restart", failBuild === 1 && unitRestarts === 0)
  check("C) failed build leaves dist untouched", readFileSync(join(repo, "dist", "marker.txt"), "utf8") === before)
  rmSync(repo, { recursive: true, force: true })
}


// ===========================================================================
// Focused review regressions (#2 #3 #4 #5 #6 #8 #9)
// ===========================================================================

// #2a: transcript longer than one legacy page — current turn at the tail wins
{
  const env = await createEnv("transcript-long")
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  const sid = "ses_long"
  env.engine.addSession(sid)
  for (let i = 0; i < 90; i += 1) {
    env.engine.appendUser(sid, `u${i}`, `question ${i}`)
    env.engine.appendAssistant(sid, `a${i}`, `OLD ANSWER ${i}`)
    env.engine.appendIdle(sid, `i${i}`)
  }
  env.engine.appendUser(sid, "u_cur", "current question")
  env.engine.appendAssistant(sid, "a_cur", "NEW ANSWER")
  env.engine.appendIdle(sid, "i_cur")
  store.roomSetActive("telegram:42", sid)
  store.obligationEnqueue(
    "telegram", "telegram:42",
    { bot: "ada", session_id: sid, room_id: "telegram:42" },
    "ob-transcript-long",
  )
  await env.restart()
  await waitFor(() => env.mock.liveMessages().some((m) => m.text.includes("NEW ANSWER")), 4000)
  await sleep(80)
  const texts = env.mock.liveMessages().map((m) => m.text)
  check("#2 long transcript recovery sends the newest turn", texts.some((t) => t.includes("NEW ANSWER")))
  check("#2 long transcript recovery never sends an older answer", !texts.some((t) => t.includes("OLD ANSWER")))
  await env.close()
}

// #2b: interrupted turn start not found in the newest page -> plain incomplete line
{
  const env = await createEnv("transcript-missing-start")
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  const sid = "ses_nostart"
  env.engine.addSession(sid)
  for (let i = 0; i < 125; i += 1) {
    env.engine.appendUser(sid, `nu${i}`, `history question ${i}`)
    env.engine.appendAssistant(sid, `na${i}`, `history answer ${i}`)
  }
  store.roomSetActive("telegram:42", sid)
  store.obligationEnqueue(
    "telegram", "telegram:42",
    { bot: "ada", session_id: sid, room_id: "telegram:42" },
    "ob-transcript-nostart",
  )
  await env.restart()
  await waitFor(
    () => env.mock.liveMessages().some((m) => m.text.includes("Your reply may be incomplete")),
    4000,
  )
  await sleep(80)
  const texts = env.mock.liveMessages().map((m) => m.text)
  check(
    "#2 missing turn start sends the plain incomplete sentence",
    texts.some((t) => t === "Your reply may be incomplete — the turn ended without a final answer."),
    JSON.stringify(texts),
  )
  check("#2 missing turn start never leaks older transcript text", !texts.some((t) => t.includes("history answer")))
  await env.close()
}

// #3: log-mode recovery matches the saved final segment by stable identity,
// never editing it to an earlier intermediate segment by position
{
  const env = await createEnv("log-identity", { verbose: "thoughts" })
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  env.mock.messages.set("m-final", {
    id: "m-final", chatId: "42", text: "FINAL ANSWER", silent: false, buttons: [], at: Date.now(),
  })
  const sid = "ses_log_identity"
  env.engine.addSession(sid)
  env.engine.appendUser(sid, "u1", "do work")
  env.engine.appendAssistant(sid, "a_inter", "Let me check.")
  env.engine.appendAssistant(sid, "a_final", "FINAL ANSWER")
  env.engine.appendIdle(sid, "i1")
  store.roomSetActive("telegram:42", sid)
  const delivery = {
    segments: [{
      refs: [{ id: "m-final" }], texts: ["FINAL ANSWER"], deliveredText: "FINAL ANSWER",
      deliveredLen: 12, closed: true, identity: "text:a_final#0",
    }],
    activityEntries: [],
  }
  store.obligationEnqueue(
    "telegram", "telegram:42",
    { bot: "ada", session_id: sid, room_id: "telegram:42" },
    "ob-log-identity",
  )
  store.obligationSetDelivery("ob-log-identity", JSON.stringify(delivery))
  await env.restart()
  await waitFor(
    () => env.current.store.obligationList("delivered").some((r) => r.obligation_id === "ob-log-identity"),
    4000,
  )
  await sleep(80)
  check(
    "#3 saved final message is not edited to the intermediate segment",
    env.mock.message("m-final")?.text === "FINAL ANSWER" &&
      !env.mock.edits.some((e) => e.text.includes("Let me check.")),
    JSON.stringify(env.mock.edits),
  )
  check(
    "#3 saved final is not resent as a new message",
    !env.mock.sendCalls.some((m) => m.text.includes("FINAL ANSWER") || m.text.includes("Let me check.")),
    JSON.stringify(env.mock.sendCalls.map((m) => m.text)),
  )
  await env.close()
}

// #4: /new takes effect before a later lane message, even while its model read is slow
{
  const env = await createEnv("command-order")
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  const old = env.engine.addSession("ses_old_order")
  store.roomSetActive("telegram:42", old.id)
  store.roomSetAnchor("telegram:42", old.id)
  env.engine.defaultModel = async () => {
    await sleep(80)
    return { id: "fake", providerID: "fake" }
  }
  env.mock.pushMessage("/new")
  await sleep(10)
  env.mock.pushMessage("after new")
  await waitFor(() => env.engine.prompts.length >= 1, 4000)
  await sleep(40)
  const prompt = env.engine.prompts[0]
  check("#4 /new resolves before the following message starts", prompt?.text === "after new")
  check("#4 following message uses the fresh session, not the old one", prompt?.sessionID !== old.id, prompt?.sessionID)
  check("#4 pending_new was consumed by that message", store.roomGet("telegram:42")?.pending_new === 0)
  await env.close()
}

// #5: recovery never sends session A's transcript into a lane now bound to B
{
  const env = await createEnv("wrong-lane")
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  env.engine.addSession("ses_A")
  env.engine.addSession("ses_B")
  env.engine.appendUser("ses_A", "uA", "secret question")
  env.engine.appendAssistant("ses_A", "aA", "SECRET FROM A")
  env.engine.appendIdle("ses_A", "iA")
  env.engine.appendUser("ses_B", "uB", "other")
  env.engine.appendAssistant("ses_B", "aB", "OTHER")
  env.engine.appendIdle("ses_B", "iB")
  store.roomSetActive("telegram:42", "ses_B")
  // Even a stale last-room pointer must not reopen the alternative lane.
  store.sessionLastRoomSet("ses_A", "telegram:42")
  store.obligationEnqueue(
    "telegram", "telegram:42",
    { bot: "ada", session_id: "ses_A", room_id: "telegram:42" },
    "ob-wrong-lane",
  )
  await env.restart()
  await waitFor(
    () => env.current.store.obligationList("abandoned").some((r) => r.obligation_id === "ob-wrong-lane"),
    4000,
  )
  await sleep(80)
  check(
    "#5 A's answer is never sent into B's lane",
    !env.mock.liveMessages().some((m) => m.text.includes("SECRET FROM A")),
    JSON.stringify(env.mock.liveMessages()),
  )
  const row = env.current.store.obligationList().find((r) => r.obligation_id === "ob-wrong-lane")
  check("#5 orphaned recovery row is abandoned with a clear reason", row?.state === "abandoned" && /lane/i.test(row?.last_error ?? ""), JSON.stringify(row))
  await env.close()
}

// #6: a lane change during a pending mirror attach cancels it before any render
{
  const env = await createEnv("mirror-pending-cancel")
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  const ext = env.engine.addSession("ses_ext_pending")
  env.engine.addSession("ses_other_pending")
  env.engine.appendUser(ext.id, "u", "external question")
  env.engine.appendAssistant(ext.id, "a", "EXTERNAL SECRET")
  env.engine.appendIdle(ext.id, "i")
  store.roomSetActive("telegram:42", ext.id)
  const originalMessages = env.engine.messages.bind(env.engine)
  let release = () => {}
  const blocked = new Promise((resolve) => { release = resolve })
  let entered = () => {}
  const waiting = new Promise((resolve) => { entered = resolve })
  let blockOnce = true
  env.engine.messages = async (sessionID, query) => {
    if (sessionID === ext.id && blockOnce) {
      blockOnce = false
      entered()
      await blocked
    }
    return await originalMessages(sessionID, query)
  }
  emitEvent(env.engine, "session.execution.started", { sessionID: ext.id })
  await Promise.race([waiting, sleep(1000)])
  const room = store.roomGet("telegram:42")
  await env.current.router["moveLaneToSession"](room, "ses_other_pending", ext.id)
  release()
  await sleep(180)
  check(
    "#6 mirror attach cancelled by lane move never sends",
    !env.mock.liveMessages().some((m) => m.text.includes("EXTERNAL SECRET")),
    JSON.stringify(env.mock.liveMessages()),
  )
  const abandoned = store.obligationList("abandoned").some((r) => r.payload_json.includes("ses_ext_pending"))
  check("#6 cancelled mirror obligation is abandoned", abandoned)
  await env.close()
}

// #8a: mirror obligation recovered via the generic path keeps the quote preamble
{
  const env = await createEnv("mirror-recover-preamble", { verbose: "thoughts" })
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  const sid = "ses_mirror_recover"
  env.engine.addSession(sid)
  env.engine.appendUser(sid, "u", "mirror question\nsecond line")
  env.engine.appendAssistant(sid, "a", "FINAL MIRROR")
  env.engine.appendIdle(sid, "i")
  store.roomSetActive("telegram:42", sid)
  store.obligationEnqueue(
    "telegram", "telegram:42",
    { bot: "ada", session_id: sid, room_id: "telegram:42", mirror: true },
    "ob-mirror-recover",
  )
  store.obligationSetDelivery(
    "ob-mirror-recover",
    JSON.stringify({
      segments: [],
      activityEntries: [{ kind: "thought", key: "m:0", text: "working" }],
      channelSentRooms: [],
    }),
  )
  await env.restart()
  await waitFor(
    () =>
      env.mock.sendCalls.concat(env.mock.edits).some((m) => String(m.text).includes("mirror question")),
    3000,
  )
  await sleep(60)
  const live = env.mock.liveMessages()
  const sentOrEdited = env.mock.sendCalls.concat(env.mock.edits)
  check(
    "#8 recovered mirror keeps the quoted first line preamble",
    sentOrEdited.some((m) => String(m.text).includes("mirror question")) &&
      env.mock.sendCalls.some((m) => m.silent === true && m.text.includes("mirror question")),
    JSON.stringify(sentOrEdited.map((m) => ({ text: m.text, silent: m.silent }))),
  )
  check(
    "#8 recovered mirror sends its final answer once",
    live.filter((m) => !m.silent && m.text.includes("FINAL MIRROR")).length === 1,
    JSON.stringify(live),
  )
  await env.close()
}

// #8b: persisted per-turn channel_send marker suppresses the final after restart
{
  const env = await createEnv("mirror-marker", { verbose: "thoughts" })
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  const sid = "ses_mirror_marker"
  env.engine.addSession(sid)
  env.engine.appendUser(sid, "u", "again")
  env.engine.appendAssistant(sid, "a", "SHOULD NOT REPEAT")
  env.engine.appendIdle(sid, "i")
  store.roomSetActive("telegram:42", sid)
  store.obligationEnqueue(
    "telegram", "telegram:42",
    { bot: "ada", session_id: sid, room_id: "telegram:42", mirror: true },
    "ob-mirror-marker",
  )
  store.obligationSetDelivery(
    "ob-mirror-marker",
    JSON.stringify({
      segments: [],
      activityEntries: [{ kind: "thought", key: "m:0", text: "working" }],
      channelSentRooms: ["telegram:42"],
    }),
  )
  await env.restart()
  await waitFor(
    () => env.current.store.obligationList("delivered").some((r) => r.obligation_id === "ob-mirror-marker"),
    4000,
  )
  await sleep(100)
  check(
    "#8 channel_send marker survives restart and prevents repeating the final",
    !env.mock.sendCalls.some((m) => m.text.includes("SHOULD NOT REPEAT")) &&
      !env.mock.edits.some((e) => e.text.includes("SHOULD NOT REPEAT")),
    JSON.stringify({ sends: env.mock.sendCalls.map((m) => m.text), edits: env.mock.edits.map((e) => e.text) }),
  )
  await env.close()
}

// #8c: a mirror obligation whose lane moved away is abandoned, never rendered
{
  const env = await createEnv("mirror-guard")
  await env.boot()
  const store = env.current.store
  store.botAdd("ada")
  store.roomUpsert({
    id: "telegram:42", adapter: "telegram", channel_ref: "42", kind: "dm",
    bot_name: "ada", thread_id: null, thread_kind: null,
  })
  env.engine.addSession("ses_guard_moved")
  env.engine.addSession("ses_guard_now")
  env.engine.appendUser("ses_guard_moved", "u", "old mirror")
  env.engine.appendAssistant("ses_guard_moved", "a", "OLD MIRROR SECRET")
  env.engine.appendIdle("ses_guard_moved", "i")
  store.roomSetActive("telegram:42", "ses_guard_now")
  store.obligationEnqueue(
    "telegram", "telegram:42",
    { bot: "ada", session_id: "ses_guard_moved", room_id: "telegram:42", mirror: true },
    "ob-mirror-guard",
  )
  await env.restart()
  await waitFor(
    () => env.current.store.obligationList("abandoned").some((r) => r.obligation_id === "ob-mirror-guard"),
    4000,
  )
  await sleep(80)
  check(
    "#8 mirror guard refuses a lane no longer bound to the session",
    !env.mock.liveMessages().some((m) => m.text.includes("OLD MIRROR SECRET")),
    JSON.stringify(env.mock.liveMessages()),
  )
  await env.close()
}

// #9a: Telegram acceptance completes once stored, while the engine prompt is still pending
{
  const env = await createEnv("accept-fast")
  await env.boot()
  let releasePrompt = () => {}
  const promptGate = new Promise((resolve) => { releasePrompt = resolve })
  let promptStarted = false
  let promptSession = null
  env.engine.prompt = async (sessionID, text) => {
    promptStarted = true
    promptSession = sessionID
    if (text === "blocked prompt") await promptGate
    return { id: `inbox_${Date.now()}` }
  }
  const update = env.mock.pushMessage("blocked prompt")
  await waitFor(() => promptStarted, 2000)
  const accepted = await waitFor(
    () => env.mock.confirmed >= update.update_id + 1,
    1200,
  )
  check("#9 Telegram confirms the update while the engine prompt is still blocked", accepted === true, `confirmed=${env.mock.confirmed}`)
  releasePrompt()
  await sleep(40)
  if (promptSession !== null) emitEvent(env.engine, "session.execution.succeeded", { sessionID: promptSession })
  await sleep(40)
  await env.close()
}

// #9c: /stop is not stuck behind a message the engine has not accepted yet
{
  const env = await createEnv("stop-bypass")
  await env.boot()
  let releasePrompt = () => {}
  const promptGate = new Promise((resolve) => { releasePrompt = resolve })
  let started = null
  let interrupted = false
  env.engine.prompt = async (sessionID) => {
    started = sessionID
    await promptGate
    return { id: `inbox_${Date.now()}` }
  }
  const realInterrupt = env.engine.interrupt?.bind(env.engine)
  env.engine.interrupt = async (id) => {
    interrupted = true
    return realInterrupt === undefined ? true : await realInterrupt(id)
  }
  env.mock.pushMessage("hangs")
  await waitFor(() => started !== null, 2000)
  env.mock.pushMessage("/stop")
  await waitFor(() => interrupted, 1500)
  check("#9 /stop runs while an earlier message is still blocked", interrupted)
  releasePrompt()
  await sleep(40)
  if (started !== null) emitEvent(env.engine, "session.execution.succeeded", { sessionID: started })
  await sleep(40)
  await env.close()
}

// #9d: a message arriving during shutdown is stored, not dropped
{
  const env = await createEnv("late-inbound")
  await env.boot()
  const old = env.current
  await old.router.stop()
  await old.router.inboundResult({
    room: { adapter: "telegram", channelRef: "42", kind: "dm" },
    sender: { externalId: "777001", name: "Owner" },
    msgRef: { id: "late-1" }, text: "sent while stopping", raw: {},
  })
  check("#9 a message during shutdown is kept for the next process",
    old.store.inboundQueuePending().some((row) => row.msg_id === "late-1"))
  await env.close()
}

// #9b: stored but unprompted inbound replays once after restart
{
  const env = await createEnv("queue-replay")
  const store = Store.open(env.db)
  const payload = {
    room: { adapter: "telegram", channelRef: "42", kind: "dm" },
    sender: { externalId: "777001", name: "Owner" },
    msgRef: { id: "stored-unprompted" },
    text: "stored before boot",
    raw: {},
  }
  store.inboundEnqueue("telegram", "stored-unprompted", "telegram:42", JSON.stringify(payload))
  store.close()
  await env.boot()
  await waitFor(() => env.engine.prompts.some((p) => p.text === "stored before boot"), 3000)
  await sleep(80)
  check(
    "#9 stored-unprompted inbound replays exactly once after restart",
    env.engine.prompts.filter((p) => p.text === "stored before boot").length === 1,
    JSON.stringify(env.engine.prompts),
  )
  await env.close()
}

// #9c: an already-admitted stored inbound is detected via transcript and not replayed
{
  const env = await createEnv("queue-skip")
  env.engine.addSession("ses_already")
  env.engine.appendUser("ses_already", "u1", "already prompted")
  const store = Store.open(env.db)
  const payload = {
    room: { adapter: "telegram", channelRef: "42", kind: "dm" },
    sender: { externalId: "777001", name: "Owner" },
    msgRef: { id: "stored-already" },
    text: "already prompted",
    raw: {},
  }
  const row = store.inboundEnqueue("telegram", "stored-already", "telegram:42", JSON.stringify(payload)).row
  store.inboundQueueStart(row.seq)
  store.inboundQueueSetPrompted(row.seq, "ses_already", "already prompted")
  store.close()
  await env.boot()
  await sleep(250)
  check(
    "#9 already-admitted inbound is skipped on replay",
    env.engine.prompts.length === 0,
    JSON.stringify(env.engine.prompts),
  )
  await env.close()
}

// #9d: a throwing inbound retries a bounded number of times, sends one notice, and the lane moves on
{
  const env = await createEnv("queue-throwing")
  await env.boot()
  let boomAttempts = 0
  const seen = []
  env.engine.prompt = async (_sessionID, text) => {
    seen.push(text)
    if (text === "boom update") {
      boomAttempts += 1
      throw new Error("engine down")
    }
    return { id: `inbox_${seen.length}` }
  }
  env.mock.pushMessage("boom update")
  await waitFor(
    () => env.mock.liveMessages().some((m) => m.text.includes("something failed while handling that")),
    4000,
  )
  await sleep(80)
  const notices = env.mock.liveMessages().filter((m) => m.text.includes("something failed while handling that"))
  check("#9 throwing inbound is tried a bounded three times", boomAttempts === 3, `attempts=${boomAttempts}`)
  check("#9 throwing inbound sends exactly one one-line notice", notices.length === 1, JSON.stringify(notices))
  env.mock.pushMessage("works after failure")
  await waitFor(() => seen.includes("works after failure"), 3000)
  check("#9 lane keeps moving after a failed update", seen.includes("works after failure"), JSON.stringify(seen))
  await env.close()
}

console.log(failures === 0 ? "PASS all restart smoke checks" : `FAIL ${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
