/**
 * Acceptance smoke test for src/core/store.ts.
 *
 *   node scripts/store-smoke.mjs      (from the repo root, or anywhere)
 *
 * Uses a throwaway database at data/waseet-smoke.db (deleted first). Prints one
 * PASS/FAIL line per check and exits non-zero if anything fails.
 */

import { rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"

import { Store } from "../src/core/store.ts"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const dbPath = join(repoRoot, "data", "waseet-smoke.db")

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

// -- a) fresh temp db --------------------------------------------------------
for (const suffix of ["", "-wal", "-shm"]) {
  rmSync(dbPath + suffix, { force: true })
}

const store = Store.open(dbPath)

const probe = new DatabaseSync(dbPath)
const tables = new Set(
  probe
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name),
)
probe.close()

for (const table of ["rooms", "bindings", "room_sessions", "dedupe", "ledger", "pairings", "bots", "runs"]) {
  check(`a) table ${table} exists`, tables.has(table), `tables: ${[...tables].join(", ")}`)
}

const journalMode = (() => {
  const reader = new DatabaseSync(dbPath)
  const row = reader.prepare("PRAGMA journal_mode").get()
  reader.close()
  return row?.journal_mode
})()
eq("a) journal_mode is wal", journalMode, "wal")

// -- b) dedupe gate ----------------------------------------------------------
check("b) dedupeCheck first sighting is true", store.dedupeCheck("telegram", "m1") === true)
check("b) dedupeCheck repeat is false", store.dedupeCheck("telegram", "m1") === false)
check(
  "b) dedupe is scoped per adapter",
  store.dedupeCheck("discord", "m1") === true,
)

// -- c) ledger enqueue → dead-owner claim → mark ----------------------------
const enqueued = store.obligationEnqueue("telegram", "room-1", { text: "hello" }, "o1")
eq("c) enqueue starts pending", enqueued.state, "pending")
eq("c) enqueue stores payload", JSON.parse(enqueued.payload_json), { text: "hello" })

const enqueuedAgain = store.obligationEnqueue("telegram", "room-1", { text: "dup" }, "o1")
eq("c) enqueue is idempotent on obligation_id", enqueuedAgain.created_at, enqueued.created_at)
eq("c) idempotent enqueue keeps first payload", JSON.parse(enqueuedAgain.payload_json), {
  text: "hello",
})
eq("c) one row per obligation", store.obligationList().length, 1)

const claimed = store.obligationClaim(999999, "smoke-run-1")
eq("c) dead-owner claim returns o1", claimed.map((row) => row.obligation_id), ["o1"])
eq("c) claimed row is attempting", claimed[0]?.state, "attempting")
eq("c) claimed row has new owner", claimed[0]?.owner_pid, 999999)
eq("c) claimed row has owner start", claimed[0]?.owner_started_at, "smoke-run-1")
eq("c) claim counts one attempt", claimed[0]?.attempts, 1)

const marked = store.obligationMark("o1", "delivered")
eq("c) marked delivered", marked?.state, "delivered")
eq(
  "c) delivered rows are not reclaimed",
  store.obligationClaim(999999, "smoke-run-2").map((row) => row.obligation_id),
  [],
)

// owner liveness: a live pid with the same start stamp is not stolen back
store.obligationEnqueue("telegram", "room-2", { text: "live" }, "o2")
const live = store.obligationClaim(process.pid, "run-A")
eq("c) live claim takes o2", live.map((row) => row.obligation_id), ["o2"])
eq(
  "c) live same-owner claim is a no-op",
  store.obligationClaim(process.pid, "run-A").map((row) => row.obligation_id),
  [],
)
eq(
  "c) changed owner start reclaims",
  store.obligationClaim(process.pid, "run-B").map((row) => row.obligation_id),
  ["o2"],
)
eq(
  "c) list by state filters",
  store.obligationList("delivered").map((row) => row.obligation_id),
  ["o1"],
)
store.obligationMark("o2", "abandoned", "stale owner")

// -- d) current binding pointer ---------------------------------------------
const binding = store.currentBindingSet("ada", "ses_1", "anchor")
eq("d) binding set returns row", [binding.bot_name, binding.session_id, binding.kind], [
  "ada",
  "ses_1",
  "anchor",
])
const bindingAgain = store.currentBindingGet("ada")
eq("d) binding get returns it", bindingAgain?.session_id, "ses_1")

const rebinding = store.currentBindingSet("ada", "ses_2", "task")
eq("d) rebinding updates session", rebinding.session_id, "ses_2")
eq("d) rebinding keeps created_at", rebinding.created_at, binding.created_at)
check("d) rebinding bumps updated_at", rebinding.updated_at >= binding.updated_at)
eq("d) unknown bot has no binding", store.currentBindingGet("nobody"), null)

// -- e) pairing and bots -----------------------------------------------------
store.pairingAdd("telegram", "123456789")
check("e) pairing round trip", store.pairingHas("telegram", "123456789") === true)
check("e) pairing is adapter-scoped", store.pairingHas("discord", "123456789") === false)
store.pairingAdd("telegram", "123456789")
check("e) pairing add is idempotent", store.pairingHas("telegram", "123456789") === true)

store.botAdd("ada")
store.botAdd("ada")
check("e) bot add is idempotent", store.botList().length === 1)
store.botAdd("bob")
eq(
  "e) bot list is sorted",
  store.botList().map((bot) => bot.name),
  ["ada", "bob"],
)
store.botArchive("ada")
eq("e) archived bot drops out of default list", store.botList().map((bot) => bot.name), ["bob"])
eq(
  "e) archived bot returns with includeArchived",
  store.botList(true).map((bot) => bot.name),
  ["ada", "bob"],
)
check("e) botArchive stamps archived_at", store.botGet("ada")?.archived_at != null, "archived_at is null")

// -- f) rooms + per-room sessions (extra coverage) ---------------------------
const room = store.roomUpsert({
  id: "telegram:group:42",
  adapter: "telegram",
  channel_ref: "42",
  kind: "group",
  bot_name: "ada",
  policy_json: JSON.stringify({ mentionOnly: true }),
})
eq("f) room upsert kind", room.kind, "group")
const roomUpdated = store.roomUpsert({
  id: "telegram:group:42",
  adapter: "telegram",
  channel_ref: "42",
  kind: "group",
  bot_name: "ada",
  policy_json: JSON.stringify({ mentionOnly: false }),
})
eq("f) room upsert updates policy", JSON.parse(roomUpdated.policy_json), { mentionOnly: false })
eq("f) room upsert keeps created_at", roomUpdated.created_at, room.created_at)
eq("f) roomListByBot", store.roomListByBot("ada").map((r) => r.id), ["telegram:group:42"])
eq("f) roomListByBot other bot", store.roomListByBot("bob"), [])
check("f) roomGet unknown is null", store.roomGet("nope") === null)

store.roomSessionSet("telegram:group:42", "ses_group_1", "anchor")
eq(
  "f) room session round trip",
  store.roomSessionGet("telegram:group:42", "anchor")?.session_id,
  "ses_group_1",
)
store.roomSessionSet("telegram:group:42", "ses_group_task", "task")
eq(
  "f) room session task is separate",
  store.roomSessionGet("telegram:group:42", "task")?.session_id,
  "ses_group_task",
)
eq(
  "f) room session anchor untouched",
  store.roomSessionGet("telegram:group:42", "anchor")?.session_id,
  "ses_group_1",
)
check("f) unknown room session is null", store.roomSessionGet("nope", "anchor") === null)

// -- g) dedupe pruning (keep newest N per adapter) --------------------------
for (let i = 0; i < 5; i += 1) store.dedupeCheck("prune-me", `p${i}`)
store.pruneDedupe(2)
check("g) prune keeps newest ids", store.dedupeCheck("prune-me", "p4") === false)
check("g) prune drops oldest ids", store.dedupeCheck("prune-me", "p0") === true)
// -- f2) topic lanes --------------------------------------------------------
const lane = store.roomUpsert({
  id: "telegram:42:t55",
  adapter: "telegram",
  channel_ref: "42",
  kind: "group",
  bot_name: "ada",
  thread_id: "55",
  thread_kind: "forum",
})
eq("f2) lane keeps its thread id", lane.thread_id, "55")
eq("f2) lane keeps the platform mechanism", lane.thread_kind, "forum")
check("f2) a fresh lane has no active session", lane.active_session_id === null)

store.roomSetAnchor("telegram:42:t55", "ses_lane_anchor")
store.roomSetActive("telegram:42:t55", "ses_lane_anchor")
store.roomTouch("telegram:42:t55")
const touched = store.roomGet("telegram:42:t55")
eq("f2) lane anchor is recorded", touched?.anchor_session_id, "ses_lane_anchor")
eq("f2) lane active session is recorded", touched?.active_session_id, "ses_lane_anchor")
check("f2) roomTouch stamps last_active_at", typeof touched?.last_active_at === "string")

const otherLane = store.roomUpsert({
  id: "telegram:42:t56",
  adapter: "telegram",
  channel_ref: "42",
  kind: "group",
  bot_name: "ada",
  thread_id: "56",
  thread_kind: "forum",
})
// Move semantics, as /resume and reactive delivery do it: release then set.
store.roomReleaseSession("ses_lane_anchor", otherLane.id)
store.roomSetActive(otherLane.id, "ses_lane_anchor")
eq(
  "f2) roomFindActive finds the lane a session lives in",
  store.roomFindActive("ses_lane_anchor")?.id,
  "telegram:42:t56",
)
eq(
  "f2) the lane it left no longer points at it",
  store.roomGet("telegram:42:t55")?.active_session_id,
  null,
)
store.roomReleaseSession("ses_lane_anchor", "telegram:42:t55")
store.roomSetActive("telegram:42:t55", "ses_lane_anchor")
eq(
  "f2) roomReleaseSession clears the other lane",
  store.roomGet("telegram:42:t56")?.active_session_id,
  null,
)
eq(
  "f2) roomReleaseSession keeps the target lane",
  store.roomGet("telegram:42:t55")?.active_session_id,
  "ses_lane_anchor",
)
eq(
  "f2) roomListLanes is scoped to bot + chat",
  store
    .roomListLanes("ada", "telegram", "42")
    .map((r) => r.id)
    .sort(),
  ["telegram:group:42", "telegram:42:t55", "telegram:42:t56"].sort(),
)

check("g) prune is per-adapter", store.dedupeCheck("telegram", "m1") === false)

// -- h) model picker recents -------------------------------------------------
eq("h) missing recents are empty", store.modelRecentsGet("nobody"), [])
store.modelRecentsRecord("rec", { id: "a", providerID: "p" })
store.modelRecentsRecord("rec", { id: "b", providerID: "p" })
store.modelRecentsRecord("rec", { id: "a", providerID: "p" })
eq("h) recents are newest first and deduped", store.modelRecentsGet("rec"), [
  { id: "a", providerID: "p" },
  { id: "b", providerID: "p" },
])
eq("h) recents are per bot", store.modelRecentsGet("other"), [])
for (let i = 1; i <= 6; i += 1) {
  store.modelRecentsRecord("cap", { id: `m${i}`, providerID: "p" })
}
eq(
  "h) recents are capped at five",
  store.modelRecentsGet("cap").map((r) => r.id),
  ["m6", "m5", "m4", "m3", "m2"],
)

store.close()

const direct = new DatabaseSync(dbPath)
direct
  .prepare(
    "INSERT INTO store_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
  .run("model_recents:corrupt", "{not json")
direct
  .prepare(
    "INSERT INTO store_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
  .run("model_recents:wrongshape", JSON.stringify({ id: "x" }))
direct.close()
const reread = Store.open(dbPath)
eq("h) recents survive a reopened store", reread.modelRecentsGet("rec"), [
  { id: "a", providerID: "p" },
  { id: "b", providerID: "p" },
])
eq("h) corrupt stored recents read as empty", reread.modelRecentsGet("corrupt"), [])
eq("h) non-array stored recents read as empty", reread.modelRecentsGet("wrongshape"), [])
reread.modelRecentsRecord("corrupt", { id: "ok", providerID: "p" })
eq("h) corrupt recents heal on next record", reread.modelRecentsGet("corrupt"), [
  { id: "ok", providerID: "p" },
])
reread.close()

// -- telegram observations: additive migration of an existing database --------
const oldPath = join(repoRoot, "data", "waseet-smoke-old.db")
for (const suffix of ["", "-wal", "-shm"]) rmSync(oldPath + suffix, { force: true })
const old = new DatabaseSync(oldPath)
old.exec(`CREATE TABLE rooms (id TEXT PRIMARY KEY, adapter TEXT, channel_ref TEXT, kind TEXT,
  bot_name TEXT, policy_json TEXT, created_at TEXT)`)
old.exec("INSERT INTO rooms VALUES ('telegram:1','telegram','1','dm','ada',NULL,'2020-01-01')")
old.close()

const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
let upgraded = Store.open(oldPath)
eq("tg) existing rows survive the migration", upgraded.roomGet("telegram:1")?.bot_name, "ada")
upgraded.tgObservationAdd([
  { day: day(0), kind: "a", count: 2, durationMs: 5 },
  { day: day(29), kind: "a", count: 1, durationMs: 0 },
  { day: day(30), kind: "a", count: 9, durationMs: 0 },
])
upgraded.tgObservationAdd([{ day: day(0), kind: "a", count: 3, durationMs: 7 }])
eq("tg) totals add up per day and kind", upgraded.tgObservationRows(), [
  { day: day(29), kind: "a", count: 1, durationMs: 0 },
  { day: day(0), kind: "a", count: 5, durationMs: 12 },
])
upgraded.close()
upgraded = Store.open(oldPath)
eq("tg) totals survive a restart", upgraded.tgObservationRows().length, 2)
eq("tg) boot pruned the expired day", upgraded.tgObservationPrune(), 0)
upgraded.tgObservationAdd(Array.from({ length: 1100 }, (_, i) => ({ day: day(1), kind: `k${i}`, count: 1, durationMs: 0 })))
const yesterday = upgraded.tgObservationRows().filter((row) => row.day === day(1))
eq("tg) kinds per day are bounded", yesterday.length, 1001)
eq("tg) the rest are counted together", yesterday.find((row) => row.kind === '{"direction":"overflow"}')?.count, 100)

eq("tg) a session with no room has no kinds", upgraded.sessionRoomKinds("ses_none"), [])
upgraded.roomUpsert({ id: "telegram:-5", adapter: "telegram", channel_ref: "-5", kind: "group", bot_name: "ada" })
upgraded.roomSetAnchor("telegram:-5", "ses_group")
eq("tg) a group room's anchor session is a group session", upgraded.sessionRoomKinds("ses_group"), ["group"])
upgraded.sessionLastRoomSet("ses_moved", "telegram:-5")
eq("tg) a session that last answered in a group is one too", upgraded.sessionRoomKinds("ses_moved"), ["group"])
const locker = new DatabaseSync(oldPath)
locker.exec("BEGIN IMMEDIATE")
let addError = null
const addStarted = Date.now()
try {
  upgraded.tgObservationAdd([{ day: day(0), kind: "locked", count: 1, durationMs: 0 }])
} catch (error) {
  addError = error
}
const addBlockedMs = Date.now() - addStarted
let pruneError = null
const pruneStarted = Date.now()
try {
  upgraded.tgObservationPrune()
} catch (error) {
  pruneError = error
}
const pruneBlockedMs = Date.now() - pruneStarted
locker.exec("ROLLBACK")
locker.close()
check("tg) a locked observation write fails fast", addError !== null && addBlockedMs < 250, `${addBlockedMs}ms ${addError?.message}`)
check("tg) a locked observation prune fails fast", pruneError !== null && pruneBlockedMs < 250, `${pruneBlockedMs}ms ${pruneError?.message}`)
upgraded.tgObservationAdd([{ day: day(0), kind: "after-unlock", count: 1, durationMs: 0 }])
check("tg) observation writes work again after the lock clears", upgraded.tgObservationRows().some((row) => row.kind === "after-unlock"))
upgraded.close()
for (const suffix of ["", "-wal", "-shm"]) rmSync(oldPath + suffix, { force: true })

// -- background runs ---------------------------------------------------------
upgraded = Store.open(oldPath)
const runA = upgraded.runCreate({
  id: "run_a",
  bot: "ada",
  title: "first",
  prompt: "do the thing",
  model: "fake/model",
  deliver: "chat",
  idemKey: "k1",
})
eq("runs) create starts in starting", runA.status, "starting")
eq("runs) idempotency lookup finds the same row", upgraded.runGetByKey("ada", "k1")?.id, "run_a")
eq("runs) keys are scoped per bot", upgraded.runGetByKey("mona", "k1"), null)
upgraded.runCreate({
  id: "run_dup",
  bot: "ada",
  prompt: "dup",
  deliver: "chat",
  idemKey: "k1",
})
eq("runs) unique key holds in the database", upgraded.runGetByKey("ada", "k1")?.id, "run_a")
eq("runs) duplicate insert leaves its own id absent", upgraded.runGet("run_dup"), null)
const started = upgraded.runMarkRunning("run_a", "ses_run_a")
eq("runs) mark running stores session and start", [started?.status, started?.session_id] , ["running", "ses_run_a"])
check("runs) started_at is set", typeof started?.started_at === "string")
eq("runs) session lookup finds the run", upgraded.runGetBySession("ses_run_a")?.id, "run_a")
const delivering = upgraded.runSetDelivering("run_a", "answer", null)
eq("runs) delivering stores text", [delivering?.status, delivering?.result_text], ["delivering", "answer"])
const failedAttempt = upgraded.runRecordAttemptFailure("run_a", "boom")
eq("runs) attempt failure increments and records error", [failedAttempt?.attempts, failedAttempt?.last_error], [1, "boom"])
const delivered = upgraded.runMarkDelivered("run_a")
eq("runs) delivered stamps delivery and finish", [delivered?.status, typeof delivered?.delivered_at, typeof delivered?.finished_at], ["delivered", "string", "string"])
check("runs) unfinished list omits delivered rows", upgraded.runListUnfinished().length === 0)
upgraded.runCreate({ id: "run_b", bot: "ada", prompt: "silent", deliver: "none" })
eq("runs) list is newest first per bot", upgraded.runList("ada").map((row) => row.id), ["run_b", "run_a"])
eq("runs) list is scoped per bot", upgraded.runList("mona"), [])
eq("runs) done marks silent completion", upgraded.runMarkDone("run_b")?.status, "done")
upgraded.runCreate({ id: "run_c", bot: "ada", prompt: "oops", deliver: "chat" })
eq("runs) failed keeps the error", [upgraded.runMarkFailed("run_c", "bad").status, upgraded.runGet("run_c")?.last_error], ["failed", "bad"])
upgraded.runDelete("run_c")
eq("runs) delete frees the row", upgraded.runGet("run_c"), null)
upgraded.runCreate({ id: "run_d", bot: "ada", prompt: "retry", deliver: "chat", idemKey: "reuse" })
upgraded.runDelete("run_d")
upgraded.runCreate({ id: "run_e", bot: "ada", prompt: "retry", deliver: "chat", idemKey: "reuse" })
eq("runs) key can be reused after delete", upgraded.runGetByKey("ada", "reuse")?.id, "run_e")
upgraded.close()
for (const suffix of ["", "-wal", "-shm"]) rmSync(oldPath + suffix, { force: true })

console.log("")
if (failures === 0) {
  console.log("PASS all store smoke checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
