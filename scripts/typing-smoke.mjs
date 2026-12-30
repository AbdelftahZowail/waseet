/**
 * Acceptance smoke test for src/core/typing.ts.
 *
 *   node scripts/typing-smoke.mjs
 *
 * Real timers with a 40ms interval so the whole run stays fast. Prints one
 * PASS/FAIL line per check. Exit code is set via `process.exitCode` and the
 * script ends without `process.exit()` — the run finishing on its own is the
 * proof that keeper timers are unref'd (check g).
 */

import { TypingKeeper } from "../src/core/typing.ts"

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0
let unhandled = 0

process.on("unhandledRejection", () => {
  unhandled += 1
})

function check(name, ok, detail) {
  if (ok) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Count of ref'd Timeout resources — unref'd timers never appear here. */
function refdTimeouts() {
  if (typeof process.getActiveResourcesInfo !== "function") return 0
  return process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length
}

/**
 * Minimal fake adapter. `typing()` records the call synchronously (before its
 * first await), so "fired immediately" is observable right after `start()`.
 */
function makeAdapter({ typingCap = true, withMethod = true, fail = false } = {}) {
  const calls = []
  const log = []
  const room = { adapter: "fake", channelRef: "room-1", kind: "dm" }

  const adapter = {
    id: "fake",
    caps: {
      edit: true,
      buttons: true,
      threads: false,
      files: false,
      typing: typingCap,
      maxLen: 4096,
      markdown: "full",
    },
    async start() {},
    async stop() {},
    async send() {
      return { ok: true }
    },
    async edit() {},
    async remove() {},
  }

  if (withMethod) {
    adapter.typing = async (target, on) => {
      calls.push({ on, room: target })
      if (fail) throw new Error("typing boom")
    }
  }

  const logger = (level, msg, fields) => log.push({ level, msg, fields })
  return { adapter, room, calls, log, logger }
}

const onCount = (calls) => calls.filter((call) => call.on === true).length
const offCount = (calls) => calls.filter((call) => call.on === false).length

// ===========================================================================
// a) caps.typing + enabled: immediate on, periodic re-fires, one clean off
// ===========================================================================
{
  const t = makeAdapter()
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 40, log: t.logger })
  keeper.start(t.room)

  check(
    "a) typing(true) fired immediately on start (before any timer)",
    t.calls.length === 1 && t.calls[0].on === true,
    `calls=${JSON.stringify(t.calls.map((c) => c.on))}`,
  )

  await sleep(180)
  const fired = onCount(t.calls)
  check("a) at least 3 re-fires within ~180ms (>= 4 true calls)", fired >= 4, `true calls=${fired}`)

  const beforeStop = t.calls.length
  keeper.stop()
  check(
    "a) stop() fires exactly one typing(false)",
    t.calls.length === beforeStop + 1 && t.calls[t.calls.length - 1].on === false,
    `calls=${JSON.stringify(t.calls.map((c) => c.on))}`,
  )
  check("a) exactly one false call in total", offCount(t.calls) === 1, `false calls=${offCount(t.calls)}`)

  const afterStop = t.calls.length
  await sleep(100)
  check("a) zero further fires after stop()", t.calls.length === afterStop, `grew by ${t.calls.length - afterStop}`)
}

// ===========================================================================
// b) stop() twice → exactly one false; stop() without start() → no-op
// ===========================================================================
{
  const t = makeAdapter()
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 40, log: t.logger })
  keeper.start(t.room)
  await sleep(60)
  keeper.stop()
  keeper.stop()
  await sleep(60)
  check("b) stop() twice yields exactly one false call", offCount(t.calls) === 1, `false calls=${offCount(t.calls)}`)
  check("b) stop() twice yields no extra calls", t.calls.length === onCount(t.calls) + 1, `total=${t.calls.length}`)
}
{
  const t = makeAdapter()
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 40, log: t.logger })
  let threw = false
  try {
    keeper.stop()
  } catch {
    threw = true
  }
  await sleep(60)
  check("b) stop() without start() is a no-op and does not throw", threw === false && t.calls.length === 0, `calls=${t.calls.length}`)
}

// ===========================================================================
// c) start() twice with the same room → still exactly one timer
// ===========================================================================
{
  const t = makeAdapter()
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 40, log: t.logger })
  keeper.start(t.room)
  keeper.start(t.room)
  check("c) second start(same room) fires nothing extra", t.calls.length === 1, `calls=${t.calls.length}`)

  await sleep(400)
  const fired = onCount(t.calls)
  // One loop over 400ms at 40ms ≈ 1 + 10 = 11; two loops would be ≈ 21.
  check("c) re-fire count matches one loop, not two", fired >= 6 && fired <= 15, `true calls=${fired}`)
  keeper.stop()
}

// ===========================================================================
// d) caps.typing === false → zero calls, no timers (even if typing exists)
// ===========================================================================
{
  const t = makeAdapter({ typingCap: false, withMethod: true })
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 40, log: t.logger })
  const baseline = refdTimeouts()
  keeper.start(t.room)
  check("d) caps.typing false → no timer is armed", refdTimeouts() === baseline, `timeouts=${refdTimeouts()}`)
  await sleep(120)
  check("d) caps.typing false → zero calls", t.calls.length === 0, `calls=${t.calls.length}`)
  keeper.stop()
  check("d) caps.typing false → stop is a no-op too", t.calls.length === 0, `calls=${t.calls.length}`)
}
{
  // caps says typing but the method is missing — contract violation, still quiet.
  const t = makeAdapter({ typingCap: true, withMethod: false })
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 40, log: t.logger })
  keeper.start(t.room)
  await sleep(100)
  check("d) caps.typing true but no typing() method → zero calls", t.calls.length === 0 && t.log.length === 0)
  keeper.stop()
}

// ===========================================================================
// e) enabled: false → zero calls, regardless of caps
// ===========================================================================
{
  const t = makeAdapter()
  const keeper = new TypingKeeper(t.adapter, { enabled: false, intervalMs: 40, log: t.logger })
  keeper.start(t.room)
  await sleep(120)
  check("e) enabled false → zero calls", t.calls.length === 0, `calls=${t.calls.length}`)
  keeper.stop()
  check("e) enabled false → stop adds nothing", t.calls.length === 0 && t.log.length === 0)
}

// ===========================================================================
// f) always-rejecting typing → interval keeps firing, nothing throws, logged
// ===========================================================================
{
  const t = makeAdapter({ fail: true })
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 40, log: t.logger })
  let threw = false
  try {
    keeper.start(t.room)
  } catch {
    threw = true
  }
  await sleep(150)
  check("f) start() does not throw on a rejecting adapter", threw === false)
  check("f) interval keeps firing despite rejections", t.calls.length >= 3, `calls=${t.calls.length}`)
  check(
    "f) every rejection is logged at warn",
    t.log.length === t.calls.length && t.log.every((entry) => entry.level === "warn" && entry.fields?.on === true),
    `logs=${t.log.length}, calls=${t.calls.length}`,
  )
  check(
    "f) log fields carry adapter/room/on/error",
    t.log.length > 0 &&
      t.log[0].fields?.adapter === "fake" &&
      t.log[0].fields?.room === "room-1" &&
      t.log[0].fields?.on === true &&
      typeof t.log[0].fields?.error === "string",
    JSON.stringify(t.log[0]?.fields),
  )

  const beforeStop = t.calls.length
  keeper.stop()
  await sleep(20)
  check(
    "f) stop() still sends off and swallows its rejection",
    t.calls.length === beforeStop + 1 && t.calls[t.calls.length - 1].on === false,
    `calls=${t.calls.length - beforeStop}`,
  )
  check("f) no unhandled rejections from a failing typing()", unhandled === 0, `unhandled=${unhandled}`)
}

// ===========================================================================
// g) unref proof + clean exit after stop()
// ===========================================================================
{
  const t = makeAdapter()
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 40, log: t.logger })
  const baseline = refdTimeouts()
  keeper.start(t.room)
  const running = refdTimeouts()
  await sleep(60)
  check("g) keeper's live interval is unref'd (adds no ref'd Timeout)", running === baseline, `before=${baseline}, running=${running}`)
  check("g) keeper still re-fires while running", onCount(t.calls) >= 2, `true calls=${onCount(t.calls)}`)
  keeper.stop()
  check("g) stop() clears the timer", refdTimeouts() === baseline, `after=${refdTimeouts()}`)
  // No process.exit(): the script ending by itself is the unref/clean-exit proof.
}

// h) the lane survives the keeper's own copy of the room: dropping threadId
//    here sent chat actions to the chat's main view while the turn ran in a
//    topic (the live bug).
{
  const t = makeAdapter()
  const keeper = new TypingKeeper(t.adapter, { intervalMs: 50, log: () => {} })
  const lane = {
    adapter: "fake",
    channelRef: "room-9",
    kind: "dm",
    threadId: "39946",
    threadKind: "forum",
  }
  keeper.start(lane)
  await new Promise((resolve) => setTimeout(resolve, 10))
  const first = t.calls[0]
  check(
    "h) keeper keeps the lane thread",
    first?.room?.threadId === "39946" && first?.room?.threadKind === "forum",
    JSON.stringify(first?.room ?? null),
  )
  keeper.stop()
}

check("f) no unhandled rejections across the whole run", unhandled === 0, `unhandled=${unhandled}`)

if (failures === 0) {
  console.log("\nPASS all typing smoke checks")
} else {
  console.log(`\nFAIL ${failures} check(s)`)
}
process.exitCode = failures === 0 ? 0 : 1
