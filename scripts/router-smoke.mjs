#!/usr/bin/env node
/**
 * Router smoke (M1) — the inbound → turn pipeline against the REAL engine.
 *
 * Real `EngineClient`, real `Store`, real `Config`, real `HealthServer`; only
 * the adapter is fake (it records sends and edits). A throwaway root under
 * /tmp/opencode holds config, data and bots, so nothing here touches the real
 * gateway state. The engine is discovered and used read-only-ish (create /
 * prompt / archive); it is never spawned or restarted.
 *
 *   npx tsc -p tsconfig.json && node scripts/router-smoke.mjs
 *
 *   a) unpaired sender → pairing instructions; no room row
 *   b) paired, duplicate id → silent; new id → full turn (room, anchor,
 *      delivered obligation, "pong" in the channel)
 *   c) /help (ours + the engine's list), /new, /anchor, /stop during a slow
 *      turn, and an unknown slash command answered without a turn
 *   d) §11 tool routes over HTTP: 401, send, remember, room, config
 *   e) reconcile finishes a dead owner's obligation with "[recovered]" and
 *      sweeps stale permission asks (zero found for a clean session)
 *   f) a second inbound steers into a live turn: both obligations settle on
 *      one renderer, nothing is duplicated, and the turn still ends
 *
 * Every session this script creates is titled "waseet-m1-*" or belongs to the
 * smoke bot, and all of them are archived on the way out.
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const SCRATCH = "/tmp/opencode"
const DIST = {
  router: join(REPO_ROOT, "dist/core/router.js"),
  render: join(REPO_ROOT, "dist/core/render.js"),
  store: join(REPO_ROOT, "dist/core/store.js"),
  config: join(REPO_ROOT, "dist/core/config.js"),
  engine: join(REPO_ROOT, "dist/core/engine.js"),
  health: join(REPO_ROOT, "dist/core/health.js"),
}

for (const [label, file] of Object.entries(DIST)) {
  if (!existsSync(file)) {
    console.error(`FAIL  dist not built — missing ${label} (${file})`)
    console.error("      run: npx tsc -p tsconfig.json")
    process.exit(2)
  }
}

const toUrl = (path) => new URL(`file://${path}`).href
const { Router } = await import(toUrl(DIST.router))
const { StreamRenderer } = await import(toUrl(DIST.render))
const { Store } = await import(toUrl(DIST.store))
const { Config } = await import(toUrl(DIST.config))
const { EngineClient } = await import(toUrl(DIST.engine))
const { HealthServer } = await import(toUrl(DIST.health))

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

function describe(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

const logs = []
const log = (level, msg, extra = {}) => {
  const line = { level, msg, ...extra }
  logs.push(line)
  if (level === "error") console.log(`      log  ${JSON.stringify(line)}`)
}

async function waitFor(fn, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await delay(intervalMs)
  }
  return null
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex")
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"))
}

// ---------------------------------------------------------------------------
// Fake adapter — kit shape, records everything, can edit
// ---------------------------------------------------------------------------

/**
 * A tiny, valid PNG (the engine decodes it at admission). This is the known-good
 * probe image that proved media input live, so it exercises the real pipeline.
 */
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAWgAAABsCAIAAADIYb8gAAACiElEQVR42u3bwbGlMBADQOefNETAgcI2I08rgC2L0e89vXGJiLzM8AlEBBwiAg4RAYeIgENEwCEiAg4RAYeIgENEwCEi4BAR+QDHCMzWj6iXux/UCxwGBA53B4cBgcPdwWFAevk+4DAgvdwdHAYEDncHBzgMCBzuDg4DAoe7g8OAwOH7gMOA9HJ3cBgQONwdHOAwIHd399VwVDuG9+x5T+Kg3R0cDgYOOwSHg4EDHOBwMHCAAxwO5j3gcHdweA843B0cDgYOdweHg4EDHOBwMHCAAxwO5j3gsENweA843B0c3gMOd+8DR+SPeYr9oSa+59QfsIEDHOAABzjAAQ5wgAMc4AAHOMABDnCAAxzgAAc4wAEOcIDDe8ABDnCAAxzgAAc4wAEOcIADHOAABzjAAQ5wgMN7/oWj88Gq/TuJSdxGIprgAAc4wAEOcIADHOAABzjAAQ5wgMM2wGEc4LANcIADHOAABzjAAQ5wgAMc4AAHOMABDtsAh3GAwzbAAQ5wgAMcJ8FRbUCJPzwDh//AwAEOcIADHOAABzjAYUDgAAc4DAgc7g4OcIADHOAABzjAAQ5wgAMc4AAHOMABDnAYEDjcHRzgAAc4wAEOcIADHJXh6PwRddcdHOAwIN11B4cB6a47OAxId93BYUC66w4OA9Jdd3CAQ3fddQeHAemuOzgMSHfdwWFAuusODgPSXXdw+Ii66677XDhmFav2gzHdddcdHAaku+7gMCDddQeHAemuOzh8RN11B4ePqLvuuoPDgHTXHRwGpLvu4DAg3XUHhwHprjs4fETdddcdHAaku+414RCRPgGHiIBDRMAhIuAQEXCICDhERMAhIuAQEXCICDhEBBwiIg+5AZlBTWym8PfaAAAAAElFTkSuQmCC"

class FakeAdapter {
  id = "telegram"
  caps = {
    edit: true,
    buttons: true,
    threads: false,
    files: true,
    fileOut: true,
    typing: false,
    maxLen: 4096,
    markdown: "limited",
  }

  sends = []
  edits = []
  removes = []
  drafts = []
  files = []
  fetches = []
  /** File ids whose download must throw. */
  failFetch = new Set()
  /** File ids whose bytes are not a decodable image (engine 400). */
  invalidFetch = new Set()
  seq = 0

  async start() {}
  async stop() {}

  async fetchFile(ref) {
    this.fetches.push({ ...ref })
    if (this.failFetch.has(ref.id)) {
      throw new Error("telegram getFile: file is unavailable")
    }
    // PNG signature followed by junk: the engine sniffs image/png, then fails
    // to decode it, which is the 400 this check needs. Plain text bytes would
    // instead be accepted as a text attachment.
    const bytes = this.invalidFetch.has(ref.id)
      ? Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("garbage")])
      : Buffer.from(TINY_PNG_BASE64, "base64")
    return new Blob([bytes], { type: ref.mime ?? "image/jpeg" })
  }

  async send(room, out) {
    this.seq += 1
    const ref = { id: `fake-${this.seq}`, chat: room.channelRef }
    this.sends.push({ room: { ...room }, text: out.text, buttons: out.buttons ?? [], ref, at: Date.now() })
    return { ok: true, ref }
  }

  async edit(room, ref, text) {
    this.edits.push({ room: { ...room }, ref, text, at: Date.now() })
  }

  async remove(room, ref) {
    this.removes.push({ room: { ...room }, ref, at: Date.now() })
  }

  /**
   * Native streaming preview (`sendMessageDraft`). The real Telegram adapter
   * has `caps.draft`, so this fake must record drafts too — an edit-only fake
   * silently never exercises the path where verbose progress and the answer
   * preview share a turn.
   */
  async draft(room, draftId, text) {
    this.drafts.push({ room: { ...room }, draftId, text, at: Date.now() })
  }

  async sendFile(room, file) {
    this.seq += 1
    const ref = { id: `fake-${this.seq}`, chat: room.channelRef }
    this.files.push({
      room: { ...room },
      file: { ...file, data: new Uint8Array(file.data) },
      ref,
      at: Date.now(),
    })
    return { ok: true, ref }
  }

  /** Everything the user could read, sends and final edits alike. */
  transcript() {
    return [...this.sends, ...this.edits].map((entry) => entry.text).join("\n---\n")
  }

  lastText() {
    // `sends` and `edits` are separate arrays; concatenating them is not
    // chronological. The last command reply can sit in `sends` while an older
    // turn's stream edit sits at the end of `edits` — order by time instead.
    const all = [...this.sends, ...this.edits].sort((a, b) => a.at - b.at)
    return all.length === 0 ? "" : (all[all.length - 1].text ?? "")
  }
}

// ---------------------------------------------------------------------------
// Inbound factory
// ---------------------------------------------------------------------------

const SENDER = "777001"
const ROOM = "room-1"
const BOT = "ada"
const MiB = 1024 * 1024

function inbound({ id, text, ext = SENDER, name = "Ada Operator", kind = "dm", file, channel = ROOM }) {
  return {
    room: { adapter: "telegram", channelRef: channel, kind },
    sender: { externalId: ext, name },
    msgRef: { id, chat: channel },
    text,
    ...(file !== undefined ? { file } : {}),
    raw: null,
  }
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

mkdirSync(SCRATCH, { recursive: true })
const root = mkdtempSync(join(SCRATCH, "waseet-m1-router-"))
const configPath = join(root, "config", "waseet.json")
const dataDir = join(root, "data")
const botsDir = join(root, "bots")
const home = join(botsDir, BOT)
const tokenPath = join(dataDir, "plugin-token")
const token = "router-smoke-token-0123456789"

mkdirSync(join(root, "config"), { recursive: true })
mkdirSync(dataDir, { recursive: true })
mkdirSync(home, { recursive: true })
writeFileSync(
  configPath,
  `${JSON.stringify(
    {
      gateway: { host: "127.0.0.1", port: 0, tokenFile: "data/plugin-token" },
      channels: {
        telegram: { defaultBot: BOT, allow: [] },
      },
      packs: {},
      bots: {},
      behavior: {},
    },
    null,
    2,
  )}\n`,
  "utf8",
)
writeFileSync(tokenPath, token, { encoding: "utf8", mode: 0o600 })
writeFileSync(join(home, "SOUL.md"), "# ada\n\nA small, direct test bot.\n", "utf8")

// The engine discovers project agents at `<location>/.opencode/agents/<id>.md`.
// `waseet bot add` (M2) owns this layout in production; the smoke stands it up by
// hand so `agent: "waseet-ada"` resolves instead of failing the turn.
const agentsDir = join(home, ".opencode", "agents")
mkdirSync(agentsDir, { recursive: true })
writeFileSync(
  join(agentsDir, `waseet-${BOT}.md`),
  `---\ndescription: the router smoke bot\nmode: primary\n---\n\n` +
    "You are ada, a small, direct test bot. Answer plainly and briefly.\n",
  "utf8",
)

const config = new Config(configPath)
const store = Store.open(join(dataDir, "waseet.db"))
const engine = new EngineClient()
const fake = new FakeAdapter()

const router = new Router({
  engine,
  store,
  config,
  adapters: () => new Map([[fake.id, fake]]),
  log,
  startedAt: new Date().toISOString(),
})

console.log(`router smoke — temp root ${root}`)
console.log(`  config ${configPath}`)
console.log(`  data   ${dataDir}`)
console.log("")

/** Sessions to archive on the way out (anchor, task, probes). */
const sessions = new Map() // id → label
function trackSession(id, label) {
  if (typeof id === "string" && id !== "") sessions.set(id, label)
}

let server = null
/** Scratch workspace for the foreign (non-bot) session in section m. */
let foreignDir = null

try {
  // ---------------------------------------------------------------- a) allow
  console.log("a) unpaired inbound")
  const unpaired = inbound({ id: "m-a-1", text: "hello?" })
  await router.inbound(unpaired)
  const pairReply = fake.lastText()
  check(
    pairReply.includes(`waseet pair telegram ${SENDER}`) && pairReply.includes(`Your ID is ${SENDER}`),
    "a1 reply carries the pairing command",
    JSON.stringify(pairReply),
  )
  // A stranger in a group gets silence, never a pairing lecture.
  const beforeGroupStranger = fake.sends.length
  await router.inbound(
    inbound({ id: "m-a-2", text: "hello group", ext: "999000", name: "Stranger", kind: "group", channel: "group-9" }),
  )
  check(
    fake.sends.length === beforeGroupStranger,
    "a3 an unpaired group sender gets no reply",
    JSON.stringify(fake.lastText()),
  )
  check(
    store.roomGet("telegram:group-9") === null,
    "a4 an unpaired group sender creates no room",
  )

  check(
    store.roomGet(`telegram:${ROOM}`) === null,
    "a2 no room row was created for an unpaired sender",
  )

  // ------------------------------------------------------- b) dedupe + turn
  console.log("")
  console.log("b) pairing, first full turn, dedupe")
  store.pairingAdd("telegram", SENDER)

  const turnStart = Date.now()
  const turn = router.inbound(
    inbound({ id: "m-b-1", text: "Reply with the single word: pong" }),
  )
  const turnOutcome = await Promise.race([
    turn.then(() => "done"),
    delay(180_000).then(() => "timeout"),
  ])
  check(turnOutcome === "done", "b1 first conversation turn completed", `${turnOutcome} in ${Math.round((Date.now() - turnStart) / 1000)}s`)

  const room = store.roomGet(`telegram:${ROOM}`)
  check(
    room !== null && room.bot_name === BOT && room.kind === "dm",
    "b2 room row created with the channel default bot",
    room === null ? "missing" : `${room.id} → ${room.bot_name} (${room.kind})`,
  )

  const anchor = store.anchorGet(BOT)
  const binding = store.currentBindingGet(BOT)
  check(anchor !== null, "b3 anchor row written", anchor?.session_id ?? "missing")
  check(
    binding !== null && binding.kind === "anchor" && binding.session_id === anchor?.session_id,
    "b4 current binding points at the anchor",
    binding === null ? "missing" : `${binding.kind} ${binding.session_id}`,
  )
  if (anchor !== null) trackSession(anchor.session_id, "anchor")

  const obligationID = sha256(`telegram:telegram:${ROOM}:m-b-1`)
  const obligation = store.obligationList().find((row) => row.obligation_id === obligationID)
  check(
    obligation !== undefined && obligation.state === "delivered",
    "b5 obligation ends delivered",
    obligation?.state ?? "missing",
  )

  check(
    /pong/i.test(fake.transcript()),
    "b6 fake channel received \"pong\"",
    JSON.stringify(fake.transcript().slice(-120)),
  )

  // Same platform message id again: the persisted dedupe gate drops it before
  // any turn is owed, so nothing new reaches the channel.
  const beforeDuplicate = fake.sends.length + fake.edits.length
  await router.inbound(inbound({ id: "m-b-1", text: "Reply with the single word: pong" }))
  check(
    fake.sends.length + fake.edits.length === beforeDuplicate,
    "b7 duplicate message id answered silently (no new send, no edit)",
    `${fake.sends.length} sends, ${fake.edits.length} edits`,
  )

  if (anchor !== null) {
    const anchorSession = await engine.sessionGet(anchor.session_id)
    trackSession(anchorSession.id, "anchor")
    check(
      anchorSession.title === `${BOT} anchor`,
      "b8 anchor is a real engine session titled \"<bot> anchor\"",
      `${anchorSession.id} · ${anchorSession.title} · ${anchorSession.location?.directory ?? "?"}`,
    )
    // Bare prompts: what the user typed is exactly what the engine stored —
    // no [turn] block, no memory/journal digest, no time/room/policy lines and
    // no [Sender] prefix for a DM.
    const anchorMessages = await engine.messages(anchor.session_id, { limit: 50, order: "desc" })
    const anchorUserTexts = anchorMessages
      .filter((message) => message.type === "user")
      .map((message) => String(message.text ?? ""))
    check(
      anchorUserTexts.includes("Reply with the single word: pong") &&
        !anchorUserTexts.some((text) => text.includes("[turn]") || text.includes("[Ada Operator]:")),
      "b9 the DM prompt is exactly the message text (bare)",
      JSON.stringify(anchorUserTexts.slice(0, 3)),
    )
    // The room card is a durable instruction entry, never prompt text.
    const anchorCard = (await engine.instructionEntries(anchor.session_id)).find(
      (entry) => entry.key === "room",
    )
    const anchorCardText = String(anchorCard?.value ?? "")
    check(
      anchorCardText.includes(`bot: ${BOT}`) &&
        anchorCardText.includes(`chat: ${ROOM}`) &&
        anchorCardText.includes("kind: dm") &&
        !anchorCardText.includes("topic:") &&
        !/memory|journal|\[turn\]/i.test(anchorCardText),
      "b10 the room card entry is set at lane birth with room facts only",
      JSON.stringify(anchorCardText),
    )
  }

  // b6) a contentless inbound is not a turn and creates nothing.
  const sendsBeforeBlank = fake.sends.length
  await router.inbound(inbound({ id: "m-b6", text: "   " }))
  await delay(400)
  check(
    fake.sends.length === sendsBeforeBlank,
    "b6 a contentless inbound gets no reply",
    `${fake.sends.length - sendsBeforeBlank} send(s)`,
  )

  // ----------------------------------------------------------- c) commands
  console.log("")
  console.log("c) commands and /stop")
  await router.inbound(inbound({ id: "m-c-1", text: "/help" }))
  const help = fake.lastText()
  const helpLines = help.split("\n")
  check(
    ["/help", "/new", "/anchor", "/stop", "/status"].every((cmd) =>
      helpLines.some((line) => line.startsWith(`${cmd} `) || line.includes(`${cmd} —`)),
    ),
    "c1 /help lists all five commands",
    JSON.stringify(help.split("\n").slice(0, 2)),
  )

  // c1d — /status is Hermes-shaped: session facts, then the cached account
  // quota. The quota needs the network, so a failure line is still a PASS: what
  // is asserted is that the command answers with both sections, never that
  // opencode.ai is reachable from this box.
  const statusProbeBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-c-1d", text: "/status" }))
  const statusText = fake.sends.length > statusProbeBefore ? fake.lastText() : ""
  check(
    statusText.includes("bot:") && statusText.includes("session:") && statusText.includes("account:"),
    "c1d /status carries bot, session and account lines",
    JSON.stringify(statusText.slice(0, 200)),
  )

  // c1b/c1c — /help carries both sections: ours, then the engine's list for
  // this bot's home. The native assertion is against the LIVE list; an empty
  // list is a SKIP, not a failure. No native command is ever executed here:
  // several of them do real work (review, vibe, init) and the smoke must not
  // start one just to prove the wiring.
  const liveCommands = await engine.commands(home).catch(() => [])
  check(
    help.includes("commands:"),
    "c1b /help carries the gateway command section",
    JSON.stringify(help.split("\n").find((line) => line === "commands:") ?? null),
  )
  if (liveCommands.length === 0) {
    console.log("SKIP  c1c native section — the engine listed no commands for this bot home")
  } else {
    const nativeHit = liveCommands.find(
      (entry) => typeof entry.name === "string" && help.includes(entry.name),
    )
    check(
      nativeHit !== undefined,
      "c1c /help lists at least one native engine command from the live list",
      `${liveCommands.length} live, matched ${nativeHit?.name ?? "none"}`,
    )
  }

  // /new queues a fresh session; it must not create one (empty "task"
  // sessions were the complaint) and the next message must start it untitled
  // so the engine names it after what was actually said.
  await router.inbound(inbound({ id: "m-c-2", text: "/new" }))
  const roomID = `${"telegram"}:${ROOM}`
  const afterNew = store.roomGet(roomID)
  const bindingAfterNew = store.currentBindingGet(BOT)
  check(
    (afterNew?.pending_new ?? 0) === 1 && bindingAfterNew?.session_id === anchor?.session_id,
    "c2 /new queues a session without creating one",
    `pending=${afterNew?.pending_new ?? "?"} binding=${bindingAfterNew?.session_id ?? "none"}`,
  )

  await router.inbound(inbound({ id: "m-c-2b", text: "Summarise what a database WAL file is in one sentence." }))
  const afterFirst = store.currentBindingGet(BOT)
  check(
    afterFirst !== null &&
      afterFirst.session_id !== anchor?.session_id &&
      afterFirst.kind === "task",
    "c2b the first message creates the queued session",
    afterFirst === null ? "missing" : `${afterFirst.kind} ${afterFirst.session_id}`,
  )
  const queuedRoom = store.roomGet(roomID)
  check(
    (queuedRoom?.pending_new ?? 0) === 0,
    "c2c the queue is consumed once",
    `pending=${queuedRoom?.pending_new ?? "?"}`,
  )
  if (afterFirst !== null) {
    trackSession(afterFirst.session_id, "task")
    const titled = await waitFor(async () => {
      const info = await engine.sessionGet(afterFirst.session_id).catch(() => null)
      return info !== null && typeof info.title === "string" && info.title.trim() !== "" ? info : null
    }, 20_000)
    check(
      titled !== null &&
        titled.title !== `${BOT} task` &&
        titled.agent === `waseet-${BOT}`,
      "c3 the session is titled from the message, not a placeholder",
      titled === null ? "no title yet" : `"${titled.title}" · agent ${titled.agent ?? "?"}`,
    )
  }

  await router.inbound(inbound({ id: "m-c-3", text: "/anchor" }))
  const back = store.currentBindingGet(BOT)
  check(
    back?.kind === "anchor" && back.session_id === anchor?.session_id,
    "c4 /anchor switches back to the anchor",
    back === null ? "missing" : `${back.kind} ${back.session_id}`,
  )

  const slowStart = Date.now()
  const beforeSlow = fake.sends.length
  const slow = router.inbound(
    inbound({ id: "m-c-4", text: "Count slowly from 1 to 500, one number per line." }),
  )
  const running = await waitFor(
    () =>
      store
        .obligationList("attempting")
        .some((row) => row.obligation_id === sha256(`telegram:telegram:${ROOM}:m-c-4`)),
    30_000,
  )
  check(running, "c5 slow turn admitted and owed (obligation attempting)")

  // Interrupt only once the run has actually produced text: that proves the
  // turn was live, not merely queued (§10's "stop the running turn").
  await waitFor(() => fake.sends.length > beforeSlow, 30_000)
  const beforeStop = fake.sends.length
  await router.inbound(inbound({ id: "m-c-5", text: "/stop" }))
  const stopSends = fake.sends.slice(beforeStop)
  check(
    stopSends.some((entry) => entry.text === "stopped"),
    "c6 /stop answers \"stopped\"",
    JSON.stringify(stopSends.map((entry) => entry.text)),
  )
  const interruptLog = logs.find((entry) => entry.msg === "interrupt requested")
  check(
    interruptLog?.interrupted === true,
    "c7 the engine confirmed an active run was interrupted",
    JSON.stringify(interruptLog ?? null),
  )

  const slowOutcome = await Promise.race([
    slow.then(() => "done"),
    delay(120_000).then(() => "timeout"),
  ])
  check(slowOutcome === "done", "c8 the interrupted turn actually ends", `${slowOutcome} in ${Math.round((Date.now() - slowStart) / 1000)}s`)

  const idleStart = Date.now()
  const idleOutcome = await Promise.race([
    engine.waitForIdle(anchor?.session_id ?? "", 30_000).then(() => "idle"),
    delay(35_000).then(() => "timeout"),
  ])
  check(
    idleOutcome === "idle",
    "c9 engine reports the session idle after the stop",
    `${idleOutcome} in ${Math.round((Date.now() - idleStart) / 1000)}s`,
  )

  // Unknown slash command: one explicit reply, and no turn is owed — the raw
  // "/..." text must never reach the model (no obligation, no session traffic).
  const beforeUnknown = fake.sends.length
  await router.inbound(
    inbound({ id: "m-c-6", text: "/definitely-not-a-command with some args" }),
  )
  const unknownReply = fake.sends
    .slice(beforeUnknown)
    .map((entry) => entry.text)
    .join("\n")
  check(
    unknownReply.includes("Unknown command"),
    "c10 an unknown slash command gets an explicit reply",
    JSON.stringify(unknownReply.slice(0, 120)),
  )
  check(
    store
      .obligationList()
      .every((row) => row.obligation_id !== sha256(`telegram:telegram:${ROOM}:m-c-6`)),
    "c11 no turn or obligation was opened for it",
  )

  // --------------------------------------------------------- d) tool routes
  console.log("")
  console.log("d) §11 tool routes")
  server = new HealthServer("127.0.0.1", 0, {
    startedAt: new Date().toISOString(),
    store: { ok: true, path: store.path },
    config: { path: configPath },
    routes: router.toolRoutes(),
  })
  const bound = await server.start()
  const base = `http://127.0.0.1:${bound.port}`
  const headers = (value) => ({ "x-waseet-token": value, "content-type": "application/json" })

  const health = await fetch(`${base}/health`)
  const healthBody = await health.json()
  check(
    health.status === 200 && typeof healthBody.pid === "number" && healthBody.store?.ok === true,
    "d0 /health still answers beside the tool routes",
    `status ${health.status}`,
  )

  const denied = await fetch(`${base}/tool/send`, {
    method: "POST",
    headers: headers("not-the-token"),
    body: JSON.stringify({ sessionID: anchor?.session_id ?? "", text: "nope" }),
  })
  const deniedBody = await denied.json().catch(() => null)
  check(
    denied.status === 401 && deniedBody?.ok === false,
    "d1 wrong x-waseet-token → 401 JSON",
    `status ${denied.status}`,
  )

  const anchorID = anchor?.session_id ?? ""
  const sent = await fetch(`${base}/tool/send`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({ sessionID: anchorID, text: "proactive hello from the tool route" }),
  })
  const sentBody = await sent.json().catch(() => null)
  check(
    sent.status === 200 && sentBody?.ok === true,
    "d2 /tool/send delivers",
    JSON.stringify(sentBody),
  )
  check(
    fake.transcript().includes("proactive hello from the tool route"),
    "d3 the message arrived in the last room via the fake adapter",
    JSON.stringify(fake.lastText()),
  )

  const remembered = await fetch(`${base}/tool/remember`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({
      sessionID: anchorID,
      text: "the router smoke wrote this fact",
      scope: "memory",
    }),
  })
  const rememberedBody = await remembered.json().catch(() => null)
  const memoryFile = join(home, "MEMORY.md")
  const memoryText = existsSync(memoryFile) ? readFileSync(memoryFile, "utf8") : ""
  check(
    remembered.status === 200 && rememberedBody?.ok === true,
    "d4 /tool/remember answers ok",
    JSON.stringify(rememberedBody),
  )
  check(
    /^- \S+ the router smoke wrote this fact$/m.test(memoryText),
    "d5 MEMORY.md got a dated bullet",
    JSON.stringify(memoryText.trim().split("\n").slice(-1)[0] ?? ""),
  )

  const roomInfo = await fetch(`${base}/tool/room?sessionID=${encodeURIComponent(anchorID)}`, {
    headers: headers(token),
  })
  const roomBody = await roomInfo.json().catch(() => null)
  check(
    roomInfo.status === 200 &&
      roomBody?.ok === true &&
      roomBody?.bot === BOT &&
      roomBody?.room?.kind === "dm" &&
      roomBody?.room?.adapter === "telegram",
    "d6 /tool/room returns room + bot",
    JSON.stringify(roomBody?.room ?? null),
  )

  const configured = await fetch(`${base}/tool/config`, {
    method: "POST",
    headers: headers(token),
    body: JSON.stringify({
      sessionID: anchorID,
      path: "prompt.answerLength",
      value: "short",
    }),
  })
  const configuredBody = await configured.json().catch(() => null)
  const onDisk = readJson(configPath)
  check(
    configured.status === 200 &&
      configuredBody?.ok === true &&
      onDisk?.prompt?.answerLength === "short",
    "d7 /tool/config writes the config store",
    JSON.stringify(onDisk?.prompt?.answerLength),
  )

  await server.close()
  server = null

  // --------------------------------------------- g) learning + send_file + tools
  console.log("")
  console.log("g) learning controls, send_file and per-session tools")

  const botJsonPath = join(home, "bot.json")
  const botJson = () => (existsSync(botJsonPath) ? readJson(botJsonPath) : {})
  const repliesSince = (from) =>
    fake.sends
      .slice(from)
      .map((entry) => entry.text)
      .join("\n")

  const autoOnBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-g-auto-on", text: "/learning auto on" }))
  const autoOnReply = repliesSince(autoOnBefore)
  check(
    botJson()?.learning?.autoApply === true && /auto-apply on \(this bot\)/i.test(autoOnReply),
    "g1 /learning auto on flips the per-bot config and says so",
    JSON.stringify(autoOnReply),
  )

  const autoOffBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-g-auto-off", text: "/learning auto off" }))
  const autoOffReply = repliesSince(autoOffBefore)
  check(
    botJson()?.learning?.autoApply === false && /auto-apply off \(this bot\)/i.test(autoOffReply),
    "g2 /learning auto off flips it back and says so",
    JSON.stringify(autoOffReply),
  )

  await router.inbound(inbound({ id: "m-g-every", text: "/learning every 5" }))
  check(
    botJson()?.learning?.reviewEvery === 5,
    "g3 /learning every 5 sets the per-bot review cadence",
    JSON.stringify(botJson()?.learning ?? null),
  )

  await router.inbound(inbound({ id: "m-g-curator-off", text: "/learning curator off" }))
  check(
    botJson()?.learning?.curator?.enabled === false,
    "g4 /learning curator off sets the per-bot curator flag",
    JSON.stringify(botJson()?.learning ?? null),
  )

  const curatorHourBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-g-curator-hour", text: "/learning curator 4" }))
  const globalAfterHour = readJson(configPath)
  check(
    globalAfterHour?.learning?.curator?.hour === 4 &&
      /global/i.test(repliesSince(curatorHourBefore)),
    "g5 /learning curator 4 writes the GLOBAL curator hour",
    JSON.stringify(globalAfterHour?.learning?.curator ?? null),
  )

  const statusBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-g-status", text: "/learning status" }))
  const statusReply = repliesSince(statusBefore)
  check(
    statusReply.includes("auto-apply:"),
    "g6 /learning status reports auto-apply",
    JSON.stringify(statusReply),
  )

  const fileText = "SEND-FILE-SMOKE-BYTES-42"
  writeFileSync(join(home, "smoke-file.txt"), fileText, "utf8")
  const laneSession = store.roomGet(roomID)?.active_session_id ?? anchorID
  const filesBefore = fake.files.length
  const sentFile = await router.toolCall("send_file", {
    sessionID: laneSession,
    path: "smoke-file.txt",
    caption: "smoke upload",
  })
  const captured = fake.files[filesBefore]
  check(
    sentFile.ok === true &&
      sentFile.filename === "smoke-file.txt" &&
      captured !== undefined &&
      Buffer.from(captured.file.data).toString("utf8") === fileText,
    "g7 send_file delivers the exact bytes to the chat",
    JSON.stringify(sentFile),
  )

  const traversal = await router.toolCall("send_file", {
    sessionID: laneSession,
    path: "../../etc/passwd",
  })
  check(
    traversal.ok === false,
    "g8 send_file refuses a path that climbs out of the bot home",
    JSON.stringify(traversal),
  )

  writeFileSync(join(root, "outside.txt"), "OUTSIDE", "utf8")
  const outside = await router.toolCall("send_file", {
    sessionID: laneSession,
    path: join(root, "outside.txt"),
  })
  check(
    outside.ok === false,
    "g9 send_file refuses an absolute path outside the bot home",
    JSON.stringify(outside),
  )

  const missing = await router.toolCall("send_file", {
    sessionID: laneSession,
    path: "no-such-file.png",
  })
  check(
    missing.ok === false && missing.error === "file not found",
    "g10 a missing file is reported as file not found",
    JSON.stringify(missing),
  )

  const toolsWithFile = await router.listToolsForSession(null)
  check(
    toolsWithFile.some((tool) => tool.name === "send_file"),
    "g11 listToolsForSession advertises send_file for a file-capable adapter",
  )

  const plainAdapter = {
    id: "telegram",
    caps: {
      edit: true,
      buttons: true,
      threads: false,
      files: false,
      fileOut: false,
      typing: false,
      maxLen: 4096,
      markdown: "none",
    },
  }
  const gatedRouter = new Router({
    engine,
    store,
    config,
    adapters: () => new Map([[plainAdapter.id, plainAdapter]]),
    log,
    startedAt: new Date().toISOString(),
  })
  const toolsWithoutFile = await gatedRouter.listToolsForSession(null)
  check(
    toolsWithFile.length === toolsWithoutFile.length + 1 &&
      !toolsWithoutFile.some((tool) => tool.name === "send_file"),
    "g12 listToolsForSession hides send_file when no adapter can upload",
    `${toolsWithFile.length} vs ${toolsWithoutFile.length}`,
  )

  const exportBefore = fake.files.length
  await router.inbound(inbound({ id: "m-g-export", text: "/export" }))
  const exported = fake.files[exportBefore]
  let exportedPayload = null
  try {
    exportedPayload = JSON.parse(Buffer.from(exported?.file?.data ?? []).toString("utf8"))
  } catch {
    exportedPayload = null
  }
  check(
    Array.isArray(exportedPayload?.messages) && exportedPayload.messages.length > 0,
    "g13 /export sends the transcript with a non-empty messages array",
    `${exportedPayload?.messages?.length ?? "none"} message(s)`,
  )

  // ----------------------------------------------------------- e) reconcile
  console.log("")
  console.log("e) boot reconciliation")
  const probe = await engine.sessionCreate({
    title: "waseet-m1-router-smoke-reconcile",
    location: { directory: home },
  })
  trackSession(probe.id, "reconcile probe")
  await engine.prompt(probe.id, "Say ready and nothing else.", "queue")
  // Poll for *text*, not merely for a message row: the assistant entry can
  // appear (reasoning only) before its text part exists.
  const probeText = await waitFor(async () => {
    const page = await engine.messages(probe.id, { type: "assistant", order: "desc", limit: 10 })
    const text = page
      .map((message) =>
        Array.isArray(message.content)
          ? message.content
              .filter((part) => part.type === "text" && typeof part.text === "string")
              .map((part) => part.text)
              .join("\n")
          : "",
      )
      .filter((entry) => entry !== "")
      .join("\n")
    return text !== "" ? text : null
  }, 180_000, 500)
  await engine.waitForIdle(probe.id, 180_000)
  check(
    /ready/i.test(probeText ?? ""),
    "e1 probe session finished a real turn",
    JSON.stringify((probeText ?? "").slice(0, 80)),
  )

  // Recovery only delivers into the session's CURRENT lane (CONTRACTS §4).
  // Put the room on the probe session so there is a lane to recover into, and
  // restore the previous binding afterwards.
  const bindingBeforeReconcile = store.currentBindingGet(BOT)
  store.roomTakeSession(probe.id, roomID)
  store.currentBindingSet(BOT, probe.id, "task")

  const reconcileID = "ob-smoke-reconcile"
  store.obligationEnqueue(
    "telegram",
    `telegram:${ROOM}`,
    { bot: BOT, session_id: probe.id, room_id: `telegram:${ROOM}` },
    reconcileID,
  )
  const claimed = store.obligationClaim(999_999, "2020-01-01T00:00:00.000Z")
  check(
    claimed.some((row) => row.obligation_id === reconcileID),
    "e2 dead-owner obligation staged as attempting",
    `${claimed.length} claimed`,
  )

  const beforeRecoverSends = fake.sends.length
  const beforeRecoverEdits = fake.edits.length
  await router.reconcile()
  const recovered = [
    ...fake.sends.slice(beforeRecoverSends),
    ...fake.edits.slice(beforeRecoverEdits),
  ]
  const recoveredText = recovered.map((entry) => entry.text).join("\n")
  check(
    !/\[recovered\]|RECOVERED/.test(recoveredText),
    "e3 the recovered message carries no recovery marker",
    JSON.stringify(recoveredText.slice(0, 120)),
  )
  check(
    /ready/i.test(recoveredText),
    "e4 the recovered message carries the finished turn's text",
    JSON.stringify(recoveredText.slice(0, 120)),
  )
  const settled = store.obligationList().find((row) => row.obligation_id === reconcileID)
  check(settled?.state === "delivered", "e5 the recovered obligation is delivered", settled?.state ?? "missing")
  store.roomTakeSession(bindingBeforeReconcile?.session_id ?? anchorID, roomID)
  if (bindingBeforeReconcile !== null) {
    store.currentBindingSet(BOT, bindingBeforeReconcile.session_id, bindingBeforeReconcile.kind)
  }
  const zeroAsk = logs.find(
    (entry) => entry.msg === "stale asks rejected" && entry.session === probe.id,
  )
  const orphanAsk = logs.find(
    (entry) => entry.msg === "orphan pending ask denied" && entry.session === probe.id,
  )
  check(
    orphanAsk === undefined &&
      (zeroAsk === undefined || (zeroAsk.pending === 0 && zeroAsk.rejected === 0)),
    "e6 recovery rejected no asks for a clean session",
    JSON.stringify(zeroAsk ?? "no sweep needed"),
  )

  // ------------------------------------------------------- f) live steering
  console.log("")
  console.log("f) live steering (one turn answers a burst)")
  const steerSession = store.currentBindingGet(BOT)?.session_id ?? anchorID
  // A steered prompt carries the second inbound mid-turn; a live permission ask
  // is deliberately NOT exercised here (model-dependent) — the reconcile sweep
  // in e6 covers the denial path without needing one.
  const beforeSteerSends = fake.sends.length
  const beforeSteerEdits = fake.edits.length
  const counter = router.inbound(
    inbound({ id: "m-f-1", text: "Count slowly from 1 to 200, one number per line, then stop." }),
  )
  // Steer as soon as the turn is registered (before the model can finish), so
  // the test exercises a live steer instead of racing a fast model.
  const registered = await waitFor(
    () => (router.active?.has(steerSession) === true ? true : null),
    30_000,
  )
  check(registered, "f0 the turn is registered as active")

  const steerStart = Date.now()
  const steered = router.inbound(
    inbound({ id: "m-f-2", text: "Stop counting now and reply exactly: STEERED" }),
  )
  const firstPaint = await waitFor(() => fake.sends.length > beforeSteerSends, 90_000)
  check(firstPaint, "f1 the running turn painted its first message")
  const steerOutcome = await Promise.race([
    steered.then(() => "done"),
    delay(10_000).then(() => "timeout"),
  ])
  check(
    steerOutcome === "done",
    "f2 the steered inbound returned without waiting for the turn",
    `${steerOutcome} in ${Date.now() - steerStart}ms`,
  )

  const steerLog = await waitFor(
    () => logs.find((entry) => entry.msg === "steer delivered into the running turn"),
    15_000,
  )
  check(
    steerLog != null && steerLog.session === steerSession,
    "f3 the second message steered into the running turn",
    JSON.stringify(steerLog ?? null),
  )

  const counterOutcome = await Promise.race([
    counter.then(() => "done"),
    delay(180_000).then(() => "timeout"),
  ])
  check(counterOutcome === "done", "f4 the steered turn ends (no hang)", counterOutcome)

  const steerSends = fake.sends.slice(beforeSteerSends)
  const steerEdits = fake.edits.slice(beforeSteerEdits)
  const steerText = [...steerSends, ...steerEdits].map((entry) => entry.text).join("\n")
  const deliveredLogs = logs.filter(
    (entry) =>
      entry.msg === "turn delivered" &&
      Array.isArray(entry.obligations) &&
      entry.obligations.length === 2,
  )
  check(
    deliveredLogs.length === 1,
    "f5 one turn settled both obligations (one renderer, not two)",
    JSON.stringify(deliveredLogs.at(-1) ?? null),
  )
  check(
    !/\[recovered\]/.test(steerText),
    "f6 no [recovered] fallback fired",
    JSON.stringify(steerText.slice(-120)),
  )
  check(
    /STEERED/.test(steerText),
    "f7 the steered instruction was answered in the same stream",
    JSON.stringify(steerText.slice(-120)),
  )
  const steerRefs = new Set([...steerSends, ...steerEdits].map((entry) => entry.ref?.id))
  // A steered prompt can land at a step boundary, where the engine opens a new
  // assistant text segment — the renderer then opens a second message. That is
  // still ONE renderer; the tell is that it only ever edits messages it opened.
  const sendRefs = new Set(steerSends.map((entry) => entry.ref?.id))
  const foreignEdits = steerEdits.filter((entry) => !sendRefs.has(entry.ref?.id))
  check(
    foreignEdits.length === 0,
    "f8 every edit landed on a message this turn opened (one renderer, no duplicate answer)",
    `${steerSends.length} send(s), ${steerEdits.length} edit(s), ${steerRefs.size} ref(s)`,
  )
  const distinctSends = new Set(steerSends.map((entry) => entry.text))
  check(
    distinctSends.size === steerSends.length,
    "f9 no answer block was delivered twice",
    `${steerSends.length} send(s), ${distinctSends.size} distinct`,
  )
  const o1 = store
    .obligationList()
    .find((row) => row.obligation_id === sha256(`telegram:telegram:${ROOM}:m-f-1`))
  const o2 = store
    .obligationList()
    .find((row) => row.obligation_id === sha256(`telegram:telegram:${ROOM}:m-f-2`))
  check(
    o1?.state === "delivered" && o2?.state === "delivered",
    "f10 both obligations end delivered",
    `${o1?.state ?? "missing"} / ${o2?.state ?? "missing"}`,
  )

  // ------------------------------------------- j) verbose progress every turn
  console.log("")
  console.log("j) verbose progress on turns 1-3 (draft streaming, real engine)")

  // The real Telegram adapter declares `caps.draft`, so the fake gets the same
  // capability plus a recording `draft()`: without it this section would run
  // the edit-only path and never exercise the one the owner actually sees.
  const verboseFake = new FakeAdapter()
  verboseFake.caps = { ...verboseFake.caps, draft: true }
  const verboseRouter = new Router({
    engine,
    store,
    config,
    adapters: () => new Map([[verboseFake.id, verboseFake]]),
    log,
    startedAt: new Date().toISOString(),
  })
  const verboseRoom = "room-verbose"
  config.set("verbose.level", "tools", { bot: BOT })

  for (let n = 1; n <= 3; n += 1) {
    const since = {
      sends: verboseFake.sends.length,
      edits: verboseFake.edits.length,
      removes: verboseFake.removes.length,
      drafts: verboseFake.drafts.length,
    }
    const outcome = await Promise.race([
      verboseRouter
        .inbound(
          inbound({
            id: `m-j-${n}`,
            text:
              `Use the bash tool to run exactly \`echo verbose-${n}\`, ` +
              "then reply with one sentence containing the output.",
            channel: verboseRoom,
          }),
        )
        .then(() => "done"),
      delay(180_000).then(() => "timeout"),
    ])
    const sends = verboseFake.sends.slice(since.sends)
    const removes = verboseFake.removes.slice(since.removes)
    const drafts = verboseFake.drafts.slice(since.drafts)
    const progress = sends.find((entry) => String(entry.text).includes("⚙︎"))
    const answerSends = sends.filter((entry) => entry !== progress)
    const prefix = `j${n}`
    check(outcome === "done", `${prefix}a turn ${n} completed`, outcome)
    check(
      progress !== undefined &&
        String(progress.text).startsWith("```\n⚙︎") &&
        String(progress.text).includes(`echo verbose-${n}`),
      `${prefix}b turn ${n} renders the tool fence with the command`,
      JSON.stringify(String(progress?.text ?? "").slice(0, 90)),
    )
    check(
      progress !== undefined && !removes.some((entry) => entry.ref?.id === progress.ref.id),
      `${prefix}c turn ${n} keeps the progress message when the answer starts`,
      `${removes.length} remove(s)`,
    )
    check(
      answerSends.length === 1 && !/⚙︎|💭/.test(String(answerSends[0]?.text ?? "")),
      `${prefix}d turn ${n} persists exactly one answer message`,
      JSON.stringify(answerSends.map((entry) => entry.text)),
    )
    check(
      drafts.length >= 1,
      `${prefix}e turn ${n} streamed the answer through draft()`,
      `${drafts.length} draft frame(s)`,
    )
  }
  // Leave the bot as the rest of the suite found it (later turns must not
  // suddenly emit progress frames).
  config.set("verbose.level", "off", { bot: BOT })

  // ------------------------- k) verbose renderer contract (deterministic)
  // The real engine cannot promise a fast tool phase or a provider that stores
  // reasoning without streaming it, so the exact regressions are pinned here
  // with synthetic events: one turn per render() call, two then three turns,
  // and a tool phase after the first assistant message.
  console.log("")
  console.log("k) verbose renderer contract (deterministic, draft path)")

  const makeRecordingAdapter = () => {
    const calls = []
    const messages = []
    let seq = 0
    const adapter = {
      id: "fake",
      caps: {
        edit: true,
        buttons: true,
        threads: false,
        files: false,
        typing: false,
        draft: true,
        maxLen: 4096,
        markdown: "full",
      },
      start: async () => {},
      stop: async () => {},
      send: async (_room, out) => {
        const ref = { id: `rc-${++seq}` }
        calls.push({ method: "send", text: out.text, ref })
        messages.push({ ref, text: out.text })
        return { ok: true, ref }
      },
      edit: async (_room, ref, text) => {
        calls.push({ method: "edit", ref, text })
        const target = messages.find((message) => message.ref.id === ref.id)
        if (target !== undefined) target.text = text
      },
      remove: async (_room, ref) => {
        calls.push({ method: "remove", ref })
        const index = messages.findIndex((message) => message.ref.id === ref?.id)
        if (index >= 0) messages.splice(index, 1)
      },
      draft: async (_room, draftId, text) => {
        calls.push({ method: "draft", draftId, text })
      },
    }
    return { adapter, calls, messages }
  }

  const VROOM = { adapter: "fake", channelRef: "verbose-contract", kind: "dm" }
  const VSID = "ses_verbose_contract"
  let vseq = 0
  const vEvent = (type, data) => ({ type, id: `vev-${++vseq}`, created: Date.now(), data })
  const vStarted = () =>
    vEvent("session.text.started", { sessionID: VSID, assistantMessageID: "a", ordinal: 1 })
  const vDelta = (delta) =>
    vEvent("session.text.delta", { sessionID: VSID, assistantMessageID: "a", ordinal: 1, delta })
  const vEnded = (text) =>
    vEvent("session.text.ended", { sessionID: VSID, assistantMessageID: "a", ordinal: 1, text })
  const vTool = (id, name, input) => [
    vEvent("session.tool.input.started", { sessionID: VSID, id, name }),
    vEvent("session.tool.called", { sessionID: VSID, id, input }),
  ]
  const vExecStarted = () => vEvent("session.execution.started", { sessionID: VSID })
  const vExecSucceeded = () => vEvent("session.execution.succeeded", { sessionID: VSID })
  const vReasonStarted = (ordinal = 0) =>
    vEvent("session.reasoning.started", { sessionID: VSID, assistantMessageID: "a", ordinal })
  const vReasonDelta = (delta, ordinal = 0) =>
    vEvent("session.reasoning.delta", { sessionID: VSID, assistantMessageID: "a", ordinal, delta })
  const vReasonEnded = (text, ordinal = 0) =>
    vEvent("session.reasoning.ended", { sessionID: VSID, assistantMessageID: "a", ordinal, text })

  async function* oneToolsTurn() {
    yield vExecStarted()
    yield* vTool("tool-1", "bash", { command: "echo turn" })
    await delay(20)
    yield vStarted()
    yield vDelta("done")
    yield vEnded("done")
    yield vExecSucceeded()
  }

  async function* oneThoughtsTurn() {
    yield vExecStarted()
    yield vReasonStarted()
    yield vReasonDelta("thinking about the tool")
    await delay(600)
    yield* vTool("tool-1", "bash", { command: "echo turn" })
    await delay(600)
    yield vStarted()
    yield vDelta("done")
    yield vEnded("done")
    yield vExecSucceeded()
  }

  {
    // Turns 2 and 3 are separate render() calls on the same renderer; the
    // regression was that only the first turn ever painted progress.
    const rec = makeRecordingAdapter()
    const renderer = new StreamRenderer(rec.adapter, { throttleMs: 0, verbose: "tools" })
    for (const turn of [1, 2, 3]) {
      const before = rec.calls.length
      await renderer.render(VSID, oneToolsTurn(), VROOM).done
      const calls = rec.calls.slice(before)
      const progress = calls.find((call) => call.method === "send" && String(call.text).includes("⚙︎"))
      const answers = calls.filter((call) => call.method === "send" && !String(call.text).includes("⚙︎"))
      check(
        progress !== undefined && String(progress.text).startsWith("```\n⚙︎"),
        `k1 turn ${turn} renders the tool fence`,
        JSON.stringify(String(progress?.text ?? "").slice(0, 80)),
      )
      check(
        progress !== undefined && !calls.some((call) => call.method === "remove" && call.ref?.id === progress.ref.id),
        `k1 turn ${turn} keeps the progress message`,
      )
      check(
        answers.length === 1 && answers[0].text === "done",
        `k1 turn ${turn} persists one answer (draft preview, one send)`,
        JSON.stringify(answers.map((call) => call.text)),
      )
      check(
        calls.some((call) => call.method === "draft"),
        `k1 turn ${turn} exercised the draft preview path`,
      )
    }
  }

  {
    // Same three turns under "thoughts": reasoning must not stop at turn 1.
    const rec = makeRecordingAdapter()
    const renderer = new StreamRenderer(rec.adapter, { throttleMs: 0, verbose: "thoughts" })
    for (const turn of [1, 2, 3]) {
      const before = rec.calls.length
      await renderer.render(VSID, oneThoughtsTurn(), VROOM).done
      const calls = rec.calls.slice(before)
      const frames = calls.filter(
        (call) =>
          (call.method === "send" || call.method === "edit") &&
          String(call.text).includes("💭"),
      )
      check(
        frames.some((call) => String(call.text).includes("thinking about the tool")),
        `k1b turn ${turn} renders the reasoning line`,
        JSON.stringify(frames.map((call) => String(call.text).slice(0, 80))),
      )
      check(
        calls.some(
          (call) =>
            (call.method === "send" || call.method === "edit") &&
            String(call.text).includes("⚙︎"),
        ),
        `k1b turn ${turn} renders the tool fence beside the reasoning`,
      )
    }
  }

  {
    // A tool phase shorter than the progress throttle (a warm turn) must still
    // paint: the old trailing-only timer missed phases that finish fast.
    async function* fastToolPhase() {
      yield* vTool("tool-fast", "bash", { command: "echo fast" })
      yield vStarted()
      yield vDelta("done")
      yield vEnded("done")
      yield vExecSucceeded()
    }
    const rec = makeRecordingAdapter()
    const renderer = new StreamRenderer(rec.adapter, { throttleMs: 0, verbose: "tools" })
    await renderer.render(VSID, fastToolPhase(), VROOM).done
    check(
      rec.calls.some((call) => call.method === "send" && String(call.text).includes("⚙︎")),
      "k2 a sub-throttle tool phase still paints the fence",
      JSON.stringify(rec.calls.map((call) => `${call.method}:${String(call.text ?? "").slice(0, 40)}`)),
    )
  }

  {
    // The second work phase of a turn starts after the first assistant message
    // was persisted; it must paint (a fresh message when none exists, the same
    // one when it does), never stay silent.
    async function* proseThenThoughtAndTool() {
      yield vExecStarted()
      yield vStarted()
      yield vDelta("Let me check.")
      yield vEnded("Let me check.")
      yield vReasonStarted(2)
      yield vReasonDelta("Second phase thinking.", 2)
      await delay(1100)
      yield* vTool("tool-after-prose", "bash", { command: "echo second" })
      await delay(600)
      yield vStarted()
      yield vDelta("Second answer.")
      yield vEnded("Second answer.")
      yield vExecSucceeded()
    }
    const rec = makeRecordingAdapter()
    const renderer = new StreamRenderer(rec.adapter, { throttleMs: 0, verbose: "thoughts" })
    await renderer.render(VSID, proseThenThoughtAndTool(), VROOM).done
    const firstAnswer = rec.calls.findIndex(
      (call) => call.method === "send" && call.text === "Let me check.",
    )
    const laterProgress = rec.calls.findIndex(
      (call, index) =>
        index > firstAnswer &&
        (call.method === "send" || call.method === "edit") &&
        String(call.text).includes("⚙︎"),
    )
    const laterThoughts = rec.calls.findIndex(
      (call, index) =>
        index > firstAnswer &&
        (call.method === "send" || call.method === "edit") &&
        String(call.text).includes("💭 Second phase thinking."),
    )
    check(
      firstAnswer >= 0 && laterProgress > firstAnswer,
      "k3 a work phase after the first assistant message still renders the tool fence",
      `answer at ${firstAnswer}, progress at ${laterProgress}`,
    )
    check(
      laterThoughts > firstAnswer,
      "k3 that second phase still renders its reasoning line",
      `answer at ${firstAnswer}, thought at ${laterThoughts}`,
    )
  }

  {
    // Providers can store reasoning without streaming it: the engine emits a
    // reasoning part with an empty body and no deltas. The transcript fallback
    // must still fill 💭 (the live "only tools" regression).
    async function* emptyReasoningThenTool() {
      yield vExecStarted()
      yield vReasonStarted()
      yield vReasonEnded("")
      yield* vTool("tool-reason", "bash", { command: "echo reason" })
      await delay(2200)
      yield vStarted()
      yield vDelta("Done.")
      yield vEnded("Done.")
      yield vExecSucceeded()
    }
    const rec = makeRecordingAdapter()
    let polls = 0
    const renderer = new StreamRenderer(rec.adapter, {
      throttleMs: 0,
      verbose: "thoughts",
      reasoningTail: async () => {
        polls += 1
        return "stored reasoning head"
      },
    })
    await renderer.render(VSID, emptyReasoningThenTool(), VROOM).done
    const thoughtFrames = rec.calls.filter(
      (call) =>
        (call.method === "send" || call.method === "edit") && String(call.text).includes("💭"),
    )
    check(
      thoughtFrames.some((call) => String(call.text).includes("stored reasoning head")),
      "k4 empty reasoning frames do not cancel the transcript fallback",
      JSON.stringify(thoughtFrames.map((call) => String(call.text).slice(0, 80))),
    )
    check(polls > 0, "k4 the transcript poll actually ran", `${polls} read(s)`)
  }

  // -------------------------------------------------------- i) attachments
  console.log("")
  console.log("i) inbound attachments reach the model")

  const mediaRoom = "room-media"
  const mediaSessionOf = () => store.roomGet(`telegram:${mediaRoom}`)?.active_session_id ?? null
  const transcriptJson = async (sessionID) =>
    sessionID === null
      ? ""
      : JSON.stringify(await engine.messages(sessionID, { limit: 200, order: "desc" }))
  const messageCount = async (sessionID) =>
    sessionID === null
      ? 0
      : (await engine.messages(sessionID, { limit: 200, order: "desc" })).length

  // A dedicated lane: /new queues a session, the first attachment births it.
  await router.inbound(inbound({ id: "m-i-0", text: "/new", channel: mediaRoom }))

  const photoStart = fake.sends.length
  await router.inbound(
    inbound({
      id: "m-i-1",
      text: "what color is this?",
      channel: mediaRoom,
      file: { id: "media-file-1", mime: "image/png", name: "shot.png", size: 1234 },
    }),
  )
  const mediaSession = mediaSessionOf()
  if (mediaSession !== null) trackSession(mediaSession, "media")
  check(
    mediaSession !== null,
    "i1 the attachment turn ran in a real session",
    mediaSession ?? "missing",
  )
  const photoJson = await transcriptJson(mediaSession)
  check(
    photoJson.includes("shot.png"),
    "i2 the engine stored the attachment (file name in the user message)",
    `${photoJson.length} chars of transcript`,
  )
  check(
    photoJson.includes("image/png"),
    "i3 the stored attachment kept its MIME",
    JSON.stringify(/"mime":"[^"]+"/.exec(photoJson)?.[0] ?? null),
  )
  check(
    fake.sends.length > photoStart,
    "i4 the attachment turn produced a channel reply",
    `${fake.sends.length - photoStart} send(s)`,
  )

  // Captionless: text is "" but the file is content, so the drop rule and the
  // engine must both accept it as a turn.
  await router.inbound(
    inbound({
      id: "m-i-2",
      text: "",
      channel: mediaRoom,
      file: { id: "media-file-2", mime: "image/png", name: "plain.png", size: 1234 },
    }),
  )
  const captionObligation = store
    .obligationList()
    .find((row) => row.obligation_id === sha256(`telegram:telegram:${mediaRoom}:m-i-2`))
  check(
    captionObligation?.state === "delivered",
    "i5 a captionless photo still produces a delivered turn",
    captionObligation?.state ?? "missing",
  )
  check(
    (await transcriptJson(mediaSession)).includes("plain.png"),
    "i6 the captionless photo's bytes were attached",
  )
  check(
    !logs.some((entry) => entry.msg === "contentless inbound dropped" && entry.msgId === "m-i-2"),
    "i7 the contentless drop rule treats a file as content",
  )

  // A Telegram photo ref carries no file name: the router supplies the
  // `image/jpeg` / `photo.jpg` identity the prompt needs.
  await router.inbound(
    inbound({
      id: "m-i-2b",
      text: "describe this photo",
      channel: mediaRoom,
      file: { id: "media-photo", mime: "image/jpeg", size: 900 },
    }),
  )
  check(
    (await transcriptJson(mediaSession)).includes("photo.jpg"),
    "i7b a nameless photo ref is admitted as photo.jpg",
  )

  // A download that throws is chat-visible and admits no turn at all.
  fake.failFetch.add("media-file-3")
  const afterCaptions = await messageCount(mediaSession)
  const throwBefore = fake.sends.length
  await router.inbound(
    inbound({
      id: "m-i-3",
      text: "read this",
      channel: mediaRoom,
      file: { id: "media-file-3", mime: "image/png", name: "broken.png" },
    }),
  )
  const throwReply = fake.sends
    .slice(throwBefore)
    .map((entry) => entry.text)
    .join("\n")
  check(
    /⚠ could not read your attachment:/.test(throwReply),
    "i8 a failed download is chat-visible",
    JSON.stringify(throwReply),
  )
  await delay(300)
  const throwAfter = await messageCount(mediaSession)
  check(
    throwAfter === afterCaptions,
    "i9 a failed download admits no engine turn",
    `${afterCaptions} → ${throwAfter}`,
  )
  check(
    !store
      .obligationList()
      .some((row) => row.obligation_id === sha256(`telegram:telegram:${mediaRoom}:m-i-3`)),
    "i10 a failed download opens no obligation",
  )

  // Undecodable bytes make the engine reject the prompt itself (400); the chat
  // hears which side refused and the transcript does not grow.
  fake.invalidFetch.add("media-file-4")
  const refuseBefore = await messageCount(mediaSession)
  const refuseSends = fake.sends.length
  await router.inbound(
    inbound({
      id: "m-i-4",
      text: "decode this",
      channel: mediaRoom,
      file: { id: "media-file-4", mime: "image/png", name: "corrupt.png" },
    }),
  )
  const refuseReply = fake.sends
    .slice(refuseSends)
    .map((entry) => entry.text)
    .join("\n")
  check(
    /⚠ the engine refused the attachment:/.test(refuseReply),
    "i11 an engine rejection is chat-visible",
    JSON.stringify(refuseReply),
  )
  await delay(300)
  const refuseAfter = await messageCount(mediaSession)
  check(
    refuseAfter === refuseBefore,
    "i12 a refused attachment stores no turn",
    `${refuseBefore} → ${refuseAfter}`,
  )

  // A channel without a download path still answers: the model gets one line
  // saying the attachment exists but cannot be read.
  const noFetch = new FakeAdapter()
  noFetch.caps = { ...noFetch.caps, files: false }
  const noFetchRouter = new Router({
    engine,
    store,
    config,
    adapters: () => new Map([[noFetch.id, noFetch]]),
    log,
    startedAt: new Date().toISOString(),
  })
  const noFetchRoom = "room-nofetch"
  await noFetchRouter.inbound(inbound({ id: "m-i-5a", text: "/new", channel: noFetchRoom }))
  await noFetchRouter.inbound(
    inbound({
      id: "m-i-5",
      text: "what is this?",
      channel: noFetchRoom,
      file: { id: "nofetch-1", mime: "image/png", name: "nofetch.png" },
    }),
  )
  const noFetchSession = store.roomGet(`telegram:${noFetchRoom}`)?.active_session_id ?? null
  if (noFetchSession !== null) trackSession(noFetchSession, "nofetch")
  const noFetchJson = await transcriptJson(noFetchSession)
  check(
    noFetchSession !== null && noFetchJson.includes("cannot download"),
    "i13 a channel without file download still runs the turn with a notice",
    noFetchSession === null ? "no session" : `${noFetchJson.length} chars of transcript`,
  )

  // Size policy: photos cap at 10 MB, documents at 20 MB. The refusal is
  // chat-visible, the bytes are never downloaded and no turn is admitted.
  const oversizeBefore = await messageCount(mediaSession)
  const oversizeSends = fake.sends.length
  const fetchesBeforeOversize = fake.fetches.length
  await router.inbound(
    inbound({
      id: "m-i-6",
      text: "look at this",
      channel: mediaRoom,
      file: { id: "oversize-photo", mime: "image/jpeg", size: 11 * MiB },
    }),
  )
  const oversizeReply = fake.sends
    .slice(oversizeSends)
    .map((entry) => entry.text)
    .join("\n")
  check(
    /too large/.test(oversizeReply) && /10 MB/.test(oversizeReply),
    "i14 an oversize photo is refused in the chat with its limit",
    JSON.stringify(oversizeReply),
  )
  check(
    fake.fetches.length === fetchesBeforeOversize,
    "i15 an oversize attachment is never downloaded",
    `${fetchesBeforeOversize} → ${fake.fetches.length}`,
  )
  await delay(300)
  check(
    (await messageCount(mediaSession)) === oversizeBefore,
    "i16 an oversize attachment admits no engine turn",
  )

  const oversizeDocSends = fake.sends.length
  await router.inbound(
    inbound({
      id: "m-i-7",
      text: "read this",
      channel: mediaRoom,
      file: { id: "oversize-doc", mime: "image/png", name: "huge.png", size: 21 * MiB },
    }),
  )
  const oversizeDocReply = fake.sends
    .slice(oversizeDocSends)
    .map((entry) => entry.text)
    .join("\n")
  check(
    /too large/.test(oversizeDocReply) && /20 MB/.test(oversizeDocReply),
    "i17 an oversize document is refused with the 20 MB limit",
    JSON.stringify(oversizeDocReply),
  )

  // An image type outside the pass-through set is refused clearly, not handed
  // to the engine to fail opaquely.
  const bmpSends = fake.sends.length
  await router.inbound(
    inbound({
      id: "m-i-8",
      text: "what is this?",
      channel: mediaRoom,
      file: { id: "bmp-file", mime: "image/bmp", name: "old.bmp", size: 1024 },
    }),
  )
  const bmpReply = fake.sends
    .slice(bmpSends)
    .map((entry) => entry.text)
    .join("\n")
  check(
    /not supported/.test(bmpReply) && /JPEG, PNG, WebP, GIF or HEIC/.test(bmpReply),
    "i18 an unsupported image type is refused with the accepted list",
    JSON.stringify(bmpReply),
  )

  // If the engine has no entries route, the card degrades silently with one
  // log line; the turn and the birth still complete (room_info is the backup).
  const realInstructionPut = engine.instructionPut
  engine.instructionPut = async () => {
    throw new Error("entries route missing (404)")
  }
  const cardFailSends = fake.sends.length
  await router.inbound(inbound({ id: "m-i-9", text: "hello without a card", channel: "room-card-fail" }))
  const cardFailSession = store.roomGet("telegram:room-card-fail")?.active_session_id ?? null
  if (cardFailSession !== null) trackSession(cardFailSession, "card fail")
  engine.instructionPut = realInstructionPut
  check(
    fake.sends.length > cardFailSends && cardFailSession !== null,
    "i19 a missing entries route never fails a birth or a turn",
    `${fake.sends.length - cardFailSends} send(s), session ${cardFailSession ?? "missing"}`,
  )
  check(
    logs.some((entry) => entry.msg === "room card entries unavailable; room_info still answers"),
    "i20 the degraded room card is logged once",
  )

  // ------------------- m) reviewer announcements, /sessions and /resume (chat only)
  console.log("")
  console.log("m) reviewer announcements, /sessions and /resume")

  const pendingDraft = {
    meta: {
      id: "20261206-120000-smoke-pending",
      action: "update",
      name: "smoke-pending",
      tier: "global",
      reason: "The owner asked for this shape. Ignored second sentence.",
      createdAt: new Date().toISOString(),
      sourceSession: anchorID,
      files: ["SKILL.md", "references/notes.md"],
    },
    dir: join(home, "drafts", "20261206-120000-smoke-pending"),
    skill: "# smoke\n",
  }
  const appliedDraft = {
    name: "smoke-auto",
    action: "create",
    tier: "bot",
    reason: "A durable lesson. Ignored second sentence.",
    files: ["SKILL.md"],
    target: join(home, ".opencode", "skills", "smoke-auto"),
  }
  const stubOutcome = (drafts, applied) => ({ drafts, applied, error: null })

  const realEngineMessages = engine.messages
  router.reviewNow = async () => stubOutcome([pendingDraft], [appliedDraft])
  const reflectBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-j-reflect", text: "/reflect" }))
  const reflectAnnounce =
    fake.sends.slice(reflectBefore).find((entry) => entry.text.includes("✅ auto-applied"))?.text ??
    ""
  const reflectReply = repliesSince(reflectBefore)
  check(
    reflectAnnounce.includes("✅ auto-applied") &&
      reflectAnnounce.includes("• smoke-auto — create — A durable lesson. — bot") &&
      reflectAnnounce.includes("🆕 pending — /review") &&
      reflectAnnounce.includes(
        "• smoke-pending — update — The owner asked for this shape. (2 files) — global",
      ),
    "m1 /reflect announces every draft with action, file count and tier",
    JSON.stringify(reflectReply),
  )
  check(
    !reflectAnnounce.includes("Ignored second sentence"),
    "m2 the announcement keeps only the reason's first sentence",
  )

  router.reviewNow = async () => stubOutcome([], [])
  const emptyReflectBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-j-reflect-empty", text: "/reflect" }))
  check(
    repliesSince(emptyReflectBefore).includes("Nothing to save."),
    "m3 a manual review with no drafts keeps its Nothing-to-save answer",
  )

  router.learningSettings = () => ({
    enabled: true,
    reviewEvery: 1,
    transcriptChars: 1000,
    timeoutSec: 5,
    autoApply: true,
    curatorEnabled: true,
    curatorHour: 3,
  })
  engine.messages = async () => [
    { id: "synthetic-tool", type: "assistant", time: { created: Date.now() }, content: [{ type: "tool" }] },
  ]
  router.reviewNow = async () => stubOutcome([], [appliedDraft])
  const autoDraftBefore = fake.sends.length
  await router.maybeReview(fake, room, BOT, anchorID, 0)
  const autoDraftReply = repliesSince(autoDraftBefore)
  check(
    autoDraftReply.includes("✅ auto-applied") &&
      autoDraftReply.includes("• smoke-auto — create"),
    "m4 the automatic review announces auto-applied drafts",
    JSON.stringify(autoDraftReply),
  )

  router.reviewNow = async () => stubOutcome([], [])
  const autoEmptyBefore = fake.sends.length
  await router.maybeReview(fake, room, BOT, anchorID, 0)
  check(
    fake.sends.length === autoEmptyBefore,
    "m5 the automatic review stays silent when it wrote nothing",
  )

  store.botAdd(BOT)
  store.botAdd("bob")
  router.reviewNow = async () => stubOutcome([pendingDraft], [])
  const curatorBefore = fake.sends.length
  await router.runCurator()
  const curatorReply = repliesSince(curatorBefore)
  check(
    curatorReply.includes("🆕 pending — /review") &&
      curatorReply.includes("• smoke-pending — update"),
    "m6 the nightly curator announces drafts in the bot's most recent DM",
    JSON.stringify(curatorReply),
  )
  check(
    logs.some(
      (entry) => entry.msg === "curator announcement skipped: no dm room" && entry.bot === "bob",
    ),
    "m7 a curator with no DM room logs and does not throw",
  )

  delete router.reviewNow
  delete router.learningSettings
  engine.messages = realEngineMessages

  // m8–m14: following a session is a real follow. A scratch session at a
  // non-bot directory is absent from the default list, reachable through the
  // "all" view, and `/resume <n>` binds the lane to it exactly like any other
  // session — inbound turns then land there bare (no [turn], no sender line).
  foreignDir = mkdtempSync(join(SCRATCH, "waseet-m1-foreign-"))
  const foreignSession = await engine.sessionCreate({
    location: { directory: foreignDir },
    title: "smoke foreign session",
  })
  trackSession(foreignSession.id, "foreign session")

  // K is the bot list the router renders: same directory, live, top-level.
  const botRows = await engine.sessionList(home)
  const botCount = botRows.filter(
    (session) =>
      (session.location?.directory ?? "") === home &&
      (session.time?.archived ?? 0) === 0 &&
      session.parentID === undefined,
  ).length
  const foreignShort = foreignSession.id.slice(-6)

  const defaultListBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-j-sessions", text: "/sessions" }))
  const defaultListSends = fake.sends.slice(defaultListBefore)
  const defaultListText = defaultListSends.map((entry) => entry.text).join("\n")
  const defaultListButtons = defaultListSends.flatMap((entry) => entry.buttons ?? [])
  check(
    !defaultListText.includes(foreignShort) &&
      defaultListButtons.some(
        (button) => button.value === "cmd:sessions:all" && /all/i.test(button.label),
      ),
    "m8 the default /sessions hides the foreign session and offers the all view",
    JSON.stringify(defaultListButtons),
  )

  const allListBefore = fake.sends.length
  await router.inbound(inbound({ id: "cbq:m-sessions-all", text: "cmd:sessions:all" }))
  const allListSends = fake.sends.slice(allListBefore)
  const allListText = allListSends.map((entry) => entry.text).join("\n")
  const allListButtons = allListSends.flatMap((entry) => entry.buttons ?? [])
  // The "rest" is ordered by live recency, and other agent sessions on this box
  // update while the smoke runs: locate the foreign session's line, don't pin a
  // position. Its number must still continue after the bot list.
  const foreignLine = allListText
    .split("\n")
    .find((line) => line.includes(`smoke foreign session — ${foreignShort}`)) ?? ""
  const foreignNumber = Number.parseInt(foreignLine, 10)
  check(
    Number.isFinite(foreignNumber) &&
      foreignNumber >= botCount + 1 &&
      allListButtons.some((button) => button.value === `cmd:resume:${foreignSession.id}`) &&
      allListButtons.some(
        (button) => button.value === "cmd:sessions:0" && /bots/i.test(button.label),
      ) &&
      allListButtons.some((button) => button.value.startsWith("cmd:sessions-all:")),
    "m9 the all view lists the foreign session at K+1 and offers bots + paging",
    JSON.stringify({
      botCount,
      line: foreignLine,
      buttons: allListButtons,
    }),
  )

  const allTextBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-j-sessions-all-text", text: "/sessions all" }))
  const allTextReply = repliesSince(allTextBefore)
  const textForeignLine = allTextReply
    .split("\n")
    .find((line) => line.includes(`smoke foreign session — ${foreignShort}`)) ?? ""
  const textForeignNumber = Number.parseInt(textForeignLine, 10)
  check(
    Number.isFinite(textForeignNumber) && textForeignNumber >= botCount + 1,
    "m10 /sessions all works as a text command",
    JSON.stringify(allTextReply.slice(0, 200)),
  )

  const resumeForeignBefore = fake.sends.length
  await router.inbound(
    inbound({
      id: "m-j-resume-foreign",
      text: `/resume ${Number.isFinite(textForeignNumber) ? textForeignNumber : foreignNumber}`,
    }),
  )
  const resumeForeignReply = repliesSince(resumeForeignBefore)
  const laneAfterResume = store.roomGet(`telegram:${ROOM}`)
  check(
    laneAfterResume?.active_session_id === foreignSession.id &&
      /switched this lane to/.test(resumeForeignReply) &&
      resumeForeignReply.includes(foreignShort),
    "m11 /resume <K+1> binds the lane to the foreign session with the switch notice",
    JSON.stringify({
      active: laneAfterResume?.active_session_id ?? null,
      reply: resumeForeignReply.slice(0, 200),
    }),
  )

  const foreignTurnText = "Reply with the single word: zebra"
  const foreignTurnBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-j-foreign-turn", text: foreignTurnText }))
  const foreignTurnReply = await waitFor(() => {
    const reply = repliesSince(foreignTurnBefore)
    return /zebra/i.test(reply) ? reply : null
  }, 60_000).then((hit) => hit ?? repliesSince(foreignTurnBefore))
  const foreignMessages = await engine.messages(foreignSession.id, { limit: 20, order: "desc" })
  const foreignUser = foreignMessages.find(
    (message) => message.type === "user" && message.text === foreignTurnText,
  )
  check(
    foreignUser !== undefined &&
      !String(foreignUser.text).includes("[turn]") &&
      /zebra/i.test(foreignTurnReply),
    "m12 a turn in the foreign session lands bare there and its reply streams to the chat",
    JSON.stringify({
      user: foreignUser?.text ?? null,
      reply: foreignTurnReply.slice(0, 200),
    }),
  )
  // A foreign session is steered only: its own world, no gateway room card.
  const foreignEntries = await engine.instructionEntries(foreignSession.id)
  check(
    !foreignEntries.some((entry) => entry.key === "room"),
    "m12b a foreign session carries no room card",
    JSON.stringify(foreignEntries),
  )

  // Attachments still attach on the foreign path: the prompt is the bare text,
  // but the file rides the same `files` payload and the engine stores it.
  const foreignFileText = "describe this image"
  const foreignFileBefore = fake.sends.length
  await router.inbound(
    inbound({
      id: "m-j-foreign-file",
      text: foreignFileText,
      file: { id: "foreign-media", mime: "image/png", name: "foreign.png", size: 1234 },
    }),
  )
  const foreignFileMessages = await engine.messages(foreignSession.id, { limit: 20, order: "desc" })
  const foreignFileJson = JSON.stringify(foreignFileMessages)
  const foreignFileUser = foreignFileMessages.find(
    (message) => message.type === "user" && message.text === foreignFileText,
  )
  check(
    foreignFileUser !== undefined &&
      foreignFileJson.includes("foreign.png") &&
      foreignFileJson.includes("image/png"),
    "m12c a foreign session's attachment reaches the engine prompt with the bare text",
    JSON.stringify({
      user: foreignFileUser?.text ?? null,
      reply: repliesSince(foreignFileBefore).slice(0, 120),
    }),
  )
  check(
    !JSON.stringify(await engine.instructionEntries(foreignSession.id)).includes('"key":"room"'),
    "m12d the attachment turn never adds a room card to a foreign session",
  )

  const anchorBackBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-j-anchor-back", text: "/anchor" }))
  const laneAfterAnchor = store.roomGet(`telegram:${ROOM}`)
  check(
    laneAfterAnchor?.active_session_id === anchorID &&
      repliesSince(anchorBackBefore).includes("Back on ada's anchor"),
    "m13 /anchor returns the lane to its anchor",
    laneAfterAnchor?.active_session_id ?? "none",
  )

  const bogusResumeBefore = fake.sends.length
  await router.inbound(
    inbound({ id: "m-j-resume-bogus", text: "/resume ses_does_not_exist_999" }),
  )
  const bogusResumeSends = fake.sends.slice(bogusResumeBefore)
  check(
    bogusResumeSends.length === 1 &&
      /No session matches/.test(bogusResumeSends[0].text) &&
      !bogusResumeSends[0].text.includes("\n"),
    "m14 a bogus /resume keeps the one-line error",
    JSON.stringify(bogusResumeSends.map((entry) => entry.text)),
  )

  // ------------------------------------------------------- n) /bot (+ /use)
  // Same-chat switching between bot homes: the old session is released the
  // way /disconnect does, the lane's next message is born in the new home, and
  // the room card follows the new bot. Group switching is refused.
  console.log("")
  console.log("n) /bot switches a DM lane between bot homes")

  // The gateway's bot list is "a directory under bots/ with a bot.json", read
  // at call time. Stand up the second home the way `waseet bot add` does.
  const emadHome = join(botsDir, "emad")
  mkdirSync(join(emadHome, ".opencode", "agents"), { recursive: true })
  if (!existsSync(join(emadHome, "bot.json"))) {
    writeFileSync(join(emadHome, "bot.json"), "{}\n", "utf8")
  }
  writeFileSync(join(emadHome, "SOUL.md"), "# emad\n\nA second smoke bot.\n", "utf8")
  writeFileSync(
    join(emadHome, ".opencode", "agents", "waseet-emad.md"),
    `---\ndescription: the router smoke second bot\nmode: primary\n---\n\n` +
      "You are emad, a second test bot. Answer plainly and briefly.\n",
    "utf8",
  )
  // ada's bot.json was written by the learning checks above; guarantee it so
  // the available-bot list is deterministic even if those checks change.
  if (!existsSync(join(home, "bot.json"))) writeFileSync(join(home, "bot.json"), "{}\n", "utf8")

  const laneBeforeSwitch = store.roomGet(roomID)
  const oldSession = laneBeforeSwitch?.active_session_id || anchorID
  const switchBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-n-switch-emad", text: "/bot emad" }))
  const switchReply = repliesSince(switchBefore)
  const switchedLane = store.roomGet(roomID)
  const oldEntries = await engine.instructionEntries(oldSession)
  const oldStillThere = await engine.sessionGet(oldSession).then(
    (info) => (info?.time?.archived ?? 0) === 0,
    () => false,
  )
  check(
    switchedLane?.bot_name === "emad" &&
      (switchedLane?.pending_new ?? 0) === 1 &&
      (switchedLane?.active_session_id ?? "") === "" &&
      (switchedLane?.anchor_session_id ?? "") === "" &&
      (store.roomFindActive(oldSession)?.id ?? null) !== roomID &&
      oldStillThere &&
      /switched to emad/i.test(switchReply) &&
      /next message starts/i.test(switchReply) &&
      !oldEntries.some((entry) => entry.key === "room"),
    "n1 /bot emad releases the old session (no lane, still running, card cleared), names emad and queues a birth",
    JSON.stringify({
      bot: switchedLane?.bot_name ?? null,
      pending: switchedLane?.pending_new ?? null,
      active: switchedLane?.active_session_id ?? null,
      anchor: switchedLane?.anchor_session_id ?? null,
      oldRunning: oldStillThere,
      oldLane: store.roomFindActive(oldSession)?.id ?? null,
      oldCardKeys: oldEntries.map((entry) => entry.key),
      reply: switchReply.slice(0, 220),
    }),
  )

  const emadTurnText = "Reply with the single word: mango"
  const emadTurnBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-n-emad-turn", text: emadTurnText }))
  const emadTurnReply = await waitFor(() => {
    const reply = repliesSince(emadTurnBefore)
    return /mango/i.test(reply) ? reply : null
  }, 60_000).then((hit) => hit ?? repliesSince(emadTurnBefore))
  const emadLane = store.roomGet(roomID)
  const emadSession = emadLane?.active_session_id ?? ""
  const emadInfo = emadSession === ""
    ? null
    : await engine.sessionGet(emadSession).catch(() => null)
  const emadMessages = emadSession === ""
    ? []
    : await engine.messages(emadSession, { limit: 20, order: "desc" })
  const emadUser = emadMessages.find((message) => message.type === "user")
  const emadCard = (await engine.instructionEntries(emadSession)).find(
    (entry) => entry.key === "room",
  )
  const emadCardText = String(emadCard?.value ?? "")
  check(
    emadSession !== "" &&
      emadInfo?.location?.directory === emadHome &&
      emadUser !== undefined &&
      emadUser.text === emadTurnText &&
      !String(emadUser.text).includes("[turn]") &&
      /mango/i.test(emadTurnReply) &&
      emadCardText.includes("bot: emad"),
    "n2 the next message births a session in the emad home, its prompt is bare, and the card names emad",
    JSON.stringify({
      session: emadSession || null,
      home: emadInfo?.location?.directory ?? null,
      user: emadUser?.text ?? null,
      card: emadCardText,
      reply: emadTurnReply.slice(0, 160),
    }),
  )
  trackSession(emadSession, "emad lane")

  const unknownBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-n-unknown", text: "/bot nosuchbot" }))
  const botRefusalReply = repliesSince(unknownBefore)
  const afterUnknown = store.roomGet(roomID)
  check(
    /No bot named "nosuchbot"/.test(botRefusalReply) &&
      afterUnknown?.bot_name === "emad" &&
      afterUnknown?.active_session_id === emadSession,
    "n3 /bot nosuchbot is refused with one clear line and changes nothing",
    JSON.stringify(botRefusalReply.slice(0, 200)),
  )

  // route() still gates every group inbound at the M8 marker before commands
  // run, so the handler's group branch is exercised directly — same style as
  // the other private-method checks in this harness.
  const groupRoomID = "telegram:room-bot-group"
  const groupRoom = store.roomUpsert({
    id: groupRoomID,
    adapter: "telegram",
    channel_ref: "room-bot-group",
    kind: "group",
    bot_name: "ada",
    thread_id: null,
    thread_kind: null,
  })
  const groupBefore = fake.sends.length
  await router.command(
    inbound({ id: "m-n-group-bot", text: "/bot emad", kind: "group", channel: "room-bot-group" }),
    fake,
    groupRoom,
    "/bot emad",
  )
  const groupReply = repliesSince(groupBefore)
  check(
    /DM-only/.test(groupReply) &&
      /one persistent bot per room/.test(groupReply) &&
      store.roomGet(groupRoomID)?.bot_name === "ada",
    "n4 /bot in a group lane is refused (one persistent bot per room) and changes nothing",
    JSON.stringify(groupReply.slice(0, 200)),
  )

  const bareBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-n-bare", text: "/bot" }))
  const bareReply = repliesSince(bareBefore)
  check(
    /emad \(current\)/.test(bareReply) &&
      bareReply.includes("ada") &&
      /\/bot <name>/.test(bareReply),
    "n5 bare /bot lists the homes with the current one marked, plus one usage line",
    JSON.stringify(bareReply.slice(0, 220)),
  )

  // /use is the alias; after it, a plain turn must still work in the ada home
  // (the emad turn in n2 proved the emad home).
  const backBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-n-switch-ada", text: "/use ada" }))
  const backReply = repliesSince(backBefore)
  const adaTurnText = "Reply with the single word: kiwi"
  const adaTurnBefore = fake.sends.length
  await router.inbound(inbound({ id: "m-n-ada-turn", text: adaTurnText }))
  const adaTurnReply = await waitFor(
    () => {
      const reply = repliesSince(adaTurnBefore)
      return /kiwi/i.test(reply) ? reply : null
    },
    60_000,
  ).then((hit) => hit ?? repliesSince(adaTurnBefore))
  const adaLane = store.roomGet(roomID)
  const adaSession = adaLane?.active_session_id ?? ""
  const adaInfo = adaSession === ""
    ? null
    : await engine.sessionGet(adaSession).catch(() => null)
  const adaMessages = adaSession === ""
    ? []
    : await engine.messages(adaSession, { limit: 20, order: "desc" })
  const adaUser = adaMessages.find((message) => message.type === "user")
  check(
    /switched to ada/i.test(backReply) &&
      adaLane?.bot_name === "ada" &&
      adaInfo?.location?.directory === home &&
      adaUser !== undefined &&
      adaUser.text === adaTurnText &&
      /kiwi/i.test(adaTurnReply),
    "n6 /use (alias) switches back and a plain turn works in the ada home too",
    JSON.stringify({
      bot: adaLane?.bot_name ?? null,
      home: adaInfo?.location?.directory ?? null,
      user: adaUser?.text ?? null,
      reply: adaTurnReply.slice(0, 160),
    }),
  )
  trackSession(adaSession, "ada after switch")

  // ------------------------------------------------ o) bus context notes
  console.log("")
  console.log("o) bus context notes are a durable instruction entry")
  const noteText = `bus-note-${process.pid}`
  const noteResult = await router.toolCall("bot_message", {
    sessionID: adaSession,
    to: "ada",
    text: noteText,
    mode: "context",
  })
  check(noteResult?.ok === true, "o1 context note accepted through the bus", JSON.stringify(noteResult))
  const noteEntry = (await engine.instructionEntries(adaSession)).find(
    (entry) => entry.key === "bus.notes",
  )
  const noteValue = Array.isArray(noteEntry?.value) ? noteEntry.value : []
  check(
    noteValue.some(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.text === "string" &&
        entry.text.includes(noteText),
    ),
    "o2 the target session carries the note in its bus.notes entry",
    JSON.stringify(noteEntry?.value),
  )
  const beforeNoteDisconnect = fake.sends.length
  await router.inbound(inbound({ id: "m-o-disconnect", text: "/disconnect" }))
  check(
    fake.sends.length > beforeNoteDisconnect,
    "o3 /disconnect acknowledges the lane",
  )
  const afterNoteDisconnect = (await engine.instructionEntries(adaSession)).find(
    (entry) => entry.key === "bus.notes" || entry.key === "room",
  )
  check(
    afterNoteDisconnect === undefined,
    "o4 /disconnect clears both the room card and the bus.notes entry",
    JSON.stringify(afterNoteDisconnect),
  )
  // Cleanup is idempotent: the entry is already gone, the session archives
  // with every other tracked smoke session below.
  await engine.instructionDelete(adaSession, "bus.notes").catch(() => {})
} catch (error) {
  fail("unexpected error", error instanceof Error ? String(error.stack ?? error) : describe(error))
  if (logs.some((line) => line.level === "error")) {
    for (const line of logs.filter((entry) => entry.level === "error").slice(-5)) {
      console.log(`      log  ${JSON.stringify(line)}`)
    }
  }
} finally {
  if (server !== null) {
    try {
      await server.close()
    } catch {
      /* already closed */
    }
  }

  // ----------------------------------------------------------- h) lane birth race
  console.log("")
  console.log("h) concurrent inbounds in a virgin lane")
  const raceRoom = "room-race"
  const raceStart = Date.now()
  await Promise.all([
    router.inbound(inbound({ id: "m-race-1", text: "Reply with the single word: alpha.", channel: raceRoom })),
    router.inbound(inbound({ id: "m-race-2", text: "Reply with the single word: beta.", channel: raceRoom })),
  ])
  const raceRoomID = `telegram:${raceRoom}`
  const raceActive = store.roomGet(raceRoomID)?.active_session_id ?? null
  const raceObligations = store
    .obligationList()
    .filter((row) => row.room_id === raceRoomID)
    .map((row) => JSON.parse(row.payload_json).session_id)
  const raceSessions = new Set(raceObligations)
  check(
    raceSessions.size === 1 && raceActive !== null && raceSessions.has(raceActive),
    "h1 two inbounds in a fresh lane share one session",
    `${raceSessions.size} session(s), active ${raceActive ?? "none"}, ${Date.now() - raceStart}ms`,
  )
  for (const sid of raceSessions) trackSession(sid, "race")

  // Never leave a probe session (or its workspace) behind: archiving keeps it
  // in the session list, which is exactly what this harness must not do.
  for (const [id, label] of sessions) {
    try {
      await engine.sessionDelete(id)
      console.log(`INFO  deleted ${label} ${id}`)
    } catch (error) {
      console.log(`INFO  could not delete ${label} ${id}: ${describe(error)}`)
    }
  }
  try {
    rmSync(root, { recursive: true, force: true })
    console.log(`INFO  removed ${root}`)
  } catch (error) {
    console.log(`INFO  could not remove ${root}: ${describe(error)}`)
  }
  if (foreignDir !== null) {
    try {
      rmSync(foreignDir, { recursive: true, force: true })
      console.log(`INFO  removed ${foreignDir}`)
    } catch (error) {
      console.log(`INFO  could not remove ${foreignDir}: ${describe(error)}`)
    }
  }

  try {
    store.close()
  } catch {
    /* closed with the process anyway */
  }

  console.log("")
  console.log(
    failures === 0 ? "RESULT  all checks passed" : `RESULT  ${failures} check(s) failed`,
  )
  process.exit(failures === 0 ? 0 : 1)
}
