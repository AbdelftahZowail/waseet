/**
 * Approval/form safety smoke, mock only: real Router/Store/Config/Renderer
 * from dist, a fake engine and fake adapters, throwaway directory.
 *
 *   node scripts/approvals-smoke.mjs
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const load = (path) => import(new URL(`file://${join(REPO_ROOT, "dist", path)}`).href)
const { Router } = await load("core/router.js")
const { Store } = await load("core/store.js")
const { Config } = await load("core/config.js")
const { StreamRenderer } = await load("core/render.js")

let failures = 0
function check(name, ok, detail = "") {
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(10)
  }
  return false
}

// -- throwaway root ----------------------------------------------------------

mkdirSync("/tmp/opencode", { recursive: true })
const root = mkdtempSync("/tmp/opencode/waseet-approvals-")
for (const dir of [
  join(root, "config"),
  join(root, "data"),
  join(root, "bots", "ada"),
  join(root, "bots", "bob"),
]) mkdirSync(dir, { recursive: true })
writeFileSync(
  join(root, "config", "waseet.json"),
  JSON.stringify({
    channels: {
      mock: { defaultBot: "ada", allow: ["7"] },
      plain: { defaultBot: "ada", allow: ["7"] },
    },
    permissions: { timeoutMin: 0 },
    forms: { timeoutMin: 0 },
    packs: {},
    bots: {},
    behavior: {},
  }),
)
for (const bot of ["ada", "bob"]) {
  writeFileSync(join(root, "bots", bot, "bot.json"), JSON.stringify({ name: bot }))
  writeFileSync(join(root, "bots", bot, "SOUL.md"), `# ${bot}\n`)
}
const config = new Config(join(root, "config", "waseet.json"))
const store = Store.open(join(root, "data", "waseet.db"))

// -- fake engine -------------------------------------------------------------

class FakeEngine {
  sessions = new Map()
  prompts = []
  replies = []
  permissionCalls = []
  formReplies = []
  failPermissionAlways = false
  failPermissionCount = 0
  permissionDelayMs = 0
  permissionGate = null
  permissionGateWhen = null
  permissionFailWhen = null
  permissionsList = []
  permissionsThrows = false
  subs = new Set()
  seq = 0
  constructor(homeDir = join(root, "bots", "ada")) {
    this.homeDir = homeDir
  }
  events() {
    const queue = []
    this.subs.add(queue)
    const subs = this.subs
    return (async function* () {
      try {
        for (;;) {
          if (queue.length > 0) yield queue.shift()
          else await sleep(5)
        }
      } finally {
        subs.delete(queue)
      }
    })()
  }
  addSession(id, extra = {}) {
    const row = {
      id,
      title: id,
      agent: "waseet-ada",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), updated: Date.now() },
      location: { directory: this.homeDir },
      ...extra,
    }
    this.sessions.set(id, row)
    return row
  }
  async sessionCreate() {
    return this.addSession(`ses_fake_${++this.seq}`)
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
  async prompt(sessionID, text) {
    this.prompts.push({ sessionID, text })
    for (const queue of this.subs) {
      queue.push({
        type: "session.execution.succeeded",
        id: `ev-${this.prompts.length}`,
        data: { sessionID },
      })
    }
    return { id: `inbox-${this.prompts.length}` }
  }
  async permissionReply(sessionID, askID, decision, message = null) {
    const call = { sessionID, askID, decision, message }
    this.permissionCalls.push(call)
    if (
      this.permissionGate !== null &&
      (this.permissionGateWhen === null || this.permissionGateWhen(call))
    ) {
      await this.permissionGate.promise
    }
    if (this.permissionDelayMs > 0) await sleep(this.permissionDelayMs)
    if (this.permissionFailWhen !== null && this.permissionFailWhen(call)) {
      throw new Error("engine permission down")
    }
    if (this.failPermissionAlways) throw new Error("engine permission down")
    if (this.failPermissionCount > 0) {
      this.failPermissionCount -= 1
      throw new Error("engine permission down")
    }
    this.replies.push({ sessionID, askID, decision, message })
  }
  async formReply(sessionID, formID, answer) {
    this.formReplies.push({ sessionID, formID, answer })
  }
  async instructionPut() {}
  async instructionDelete() {}
  async instructionEntries() {
    return []
  }
  async messages() {
    return []
  }
  async messagesAll() {
    return []
  }
  async permissions() {
    if (this.permissionsThrows) throw new Error("permissions unavailable")
    return this.permissionsList
  }
  async commands() {
    return []
  }
  async models() {
    return []
  }
  async compact() {
    return {}
  }
  async contextUsage() {
    return null
  }
  async waitForIdle() {}
  async interrupt() {
    return true
  }
  async info() {
    return { version: "smoke" }
  }
}

// -- fake adapters -----------------------------------------------------------

function makeAdapter(id, caps = {}) {
  const sent = []
  const edits = []
  const removes = []
  const calls = { value: 0 }
  const ctl = {
    failAll: false,
    failNext: 0,
    throwNext: 0,
    noRefNext: 0,
    delayMs: 0,
    failOn: null,
    gate: null,
    gateWhen: null,
  }
  let seq = 0
  const adapter = {
    id,
    caps: {
      edit: true,
      buttons: true,
      threads: true,
      files: false,
      fileOut: false,
      typing: false,
      maxLen: 4096,
      markdown: "none",
      ...caps,
    },
    async start() {},
    async stop() {},
    async send(room, out) {
      calls.value += 1
      const callIndex = calls.value
      if (ctl.gate !== null && (ctl.gateWhen === null || ctl.gateWhen(out))) {
        await ctl.gate.promise
      }
      if (ctl.delayMs > 0) await sleep(ctl.delayMs)
      if (ctl.throwNext > 0) {
        ctl.throwNext -= 1
        sent.push({ room, out, failed: "throw" })
        throw new Error("adapter send threw")
      }
      if (ctl.failAll || ctl.failNext > 0 || (ctl.failOn !== null && ctl.failOn(out, callIndex))) {
        if (ctl.failNext > 0) ctl.failNext -= 1
        sent.push({ room, out, failed: "ok:false" })
        return { ok: false, error: "adapter down" }
      }
      const record = { room, out }
      sent.push(record)
      if (ctl.noRefNext > 0) {
        ctl.noRefNext -= 1
        return { ok: true }
      }
      const ref = { id: `${id}-m${++seq}`, chat: room.channelRef }
      record.ref = ref
      return { ok: true, ref }
    },
    async edit(room, ref, text) {
      edits.push({ room, ref, text })
    },
    async remove(room, ref) {
      removes.push(ref.id)
    },
  }
  return { adapter, sent, edits, removes, calls, ctl }
}

function makeGate() {
  let release = () => {}
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}

const mock = makeAdapter("mock", { buttons: true })
const plain = makeAdapter("plain", { buttons: false })
const engine = new FakeEngine()
const router = new Router({
  engine,
  store,
  config,
  adapters: () =>
    new Map([
      ["mock", mock.adapter],
      ["plain", plain.adapter],
    ]),
  packs: () => new Map(),
  log: () => {},
  startedAt: new Date().toISOString(),
})

// -- helpers -----------------------------------------------------------------

let msgSeq = 0
function setupRoom(adapterID, channelRef, session, opts = {}) {
  const id =
    opts.threadId === undefined
      ? `${adapterID}:${channelRef}`
      : `${adapterID}:${channelRef}:t${opts.threadId}`
  const bot = opts.bot ?? "ada"
  store.roomUpsert({
    id,
    adapter: adapterID,
    channel_ref: String(channelRef),
    kind: opts.kind ?? "dm",
    bot_name: bot,
    thread_id: opts.threadId ?? null,
    thread_kind: opts.threadId === undefined ? null : "forum",
  })
  if (session !== undefined) {
    engine.addSession(session, { location: { directory: join(root, "bots", bot) } })
    store.roomSetActive(id, session)
  }
  return { id, room: store.roomGet(id) }
}

async function sendInbound(opts) {
  const adapterID = opts.adapter ?? "mock"
  const channelRef = String(opts.channel ?? "7")
  const room = {
    adapter: adapterID,
    channelRef,
    kind: opts.kind ?? "dm",
  }
  if (opts.threadId !== undefined) {
    room.threadId = String(opts.threadId)
    room.threadKind = "forum"
  }
  await router.inbound({
    room,
    sender: { externalId: "7", name: "Owner" },
    msgRef: { id: opts.msgId ?? `in-${++msgSeq}`, chat: channelRef },
    text: opts.text,
    raw: {},
  })
}

function cardRecords(adapter, label = "Approval needed:") {
  return adapter.sent.filter(
    (record) => typeof record.out?.text === "string" && record.out.text.includes(label),
  )
}

// ===========================================================================
// Fix 1: unseen approval cards never become answerable, and are retried
// ===========================================================================

{
  let seen = null
  const bad = makeAdapter("render-bad", { buttons: true, maxLen: 4096 })
  bad.ctl.failAll = true
  const renderer = new StreamRenderer(bad.adapter, {
    throttleMs: 1,
    typing: false,
    onPermissionAsk: (ask, replyHint, delivered) => {
      seen = { ask, replyHint, delivered }
    },
  })
  async function* events() {
    yield {
      type: "permission.asked",
      data: {
        id: "ask_render_fail",
        sessionID: "ses_render_fail",
        action: "bash",
        resources: ["echo hi"],
      },
    }
    yield { type: "session.execution.succeeded", data: { sessionID: "ses_render_fail" } }
  }
  const handle = renderer.render("ses_render_fail", events(), {
    adapter: "mock",
    channelRef: "7",
    kind: "dm",
  })
  await handle.done
  check(
    "render: failed approval delivery is reported as undelivered",
    seen !== null && seen.delivered === false,
    JSON.stringify(seen),
  )

  let seenNoRef = null
  const noRef = makeAdapter("render-noref", { buttons: true })
  noRef.ctl.noRefNext = 1
  const renderer2 = new StreamRenderer(noRef.adapter, {
    throttleMs: 1,
    typing: false,
    onPermissionAsk: (_ask, _hint, delivered) => {
      seenNoRef = delivered
    },
  })
  async function* events2() {
    yield {
      type: "permission.asked",
      data: { id: "ask_no_ref", sessionID: "ses_no_ref", action: "read", resources: ["a"] },
    }
    yield { type: "session.execution.succeeded", data: { sessionID: "ses_no_ref" } }
  }
  const handle2 = renderer2.render("ses_no_ref", events2(), {
    adapter: "mock",
    channelRef: "7",
    kind: "dm",
  })
  await handle2.done
  check("render: ok:true without a ref counts as delivered", seenNoRef === true, String(seenNoRef))

  let seenSplit = null
  const split = makeAdapter("render-split", { buttons: true, maxLen: 60 })
  split.ctl.failOn = (_out, callIndex) => callIndex > 1
  const renderer3 = new StreamRenderer(split.adapter, {
    throttleMs: 1,
    typing: false,
    onPermissionAsk: (_ask, _hint, delivered) => {
      seenSplit = delivered
    },
  })
  async function* events3() {
    yield {
      type: "permission.asked",
      data: {
        id: "ask_split",
        sessionID: "ses_split",
        action: "bash",
        resources: ["echo " + "x".repeat(120)],
      },
    }
    yield { type: "session.execution.succeeded", data: { sessionID: "ses_split" } }
  }
  const handle3 = renderer3.render("ses_split", events3(), {
    adapter: "mock",
    channelRef: "7",
    kind: "dm",
  })
  await handle3.done
  check(
    "render: a partially failed multi-chunk card is undelivered",
    seenSplit === false,
    String(seenSplit),
  )
}

{
  const { room } = setupRoom("mock", "101", "ses_f1")
  const ask = { id: "ask_f1_retry", sessionID: "ses_f1", action: "bash", resources: ["echo f1"] }
  router.askRedeliverDelaysMs = [25, 25, 25, 25]
  engine.permissionsList = [{ id: "ask_f1_retry", sessionID: "ses_f1" }]
  mock.ctl.failAll = true
  router.watchAsk("ses_f1", room, ask, false)
  const beforeReplies = engine.replies.length
  await sendInbound({ channel: "101", text: "1" })
  check(
    "fix1: an undelivered approval is not answerable by 1",
    engine.replies.length === beforeReplies && router.asks.has("ask_f1_retry"),
    JSON.stringify(engine.replies.slice(beforeReplies)),
  )
  check(
    "fix1: an undelivered approval is excluded from numberedAsks",
    router.numberedAsks.get(room.id) !== "ask_f1_retry",
    String(router.numberedAsks.get(room.id)),
  )
  // Retries keep going while still open...
  const retriesWhileDown = await waitFor(() => cardRecords(mock).length >= 2, 500)
  const retrySendsBefore = cardRecords(mock).filter((r) => r.out.text.includes("echo f1")).length
  check(
    "fix1: an undelivered approval is retried while open",
    retriesWhileDown || retrySendsBefore >= 2,
    `cards=${cardRecords(mock).length}`,
  )
  // ...and once delivery succeeds it becomes answerable exactly once.
  mock.ctl.failAll = false
  const delivered = await waitFor(() => router.numberedAsks.get(room.id) === "ask_f1_retry", 700)
  check("fix1: a successful retry makes the ask answerable", delivered, String(router.numberedAsks.get(room.id)))
  const sentCardsForAsk = mock.sent.filter(
    (r) => typeof r.out?.text === "string" && r.out.text.includes("echo f1") && r.failed === undefined,
  )
  check(
    "fix1: retry sends the same card text and buttons",
    sentCardsForAsk.length === 1 &&
      sentCardsForAsk[0].out.text.startsWith("Approval needed:\n") &&
      sentCardsForAsk[0].out.buttons?.[0]?.value === "approve:ask_f1_retry" &&
      sentCardsForAsk[0].out.buttons?.[1]?.value === "deny:ask_f1_retry",
    JSON.stringify(sentCardsForAsk.map((r) => r.out)),
  )
  const afterDelivered = cardRecords(mock).filter((r) => r.out.text.includes("echo f1")).length
  await sleep(100)
  check(
    "fix1: delivered ask is not re-sent again",
    cardRecords(mock).filter((r) => r.out.text.includes("echo f1")).length === afterDelivered,
    `before=${afterDelivered}`,
  )
  await sendInbound({ channel: "101", text: "1" })
  check(
    "fix1: delivered retry is answerable by 1",
    engine.replies.at(-1)?.askID === "ask_f1_retry" && engine.replies.at(-1)?.decision === "once",
    JSON.stringify(engine.replies.at(-1)),
  )
}

{
  // overlapping retries send one card
  const { room } = setupRoom("mock", "101b", "ses_f1_overlap")
  const ask = { id: "ask_f1_overlap", sessionID: "ses_f1_overlap", action: "bash", resources: ["echo overlap"] }
  router.askRedeliverDelaysMs = [5000]
  engine.permissionsList = [{ id: "ask_f1_overlap", sessionID: "ses_f1_overlap" }]
  mock.ctl.failAll = false
  const baseline = mock.calls.value
  router.watchAsk("ses_f1_overlap", room, ask, false)
  const pending = router.asks.get("ask_f1_overlap")
  const hasRedeliver = typeof router.redeliverAsk === "function"
  check("fix1: redelivery entry point exists", hasRedeliver)
  if (hasRedeliver) {
    const gate = makeGate()
    mock.ctl.gate = gate
    const p1 = router.redeliverAsk("ask_f1_overlap", pending)
    const p2 = router.redeliverAsk("ask_f1_overlap", pending)
    await sleep(15)
    const inFlight = mock.calls.value - baseline
    gate.release()
    await Promise.all([p1, p2])
    mock.ctl.gate = null
    const cardsForOverlap = mock.sent.filter(
      (r) => typeof r.out?.text === "string" && r.out.text.includes("echo overlap") && r.failed === undefined,
    )
    check(
      "fix1: two overlapping retries send one card",
      inFlight === 1 && cardsForOverlap.length === 1,
      JSON.stringify({ inFlight, cards: cardsForOverlap.length }),
    )
    // cleanup
    mock.ctl.failAll = true
  }
  if (router.asks.has("ask_f1_overlap")) {
    engine.replies.push({ sessionID: "ses_f1_overlap", askID: "ask_f1_overlap", decision: "once", message: null })
    router.asks.delete("ask_f1_overlap")
    router.numberedAsks.delete(room.id)
  }
  mock.ctl.failAll = false
}

// ===========================================================================
// Normal approve/deny flow: buttons and numbered fallback unchanged
// ===========================================================================

{
  const btnAdapter = makeAdapter("norm-btn", { buttons: true })
  let seen = null
  const renderer = new StreamRenderer(btnAdapter.adapter, {
    throttleMs: 1,
    typing: false,
    onPermissionAsk: (ask, replyHint, delivered) => {
      seen = { ask, replyHint, delivered }
    },
  })
  async function* events() {
    yield {
      type: "permission.asked",
      data: { id: "ask_norm_btn", sessionID: "ses_norm_btn", action: "bash", resources: ["echo norm"] },
    }
    yield { type: "session.execution.succeeded", data: { sessionID: "ses_norm_btn" } }
  }
  const handle = renderer.render("ses_norm_btn", events(), {
    adapter: "mock",
    channelRef: "7",
    kind: "dm",
  })
  await handle.done
  const card = btnAdapter.sent.find((r) => r.out?.text?.startsWith("Approval needed:"))
  check(
    "normal buttons: card text and buttons unchanged",
    card !== undefined &&
      card.out.text === "Approval needed:\nbash: echo norm" &&
      JSON.stringify(card.out.buttons) ===
        JSON.stringify([
          { label: "Approve", value: "approve:ask_norm_btn" },
          { label: "Deny", value: "deny:ask_norm_btn" },
        ]) &&
      seen?.replyHint === "approve:ask_norm_btn | deny:ask_norm_btn" &&
      seen?.delivered === true,
    JSON.stringify({ card: card?.out, seen }),
  )

  const { room } = setupRoom("mock", "102", "ses_norm_btn")
  mock.sent.length = 0
  router.watchAsk("ses_norm_btn", room, {
    id: "ask_norm_btn",
    sessionID: "ses_norm_btn",
    action: "bash",
    resources: ["echo norm"],
  })
  await sendInbound({ channel: "102", text: "approve:ask_norm_btn" })
  check(
    "normal buttons: approve replies and confirmation text unchanged",
    engine.replies.at(-1)?.askID === "ask_norm_btn" &&
      engine.replies.at(-1)?.decision === "once" &&
      mock.sent.at(-1)?.out?.text === "✅ approved",
    JSON.stringify({ reply: engine.replies.at(-1), last: mock.sent.at(-1)?.out }),
  )
  router.watchAsk("ses_norm_btn", room, {
    id: "ask_norm_btn_deny",
    sessionID: "ses_norm_btn",
    action: "bash",
    resources: ["echo norm"],
  })
  await sendInbound({ channel: "102", text: "deny:ask_norm_btn_deny" })
  check(
    "normal buttons: deny replies and confirmation text unchanged",
    engine.replies.at(-1)?.askID === "ask_norm_btn_deny" &&
      engine.replies.at(-1)?.decision === "reject" &&
      mock.sent.at(-1)?.out?.text === "🚫 denied",
    JSON.stringify({ reply: engine.replies.at(-1), last: mock.sent.at(-1)?.out }),
  )

  const plainRendererAdapter = makeAdapter("norm-plain", { buttons: false })
  const plainRenderer = new StreamRenderer(plainRendererAdapter.adapter, {
    throttleMs: 1,
    typing: false,
  })
  async function* plainEvents() {
    yield {
      type: "permission.asked",
      data: { id: "ask_plain", sessionID: "ses_plain", action: "bash", resources: ["echo plain"] },
    }
    yield { type: "session.execution.succeeded", data: { sessionID: "ses_plain" } }
  }
  const plainHandle = plainRenderer.render("ses_plain", plainEvents(), {
    adapter: "plain",
    channelRef: "7",
    kind: "dm",
  })
  await plainHandle.done
  const plainCard = plainRendererAdapter.sent.find((r) => r.out?.text?.startsWith("Approval needed:"))
  check(
    "normal no-buttons: numbered fallback card unchanged",
    plainCard !== undefined &&
      plainCard.out.text ===
        "Approval needed:\nbash: echo plain\n\nReply with 1 to Approve\nReply with 2 to Deny" &&
      plainCard.out.buttons === undefined,
    JSON.stringify(plainCard?.out),
  )

  const { room: plainRoom } = setupRoom("plain", "103", "ses_plain")
  plain.sent.length = 0
  router.watchAsk("ses_plain", plainRoom, {
    id: "ask_plain",
    sessionID: "ses_plain",
    action: "bash",
    resources: ["echo plain"],
  })
  await sendInbound({ adapter: "plain", channel: "103", text: "1" })
  check(
    "normal no-buttons: 1 approves with unchanged confirmation",
    engine.replies.at(-1)?.askID === "ask_plain" &&
      engine.replies.at(-1)?.decision === "once" &&
      plain.sent.at(-1)?.out?.text === "✅ approved",
    JSON.stringify({ reply: engine.replies.at(-1), last: plain.sent.at(-1)?.out }),
  )
  router.watchAsk("ses_plain", plainRoom, {
    id: "ask_plain_deny",
    sessionID: "ses_plain",
    action: "bash",
    resources: ["echo plain"],
  })
  await sendInbound({ adapter: "plain", channel: "103", text: "2" })
  check(
    "normal no-buttons: 2 denies with unchanged confirmation",
    engine.replies.at(-1)?.askID === "ask_plain_deny" &&
      engine.replies.at(-1)?.decision === "reject" &&
      plain.sent.at(-1)?.out?.text === "🚫 denied",
    JSON.stringify({ reply: engine.replies.at(-1), last: plain.sent.at(-1)?.out }),
  )
}

{
  // double-tap: one engine reply
  const { room } = setupRoom("mock", "102b", "ses_double")
  router.watchAsk("ses_double", room, {
    id: "ask_double",
    sessionID: "ses_double",
    action: "bash",
    resources: ["echo double"],
  })
  const before = engine.replies.filter((r) => r.askID === "ask_double").length
  engine.permissionDelayMs = 50
  await Promise.all([
    sendInbound({ channel: "102b", text: "approve:ask_double" }),
    sendInbound({ channel: "102b", text: "approve:ask_double" }),
  ])
  engine.permissionDelayMs = 0
  const count = engine.replies.filter((r) => r.askID === "ask_double").length - before
  check("double-tap sends one engine reply", count === 1, `count=${count}`)
}

// ===========================================================================
// B: explicit approval ids answer an undelivered card; failures keep re-sends
// ===========================================================================

{
  const { room } = setupRoom("mock", "140", "ses_b_explicit")
  router.askRedeliverDelaysMs = [5000]
  engine.permissionsList = [{ id: "ask_b_explicit", sessionID: "ses_b_explicit" }]
  mock.sent.length = 0
  router.watchAsk(
    "ses_b_explicit",
    room,
    { id: "ask_b_explicit", sessionID: "ses_b_explicit", action: "bash", resources: ["echo bex"] },
    false,
  )
  await sendInbound({ channel: "140", text: "approve:ask_b_explicit" })
  check(
    "B: explicit approve:<id> answers an undelivered ask",
    engine.replies.at(-1)?.askID === "ask_b_explicit" &&
      engine.replies.at(-1)?.decision === "once" &&
      mock.sent.at(-1)?.out?.text === "✅ approved" &&
      !router.asks.has("ask_b_explicit"),
    JSON.stringify({ reply: engine.replies.at(-1), last: mock.sent.at(-1)?.out }),
  )
}

{
  const { room } = setupRoom("mock", "141", "ses_b_fail")
  router.askRedeliverDelaysMs = [60, 60, 60, 60]
  engine.permissionsList = [{ id: "ask_b_fail", sessionID: "ses_b_fail" }]
  engine.permissionsThrows = false
  engine.failPermissionCount = 1
  mock.sent.length = 0
  router.watchAsk(
    "ses_b_fail",
    room,
    { id: "ask_b_fail", sessionID: "ses_b_fail", action: "bash", resources: ["echo bfail"] },
    false,
  )
  const callsBefore = engine.permissionCalls.filter((c) => c.askID === "ask_b_fail").length
  await sendInbound({ channel: "141", text: "approve:ask_b_fail" })
  const delivered = await waitFor(() => router.asks.get("ask_b_fail")?.delivered === true, 800)
  const cards = mock.sent.filter(
    (r) =>
      r.failed === undefined &&
      typeof r.out?.text === "string" &&
      r.out.text.includes("Approval needed:") &&
      r.out.text.includes("echo bfail"),
  )
  check(
    "B: failed explicit answer to undelivered ask keeps re-send scheduling",
    engine.permissionCalls.filter((c) => c.askID === "ask_b_fail").length === callsBefore + 1 &&
      mock.sent.some((r) => r.out?.text?.startsWith("⚠ could not answer that approval: ")) &&
      delivered &&
      cards.length === 1,
    JSON.stringify({ calls: engine.permissionCalls.filter((c) => c.askID === "ask_b_fail").length, delivered, cards: cards.length, texts: mock.sent.map((r) => r.out?.text) }),
  )
  const current = router.asks.get("ask_b_fail")
  if (current !== undefined) router.clearAskTimers(current)
  router.asks.delete("ask_b_fail")
  router.numberedAsks.delete(room.id)
}

// ===========================================================================
// Fix 2: unseen forms do not consume numbers and are retried
// ===========================================================================

function formData(formID, sessionID, key = "choice") {
  return {
    form: {
      id: formID,
      sessionID,
      title: "Pick one",
      fields: [
        {
          key,
          title: "Choice",
          type: "boolean",
          required: true,
        },
      ],
    },
  }
}

{
  const { room } = setupRoom("mock", "104", "ses_f2")
  router.formRedeliverDelaysMs = [5000]
  mock.ctl.failAll = true
  await router.formCreated(mock.adapter, room, formData("form_f2_undeliv", "ses_f2"))
  check(
    "fix2: failed form send marks the form undelivered",
    router.forms.get(room.id)?.delivered === false,
    JSON.stringify(router.forms.get(room.id)?.delivered),
  )
  const beforeForms = engine.formReplies.length
  await sendInbound({ channel: "104", text: "1" })
  check(
    "fix2: undelivered form does not consume a number",
    engine.formReplies.length === beforeForms && router.forms.has(room.id),
    JSON.stringify(engine.formReplies.slice(beforeForms)),
  )
  // form ... text commands still work while undelivered
  await sendInbound({ channel: "104", text: "form cancel" })
  check(
    "fix2: form text command still works while undelivered",
    !router.forms.has(room.id) && mock.sent.at(-1)?.out?.text === "form cancelled — nothing was sent.",
    JSON.stringify(mock.sent.at(-1)?.out),
  )
  mock.ctl.failAll = false
}

{
  const { room } = setupRoom("mock", "105", "ses_f2_retry")
  router.formRedeliverDelaysMs = [25, 25, 25, 25]
  mock.ctl.failAll = false
  mock.sent.length = 0
  mock.ctl.failNext = 1
  await router.formCreated(mock.adapter, room, formData("form_f2_retry", "ses_f2_retry"))
  const delivered = await waitFor(() => router.forms.get(room.id)?.delivered === true, 700)
  check("fix2: an undelivered form is retried until delivered", delivered, String(router.forms.get(room.id)?.delivered))
  const formCards = cardRecords(mock, "📝 Pick one").filter((r) => r.out.text.includes("Pick one"))
  check(
    "fix2: form retry sends the same text and buttons",
    formCards.length >= 2 &&
      formCards.every((r) => r.out.text === formCards[0].out.text) &&
      JSON.stringify(formCards.at(-1).out.buttons ?? null) === JSON.stringify(formCards[0].out.buttons ?? null),
    JSON.stringify(formCards.map((r) => r.out)),
  )
  const before = engine.formReplies.length
  await sendInbound({ channel: "105", text: "1" })
  check(
    "fix2: delivered form then answers a number",
    engine.formReplies.length === before + 1 &&
      engine.formReplies.at(-1)?.formID === "form_f2_retry" &&
      engine.formReplies.at(-1)?.answer?.choice === true,
    JSON.stringify(engine.formReplies.at(-1)),
  )
}

{
  const { room } = setupRoom("mock", "106", "ses_f2_noref")
  router.formRedeliverDelaysMs = [25]
  mock.ctl.noRefNext = 1
  await router.formCreated(mock.adapter, room, formData("form_f2_noref", "ses_f2_noref"))
  check(
    "fix2: ok:true without a ref delivers the form",
    router.forms.get(room.id)?.delivered === true,
    String(router.forms.get(room.id)?.delivered),
  )
  router.clearPendingForm(router.forms.get(room.id))
}

{
  const { room } = setupRoom("mock", "106b", "ses_f2_cancel")
  router.formRedeliverDelaysMs = [40]
  mock.sent.length = 0
  mock.ctl.failNext = 1
  await router.formCreated(mock.adapter, room, formData("form_f2_cancel", "ses_f2_cancel"))
  const countBefore = mock.sent.filter((r) => r.out?.text?.includes("📝 Pick one")).length
  await sendInbound({ channel: "106b", text: "form cancel" })
  await sleep(140)
  const countAfter = mock.sent.filter((r) => r.out?.text?.includes("📝 Pick one")).length
  check("fix2: cancelling an undelivered form stops retries", countAfter === countBefore, `${countBefore}->${countAfter}`)
}

{
  const { room } = setupRoom("mock", "106c", "ses_f2_expire")
  router.formRedeliverDelaysMs = [500]
  mock.sent.length = 0
  mock.ctl.failNext = 1
  await router.formCreated(mock.adapter, room, formData("form_f2_expire", "ses_f2_expire"))
  const pending = router.forms.get(room.id)
  const countBefore = mock.sent.filter((r) => r.out?.text?.includes("📝 Pick one")).length
  await router.expireForm(room, pending)
  await sleep(80)
  const countAfter = mock.sent.filter((r) => r.out?.text?.includes("📝 Pick one")).length
  check("fix2: expiring an undelivered form stops retries", countAfter === countBefore, `${countBefore}->${countAfter}`)
}

// ===========================================================================
// Fix 3: disconnect / switchBot keep the visible card answerable by 1/2
// ===========================================================================

{
  const { room } = setupRoom("mock", "107", "ses_f3")
  router.watchAsk("ses_f3", room, { id: "ask_f3_disconnect", sessionID: "ses_f3", action: "bash", resources: ["echo f3"] })
  await sendInbound({ channel: "107", text: "/disconnect" })
  await sendInbound({ channel: "107", text: "1" })
  check(
    "fix3: disconnect keeps the approval card answerable by 1",
    engine.replies.at(-1)?.askID === "ask_f3_disconnect" &&
      engine.replies.at(-1)?.decision === "once",
    JSON.stringify(engine.replies.at(-1)),
  )
}

{
  const { room } = setupRoom("mock", "108", "ses_f3_switch", { bot: "ada" })
  router.watchAsk("ses_f3_switch", room, {
    id: "ask_f3_switch",
    sessionID: "ses_f3_switch",
    action: "bash",
    resources: ["echo f3s"],
  })
  await sendInbound({ channel: "108", text: "/bot bob" })
  check("switchBot test target changed bot", store.roomGet(room.id)?.bot_name === "bob", String(store.roomGet(room.id)?.bot_name))
  await sendInbound({ channel: "108", text: "1", adapter: "mock" })
  // room row bot is bob; route resolves existing room mock:108
  check(
    "fix3: switchBot keeps the approval card answerable by 1",
    engine.replies.at(-1)?.askID === "ask_f3_switch" &&
      engine.replies.at(-1)?.decision === "once",
    JSON.stringify(engine.replies.at(-1)),
  )
}

// ===========================================================================
// Fix 4: failed timeout reply keeps the ask open, warns once, retries
// ===========================================================================

{
  const { room } = setupRoom("mock", "109", "ses_f4_ok")
  config.set("permissions.timeoutMin", 1)
  mock.sent.length = 0
  router.watchAsk("ses_f4_ok", room, { id: "ask_f4_ok", sessionID: "ses_f4_ok", action: "bash", resources: ["echo f4"] })
  await router.expireAsk("ses_f4_ok", room, { id: "ask_f4_ok", sessionID: "ses_f4_ok", action: "bash", resources: ["echo f4"] }, 1)
  check(
    "fix4: successful timeout denies and sends the existing text",
    engine.replies.at(-1)?.askID === "ask_f4_ok" &&
      engine.replies.at(-1)?.decision === "reject" &&
      engine.replies.at(-1)?.message === "approval timed out" &&
      mock.sent.at(-1)?.out?.text === "⏱ approval timed out — denied." &&
      !router.asks.has("ask_f4_ok"),
    JSON.stringify({ reply: engine.replies.at(-1), last: mock.sent.at(-1)?.out }),
  )
}

{
  const { room } = setupRoom("mock", "110", "ses_f4_fail")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 100
  mock.sent.length = 0
  const ask = { id: "ask_f4_fail", sessionID: "ses_f4_fail", action: "bash", resources: ["echo f4f"] }
  engine.permissionsList = [{ id: "ask_f4_fail", sessionID: "ses_f4_fail" }]
  router.watchAsk("ses_f4_fail", room, ask)
  engine.failPermissionAlways = true
  const callsBefore = engine.permissionCalls.filter((c) => c.askID === "ask_f4_fail").length
  await router.expireAsk("ses_f4_fail", room, ask, 1)
  const timeoutCalls = engine.permissionCalls.filter((c) => c.askID === "ask_f4_fail").length - callsBefore
  const warning = "⚠ could not close that approval — it is still open, so you can still answer it."
  check(
    "fix4: failed timeout tries the engine 3 times and keeps the ask open",
    timeoutCalls === 3 && router.asks.has("ask_f4_fail") && router.asks.get("ask_f4_fail")?.answering === false,
    JSON.stringify({ timeoutCalls, open: router.asks.has("ask_f4_fail") }),
  )
  check(
    "fix4: failed timeout warns once instead of claiming denied",
    mock.sent.filter((r) => r.out?.text === warning).length === 1 &&
      !mock.sent.some((r) => r.out?.text === "⏱ approval timed out — denied."),
    JSON.stringify(mock.sent.map((r) => r.out?.text)),
  )
  // Let the retry succeed.
  engine.failPermissionAlways = false
  const denied = await waitFor(() => !router.asks.has("ask_f4_fail"), 800)
  check(
    "fix4: retry every timeoutRetryDelayMs denies after recovery",
    denied && mock.sent.some((r) => r.out?.text === "⏱ approval timed out — denied."),
    JSON.stringify({ denied, texts: mock.sent.map((r) => r.out?.text) }),
  )
  check(
    "fix4: warning is only sent once",
    mock.sent.filter((r) => r.out?.text === warning).length === 1,
    String(mock.sent.filter((r) => r.out?.text === warning).length),
  )
}

{
  const { room } = setupRoom("mock", "111", "ses_f4_answer")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 150
  const ask = { id: "ask_f4_answer", sessionID: "ses_f4_answer", action: "bash", resources: ["echo f4a"] }
  engine.permissionsList = [{ id: "ask_f4_answer", sessionID: "ses_f4_answer" }]
  router.watchAsk("ses_f4_answer", room, ask)
  engine.failPermissionAlways = true
  await router.expireAsk("ses_f4_answer", room, ask, 1)
  engine.failPermissionAlways = false
  mock.sent.length = 0
  const rejectsBefore = engine.permissionCalls.filter(
    (c) => c.askID === "ask_f4_answer" && c.decision === "reject",
  ).length
  await sendInbound({ channel: "111", text: "1" })
  await sleep(300)
  const rejectsAfter = engine.permissionCalls.filter(
    (c) => c.askID === "ask_f4_answer" && c.decision === "reject",
  ).length
  check(
    "fix4: answering during the retry window cancels the timer",
    router.asks.has("ask_f4_answer") === false &&
      rejectsAfter === rejectsBefore &&
      engine.replies.some((r) => r.askID === "ask_f4_answer" && r.decision === "once") &&
      mock.sent.at(-1)?.out?.text === "✅ approved",
    JSON.stringify({ rejects: rejectsAfter - rejectsBefore, last: mock.sent.at(-1)?.out }),
  )
}

{
  const { room } = setupRoom("mock", "112", "ses_f4_rearm")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 5000
  const ask = { id: "ask_f4_rearm", sessionID: "ses_f4_rearm", action: "bash", resources: ["echo f4r"] }
  engine.permissionsList = [{ id: "ask_f4_rearm", sessionID: "ses_f4_rearm" }]
  router.watchAsk("ses_f4_rearm", room, ask)
  const pending = router.asks.get("ask_f4_rearm")
  pending.deadline = Date.now() - 1000
  mock.sent.length = 0
  engine.failPermissionCount = 1
  await router.approvalReply(mock.adapter, room, "ask_f4_rearm", "once", "✅ approved")
  await sleep(100)
  const timeoutRejects = engine.permissionCalls.filter((c) => c.askID === "ask_f4_rearm" && c.decision === "reject")
  check(
    "fix4: failed manual answer after deadline does not arm a 0 ms loop",
    router.asks.has("ask_f4_rearm") &&
      timeoutRejects.length === 0 &&
      !mock.sent.some((r) => r.out?.text === "⏱ approval timed out — denied."),
    JSON.stringify({ open: router.asks.has("ask_f4_rearm"), timeoutRejects: timeoutRejects.length, texts: mock.sent.map((r) => r.out?.text) }),
  )
  // cleanup
  const current = router.asks.get("ask_f4_rearm")
  if (current !== undefined) router.clearAskTimers(current)
  router.asks.delete("ask_f4_rearm")
  router.numberedAsks.delete(room.id)
  config.set("permissions.timeoutMin", 0)
}

// ===========================================================================
// C/D/E: asks that vanished at the engine are detected and dropped
// ===========================================================================

{
  const { room } = setupRoom("mock", "142", "ses_c_gone")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 100
  engine.failPermissionAlways = true
  engine.permissionsThrows = false
  engine.permissionsList = []
  mock.sent.length = 0
  const ask = { id: "ask_c_gone", sessionID: "ses_c_gone", action: "bash", resources: ["echo cgone"] }
  router.watchAsk("ses_c_gone", room, ask)
  await router.expireAsk("ses_c_gone", room, ask, 1)
  const warning = "⚠ could not close that approval — it is still open, so you can still answer it."
  check(
    "C: timeout on an ask gone at engine drops it and sends denied",
    !router.asks.has("ask_c_gone") &&
      router.numberedAsks.get(room.id) !== "ask_c_gone" &&
      mock.sent.some((r) => r.out?.text === "⏱ approval timed out — denied.") &&
      !mock.sent.some((r) => r.out?.text === warning) &&
      engine.permissionCalls.filter((c) => c.askID === "ask_c_gone" && c.decision === "reject").length === 3,
    JSON.stringify({ open: router.asks.has("ask_c_gone"), texts: mock.sent.map((r) => r.out?.text) }),
  )
  engine.failPermissionAlways = false
  config.set("permissions.timeoutMin", 0)
}

{
  const { room } = setupRoom("mock", "143", "ses_c_open")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 100
  engine.failPermissionAlways = true
  engine.permissionsThrows = false
  engine.permissionsList = [{ id: "ask_c_open", sessionID: "ses_c_open" }]
  mock.sent.length = 0
  const ask = { id: "ask_c_open", sessionID: "ses_c_open", action: "bash", resources: ["echo copen"] }
  router.watchAsk("ses_c_open", room, ask)
  await router.expireAsk("ses_c_open", room, ask, 1)
  const warning = "⚠ could not close that approval — it is still open, so you can still answer it."
  check(
    "C: timeout on an ask still pending at engine keeps it open and warns",
    router.asks.has("ask_c_open") &&
      mock.sent.some((r) => r.out?.text === warning) &&
      !mock.sent.some((r) => r.out?.text === "⏱ approval timed out — denied.") &&
      engine.permissionCalls.filter((c) => c.askID === "ask_c_open" && c.decision === "reject").length === 3,
    JSON.stringify({ open: router.asks.has("ask_c_open"), texts: mock.sent.map((r) => r.out?.text) }),
  )
  const current = router.asks.get("ask_c_open")
  if (current !== undefined) router.clearAskTimers(current)
  router.asks.delete("ask_c_open")
  router.numberedAsks.delete(room.id)
  engine.failPermissionAlways = false
  config.set("permissions.timeoutMin", 0)
}

{
  const { room } = setupRoom("mock", "144", "ses_c_unknown")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 100
  engine.failPermissionAlways = true
  engine.permissionsThrows = true
  engine.permissionsList = []
  mock.sent.length = 0
  const ask = { id: "ask_c_unknown", sessionID: "ses_c_unknown", action: "bash", resources: ["echo cunk"] }
  router.watchAsk("ses_c_unknown", room, ask)
  await router.expireAsk("ses_c_unknown", room, ask, 1)
  const warning = "⚠ could not close that approval — it is still open, so you can still answer it."
  check(
    "C: failed permissions probe keeps the ask open",
    router.asks.has("ask_c_unknown") && mock.sent.some((r) => r.out?.text === warning),
    JSON.stringify(mock.sent.map((r) => r.out?.text)),
  )
  const current = router.asks.get("ask_c_unknown")
  if (current !== undefined) router.clearAskTimers(current)
  router.asks.delete("ask_c_unknown")
  router.numberedAsks.delete(room.id)
  engine.failPermissionAlways = false
  engine.permissionsThrows = false
  config.set("permissions.timeoutMin", 0)
}

{
  const { room } = setupRoom("mock", "145", "ses_d_gone")
  router.askRedeliverDelaysMs = [25, 25, 25]
  engine.permissionsThrows = false
  engine.permissionsList = []
  mock.sent.length = 0
  router.watchAsk(
    "ses_d_gone",
    room,
    { id: "ask_d_gone", sessionID: "ses_d_gone", action: "bash", resources: ["echo dgone"] },
    false,
  )
  await sleep(150)
  check(
    "D: re-send drops an ask gone at engine instead of showing a card",
    !router.asks.has("ask_d_gone") &&
      router.numberedAsks.get(room.id) !== "ask_d_gone" &&
      mock.sent.filter((r) => r.out?.text?.includes("echo dgone")).length === 0,
    JSON.stringify({ open: router.asks.has("ask_d_gone"), texts: mock.sent.map((r) => r.out?.text) }),
  )
}

{
  const { room } = setupRoom("mock", "146", "ses_d_missing")
  router.askRedeliverDelaysMs = [25, 25, 25]
  mock.sent.length = 0
  const savedPermissions = engine.permissions
  engine.permissions = undefined
  router.watchAsk(
    "ses_d_missing",
    room,
    { id: "ask_d_missing", sessionID: "ses_d_missing", action: "bash", resources: ["echo dmiss"] },
    false,
  )
  const delivered = await waitFor(() => router.asks.get("ask_d_missing")?.delivered === true, 700)
  engine.permissions = savedPermissions
  check(
    "D: missing permissions helper still re-sends the card",
    delivered && mock.sent.some((r) => r.out?.text?.includes("echo dmiss")),
    JSON.stringify({ delivered, texts: mock.sent.map((r) => r.out?.text) }),
  )
  const current = router.asks.get("ask_d_missing")
  if (current !== undefined) router.clearAskTimers(current)
  router.asks.delete("ask_d_missing")
  router.numberedAsks.delete(room.id)
}

{
  const { room } = setupRoom("mock", "147", "ses_e_gone")
  config.set("permissions.timeoutMin", 0)
  engine.failPermissionAlways = true
  engine.permissionsThrows = false
  engine.permissionsList = []
  router.watchAsk("ses_e_gone", room, {
    id: "ask_e_gone",
    sessionID: "ses_e_gone",
    action: "bash",
    resources: ["echo egone"],
  })
  await sendInbound({ channel: "147", text: "/disconnect" })
  mock.sent.length = 0
  const promptsBefore = engine.prompts.length
  await sendInbound({ channel: "147", text: "1" })
  check(
    "E: failed answer to gone ask warns then drops it",
    mock.sent.some((r) => r.out?.text === "⚠ could not answer that approval: engine permission down") &&
      !router.asks.has("ask_e_gone") &&
      router.numberedAsks.get(room.id) !== "ask_e_gone" &&
      engine.prompts.length === promptsBefore,
    JSON.stringify({ open: router.asks.has("ask_e_gone"), numbered: router.numberedAsks.get(room.id), texts: mock.sent.map((r) => r.out?.text) }),
  )
  const promptsBefore2 = engine.prompts.length
  await sendInbound({ channel: "147", text: "1" })
  check(
    "E: after the dead ask is dropped, bare 1 reaches the model",
    engine.prompts.length === promptsBefore2 + 1,
    JSON.stringify({ prompts: engine.prompts.length - promptsBefore2 }),
  )
  engine.failPermissionAlways = false
}

// ===========================================================================
// Races: timeout vs answer, redelivery vs settle, extra callback ids
// ===========================================================================

{
  const { room } = setupRoom("mock", "150", "ses_race_wait")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 5000
  engine.permissionFailWhen = null
  engine.failPermissionAlways = false
  engine.failPermissionCount = 1
  engine.permissionsList = [{ id: "ask_race_wait", sessionID: "ses_race_wait" }]
  mock.sent.length = 0
  engine.replies.length = 0
  const ask = { id: "ask_race_wait", sessionID: "ses_race_wait", action: "bash", resources: ["echo rw"] }
  router.watchAsk("ses_race_wait", room, ask)
  const expire = router.expireAsk("ses_race_wait", room, ask, 1)
  await sleep(25)
  await sendInbound({ channel: "150", text: "approve:ask_race_wait" })
  await expire
  check(
    "race1: answer during timeout wait wins over expiry",
    engine.replies.filter((r) => r.askID === "ask_race_wait" && r.decision === "once").length === 1 &&
      engine.replies.filter((r) => r.askID === "ask_race_wait" && r.decision === "reject").length === 0 &&
      !router.asks.has("ask_race_wait") &&
      mock.sent.some((r) => r.out?.text === "✅ approved") &&
      !mock.sent.some((r) => r.out?.text === "⏱ approval timed out — denied."),
    JSON.stringify({ replies: engine.replies, texts: mock.sent.map((r) => r.out?.text) }),
  )
  engine.failPermissionCount = 0
  config.set("permissions.timeoutMin", 0)
}

{
  const { room } = setupRoom("mock", "151", "ses_race_failcall")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 5000
  engine.failPermissionAlways = false
  engine.failPermissionCount = 0
  engine.permissionsList = [{ id: "ask_race_failcall", sessionID: "ses_race_failcall" }]
  engine.permissionFailWhen = (call) =>
    call.askID === "ask_race_failcall" && call.decision === "reject"
  const gate = makeGate()
  engine.permissionGate = gate
  engine.permissionGateWhen = (call) =>
    call.askID === "ask_race_failcall" && call.decision === "reject"
  mock.sent.length = 0
  engine.replies.length = 0
  const ask = { id: "ask_race_failcall", sessionID: "ses_race_failcall", action: "bash", resources: ["echo rf"] }
  router.watchAsk("ses_race_failcall", room, ask)
  const expire = router.expireAsk("ses_race_failcall", room, ask, 1)
  await waitFor(
    () => engine.permissionCalls.some((c) => c.askID === "ask_race_failcall" && c.decision === "reject"),
    500,
  )
  await sendInbound({ channel: "151", text: "approve:ask_race_failcall" })
  gate.release()
  await expire
  engine.permissionGate = null
  engine.permissionGateWhen = null
  engine.permissionFailWhen = null
  check(
    "race1: answer during failing timeout call runs immediately",
    engine.replies.filter((r) => r.askID === "ask_race_failcall" && r.decision === "once").length === 1 &&
      engine.replies.filter((r) => r.askID === "ask_race_failcall" && r.decision === "reject").length === 0 &&
      !router.asks.has("ask_race_failcall") &&
      mock.sent.some((r) => r.out?.text === "✅ approved") &&
      !mock.sent.some((r) => r.out?.text === "⏱ approval timed out — denied."),
    JSON.stringify({ replies: engine.replies, texts: mock.sent.map((r) => r.out?.text) }),
  )
  const leftover = router.asks.get("ask_race_failcall")
  if (leftover !== undefined) router.clearAskTimers(leftover)
  router.asks.delete("ask_race_failcall")
  router.numberedAsks.delete(room.id)
  config.set("permissions.timeoutMin", 0)
}

{
  const { room } = setupRoom("mock", "152", "ses_race_succeedcall")
  config.set("permissions.timeoutMin", 1)
  router.timeoutRetryDelayMs = 5000
  engine.failPermissionAlways = false
  engine.failPermissionCount = 0
  engine.permissionFailWhen = null
  engine.permissionsList = [{ id: "ask_race_succeedcall", sessionID: "ses_race_succeedcall" }]
  const gate = makeGate()
  engine.permissionGate = gate
  engine.permissionGateWhen = (call) =>
    call.askID === "ask_race_succeedcall" && call.decision === "reject"
  mock.sent.length = 0
  engine.replies.length = 0
  const ask = {
    id: "ask_race_succeedcall",
    sessionID: "ses_race_succeedcall",
    action: "bash",
    resources: ["echo rs"],
  }
  router.watchAsk("ses_race_succeedcall", room, ask)
  const expire = router.expireAsk("ses_race_succeedcall", room, ask, 1)
  await waitFor(
    () => engine.permissionCalls.some((c) => c.askID === "ask_race_succeedcall" && c.decision === "reject"),
    500,
  )
  await sendInbound({ channel: "152", text: "approve:ask_race_succeedcall" })
  const queuedWhileInFlight =
    router.asks.get("ask_race_succeedcall")?.queuedAnswer?.decision === "once"
  gate.release()
  await expire
  engine.permissionGate = null
  engine.permissionGateWhen = null
  check(
    "race1: answer during succeeding timeout call is remembered then discarded",
    queuedWhileInFlight &&
      engine.replies.filter((r) => r.askID === "ask_race_succeedcall" && r.decision === "once").length === 0 &&
      engine.replies.filter((r) => r.askID === "ask_race_succeedcall" && r.decision === "reject").length === 1 &&
      !router.asks.has("ask_race_succeedcall") &&
      mock.sent.some((r) => r.out?.text === "⏱ approval timed out — denied.") &&
      !mock.sent.some((r) => r.out?.text === "✅ approved"),
    JSON.stringify({ queuedWhileInFlight, replies: engine.replies, texts: mock.sent.map((r) => r.out?.text) }),
  )
  config.set("permissions.timeoutMin", 0)
}

{
  const { room } = setupRoom("mock", "153", "ses_race_ask2")
  router.askRedeliverDelaysMs = [5000]
  engine.permissionsList = [{ id: "ask_race_ask2", sessionID: "ses_race_ask2" }]
  engine.failPermissionAlways = false
  engine.permissionFailWhen = null
  mock.sent.length = 0
  mock.removes.length = 0
  engine.replies.length = 0
  const ask = { id: "ask_race_ask2", sessionID: "ses_race_ask2", action: "bash", resources: ["echo race2"] }
  router.watchAsk("ses_race_ask2", room, ask, false)
  const pending = router.asks.get("ask_race_ask2")
  const gate = makeGate()
  mock.ctl.gate = gate
  mock.ctl.gateWhen = (out) => typeof out.text === "string" && out.text.startsWith("Approval needed:")
  const callsBefore = mock.calls.value
  const redeliver = router.redeliverAsk("ask_race_ask2", pending)
  await waitFor(() => mock.calls.value > callsBefore, 500)
  await sendInbound({ channel: "153", text: "approve:ask_race_ask2" })
  gate.release()
  await redeliver
  mock.ctl.gate = null
  mock.ctl.gateWhen = null
  const card = mock.sent.find((r) => typeof r.out?.text === "string" && r.out.text.includes("echo race2"))
  check(
    "race2: redelivered card is removed after answer settles the ask",
    !router.asks.has("ask_race_ask2") &&
      engine.replies.filter((r) => r.askID === "ask_race_ask2" && r.decision === "once").length === 1 &&
      card?.ref !== undefined &&
      mock.removes.includes(card.ref.id),
    JSON.stringify({ removes: mock.removes, card: card?.ref, texts: mock.sent.map((r) => r.out?.text) }),
  )
}

{
  const { room } = setupRoom("mock", "154", "ses_race_form2")
  config.set("forms.timeoutMin", 0)
  router.formRedeliverDelaysMs = [5000]
  mock.ctl.failAll = false
  mock.ctl.failNext = 1
  mock.sent.length = 0
  mock.removes.length = 0
  await router.formCreated(mock.adapter, room, formData("form_race2", "ses_race_form2"))
  const pending = router.forms.get(room.id)
  const gate = makeGate()
  mock.ctl.gate = gate
  mock.ctl.gateWhen = (out) => typeof out.text === "string" && out.text.startsWith("📝")
  const callsBefore = mock.calls.value
  const redeliver = router.redeliverForm(pending)
  await waitFor(() => mock.calls.value > callsBefore, 500)
  await sendInbound({ channel: "154", text: "form cancel" })
  gate.release()
  await redeliver
  mock.ctl.gate = null
  mock.ctl.gateWhen = null
  const card = mock.sent.find(
    (r) => r.failed === undefined && typeof r.out?.text === "string" && r.out.text.includes("Pick one"),
  )
  check(
    "race2: redelivered form card is removed after cancel settles it",
    !router.forms.has(room.id) &&
      card?.ref !== undefined &&
      mock.removes.includes(card.ref.id),
    JSON.stringify({ removes: mock.removes, card: card?.ref, texts: mock.sent.map((r) => r.out?.text) }),
  )
}

{
  const { room } = setupRoom("mock", "155", "ses_race_log")
  await sendInbound({ channel: "155", text: "hello", msgId: "real-in-155" })
  await sendInbound({ channel: "155", text: "/stop", msgId: "stop:155:draft-1" })
  await sendInbound({ channel: "155", text: "/stop", msgId: "press:q-9" })
  const log = store.chatLogRecent(room.id, 20)
  check(
    "race3: stop: and press: ids are not logged; typed messages stay logged",
    log.some((entry) => entry.msg_id === "real-in-155") &&
      !log.some((entry) => entry.msg_id.startsWith("stop:") || entry.msg_id.startsWith("press:")),
    JSON.stringify(log),
  )
}

// ===========================================================================
// Fix 6: button presses are not written to the chat log (/undo)
// ===========================================================================

{
  const { room } = setupRoom("mock", "130", "ses_f6")
  await sendInbound({ channel: "130", text: "hello", msgId: "real-in-130" })
  store.chatLogAdd(room.id, "out", "bot-out-1")
  mock.removes.length = 0
  await sendInbound({
    channel: "130",
    text: "cmd:stop:ses_f6",
    msgId: "cbq:130",
  })
  const log = store.chatLogRecent(room.id, 20)
  check(
    "fix6: inbound button press is not logged in chat_log",
    !log.some((entry) => entry.msg_id.startsWith("cbq:")),
    JSON.stringify(log),
  )
  store.chatLogAdd(room.id, "out", "bot-out-2")
  await sendInbound({ channel: "130", text: "/undo", msgId: "undo-130" })
  check(
    "fix6: /undo deletes the real user message, not a button press",
    mock.removes.includes("real-in-130") && !mock.removes.includes("cbq:130"),
    JSON.stringify(mock.removes),
  )
}

store.close()
rmSync(root, { recursive: true, force: true })
console.log(failures === 0 ? "approvals smoke: all passed" : `approvals smoke: ${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
