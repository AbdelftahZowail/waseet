#!/usr/bin/env node
/**
 * Lane isolation smoke (P0) — the cross-lane context-mixing regression.
 *
 * Real `EngineClient`, real `Store`, real `Config`, real Telegram update
 * mapping; only the adapter is fake (it records sends/edits/drafts per room).
 * A throwaway root under /tmp/opencode holds config, data and the bot home, so
 * nothing here touches the live gateway or its database.
 *
 * Two lanes run at once in the same bot:
 *   lane A — a private chat's main lane        (telegram:<chatA>)
 *   lane B — a private-chat topic lane          (telegram:<chatB>:t91)
 *
 * The script holds lane A's real turn open behind a `sleep`, then drives lane
 * B's inbound, a `/stop` in lane B, and a callback update that omits
 * `is_topic_message`. It then reads both engine transcripts and asserts:
 *
 *   a) no cross-room delivery  — every send/edit/draft went to its own lane
 *   b) no prompt leakage       — each session's transcript has only its marker
 *   c) /stop in lane B stops B  — A's turn keeps running
 *   d) a callback resolves      — the button lands on lane B's own session
 *   e) reactive sends stay      — channel_send targets the session's own lane
 *                                 and never moves a lane's session
 *
 * Usage: npm run build && node scripts/isolation-smoke.mjs
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const SCRATCH = "/tmp/opencode"
const DIST = {
  router: join(REPO_ROOT, "dist/core/router.js"),
  engine: join(REPO_ROOT, "dist/core/engine.js"),
  store: join(REPO_ROOT, "dist/core/store.js"),
  config: join(REPO_ROOT, "dist/core/config.js"),
  telegram: join(REPO_ROOT, "dist/adapters/telegram/index.js"),
}

for (const [label, file] of Object.entries(DIST)) {
  if (!existsSync(file)) {
    console.error(`FAIL  dist not built — missing ${label} (${file})`)
    console.error("      run: npm run build")
    process.exit(2)
  }
}

const toUrl = (path) => new URL(`file://${path}`).href
const { Router } = await import(toUrl(DIST.router))
const { EngineClient } = await import(toUrl(DIST.engine))
const { Store } = await import(toUrl(DIST.store))
const { Config } = await import(toUrl(DIST.config))
const { mapUpdate } = await import(toUrl(DIST.telegram))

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

async function waitFor(fn, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await delay(intervalMs)
  }
  return null
}

/** Settle a router.inbound() promise into an observable flag (no unhandled reject). */
function track(promise) {
  const state = { done: false, error: null }
  promise.then(
    () => {
      state.done = true
    },
    (error) => {
      state.done = true
      state.error = error
    },
  )
  return state
}

// ---------------------------------------------------------------------------
// Fake adapter — kit shape, records every outbound by lane
// ---------------------------------------------------------------------------

class FakeAdapter {
  id = "telegram"
  caps = {
    edit: true,
    buttons: true,
    threads: true,
    files: false,
    fileOut: false,
    typing: false,
    maxLen: 4096,
    markdown: "limited",
  }

  sends = []
  edits = []
  drafts = []
  removes = []
  seq = 0
  /** Delivery gates keyed by channel: hold send #(after+1) until released. */
  gates = new Map()

  async start() {}
  async stop() {}

  /** Hold the Nth send in a chat's main lane (after=0 holds the first). */
  gateAfter(channelRef, after) {
    let release
    const promise = new Promise((resolve) => {
      release = resolve
    })
    this.gates.set(channelRef, { after, seen: 0, promise, release })
  }

  gateState(channelRef) {
    return this.gates.get(channelRef) ?? null
  }

  release(channelRef) {
    this.gates.get(channelRef)?.release()
  }

  async send(room, out) {
    const gate = this.gates.get(room.channelRef)
    if (gate !== undefined && (room.threadId ?? null) === null) {
      gate.seen += 1
      if (gate.seen > gate.after) await gate.promise
    }
    this.seq += 1
    const ref = { id: `fake-${this.seq}`, chat: room.channelRef }
    this.sends.push({ room: { ...room }, text: out.text, buttons: out.buttons ?? [], ref, at: Date.now() })
    return { ok: true, ref }
  }

  async edit(room, ref, text) {
    this.edits.push({ room: { ...room }, ref, text, at: Date.now() })
  }

  async draft(room, draftId, text) {
    this.drafts.push({ room: { ...room }, draftId, text, at: Date.now() })
  }

  async remove(room, ref) {
    this.removes.push({ room: { ...room }, ref, at: Date.now() })
  }

  /** Every outbound the user could see in one lane, in order. */
  roomText(room) {
    const matches = (entry) =>
      entry.room.channelRef === room.channelRef &&
      (entry.room.threadId ?? null) === (room.threadId ?? null)
    return [...this.sends, ...this.edits, ...this.drafts]
      .filter(matches)
      .sort((a, b) => a.at - b.at)
      .map((entry) => entry.text ?? "")
  }
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const SENDER = "777001"
const BOT = "ada"
const CHAT_A = "111111"
const CHAT_B = "424242"
const LANE_A = `telegram:${CHAT_A}`
const LANE_B = `telegram:${CHAT_B}:t91`
const A_MARK = "ISO-A-MARKER-4f1c"
const B_MARK = "ISO-B-MARKER-9d2e"

const roomA = { adapter: "telegram", channelRef: CHAT_A, kind: "dm" }
const roomB = { adapter: "telegram", channelRef: CHAT_B, kind: "dm", threadId: "91", threadKind: "forum" }

mkdirSync(SCRATCH, { recursive: true })
const root = mkdtempSync(join(SCRATCH, "waseet-iso-"))
const configPath = join(root, "config", "waseet.json")
const dataDir = join(root, "data")
const home = join(root, "bots", BOT)

mkdirSync(join(root, "config"), { recursive: true })
mkdirSync(dataDir, { recursive: true })
mkdirSync(home, { recursive: true })
writeFileSync(
  configPath,
  `${JSON.stringify(
    {
      gateway: { host: "127.0.0.1", port: 0 },
      channels: { telegram: { defaultBot: BOT, allow: [] } },
      packs: {},
      bots: {},
      verbose: { level: "tools" },
      behavior: {},
    },
    null,
    2,
  )}\n`,
  "utf8",
)
writeFileSync(join(home, "SOUL.md"), "# ada\n\nA small, direct test bot.\n", "utf8")
const agentsDir = join(home, ".opencode", "agents")
mkdirSync(agentsDir, { recursive: true })
writeFileSync(
  join(agentsDir, `waseet-${BOT}.md`),
  `---\ndescription: the isolation smoke bot\nmode: primary\n---\n\n` +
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

console.log(`isolation smoke — temp root ${root}`)
console.log(`  lane A ${LANE_A}   lane B ${LANE_B}`)
console.log("")

/** Sessions to archive on the way out. */
const sessions = new Map()
function trackSession(id, label) {
  if (typeof id === "string" && id !== "") sessions.set(id, label)
}

function inbound({ id, text, room = roomA }) {
  return {
    room: { ...room },
    sender: { externalId: SENDER, name: "Ada Operator" },
    msgRef: { id, chat: room.channelRef },
    text,
    raw: null,
  }
}

/** Text of an engine transcript (user prompts use `text`, assistant parts `content`). */
function transcriptText(messages) {
  const parts = []
  for (const message of messages) {
    if (typeof message.text === "string" && message.text !== "") parts.push(message.text)
    for (const part of message.content ?? []) {
      if (part.type === "text" && typeof part.text === "string") parts.push(part.text)
    }
  }
  return parts.join("\n")
}

/** The durable room-card entry for a session (key "room"), or "". */
async function roomCardOf(sessionID) {
  if (sessionID === null) return ""
  const entries = await engine.instructionEntries(sessionID)
  return String(entries.find((entry) => entry.key === "room")?.value ?? "")
}

let server = null

try {
  store.pairingAdd("telegram", SENDER)

  // ------------------------------------------------------------- lane A turn
  // A's answer is held at the adapter gate: the engine may finish, but the
  // router's turn cannot settle until the gate opens, so A is deterministically
  // live while lane B is driven below.
  console.log("1) lane A turn (held open at delivery)")
  fake.gateAfter(CHAT_A, 0)
  const aTurn = track(
    router.inbound(
      inbound({
        id: "iso-a-1",
        text: `waseet-iso-lane-a ${A_MARK}. Reply with exactly: ISO-A-REPLY`,
      }),
    ),
  )
  const laneAReady = await waitFor(() => store.roomGet(LANE_A)?.active_session_id ?? null, 60_000)
  const sessionA = laneAReady ?? null
  check(sessionA !== null, "1a lane A birthed a session", sessionA ?? "missing")
  if (sessionA !== null) trackSession(sessionA, "lane A")

  const aGate = await waitFor(() => {
    const gate = fake.gateState(CHAT_A)
    return gate !== null && gate.seen > 0 ? gate : null
  }, 90_000)
  check(aGate !== null, "1b lane A's turn reached delivery (held open)")
  check(aTurn.done === false, "1c lane A's turn is still running while B arrives")

  // ------------------------------------------------------------- lane B turn
  console.log("")
  console.log("2) lane B (topic) arrives while A is live")
  const bTurn = track(
    router.inbound(
      inbound({
        id: "iso-b-1",
        room: roomB,
        text:
          `waseet-iso-lane-b ${B_MARK}. ` +
          "Count slowly from 1 to 2000, one number per line.",
      }),
    ),
  )
  const laneBReady = await waitFor(() => store.roomGet(LANE_B)?.active_session_id ?? null, 60_000)
  const sessionB = laneBReady ?? null
  check(sessionB !== null, "2a lane B birthed its own session", sessionB ?? "missing")
  if (sessionB !== null) trackSession(sessionB, "lane B")
  check(
    sessionA !== null && sessionB !== null && sessionA !== sessionB,
    "2b the two lanes own different sessions",
    `${sessionA ?? "?"} vs ${sessionB ?? "?"}`,
  )

  const bRunning = await waitFor(() => fake.roomText(roomB).length > 0, 90_000)
  check(bRunning === true, "2c lane B's turn is streaming (live)")

  check(
    sessionA !== null && store.roomFindActive(sessionA)?.id === LANE_A,
    "2d lane A's session lives only in lane A",
    store.roomFindActive(sessionA ?? "")?.id ?? "none",
  )
  check(
    sessionB !== null && store.roomFindActive(sessionB)?.id === LANE_B,
    "2e lane B's session lives only in lane B",
    store.roomFindActive(sessionB ?? "")?.id ?? "none",
  )

  // ------------------------------------------------------------- /stop in B
  console.log("")
  console.log("3) /stop in lane B")
  const logsBefore = logs.length
  await router.inbound(inbound({ id: "iso-b-stop", room: roomB, text: "/stop" }))
  const stopLog = logs
    .slice(logsBefore)
    .find((line) => line.msg === "interrupt requested" && typeof line.session === "string")
  check(
    stopLog !== undefined && stopLog.session === sessionB,
    "3a /stop addressed lane B's own session",
    stopLog === undefined ? "no interrupt log" : `${stopLog.session} interrupted=${stopLog.interrupted}`,
  )
  check(
    stopLog !== undefined && stopLog.interrupted === true,
    "3b the engine actually interrupted a live run",
    stopLog === undefined ? "none" : String(stopLog.interrupted),
  )

  const bStopped = await waitFor(() => bTurn.done, 30_000)
  check(bStopped === true, "3c lane B's turn ended after /stop")
  check(aTurn.done === false, "3d lane A's turn kept running through lane B's /stop")
  check(
    sessionA !== null && router.active.has(sessionA) === true,
    "3e lane A's live turn is still claimed",
  )

  // Open A's gate; its answer lands — and only in lane A.
  fake.release(CHAT_A)
  const aFinished = await waitFor(() => aTurn.done, 120_000)
  check(aFinished === true, "3f lane A's turn finished after its gate opened")

  // ------------------------------------------------------- (a) room routing
  console.log("")
  console.log("4) no cross-room delivery")
  const aSends = fake.sends.filter((entry) => entry.room.channelRef === CHAT_A)
  const bSends = fake.sends.filter((entry) => entry.room.channelRef === CHAT_B)
  const aLeak = aSends.filter((entry) => (entry.room.threadId ?? null) !== null)
  const bLeak = bSends.filter((entry) => (entry.room.threadId ?? null) !== "91")
  check(aLeak.length === 0, "4a lane A's chat received only main-lane sends", JSON.stringify(aLeak.map((e) => e.text)))
  check(bLeak.length === 0, "4b lane B's chat received only topic 91 sends", JSON.stringify(bLeak.map((e) => e.text)))

  const aText = fake.roomText(roomA).join("\n")
  const bText = fake.roomText(roomB).join("\n")
  check(aText.includes("ISO-A-REPLY"), "4c lane A's answer reached lane A", JSON.stringify(aText.slice(-120)))
  check(!bText.includes("ISO-A-REPLY"), "4d lane B never received lane A's answer")
  check(bSends.some((entry) => /stopped/i.test(entry.text)), "4e lane B got its own /stop acknowledgement")

  // ---------------------------------------------------- (b) prompt leakage
  console.log("")
  console.log("5) no prompt leakage between sessions")
  let aTranscript = ""
  let bTranscript = ""
  if (sessionA !== null) aTranscript = transcriptText(await engine.messagesAll(sessionA))
  if (sessionB !== null) bTranscript = transcriptText(await engine.messagesAll(sessionB))
  check(aTranscript.includes(A_MARK), "5a lane A's transcript holds its own marker")
  check(!aTranscript.includes(B_MARK), "5b lane A's transcript has no lane B marker")
  check(bTranscript.includes(B_MARK), "5c lane B's transcript holds its own marker")
  check(!bTranscript.includes(A_MARK), "5d lane B's transcript has no lane A marker")
  check(
    !bTranscript.includes("ISO-A-REPLY") && !aTranscript.includes("ISO-B-REPLY"),
    "5e neither transcript contains the other lane's reply",
  )
  // The bare-prompt contract: the stored user message is exactly what was
  // sent — no [turn] block, no sender prefix, no context of any kind.
  const userTexts = async (sessionID) =>
    sessionID === null
      ? []
      : (await engine.messagesAll(sessionID))
          .filter((message) => message.type === "user")
          .map((message) => String(message.text ?? ""))
  const aUserTexts = await userTexts(sessionA)
  const bUserTexts = await userTexts(sessionB)
  check(
    aUserTexts.includes(`waseet-iso-lane-a ${A_MARK}. Reply with exactly: ISO-A-REPLY`),
    "5f lane A's prompt is exactly the bare message text",
    JSON.stringify(aUserTexts.slice(0, 2)),
  )
  check(
    bUserTexts.includes(
      `waseet-iso-lane-b ${B_MARK}. Count slowly from 1 to 2000, one number per line.`,
    ),
    "5g lane B's prompt is exactly the bare message text",
    JSON.stringify(bUserTexts.slice(0, 2)),
  )
  check(
    ![...aUserTexts, ...bUserTexts].some((text) => text.includes("[turn]") || text.includes("[/turn]")),
    "5h no prompt carries a [turn] block",
  )
  // The room card rides a durable instruction entry instead of the prompt.
  const bCard = await roomCardOf(sessionB)
  check(
    bCard.includes(`chat: ${CHAT_B}`) &&
      bCard.includes("topic: 91 (forum)") &&
      bCard.includes(`bot: ${BOT}`) &&
      !/memory|journal|\[turn\]/i.test(bCard),
    "5i lane B's room card names its topic and nothing else",
    JSON.stringify(bCard),
  )

  // ------------------------------------------------------- (d) callback lane
  console.log("")
  console.log("6) a callback button carries its lane (is_topic_message absent)")
  const callbackUpdate = {
    update_id: 900,
    callback_query: {
      id: "iso-cbq-1",
      from: { id: Number(SENDER), first_name: "Ada Operator" },
      data: "cmd:sessions:0",
      message: {
        message_id: 55,
        date: 1_700_000_000,
        chat: { id: Number(CHAT_B), type: "private" },
        // Deliberately no is_topic_message: the thread ids must be enough.
        message_thread_id: 91,
      },
    },
  }
  const mapped = mapUpdate(callbackUpdate)
  check(mapped !== null, "6a the adapter mapped the callback")
  check(
    mapped !== null &&
      mapped.room.channelRef === CHAT_B &&
      mapped.room.threadId === "91",
    "6b the callback room carries the thread",
    JSON.stringify(mapped?.room ?? null),
  )
  const cbSendsBefore = fake.sends.length
  if (mapped !== null) await router.inbound(mapped)
  const cbSends = fake.sends.slice(cbSendsBefore)
  check(
    cbSends.length > 0 &&
      cbSends.every((entry) => entry.room.channelRef === CHAT_B && entry.room.threadId === "91"),
    "6c the callback answered in lane B",
    JSON.stringify(cbSends.map((entry) => entry.room)),
  )
  check(
    sessionB !== null && store.roomGet(LANE_B)?.active_session_id === sessionB,
    "6d the callback left lane B on its own session",
    store.roomGet(LANE_B)?.active_session_id ?? "none",
  )

  // ------------------------------------------------ (e) reactive stays put
  console.log("")
  console.log("7) a proactive send targets its session's own lane and never moves it")
  const activeABefore = store.roomGet(LANE_A)?.active_session_id ?? null
  const activeBBefore = store.roomGet(LANE_B)?.active_session_id ?? null
  const reactiveBefore = fake.sends.length
  const proactive = await router.toolCall("channel_send", {
    sessionID: sessionA ?? "",
    text: "ISO-A-PROACTIVE",
  })
  check(proactive.ok === true, "7a channel_send from lane A succeeded", JSON.stringify(proactive))
  const reactiveSends = fake.sends.slice(reactiveBefore)
  check(
    reactiveSends.length === 1 &&
      reactiveSends[0].room.channelRef === CHAT_A &&
      (reactiveSends[0].room.threadId ?? null) === null,
    "7b the message landed in lane A, not the bot's last room",
    JSON.stringify(reactiveSends.map((entry) => entry.room)),
  )
  check(
    store.roomGet(LANE_A)?.active_session_id === activeABefore &&
      store.roomGet(LANE_B)?.active_session_id === activeBBefore,
    "7c no lane's session was moved by a proactive send",
    `${store.roomGet(LANE_A)?.active_session_id ?? "?"} / ${store.roomGet(LANE_B)?.active_session_id ?? "?"}`,
  )

  // ------------------------------------------- (f) single occupancy on moves
  console.log("")
  console.log("8) /resume moves a session; the lane it left starts a new life")
  const moved = sessionA
  const oldAnchorA = store.roomGet(LANE_A)?.anchor_session_id ?? null
  await router.inbound(inbound({ id: "iso-move-1", room: roomB, text: `/resume ${moved}` }))
  check(
    moved !== null && store.roomGet(LANE_B)?.active_session_id === moved,
    "8a lane B now talks to the resumed session",
    store.roomGet(LANE_B)?.active_session_id ?? "none",
  )
  check(
    store.roomGet(LANE_A)?.active_session_id === null,
    "8b the lane it left was released",
    store.roomGet(LANE_A)?.active_session_id ?? "none",
  )
  check(
    moved !== null && store.roomFindActive(moved)?.id === LANE_B,
    "8c the moved session lives in exactly one lane",
    store.roomFindActive(moved ?? "")?.id ?? "none",
  )
  const movedCard = await roomCardOf(moved)
  check(
    movedCard.includes(`chat: ${CHAT_B}`) &&
      movedCard.includes("topic: 91 (forum)") &&
      movedCard.includes(`bot: ${BOT}`),
    "8c2 /resume refreshes the room card to the lane it moved into",
    JSON.stringify(movedCard),
  )

  // Lane A speaks again: it must NOT re-adopt the session now living in B.
  const a2Mark = "ISO-A2-MARKER-77bd"
  const a2Turn = track(
    router.inbound(
      inbound({ id: "iso-a-2", text: `waseet-iso-lane-a2 ${a2Mark}. Reply with exactly: ISO-A2-REPLY` }),
    ),
  )
  const laneA2 = await waitFor(() => {
    const active = store.roomGet(LANE_A)?.active_session_id ?? null
    return active !== null && active !== moved ? active : null
  }, 60_000)
  check(laneA2 !== null, "8d lane A birthed a replacement session", laneA2 ?? "none")
  if (laneA2 !== null) trackSession(laneA2, "lane A replacement")
  check(
    moved !== null && store.roomFindActive(moved)?.id === LANE_B,
    "8e the resumed session was not pulled back by lane A",
    store.roomFindActive(moved ?? "")?.id ?? "none",
  )
  await waitFor(() => a2Turn.done, 120_000)
  const movedTranscript = moved === null ? "" : transcriptText(await engine.messagesAll(moved))
  const a2Transcript = laneA2 === null ? "" : transcriptText(await engine.messagesAll(laneA2))
  check(
    !movedTranscript.includes(a2Mark),
    "8f lane A's new prompt never entered lane B's session",
  )
  check(
    a2Transcript.includes(a2Mark),
    "8g lane A's new prompt went to its replacement session",
  )
  check(
    laneA2 !== null && store.roomGet(LANE_A)?.anchor_session_id === laneA2,
    "8h the lane's anchor no longer points into another lane",
    `${oldAnchorA ?? "none"} → ${store.roomGet(LANE_A)?.anchor_session_id ?? "none"}`,
  )
  const a2Card = await roomCardOf(laneA2)
  check(
    a2Card.includes(`chat: ${CHAT_A}`) &&
      a2Card.includes(`bot: ${BOT}`) &&
      !a2Card.includes("topic:"),
    "8i lane A's replacement session carries lane A's card (no topic)",
    JSON.stringify(a2Card),
  )

  // --------------------------------------------------------------- errors
  const errorLines = logs.filter((line) => line.level === "error")
  check(errorLines.length === 0, "9 no router errors during the run", JSON.stringify(errorLines.slice(-3)))
} catch (error) {
  fail("unexpected error", error instanceof Error ? String(error.stack ?? error) : describe(error))
} finally {
  if (server !== null) {
    try {
      await server.close()
    } catch {
      /* already closed */
    }
  }

  for (const [id, label] of sessions) {
    try {
      await engine.sessionArchive(id)
      console.log(`INFO  archived ${label} ${id}`)
    } catch (error) {
      console.log(`INFO  could not archive ${label} ${id}: ${describe(error)}`)
    }
  }
  try {
    rmSync(root, { recursive: true, force: true })
    console.log(`INFO  removed ${root}`)
  } catch (error) {
    console.log(`INFO  could not remove ${root}: ${describe(error)}`)
  }
  try {
    store.close()
  } catch {
    /* closed with the process anyway */
  }

  console.log("")
  console.log(failures === 0 ? "RESULT  all checks passed" : `RESULT  ${failures} check(s) failed`)
  process.exit(failures === 0 ? 0 : 1)
}
