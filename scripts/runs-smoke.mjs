/**
 * Router-level smoke for the send/run capabilities: `channel_send` stay and
 * bot-only sends, `run_session`, `runs_list` and background delivery.
 *
 *   node scripts/runs-smoke.mjs      (after a build)
 *
 * Real Router, Store and Config with a fake engine and a fake adapter. No
 * network, no live engine, throwaway directory under /tmp/opencode.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const load = (path) => import(new URL(`file://${join(REPO_ROOT, "dist", path)}`).href)
const { Router } = await load("core/router.js")
const { Store } = await load("core/store.js")
const { Config } = await load("core/config.js")

let failures = 0
function check(name, ok, detail = "") {
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(10)
  }
  return false
}

// -- throwaway root ----------------------------------------------------------

mkdirSync("/tmp/opencode", { recursive: true })
const root = mkdtempSync("/tmp/opencode/waseet-runs-smoke-")
const home = join(root, "bots", "ada")
for (const dir of [join(root, "config"), join(root, "data"), home]) mkdirSync(dir, { recursive: true })
writeFileSync(join(home, "bot.json"), JSON.stringify({ model: null, channels: [] }))
writeFileSync(
  join(root, "config", "waseet.json"),
  JSON.stringify({
    channels: { telegram: { defaultBot: "ada", allow: ["7"] } },
    packs: {},
    bots: {},
    behavior: { proactive: true },
    runs: { retryBaseMs: 10, maxDeliveryAttempts: 3 },
  }),
)
const config = new Config(join(root, "config", "waseet.json"))
const store = Store.open(join(root, "data", "waseet.db"))
store.botAdd("ada")

// -- fake engine -------------------------------------------------------------

class FakeEngine {
  sessions = new Map()
  transcripts = new Map()
  waiters = new Map()
  prompts = []
  created = []
  seq = 0
  failCreate = null
  failPrompt = null

  addSession(id, extra = {}) {
    const row = {
      id,
      title: "t",
      agent: "waseet-ada",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), updated: Date.now() },
      location: { directory: home },
      ...extra,
    }
    this.sessions.set(id, row)
    return row
  }

  async sessionCreate(input = {}) {
    if (this.failCreate !== null) throw new Error(this.failCreate)
    const row = this.addSession(`ses_run_${++this.seq}`, {
      title: input.title ?? "untitled",
      agent: input.agent,
      location: input.location ?? { directory: home },
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.parentID !== undefined ? { parentID: input.parentID } : {}),
    })
    this.created.push({ id: row.id, input })
    return row
  }

  async prompt(sessionID, text, delivery) {
    if (this.failPrompt !== null) throw new Error(this.failPrompt)
    this.prompts.push({ sessionID, text, delivery })
    return { id: `inbox_${this.prompts.length}` }
  }

  async waitForIdle(sessionID) {
    const row = this.sessions.get(sessionID)
    if (row === undefined) throw new Error("no such session")
    if (row._idle === true) return
    await new Promise((resolveWait, rejectWait) => {
      const list = this.waiters.get(sessionID) ?? []
      list.push({ resolveWait, rejectWait })
      this.waiters.set(sessionID, list)
    })
  }

  finish(sessionID, { text = undefined, outcome = undefined } = {}) {
    const row = this.sessions.get(sessionID)
    if (row === undefined) throw new Error("finish: no such session")
    row._idle = true
    if (outcome !== undefined) row.outcome = outcome
    if (typeof text === "string") {
      this.transcripts.set(sessionID, [
        { id: "msg_assistant", type: "assistant", content: [{ type: "text", text }] },
      ])
    } else {
      this.transcripts.set(sessionID, [])
    }
    for (const waiter of this.waiters.get(sessionID) ?? []) waiter.resolveWait()
    this.waiters.delete(sessionID)
  }

  async sessionGet(id) {
    const row = this.sessions.get(id)
    if (row === undefined) throw new Error("no such session")
    return row
  }
  async messages(sessionID) {
    return this.transcripts.get(sessionID) ?? []
  }
  async defaultModel() {
    return null
  }
  async models() {
    return []
  }
  async setModel() {}
  async sessionList() {
    return [...this.sessions.values()]
  }
  async sessionListAll() {
    return [...this.sessions.values()]
  }
  async sessionArchive() {}
  async instructionPut() {}
  async instructionDelete() {}
  async instructionEntries() {
    return []
  }
  async permissionReply() {}
  async permissions() {
    return []
  }
  async commands() {
    return []
  }
  async contextUsage() {
    return null
  }
  async interrupt() {
    return true
  }
  async info() {
    return { version: "smoke" }
  }
}

// -- fake adapter ------------------------------------------------------------

const sent = []
let failSends = 0
let failError = "transport failed"
let sendSeq = 0
const adapter = {
  id: "telegram",
  caps: {
    edit: true,
    buttons: true,
    threads: true,
    files: false,
    fileOut: false,
    typing: false,
    maxLen: 4096,
    markdown: "plain",
  },
  async start() {},
  async stop() {},
  async send(room, out) {
    if (failSends > 0) {
      failSends -= 1
      return { ok: false, error: failError }
    }
    sendSeq += 1
    sent.push({ room: { ...room }, text: out.text, buttons: out.buttons ?? null, id: String(sendSeq) })
    return { ok: true, ref: { id: String(sendSeq) } }
  },
  async edit() {},
  async remove() {},
  async renameTopic() {},
}

// -- router / state ----------------------------------------------------------

store.roomUpsert({ id: "telegram:7", adapter: "telegram", channel_ref: "7", kind: "dm", bot_name: "ada" })
store.roomSetActive("telegram:7", "ses_main")
store.roomTouch("telegram:7")
store.lastRoomSet("ada", "telegram:7")
store.currentBindingSet("ada", "ses_main", "anchor")

const engine = new FakeEngine()
engine.addSession("ses_main", { title: "main", _idle: true })

const makeRouter = () =>
  new Router({
    engine,
    store,
    config,
    adapters: () => new Map([["telegram", adapter]]),
    packs: () => new Map(),
    log: () => {},
    startedAt: new Date().toISOString(),
  })

let router = makeRouter()
router.startRuns()

function resetLane() {
  store.roomSetActive("telegram:7", "ses_main")
  store.roomTouch("telegram:7")
  store.lastRoomSet("ada", "telegram:7")
  store.currentBindingSet("ada", "ses_main", "anchor")
}
const texts = (needle) => sent.filter((entry) => entry.text.includes(needle))
const terminal = (id) => {
  const row = store.runGet(id)
  return row !== null && ["delivered", "done", "failed"].includes(row.status)
}

// -- 1) result delivered once, reply continues the session -------------------

resetLane()
sent.length = 0
const first = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "do the background job",
  title: "job one",
  model: "fake/model",
})
check("run_session returns ok with runId and sessionID", first.ok === true && typeof first.runId === "string" && typeof first.sessionID === "string", JSON.stringify(first))
const firstSid = first.sessionID
const firstRunId = first.runId
const createdRow = engine.created.at(-1)
check(
  "run_session creates a top-level session at the bot home with the bot agent",
  createdRow?.input.agent === "waseet-ada" &&
    createdRow?.input.location?.directory === home &&
    createdRow?.input.title === "job one" &&
    createdRow?.input.parentID === undefined,
  JSON.stringify(createdRow?.input),
)
check(
  "run_session parses model provider/id and submits the prompt",
  JSON.stringify(createdRow?.input.model) === JSON.stringify({ providerID: "fake", id: "model" }) &&
    engine.prompts.at(-1)?.sessionID === firstSid &&
    engine.prompts.at(-1)?.text === "do the background job",
  JSON.stringify({ model: createdRow?.input.model, prompt: engine.prompts.at(-1) }),
)
check("run starts in running before the session finishes", store.runGet(firstRunId)?.status === "running", String(store.runGet(firstRunId)?.status))
await sleep(25)
check("no delivery happens before the session goes idle", sent.length === 0, JSON.stringify(sent.map((e) => e.text)))

engine.finish(firstSid, { text: "FINAL ANSWER" })
check("the finished run reaches delivered", await waitFor(() => store.runGet(firstRunId)?.status === "delivered"), String(store.runGet(firstRunId)?.status))
check("the final assistant text is delivered exactly once", texts("FINAL ANSWER").length === 1, JSON.stringify(sent.map((e) => e.text)))
check(
  "delivery switches the lane onto the run session so a reply continues it",
  store.roomGet("telegram:7")?.active_session_id === firstSid,
  String(store.roomGet("telegram:7")?.active_session_id),
)
await sleep(40)
check("no duplicate delivery after it settled", texts("FINAL ANSWER").length === 1, JSON.stringify(sent.map((e) => e.text)))

// -- 1a) a result over the platform limit arrives whole, in parts -----------
resetLane()
sent.length = 0
const long = await router.toolCall("run_session", { sessionID: "ses_main", prompt: "long job" })
engine.finish(long.sessionID, { text: "LONGPART word ".repeat(700) })
await waitFor(() => terminal(long.runId))
{
  const parts = texts("LONGPART")
  check(
    "a long result is split under maxLen with nothing lost",
    store.runGet(long.runId)?.status === "delivered" &&
      parts.length > 1 &&
      parts.every((entry) => entry.text.length <= 4096) &&
      parts.reduce((n, entry) => n + entry.text.split("LONGPART").length - 1, 0) === 700,
    JSON.stringify(parts.map((entry) => entry.text.length)),
  )
}

// -- 1c) stopping mid-send records the send, so a restart does not repeat it --
resetLane()
sent.length = 0
{
  const run = await router.toolCall("run_session", { sessionID: "ses_main", prompt: "stop race" })
  const realSend = adapter.send.bind(adapter)
  let entered = false
  adapter.send = async (...args) => {
    entered = true
    await sleep(80)
    return realSend(...args)
  }
  engine.finish(run.sessionID, { text: "STOPRACE" })
  await waitFor(() => entered)
  await router.stopRuns()
  adapter.send = realSend
  router = makeRouter()
  router.startRuns()
  await sleep(80)
  check(
    "a send in flight at shutdown is delivered once across a restart",
    store.runGet(run.runId)?.status === "delivered" && texts("STOPRACE").length === 1,
    JSON.stringify({ status: store.runGet(run.runId)?.status, n: texts("STOPRACE").length }),
  )
}
{
  const before = sent.length
  const forged = await router.toolCall("channel_send", { sessionID: "ses_main", text: "FORGED", stay: true, bot: "mona" })
  check("stay refuses another bot's name from a session", forged.ok === false && sent.length === before, JSON.stringify(forged))
}

// -- 1b) omitted title: engine owns the title, delivery and runs_list read it --
resetLane()
sent.length = 0
const untitled = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "a prompt the title must not be derived from",
})
const untitledInput = engine.created.at(-1)?.input
check(
  "omitting title creates the session without a title (no prompt fallback)",
  untitled.ok === true &&
    untitledInput !== undefined &&
    !("title" in untitledInput) &&
    store.runGet(untitled.runId)?.title === null &&
    untitledInput.title === undefined,
  JSON.stringify(untitledInput),
)
engine.sessions.get(untitled.sessionID).title = "engine generated title"
engine.finish(untitled.sessionID, { text: "UNTITLED RESULT" })
check("untitled run delivers", await waitFor(() => store.runGet(untitled.runId)?.status === "delivered"), String(store.runGet(untitled.runId)?.status))
check(
  "delivery reads the session's current engine title",
  sent.some((entry) => entry.text.includes("engine generated title")) &&
    texts("UNTITLED RESULT").length === 1,
  JSON.stringify(sent.map((e) => e.text)),
)
const untitledList = await router.toolCall("runs_list", { sessionID: "ses_main", limit: 10 })
check(
  "runs_list reads the current engine title at call time",
  untitledList.runs?.find((row) => row.id === untitled.runId)?.title === "engine generated title",
  JSON.stringify(untitledList.runs?.find((row) => row.id === untitled.runId)),
)

// -- 2) gateway restart mid-run ----------------------------------------------

resetLane()
sent.length = 0
const restartRun = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "survive a restart",
  deliver: "chat",
})
const restartSid = restartRun.sessionID
const restartId = restartRun.runId
check("restart run is running", store.runGet(restartId)?.status === "running")
router.stopRuns()
const routerAfterRestart = makeRouter()
routerAfterRestart.startRuns()
router = routerAfterRestart
engine.finish(restartSid, { text: "AFTER RESTART" })
check("a restarted gateway resumes watching and delivers", await waitFor(() => store.runGet(restartId)?.status === "delivered"), String(store.runGet(restartId)?.status))
check("the resumed run is delivered exactly once", texts("AFTER RESTART").length === 1, JSON.stringify(sent.map((e) => e.text)))

// -- 3) failed delivery retries, then succeeds / then fails bounded ----------

resetLane()
sent.length = 0
failSends = 2
failError = "temporary delivery error"
const retryRun = await router.toolCall("run_session", { sessionID: "ses_main", prompt: "retry delivery" })
engine.finish(retryRun.sessionID, { text: "RETRY RESULT" })
check("delivery retries after failures and then succeeds", await waitFor(() => store.runGet(retryRun.runId)?.status === "delivered", 4000), String(store.runGet(retryRun.runId)?.status))
check(
  "retry eventually delivered once and recorded the attempts",
  texts("RETRY RESULT").length === 1 && store.runGet(retryRun.runId)?.attempts === 2,
  JSON.stringify({ sent: sent.map((e) => e.text), row: store.runGet(retryRun.runId) }),
)

failSends = 20
failError = "permanent delivery error"
const failedRun = await router.toolCall("run_session", { sessionID: "ses_main", prompt: "fail delivery" })
engine.finish(failedRun.sessionID, { text: "NEVER DELIVERED" })
check("a bounded number of failed deliveries marks the run failed", await waitFor(() => store.runGet(failedRun.runId)?.status === "failed", 4000), String(store.runGet(failedRun.runId)?.status))
const failedRow = store.runGet(failedRun.runId)
check(
  "failed delivery records the error after the configured attempts",
  failedRow?.attempts === 3 && /permanent delivery error/.test(failedRow?.last_error ?? ""),
  JSON.stringify(failedRow),
)
check("nothing was sent for the failed run", texts("NEVER DELIVERED").length === 0)
failSends = 0

// -- 4) duplicate idempotency key -------------------------------------------

resetLane()
sent.length = 0
const dupKeyFirst = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "first prompt",
  key: "dup-key",
  deliver: "none",
})
const createdAfterFirst = engine.created.length
const promptsAfterFirst = engine.prompts.length
const dupKeySecond = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "second prompt",
  key: "dup-key",
  deliver: "none",
})
check(
  "duplicate key returns the existing run and starts nothing",
  dupKeyFirst.ok === true &&
    dupKeySecond.ok === true &&
    dupKeySecond.runId === dupKeyFirst.runId &&
    dupKeySecond.sessionID === dupKeyFirst.sessionID &&
    engine.created.length === createdAfterFirst &&
    engine.prompts.length === promptsAfterFirst &&
    engine.prompts.at(-1)?.text === "first prompt",
  JSON.stringify({ first: dupKeyFirst, second: dupKeySecond, created: engine.created.length - createdAfterFirst }),
)
engine.finish(dupKeyFirst.sessionID, { text: "silent answer" })
check("deliver none completes silently", await waitFor(() => store.runGet(dupKeyFirst.runId)?.status === "done"), String(store.runGet(dupKeyFirst.runId)?.status))
check(
  "deliver none never calls the adapter and keeps the result text",
  sent.length === 0 && store.runGet(dupKeyFirst.runId)?.result_text === "silent answer",
  JSON.stringify({ sent: sent.length, row: store.runGet(dupKeyFirst.runId) }),
)

// -- 5) failed start frees the same key -------------------------------------

resetLane()
engine.failCreate = "engine create exploded"
const badStart = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "try again",
  key: "start-key",
  deliver: "none",
})
check(
  "failed session creation fails clearly and leaves no key row",
  badStart.ok === false && /creating the session/.test(badStart.error ?? "") && store.runGetByKey("ada", "start-key") === null,
  JSON.stringify(badStart),
)
engine.failCreate = null
const retriedStart = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "try again",
  key: "start-key",
  deliver: "none",
})
check("the same key works again after a failed start", retriedStart.ok === true && retriedStart.sessionID !== undefined, JSON.stringify(retriedStart))

engine.failPrompt = "prompt rejected"
const badPrompt = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "try prompt again",
  key: "prompt-key",
  deliver: "none",
})
check(
  "failed prompt submission frees the key too",
  badPrompt.ok === false && /submitting the prompt/.test(badPrompt.error ?? "") && store.runGetByKey("ada", "prompt-key") === null,
  JSON.stringify(badPrompt),
)
engine.failPrompt = null
const retriedPrompt = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "try prompt again",
  key: "prompt-key",
  deliver: "none",
})
check("the same key works again after a failed prompt", retriedPrompt.ok === true, JSON.stringify(retriedPrompt))
engine.finish(retriedStart.sessionID, { text: "ok" })
engine.finish(retriedPrompt.sessionID, { text: "ok" })
await waitFor(() => store.runGet(retriedStart.runId)?.status === "done")
await waitFor(() => store.runGet(retriedPrompt.runId)?.status === "done")

// -- 6) empty result / failed session notice -------------------------------

resetLane()
sent.length = 0
const emptyRun = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "say nothing",
  title: "empty job",
})
engine.finish(emptyRun.sessionID, { text: null })
check("empty result still settles as delivered", await waitFor(() => store.runGet(emptyRun.runId)?.status === "delivered"), String(store.runGet(emptyRun.runId)?.status))
const emptyRow = store.runGet(emptyRun.runId)
check(
  "empty result delivers one short plain failure notice",
  sent.filter((entry) => entry.text.startsWith("⚠")).length === 1 &&
    sent.some((entry) => entry.text.startsWith("⚠ background run \"empty job\" failed:") && entry.text.includes("no reply")) &&
    (sent.find((entry) => entry.text.startsWith("⚠"))?.text.length ?? 999) < 300,
  JSON.stringify(sent.map((e) => e.text)),
)
check("empty result records the reason", /no reply/.test(emptyRow?.last_error ?? ""), String(emptyRow?.last_error))

resetLane()
sent.length = 0
const failedSessionRun = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "fail the session",
  title: "failed job",
})
engine.finish(failedSessionRun.sessionID, { text: "partial text", outcome: "failed" })
check("failed session outcome delivers a failure notice", await waitFor(() => store.runGet(failedSessionRun.runId)?.status === "delivered"), String(store.runGet(failedSessionRun.runId)?.status))
check(
  "the failure notice replaces the partial text",
  sent.filter((entry) => entry.text.startsWith("⚠")).length === 1 &&
    sent.some((entry) => entry.text.includes("session failed")) &&
    texts("partial text").length === 0,
  JSON.stringify(sent.map((e) => e.text)),
)
check(
  "a failure notice never falls back to a run id as its title",
  !sent.some((entry) => entry.text.includes(failedSessionRun.runId)),
  JSON.stringify(sent.map((e) => e.text)),
)

// -- 7) runs_list fields and own-bot safety ---------------------------------

resetLane()
const listed = await router.toolCall("runs_list", { sessionID: "ses_main", limit: 5 })
const sample = listed.runs?.[0]
check(
  "runs_list returns recent runs with id, title, status, sessionID, timestamps and error",
  listed.ok === true &&
    listed.bot === "ada" &&
    Array.isArray(listed.runs) &&
    typeof sample?.id === "string" &&
    typeof sample?.status === "string" &&
    "title" in sample &&
    "sessionID" in sample &&
    typeof sample?.createdAt === "string" &&
    typeof sample?.updatedAt === "string" &&
    "error" in sample,
  JSON.stringify(listed).slice(0, 500),
)
const wrongBot = await router.toolCall("run_session", {
  sessionID: "ses_main",
  bot: "mona",
  prompt: "x",
})
check("an agent can only run its own bot", wrongBot.ok === false && /own bot/.test(wrongBot.error ?? ""), JSON.stringify(wrongBot))

// -- 8) nested run_session refused ------------------------------------------

const createdBeforeNested = engine.created.length
const nested = await router.toolCall("run_session", { sessionID: firstSid, prompt: "nested" })
check(
  "a run session cannot start another run",
  nested.ok === false && /run_session/.test(nested.error ?? "") && engine.created.length === createdBeforeNested,
  JSON.stringify(nested),
)
engine.addSession("ses_run_child", { parentID: firstSid })
const nestedChild = await router.toolCall("run_session", { sessionID: "ses_run_child", prompt: "nested" })
check(
  "a descendant of a run session cannot start another run either",
  nestedChild.ok === false && /run_session/.test(nestedChild.error ?? "") && engine.created.length === createdBeforeNested,
  JSON.stringify(nestedChild),
)

// -- 9) stay send and bot-only send leave bindings alone --------------------

resetLane()
engine.addSession("ses_other", { title: "other", _idle: true })
const beforeRoomActive = store.roomGet("telegram:7")?.active_session_id
const beforeBinding = store.currentBindingGet("ada")?.session_id
sent.length = 0
const staySend = await router.toolCall("channel_send", {
  sessionID: "ses_other",
  text: "STAY TEXT",
  stay: true,
})
check("stay send succeeds with one message and no switch notice", staySend.ok === true && sent.length === 1 && sent[0]?.text === "STAY TEXT", JSON.stringify({ result: staySend, sent: sent.map((e) => e.text) }))
check(
  "stay send changes no room binding, no active session and no bot binding",
  store.roomGet("telegram:7")?.active_session_id === beforeRoomActive &&
    store.roomFindActive("ses_other") === null &&
    store.currentBindingGet("ada")?.session_id === beforeBinding,
  JSON.stringify({
    active: store.roomGet("telegram:7")?.active_session_id,
    binding: store.currentBindingGet("ada")?.session_id,
  }),
)

sent.length = 0
const botOnly = await router.toolCall("channel_send", { bot: "ada", text: "BOT ONLY" })
check(
  "bot-only send behaves as stay without a session",
  botOnly.ok === true &&
    sent.length === 1 &&
    sent[0]?.text === "BOT ONLY" &&
    sent[0]?.room.channelRef === "7" &&
    store.roomGet("telegram:7")?.active_session_id === beforeRoomActive &&
    store.currentBindingGet("ada")?.session_id === beforeBinding,
  JSON.stringify({ result: botOnly, sent: sent.map((e) => e.text) }),
)

// dead topic skipped by stay without touching bindings
store.roomUpsert({
  id: "telegram:7:t9",
  adapter: "telegram",
  channel_ref: "7",
  kind: "dm",
  bot_name: "ada",
  thread_id: "9",
  thread_kind: "forum",
})
store.roomSetActive("telegram:7:t9", "ses_main")
await sleep(5)
store.roomTouch("telegram:7:t9")
sent.length = 0
failSends = 1
failError = "message thread not found"
const deadSkip = await router.toolCall("channel_send", { bot: "ada", text: "DEAD SKIP" })
check(
  "stay skips a dead topic and delivers to the next live lane",
  deadSkip.ok === true &&
    texts("DEAD SKIP").length === 1 &&
    texts("DEAD SKIP")[0]?.room.channelRef === "7" &&
    texts("DEAD SKIP")[0]?.room.threadId === undefined &&
    store.roomGet("telegram:7")?.active_session_id === beforeRoomActive,
  JSON.stringify({ result: deadSkip, sent: sent.map((e) => ({ text: e.text, room: e.room })) }),
)

// -- 10) unknown bot and proactive off --------------------------------------

sent.length = 0
const unknown = await router.toolCall("channel_send", { bot: "ghost", text: "x" })
check("unknown bot is a clear error", unknown.ok === false && /unknown bot/.test(unknown.error ?? "") && /ghost/.test(unknown.error ?? "") && sent.length === 0, JSON.stringify(unknown))
const unknownRun = await router.toolCall("run_session", { bot: "ghost", prompt: "x" })
check("unknown bot on run is a clear error", unknownRun.ok === false && /unknown bot/.test(unknownRun.error ?? ""), JSON.stringify(unknownRun))

config.set("behavior.proactive", false, { bot: "ada" })
sent.length = 0
const muted = await router.toolCall("channel_send", { bot: "ada", text: "MUTED" })
check("proactive off is respected by stay sends", muted.ok === false && /proactive/.test(muted.error ?? "") && sent.length === 0, JSON.stringify(muted))
config.set("behavior.proactive", true, { bot: "ada" })

// -- 11) group rooms and their descendants are refused ----------------------

store.roomUpsert({ id: "telegram:-50", adapter: "telegram", channel_ref: "-50", kind: "group", bot_name: "ada" })
engine.addSession("ses_group", { title: "group", _idle: true })
engine.addSession("ses_group_child", { parentID: "ses_group", _idle: true })
store.roomSetActive("telegram:-50", "ses_group")
const createdBeforeGroup = engine.created.length
const groupRun = await router.toolCall("run_session", { sessionID: "ses_group", prompt: "x" })
const groupChildRun = await router.toolCall("run_session", { sessionID: "ses_group_child", prompt: "x" })
const groupList = await router.toolCall("runs_list", { sessionID: "ses_group" })
check(
  "run_session is refused from a group room and its descendants",
  groupRun.ok === false &&
    /group/.test(groupRun.error ?? "") &&
    groupChildRun.ok === false &&
    /group/.test(groupChildRun.error ?? "") &&
    engine.created.length === createdBeforeGroup,
  JSON.stringify({ groupRun, groupChildRun }),
)
check("runs_list is refused from a group room", groupList.ok === false && /group/.test(groupList.error ?? ""), JSON.stringify(groupList))

// -- 12) pinned channel: the chat is fixed, the lane is picked natively ------
// A run session belongs to no lane, so without a pinned chat the delivery
// follows the bot-global lastRoom — a webui chat can steal it. A
// pinned channel only restricts the chat; the lane inside it is chosen by the
// normal reactive picker (topics first, most recently active first).
store.roomUpsert({
  id: "telegram:55:t5",
  adapter: "telegram",
  channel_ref: "55",
  kind: "dm",
  bot_name: "ada",
  thread_id: "5",
  thread_kind: "forum",
})
store.roomSetActive("telegram:55:t5", "ses_main")
store.roomTouch("telegram:55:t5")
store.roomUpsert({
  id: "telegram:7:t10",
  adapter: "telegram",
  channel_ref: "7",
  kind: "dm",
  bot_name: "ada",
  thread_id: "10",
  thread_kind: "forum",
})
store.roomSetActive("telegram:7:t10", "ses_main")
await sleep(5)
store.roomTouch("telegram:7:t10")
store.lastRoomSet("ada", "telegram:55:t5")
sent.length = 0

const pinned = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "pinned job",
  title: "pinned",
  channel: "telegram:7",
})
check("run_session accepts a pinned channel", pinned.ok === true, JSON.stringify(pinned))
check(
  "the run row stores the pinned channel",
  store.runGet(pinned.runId)?.channel === "telegram:7",
  String(store.runGet(pinned.runId)?.channel),
)
engine.finish(pinned.sessionID, { text: "PINNED ANSWER" })
check(
  "a channel-pinned run reaches delivered",
  await waitFor(() => store.runGet(pinned.runId)?.status === "delivered"),
  String(store.runGet(pinned.runId)?.status),
)
check(
  "it lands in the pinned chat, not the bot's last chat",
  texts("PINNED ANSWER").length === 1 &&
    texts("PINNED ANSWER")[0]?.room.channelRef === "7",
  JSON.stringify(texts("PINNED ANSWER").map((e) => e.room)),
)
check(
  "the lane inside it is picked natively (the topic lane)",
  texts("PINNED ANSWER")[0]?.room.threadId === "10",
  JSON.stringify(texts("PINNED ANSWER").map((e) => e.room)),
)
check(
  "that lane is switched onto the run session",
  store.roomGet("telegram:7:t10")?.active_session_id === pinned.sessionID,
  String(store.roomGet("telegram:7:t10")?.active_session_id),
)

const direct = await router.toolCall("channel_send", {
  bot: "ada",
  text: "DIRECT LANE",
  stay: true,
  channel: "telegram:7",
})
check(
  "channel_send with stay and channel goes to that chat's recent lane without switching",
  direct.ok === true &&
    texts("DIRECT LANE").length === 1 &&
    texts("DIRECT LANE")[0]?.room.channelRef === "7" &&
    texts("DIRECT LANE")[0]?.room.threadId === "10" &&
    store.roomGet("telegram:7:t10")?.active_session_id === pinned.sessionID,
  JSON.stringify({ result: direct, sent: texts("DIRECT LANE").map((e) => e.room) }),
)

const badSend = await router.toolCall("channel_send", {
  bot: "ada",
  text: "NOPE",
  stay: true,
  channel: "telegram:999",
})
check(
  "an unknown chat is a clear error on channel_send",
  badSend.ok === false && /no chat/.test(badSend.error ?? '') && texts("NOPE").length === 0,
  JSON.stringify(badSend),
)
const badRun = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "x",
  channel: "telegram:999",
})
check(
  "an unknown chat is a clear error on run_session",
  badRun.ok === false && /no chat/.test(badRun.error ?? ''),
  JSON.stringify(badRun),
)
const malformed = await router.toolCall("run_session", {
  sessionID: "ses_main",
  prompt: "x",
  channel: "nocolon",
})
check(
  "a malformed channel is a clear error",
  malformed.ok === false && /channel must look like/.test(malformed.error ?? ''),
  JSON.stringify(malformed),
)

// -- routes exist ------------------------------------------------------------
const routeKeys = router.toolRoutes().map((route) => `${route.method} ${route.path}`)
check(
  "HTTP aliases include /tool/run and /tool/runs",
  routeKeys.includes("POST /tool/run") && routeKeys.includes("GET /tool/runs"),
  routeKeys.join(", "),
)

// -- cleanup -----------------------------------------------------------------
router.stopRuns()
store.close()
rmSync(root, { recursive: true, force: true })
console.log(failures === 0 ? "runs smoke: all passed" : `runs smoke: ${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
