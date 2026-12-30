/**
 * SQLite store — rooms, bindings, dedupe, delivery ledger, pairings, bots.
 *
 * Semantics follow docs/CONTRACTS.md §3 (rooms, bindings, pairing), §4
 * (delivery ledger + dedupe, lean durability) and §6 (bot schema). One small
 * synchronous database, one owner process: every write is either a single
 * statement (atomic on its own) or wrapped in an explicit transaction.
 */

import { mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"

// ---------------------------------------------------------------------------
// Public row / input types
// ---------------------------------------------------------------------------

/** Room kinds: a private chat, a channel group, or a bot room (§8). */
export type RoomKind = "dm" | "group" | "botroom"

/** Session slots: the bot's persistent anchor, or a disposable task (/new). */
export type SessionKind = "anchor" | "task"

/** Delivery obligation states, §4. */
export type ObligationState = "pending" | "attempting" | "delivered" | "failed" | "abandoned"

export interface RoomRow {
  id: string
  adapter: string
  channel_ref: string
  kind: RoomKind
  bot_name: string
  policy_json: string | null
  created_at: string
  /** Topic lane id, null for the chat's main lane. */
  thread_id: string | null
  /** "forum" | "dm" — which platform mechanism addresses the lane. */
  thread_kind: string | null
  /** The lane's long-lived session (survives /new). */
  anchor_session_id: string | null
  /** The session the lane is talking to right now. */
  active_session_id: string | null
  /** Last inbound in this lane; drives reactive-message lane choice (LRU). */
  last_active_at: string | null
  /** 1 when `/new` queued a fresh session for this lane's next message. */
  pending_new: number | null
}

export interface RoomUpsertInput {
  id: string
  adapter: string
  channel_ref: string
  kind: RoomKind
  bot_name: string
  /** Room policy, already JSON-encoded (e.g. mention gate, reply settings). */
  policy_json?: string | null
  /** Topic lane id, null/undefined for the chat's main lane. */
  thread_id?: string | null
  /** "forum" | "dm" when the lane is a platform topic. */
  thread_kind?: string | null
}

export interface BindingRow {
  bot_name: string
  session_id: string
  kind: SessionKind
  created_at: string
  updated_at: string
}

export interface RoomSessionRow {
  room_id: string
  session_id: string
  kind: SessionKind
}

export interface ObligationRow {
  obligation_id: string
  adapter: string
  room_id: string
  payload_json: string
  delivery_json?: string | null
  state: ObligationState
  owner_pid: number | null
  owner_started_at: string | null
  attempts: number
  last_error: string | null
  created_at: string
  updated_at: string
}

/** Durable inbound queue states (the adapter may confirm once stored). */
export type InboundQueueState = "queued" | "processing" | "failed"

export interface InboundQueueRow {
  seq: number
  adapter: string
  msg_id: string
  lane_id: string
  payload_json: string
  state: InboundQueueState
  attempts: number
  last_error: string | null
  /** Session the prompt was (or will be) admitted into, for restart dedupe. */
  session_id: string | null
  prompt_text: string | null
  created_at: string
  updated_at: string
}

export interface PairingRow {
  adapter: string
  external_id: string
  paired_at: string
}

export interface BotRow {
  name: string
  created_at: string
  archived_at: string | null
}

/** The bot's one persistent session (`anchorSet`/`anchorGet`). */
export interface AnchorRow {
  bot: string
  session_id: string
  created_at: string
}

/** The room a bot last answered in — the target for proactive sends (§11). */
export interface LastRoomRow {
  bot: string
  room_id: string
  at: string
}

/** A model recently picked from the chat picker (`/models`), per bot. */
export interface ModelRecent {
  id: string
  providerID: string
}

/** Newest-first recents history cap; matches the webui picker. */
export const MODEL_RECENTS_LIMIT = 5

/** Background run lifecycle (`run_session` / `waseet run`). */
export type RunStatus =
  | "starting"
  | "running"
  | "delivering"
  | "delivered"
  | "done"
  | "failed"

export interface RunRow {
  id: string
  bot: string
  title: string | null
  prompt: string
  model: string | null
  deliver: "chat" | "none"
  /** Chat the result is pinned to ("adapter:channelRef"); null = bot's last chat. */
  channel: string | null
  idem_key: string | null
  session_id: string | null
  status: RunStatus
  attempts: number
  last_error: string | null
  result_text: string | null
  created_at: string
  updated_at: string
  started_at: string | null
  finished_at: string | null
  delivered_at: string | null
}

export interface RunCreateInput {
  id: string
  bot: string
  title?: string | null
  prompt: string
  model?: string | null
  deliver: "chat" | "none"
  channel?: string | null
  idemKey?: string | null
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  id          TEXT PRIMARY KEY,
  adapter     TEXT,
  channel_ref TEXT,
  kind        TEXT CHECK (kind IN ('dm','group','botroom')),
  bot_name    TEXT,
  policy_json TEXT,
  created_at  TEXT,
  thread_id   TEXT,
  thread_kind TEXT,
  anchor_session_id TEXT,
  active_session_id TEXT,
  last_active_at    TEXT,
  pending_new       INTEGER
);

CREATE TABLE IF NOT EXISTS bindings (
  bot_name   TEXT PRIMARY KEY,
  session_id TEXT,
  kind       TEXT CHECK (kind IN ('anchor','task')),
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS room_sessions (
  room_id    TEXT,
  session_id TEXT,
  kind       TEXT,
  PRIMARY KEY (room_id, kind)
);

CREATE TABLE IF NOT EXISTS dedupe (
  adapter TEXT,
  msg_id  TEXT,
  seen_at TEXT,
  PRIMARY KEY (adapter, msg_id)
);

-- Durable inbound queue: a platform update is acknowledged only after its
-- full payload is here (attachments refs + target lane). Processing happens
-- outside the adapter poll loop, ordered per lane.
CREATE TABLE IF NOT EXISTS inbound_queue (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  adapter      TEXT NOT NULL,
  msg_id       TEXT NOT NULL,
  lane_id      TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('queued','processing','failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  session_id   TEXT,
  prompt_text  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS inbound_queue_msg_idx
  ON inbound_queue (adapter, msg_id);
CREATE INDEX IF NOT EXISTS inbound_queue_state_idx ON inbound_queue (state, seq);

CREATE TABLE IF NOT EXISTS ledger (
  obligation_id     TEXT PRIMARY KEY,
  adapter           TEXT,
  room_id           TEXT,
  payload_json      TEXT,
  state             TEXT CHECK (state IN ('pending','attempting','delivered','failed','abandoned')),
  owner_pid         INTEGER,
  owner_started_at  TEXT,
  attempts          INTEGER DEFAULT 0,
  last_error        TEXT,
  created_at        TEXT,
  updated_at        TEXT
);

CREATE TABLE IF NOT EXISTS pairings (
  adapter     TEXT,
  external_id TEXT,
  paired_at   TEXT,
  PRIMARY KEY (adapter, external_id)
);

CREATE TABLE IF NOT EXISTS chat_log (
  room_id   TEXT,
  direction TEXT CHECK (direction IN ('in','out')),
  msg_id    TEXT,
  at        TEXT
);

CREATE TABLE IF NOT EXISTS store_meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS bots (
  name        TEXT PRIMARY KEY,
  created_at  TEXT,
  archived_at TEXT
);

CREATE TABLE IF NOT EXISTS bot_anchor (
  bot        TEXT PRIMARY KEY,
  session_id TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS inbound_last (
  bot     TEXT PRIMARY KEY,
  room_id TEXT,
  at      TEXT
);

-- The room a *session* last answered in. Lane routing must never use the
-- bot-global pointer above: one conversation's room must not become another
-- session's target (§3 isolation).
CREATE TABLE IF NOT EXISTS session_last_room (
  session_id TEXT PRIMARY KEY,
  room_id    TEXT,
  at         TEXT
);

-- Context-only notes from another bot: injected into the next turn, then gone.
CREATE TABLE IF NOT EXISTS bot_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  bot        TEXT NOT NULL,
  from_bot   TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Daily Telegram traffic totals; kind is metadata only (no content or ids).
CREATE TABLE IF NOT EXISTS tg_observations (
  day         TEXT NOT NULL,
  kind        TEXT NOT NULL,
  count       INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  PRIMARY KEY (day, kind)
);

CREATE INDEX IF NOT EXISTS ledger_state_idx ON ledger (state);

CREATE TABLE IF NOT EXISTS runs (
  id           TEXT PRIMARY KEY,
  bot          TEXT NOT NULL,
  title        TEXT,
  prompt       TEXT NOT NULL,
  model        TEXT,
  deliver      TEXT NOT NULL CHECK (deliver IN ('chat','none')),
  channel      TEXT,
  idem_key     TEXT,
  session_id   TEXT,
  status       TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  result_text  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT,
  delivered_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS runs_bot_key_idx
  ON runs (bot, idem_key) WHERE idem_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS runs_status_idx ON runs (status);
`

/** Kept inbound ids per adapter (§4: last 1000). */
const DEDUPE_KEEP = 1000

/** Days of observation totals kept, today included. */
const OBSERVATION_DAYS = 30
/** Distinct kinds per day; the rest are counted together. */
const OBSERVATION_KINDS_PER_DAY = 1000
/** Normal writer lock wait for the gateway database. */
const BUSY_TIMEOUT_MS = 5000

export interface ObservationTotal {
  day: string
  kind: string
  count: number
  durationMs: number
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type SqlValue = null | number | string | bigint | Uint8Array

function now(): string {
  return new Date().toISOString()
}

/**
 * Liveness probe for a ledger owner. `EPERM` means the pid exists but belongs
 * to another user — treat it as alive so we never steal a live obligation.
 */
function ownerPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class Store {
  readonly path: string
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()

  constructor(path: string) {
    this.path = path
    if (path !== ":memory:") {
      mkdirSync(dirname(resolve(path)), { recursive: true })
    }
    this.db = new DatabaseSync(path)
    this.db.exec("PRAGMA journal_mode = WAL")
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    this.db.exec(SCHEMA)
    this.ensureColumns()
    this.healLanePointersOnce()
    this.pruneDedupe()
    try {
      this.tgObservationPrune()
    } catch {
      // Observation totals are best effort; a busy database must not stop boot.
    }
  }

  /**
   * One-time continuity heal when lanes land on an existing database: the
   * main lane inherits the bot's current binding (the conversation the user
   * was already in) and the bot anchor, instead of silently falling back to
   * the anchor on the next message. Guarded by `store_meta`, so a lane that
   * was later emptied on purpose is never re-pointed behind the user's back.
   */
  private healLanePointersOnce(): void {
    const done = this.row<{ value: string }>("SELECT value FROM store_meta WHERE key = 'lanes_v1'")
    if (done !== null) return
    this.stmt(
      `UPDATE rooms SET
         anchor_session_id = COALESCE(anchor_session_id,
           (SELECT session_id FROM bot_anchor WHERE bot_anchor.bot = rooms.bot_name)),
         active_session_id = COALESCE(active_session_id,
           (SELECT session_id FROM bindings WHERE bindings.bot_name = rooms.bot_name))
       WHERE rooms.thread_id IS NULL`,
    ).run()
    this.stmt("INSERT INTO store_meta (key, value) VALUES ('lanes_v1', ?)").run(now())
  }

  /**
   * Additive migrations. `CREATE TABLE IF NOT EXISTS` never upgrades an older
   * database, so columns added after a release are ALTERed in on open.
   * Purely additive and idempotent — safe on every boot.
   */
  private ensureColumns(): void {
    const columns: Array<[string, string]> = [
      ["rooms", "thread_id TEXT"],
      ["rooms", "thread_kind TEXT"],
      ["rooms", "anchor_session_id TEXT"],
      ["rooms", "active_session_id TEXT"],
      ["rooms", "last_active_at TEXT"],
      ["rooms", "pending_new INTEGER"],
      ["ledger", "delivery_json TEXT"],
      ["runs", "channel TEXT"],
    ]
    for (const [table, definition] of columns) {
      const name = definition.slice(0, definition.indexOf(" "))
      const present = this.rows<{ name: string }>(`PRAGMA table_info(${table})`).some(
        (column) => column.name === name,
      )
      if (!present) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`)
    }
  }

  /** Open (or create) a store at `path`: WAL, schema, dedupe pruning. */
  static open(path: string): Store {
    return new Store(path)
  }

  close(): void {
    this.statements.clear()
    this.db.close()
  }

  // -- telegram observations ------------------------------------------------

  /** Observation writes must never stall the event loop behind another writer. */
  private failFastObservation<T>(fn: () => T): T {
    this.db.exec("PRAGMA busy_timeout = 0")
    try {
      return fn()
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    }
  }

  tgObservationAdd(rows: readonly ObservationTotal[]): void {
    this.failFastObservation(() =>
      this.transaction(() => {
        for (const row of rows) {
          const full =
            this.row("SELECT 1 FROM tg_observations WHERE day = ? AND kind = ?", row.day, row.kind) === null &&
            this.mustRow<{ n: number }>("SELECT COUNT(*) AS n FROM tg_observations WHERE day = ?", row.day).n >=
              OBSERVATION_KINDS_PER_DAY
          this.stmt(
            `INSERT INTO tg_observations (day, kind, count, duration_ms) VALUES (?, ?, ?, ?)
             ON CONFLICT (day, kind) DO UPDATE SET
               count       = count + excluded.count,
               duration_ms = duration_ms + excluded.duration_ms`,
          ).run(row.day, full ? '{"direction":"overflow"}' : row.kind, row.count, row.durationMs)
        }
      }),
    )
  }

  tgObservationRows(): ObservationTotal[] {
    return this.rows<ObservationTotal>(
      `SELECT day, kind, count, duration_ms AS durationMs FROM tg_observations
        WHERE day >= ? ORDER BY day, kind`,
      this.oldestObservationDay(),
    )
  }

  /** Drop totals older than the retention window; returns how many rows went. */
  tgObservationPrune(): number {
    return this.failFastObservation(() =>
      Number(
        this.stmt("DELETE FROM tg_observations WHERE day < ?").run(this.oldestObservationDay()).changes,
      ),
    )
  }

  private oldestObservationDay(): string {
    return new Date(Date.now() - (OBSERVATION_DAYS - 1) * 86_400_000).toISOString().slice(0, 10)
  }

  /** Kinds of every room this session is, or last was, attached to. */
  sessionRoomKinds(session_id: string): RoomKind[] {
    return this.rows<{ kind: RoomKind }>(
      `SELECT DISTINCT kind FROM rooms
        WHERE active_session_id = ? OR anchor_session_id = ?
           OR id IN (SELECT room_id FROM room_sessions WHERE session_id = ?)
           OR id IN (SELECT room_id FROM session_last_room WHERE session_id = ?)`,
      session_id,
      session_id,
      session_id,
      session_id,
    ).map((row) => row.kind)
  }

  // -- rooms ----------------------------------------------------------------

  /** Create a room, or update the mutable fields of an existing one. */
  roomUpsert(room: RoomUpsertInput): RoomRow {
    this.stmt(
      `INSERT INTO rooms (id, adapter, channel_ref, kind, bot_name, policy_json, created_at, thread_id, thread_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         adapter     = excluded.adapter,
         channel_ref = excluded.channel_ref,
         kind        = excluded.kind,
         bot_name    = excluded.bot_name,
         policy_json = excluded.policy_json,
         thread_id   = excluded.thread_id,
         thread_kind = excluded.thread_kind`,
    ).run(
      room.id,
      room.adapter,
      room.channel_ref,
      room.kind,
      room.bot_name,
      room.policy_json ?? null,
      now(),
      room.thread_id ?? null,
      room.thread_kind ?? null,
    )
    return this.mustRow<RoomRow>("SELECT * FROM rooms WHERE id = ?", room.id)
  }

  roomGet(id: string): RoomRow | null {
    return this.row<RoomRow>("SELECT * FROM rooms WHERE id = ?", id)
  }

  roomListByBot(bot_name: string): RoomRow[] {
    return this.rows<RoomRow>("SELECT * FROM rooms WHERE bot_name = ? ORDER BY created_at, id", bot_name)
  }

  /** Lanes of one bot in one chat (main lane first, then topics by age). */
  roomListLanes(bot_name: string, adapter: string, channel_ref: string): RoomRow[] {
    return this.rows<RoomRow>(
      `SELECT * FROM rooms
        WHERE bot_name = ? AND adapter = ? AND channel_ref = ?
        ORDER BY (thread_id IS NOT NULL), created_at, id`,
      bot_name,
      adapter,
      channel_ref,
    )
  }

  /** Mark a lane as just used by the user (drives reactive lane choice). */
  roomTouch(id: string): void {
    this.stmt("UPDATE rooms SET last_active_at = ? WHERE id = ?").run(now(), id)
  }

  /**
   * Point a lane at another bot home (`/bot`). Lands only the bot name; the
   * lane's sessions are released by the caller, exactly like `/disconnect`.
   */
  roomSetBot(id: string, bot_name: string): void {
    this.stmt("UPDATE rooms SET bot_name = ? WHERE id = ?").run(bot_name, id)
  }

  /** Point a lane at the session it should talk to right now. */
  roomSetActive(id: string, session_id: string): void {
    this.stmt("UPDATE rooms SET active_session_id = ? WHERE id = ?").run(session_id, id)
  }

  /**
   * Move a session into a lane atomically: release it from every other lane
   * first, then point this lane at it. Single occupancy is a store invariant
   * (§3: "a session lives in one lane at a time"), not a caller's promise.
   */
  roomTakeSession(session_id: string, room_id: string): void {
    this.transaction(() => {
      this.roomReleaseSession(session_id, room_id)
      this.roomSetActive(room_id, session_id)
    })
  }

  /** Remember a lane's long-lived session (survives /new). */
  roomSetAnchor(id: string, session_id: string): void {
    this.stmt("UPDATE rooms SET anchor_session_id = ? WHERE id = ?").run(session_id, id)
  }

  /**
   * A session may live in one lane at a time: clear every other lane that
   * still points at it. Called when a lane takes a session over (/resume, a
   * reactive message's origin lane).
   */
  roomReleaseSession(session_id: string, except_room_id: string): number {
    const result = this.stmt(
      "UPDATE rooms SET active_session_id = NULL WHERE active_session_id = ? AND id != ?",
    ).run(session_id, except_room_id)
    return Number(result.changes)
  }

  /** Queue one context-only note for a bot; it rides the next turn. */
  noteAdd(bot: string, from_bot: string, text: string): void {
    this.stmt(
      "INSERT INTO bot_notes (bot, from_bot, text, created_at) VALUES (?, ?, ?, ?)",
    ).run(bot, from_bot, text, now())
  }

  /** Take pending notes (oldest first) and clear them: context is one-shot. */
  noteTake(bot: string, limit = 5): Array<{ from_bot: string; text: string }> {
    const rows = this.rows<{ id: number; from_bot: string; text: string }>(
      "SELECT id, from_bot, text FROM bot_notes WHERE bot = ? ORDER BY id ASC LIMIT ?",
      bot,
      limit,
    )
    for (const row of rows) this.stmt("DELETE FROM bot_notes WHERE id = ?").run(row.id)
    return rows.map((row) => ({ from_bot: row.from_bot, text: row.text }))
  }

  /** Remember one chat message per room so /undo can delete the exchange. */
  chatLogAdd(room_id: string, direction: "in" | "out", msg_id: string): void {
    this.stmt("INSERT INTO chat_log (room_id, direction, msg_id, at) VALUES (?, ?, ?, ?)").run(
      room_id,
      direction,
      msg_id,
      now(),
    )
    // Keep the log per room tiny; it only serves the last exchange.
    this.stmt(
      `DELETE FROM chat_log WHERE room_id = ? AND rowid NOT IN (
         SELECT rowid FROM chat_log WHERE room_id = ? ORDER BY rowid DESC LIMIT 20)`,
    ).run(room_id, room_id)
  }

  /** Recent chat messages in a room, oldest first. */
  chatLogRecent(room_id: string, limit = 4): Array<{ direction: "in" | "out"; msg_id: string }> {
    return this.rows<{ direction: "in" | "out"; msg_id: string }>(
      `SELECT direction, msg_id FROM chat_log WHERE room_id = ? ORDER BY rowid DESC LIMIT ?`,
      room_id,
      limit,
    ).reverse()
  }

  /** Queue (or cancel) a fresh session for a lane's next message. */
  roomSetPendingNew(id: string, pending: boolean): void {
    this.stmt("UPDATE rooms SET pending_new = ? WHERE id = ?").run(pending ? 1 : 0, id)
  }

  /** The lane currently talking to `session_id`, if any. */
  roomFindActive(session_id: string): RoomRow | null {
    return this.row<RoomRow>("SELECT * FROM rooms WHERE active_session_id = ? LIMIT 1", session_id)
  }

  // -- current binding (the bot's one DM session pointer) --------------------

  currentBindingGet(bot_name: string): BindingRow | null {
    return this.row<BindingRow>("SELECT * FROM bindings WHERE bot_name = ?", bot_name)
  }

  /** Replace a room's policy document (null clears it). */
  roomSetPolicy(room_id: string, policy_json: string | null): void {
    this.stmt("UPDATE rooms SET policy_json = ? WHERE id = ?").run(policy_json, room_id)
  }

  /** Point the bot at `session_id`; all DMs on all channels share it. */
  currentBindingSet(bot_name: string, session_id: string, kind: SessionKind): BindingRow {
    const ts = now()
    this.stmt(
      `INSERT INTO bindings (bot_name, session_id, kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (bot_name) DO UPDATE SET
         session_id = excluded.session_id,
         kind       = excluded.kind,
         updated_at = excluded.updated_at`,
    ).run(bot_name, session_id, kind, ts, ts)
    return this.mustRow<BindingRow>("SELECT * FROM bindings WHERE bot_name = ?", bot_name)
  }

  // -- per-room sessions ----------------------------------------------------

  roomSessionGet(room_id: string, kind: SessionKind): RoomSessionRow | null {
    return this.row<RoomSessionRow>(
      "SELECT * FROM room_sessions WHERE room_id = ? AND kind = ?",
      room_id,
      kind,
    )
  }

  roomSessionSet(room_id: string, session_id: string, kind: SessionKind): RoomSessionRow {
    this.stmt(
      `INSERT INTO room_sessions (room_id, session_id, kind)
       VALUES (?, ?, ?)
       ON CONFLICT (room_id, kind) DO UPDATE SET session_id = excluded.session_id`,
    ).run(room_id, session_id, kind)
    return this.mustRow<RoomSessionRow>(
      "SELECT * FROM room_sessions WHERE room_id = ? AND kind = ?",
      room_id,
      kind,
    )
  }

  // -- dedupe ---------------------------------------------------------------

  /** First sighting of `adapter:msg_id` → true; any repeat → false. */
  dedupeCheck(adapter: string, msg_id: string): boolean {
    const result = this.stmt(
      "INSERT OR IGNORE INTO dedupe (adapter, msg_id, seen_at) VALUES (?, ?, ?)",
    ).run(adapter, msg_id, now())
    return Number(result.changes) > 0
  }

  /** Keep only the newest `keep` ids per adapter (called on open). */
  pruneDedupe(keep: number = DEDUPE_KEEP): number {
    if (!Number.isInteger(keep) || keep < 0) {
      throw new Error(`pruneDedupe: keep must be a non-negative integer, got ${keep}`)
    }
    const result = this.stmt(
      `DELETE FROM dedupe WHERE rowid IN (
         SELECT rowid FROM (
           SELECT rowid, ROW_NUMBER() OVER (PARTITION BY adapter ORDER BY rowid DESC) AS rn
           FROM dedupe
         ) WHERE rn > ?
       )`,
    ).run(keep)
    return Number(result.changes)
  }

  // -- durable inbound queue (§4/§9) ---------------------------------------

  /**
   * Atomically claim the adapter msg id and store the inbound payload. A
   * duplicate (already claimed) returns duplicate=true and never enqueues a
   * second copy. This synchronous write is what makes platform acceptance
   * durable before any engine call.
   */
  inboundEnqueue(
    adapter: string,
    msg_id: string,
    lane_id: string,
    payload_json: string,
  ): { row: InboundQueueRow | null; duplicate: boolean } {
    return this.transaction(() => {
      const ts = now()
      const inserted = this.stmt(
        "INSERT OR IGNORE INTO dedupe (adapter, msg_id, seen_at) VALUES (?, ?, ?)",
      ).run(adapter, msg_id, ts)
      if (Number(inserted.changes) === 0) {
        const existing = this.row<InboundQueueRow>(
          "SELECT * FROM inbound_queue WHERE adapter = ? AND msg_id = ?",
          adapter,
          msg_id,
        )
        return { row: existing, duplicate: true }
      }
      const created = this.stmt(
        `INSERT INTO inbound_queue
           (adapter, msg_id, lane_id, payload_json, state, attempts, last_error,
            session_id, prompt_text, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', 0, NULL, NULL, NULL, ?, ?)`,
      ).run(adapter, msg_id, lane_id, payload_json, ts, ts)
      return {
        row: this.mustRow<InboundQueueRow>(
          "SELECT * FROM inbound_queue WHERE seq = ?",
          Number(created.lastInsertRowid),
        ),
        duplicate: false,
      }
    })
  }

  /** Rows left from a previous process, oldest first, reset for replay. */
  inboundQueuePending(): InboundQueueRow[] {
    return this.transaction(() => {
      const rows = this.rows<InboundQueueRow>(
        "SELECT * FROM inbound_queue WHERE state IN ('queued','processing') ORDER BY seq",
      )
      if (rows.length > 0) {
        this.stmt(
          "UPDATE inbound_queue SET state = 'queued', updated_at = ? WHERE state = 'processing'",
        ).run(now())
      }
      return rows
    })
  }

  inboundQueueStart(seq: number): InboundQueueRow | null {
    this.stmt(
      `UPDATE inbound_queue
          SET state = 'processing', attempts = attempts + 1, updated_at = ?
        WHERE seq = ?`,
    ).run(now(), seq)
    return this.row<InboundQueueRow>("SELECT * FROM inbound_queue WHERE seq = ?", seq)
  }

  /** Record the session/text about to be prompted (crash-dedupe evidence). */
  inboundQueueSetPrompted(seq: number, session_id: string, prompt_text: string): void {
    this.stmt(
      `UPDATE inbound_queue
          SET session_id = ?, prompt_text = ?, updated_at = ?
        WHERE seq = ?`,
    ).run(session_id, prompt_text, now(), seq)
  }

  inboundQueueRetry(seq: number, error: string): void {
    this.stmt(
      `UPDATE inbound_queue
          SET state = 'queued', last_error = ?, updated_at = ?
        WHERE seq = ?`,
    ).run(error, now(), seq)
  }

  inboundQueueFail(seq: number, error: string): void {
    this.stmt(
      `UPDATE inbound_queue
          SET state = 'failed', last_error = ?, updated_at = ?
        WHERE seq = ?`,
    ).run(error, now(), seq)
    // Failed rows are diagnostics only; keep a bounded tail.
    this.stmt(
      `DELETE FROM inbound_queue WHERE state = 'failed' AND seq NOT IN (
         SELECT seq FROM inbound_queue WHERE state = 'failed' ORDER BY seq DESC LIMIT 200
       )`,
    ).run()
  }

  inboundQueueDelete(seq: number): void {
    this.stmt("DELETE FROM inbound_queue WHERE seq = ?").run(seq)
  }

  /** Drop one accepted queue row and its dedupe entry (unaccepted shutdown). */
  inboundQueueRelease(seq: number): void {
    this.transaction(() => {
      const row = this.row<InboundQueueRow>("SELECT * FROM inbound_queue WHERE seq = ?", seq)
      if (row !== null) {
        this.stmt("DELETE FROM dedupe WHERE adapter = ? AND msg_id = ?").run(
          row.adapter,
          row.msg_id,
        )
      }
      this.stmt("DELETE FROM inbound_queue WHERE seq = ?").run(seq)
    })
  }

  /** Active DM lanes that currently hold a session (approval boot scan, #19). */
  roomListActiveDmLanes(): RoomRow[] {
    return this.rows<RoomRow>(
      `SELECT * FROM rooms
        WHERE kind = 'dm'
          AND active_session_id IS NOT NULL
          AND active_session_id != ''
        ORDER BY id`,
    )
  }

  // -- delivery ledger (§4) -------------------------------------------------

  /**
   * Record one owed final reply. `obligation_id` is the caller's
   * sha256(adapter:room:inbound_msg_id); enqueue is idempotent on it and
   * returns the stored row either way.
   */
  obligationEnqueue(
    adapter: string,
    room_id: string,
    payload: unknown,
    obligation_id: string,
  ): ObligationRow {
    const ts = now()
    this.stmt(
      `INSERT OR IGNORE INTO ledger
         (obligation_id, adapter, room_id, payload_json, state, owner_pid,
          owner_started_at, attempts, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', NULL, NULL, 0, NULL, ?, ?)`,
    ).run(obligation_id, adapter, room_id, JSON.stringify(payload), ts, ts)
    return this.mustRow<ObligationRow>(
      "SELECT * FROM ledger WHERE obligation_id = ?",
      obligation_id,
    )
  }

  /**
   * Boot reconcile claim: take every pending/attempting obligation whose owner
   * is dead (`{pid, startedAt}` liveness, §4). Ownerless rows are always dead.
   * Claimed rows move to `attempting`, get this owner stamped, and count one
   * attempt.
   */
  obligationClaim(owner_pid: number, owner_started_at: string): ObligationRow[] {
    return this.transaction(() => {
      const candidates = this.rows<ObligationRow>(
        "SELECT * FROM ledger WHERE state IN ('pending','attempting')",
      )
      const claimed: ObligationRow[] = []
      const ts = now()
      for (const candidate of candidates) {
        const dead =
          candidate.owner_pid === null ||
          candidate.owner_started_at !== owner_started_at ||
          !ownerPidAlive(candidate.owner_pid)
        if (!dead) continue
        this.stmt(
          `UPDATE ledger
              SET state = 'attempting',
                  owner_pid = ?,
                  owner_started_at = ?,
                  attempts = attempts + 1,
                  updated_at = ?
            WHERE obligation_id = ?`,
        ).run(owner_pid, owner_started_at, ts, candidate.obligation_id)
        claimed.push(
          this.mustRow<ObligationRow>(
            "SELECT * FROM ledger WHERE obligation_id = ?",
            candidate.obligation_id,
          ),
        )
      }
      return claimed
    })
  }

  /** Persist the reply delivery state for an open obligation. */
  obligationSetDelivery(id: string, deliveryJson: string | null): void {
    this.stmt("UPDATE ledger SET delivery_json = ?, updated_at = ? WHERE obligation_id = ?").run(
      deliveryJson,
      now(),
      id,
    )
  }

  /** Remove one inbound id from the dedupe table (retry after an unaccepted exit). */
  dedupeRemove(adapter: string, msg_id: string): void {
    this.stmt("DELETE FROM dedupe WHERE adapter = ? AND msg_id = ?").run(adapter, msg_id)
  }

  metaGet(key: string): string | null {
    const row = this.row<{ value: string | null }>(
      "SELECT value FROM store_meta WHERE key = ?",
      key,
    )
    return row !== null && typeof row.value === "string" ? row.value : null
  }

  metaSet(key: string, value: string): void {
    this.stmt(
      `INSERT INTO store_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(key, value)
  }

  metaDelete(key: string): void {
    this.stmt("DELETE FROM store_meta WHERE key = ?").run(key)
  }

  metaListPrefix(prefix: string): Array<{ key: string; value: string }> {
    const rows = this.rows<{ key: string; value: string | null }>(
      "SELECT key, value FROM store_meta WHERE key LIKE ? ORDER BY key",
      `${prefix}%`,
    )
    const out: Array<{ key: string; value: string }> = []
    for (const row of rows) {
      if (typeof row.value === "string") out.push({ key: row.key, value: row.value })
    }
    return out
  }

  /** Transition an obligation's state (and record why, when it failed). */
  obligationMark(id: string, state: ObligationState, last_error?: string): ObligationRow | null {
    this.stmt(
      "UPDATE ledger SET state = ?, last_error = ?, updated_at = ? WHERE obligation_id = ?",
    ).run(state, last_error ?? null, now(), id)
    return this.row<ObligationRow>("SELECT * FROM ledger WHERE obligation_id = ?", id)
  }

  obligationList(state?: ObligationState): ObligationRow[] {
    if (state === undefined) {
      return this.rows<ObligationRow>("SELECT * FROM ledger ORDER BY created_at, obligation_id")
    }
    return this.rows<ObligationRow>(
      "SELECT * FROM ledger WHERE state = ? ORDER BY created_at, obligation_id",
      state,
    )
  }

  // -- pairings (§3) --------------------------------------------------------

  pairingAdd(adapter: string, external_id: string): void {
    this.stmt(
      "INSERT OR IGNORE INTO pairings (adapter, external_id, paired_at) VALUES (?, ?, ?)",
    ).run(adapter, external_id, now())
  }

  pairingHas(adapter: string, external_id: string): boolean {
    return (
      this.stmt("SELECT 1 FROM pairings WHERE adapter = ? AND external_id = ?").get(
        adapter,
        external_id,
      ) !== undefined
    )
  }

  // -- bots (§6) ------------------------------------------------------------

  botAdd(name: string): void {
    this.stmt("INSERT OR IGNORE INTO bots (name, created_at, archived_at) VALUES (?, ?, NULL)").run(
      name,
      now(),
    )
  }

  botGet(name: string): BotRow | null {
    return this.row<BotRow>("SELECT * FROM bots WHERE name = ?", name)
  }

  botList(includeArchived = false): BotRow[] {
    if (includeArchived) return this.rows<BotRow>("SELECT * FROM bots ORDER BY name")
    return this.rows<BotRow>("SELECT * FROM bots WHERE archived_at IS NULL ORDER BY name")
  }

  botRestore(name: string): void {
    this.stmt("UPDATE bots SET archived_at = NULL WHERE name = ? AND archived_at IS NOT NULL").run(name)
  }

  botArchive(name: string): void {
    this.stmt("UPDATE bots SET archived_at = ? WHERE name = ? AND archived_at IS NULL").run(
      now(),
      name,
    )
  }

  // -- bot anchor + last room (§0/§4) ---------------------------------------

  /** The bot's persistent anchor session, or `null` before the first message. */
  anchorGet(bot: string): AnchorRow | null {
    return this.row<AnchorRow>("SELECT * FROM bot_anchor WHERE bot = ?", bot)
  }

  /** Point the bot's anchor at `session_id`; `created_at` stays first-sight. */
  anchorSet(bot: string, session_id: string): AnchorRow {
    this.stmt(
      `INSERT INTO bot_anchor (bot, session_id, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT (bot) DO UPDATE SET session_id = excluded.session_id`,
    ).run(bot, session_id, now())
    return this.mustRow<AnchorRow>("SELECT * FROM bot_anchor WHERE bot = ?", bot)
  }

  /** Where the bot last answered — the default room for `/tool/send`. */
  lastRoomGet(bot: string): LastRoomRow | null {
    return this.row<LastRoomRow>("SELECT * FROM inbound_last WHERE bot = ?", bot)
  }

  lastRoomSet(bot: string, room_id: string): LastRoomRow {
    this.stmt(
      `INSERT INTO inbound_last (bot, room_id, at)
       VALUES (?, ?, ?)
       ON CONFLICT (bot) DO UPDATE SET room_id = excluded.room_id, at = excluded.at`,
    ).run(bot, room_id, now())
    return this.mustRow<LastRoomRow>("SELECT * FROM inbound_last WHERE bot = ?", bot)
  }

  /**
   * The room *this session* last answered in. Readers with a session id must
   * prefer this over `lastRoomGet`: the bot-global row is the wrong target as
   * soon as two conversations are live (§3).
   */
  sessionLastRoomGet(session_id: string): string | null {
    const row = this.row<{ room_id: string | null }>(
      "SELECT room_id FROM session_last_room WHERE session_id = ?",
      session_id,
    )
    return row === null || row.room_id === null || row.room_id === "" ? null : row.room_id
  }

  sessionLastRoomSet(session_id: string, room_id: string): void {
    this.stmt(
      `INSERT INTO session_last_room (session_id, room_id, at)
       VALUES (?, ?, ?)
       ON CONFLICT (session_id) DO UPDATE SET room_id = excluded.room_id, at = excluded.at`,
    ).run(session_id, room_id, now())
  }

  // -- model picker recents --------------------------------------------------

  /** Recents for one bot, newest first; missing or corrupt rows read as empty. */
  modelRecentsGet(bot: string): ModelRecent[] {
    try {
      const row = this.row<{ value: string | null }>(
        "SELECT value FROM store_meta WHERE key = ?",
        `model_recents:${bot}`,
      )
      if (row === null || typeof row.value !== "string") return []
      const parsed: unknown = JSON.parse(row.value)
      if (!Array.isArray(parsed)) return []
      const seen = new Set<string>()
      const out: ModelRecent[] = []
      for (const entry of parsed) {
        if (typeof entry !== "object" || entry === null) continue
        const fields = entry as Record<string, unknown>
        const id = fields.id
        const providerID = fields.providerID
        if (typeof id !== "string" || id === "" || typeof providerID !== "string" || providerID === "") continue
        const key = `${providerID}/${id}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ id, providerID })
        if (out.length >= MODEL_RECENTS_LIMIT) break
      }
      return out
    } catch {
      return []
    }
  }

  /** Put a model at the front of a bot's recents (deduped, capped). */
  modelRecentsRecord(bot: string, model: ModelRecent): void {
    if (model.id === "" || model.providerID === "") return
    const clean: ModelRecent = { id: model.id, providerID: model.providerID }
    const key = `${clean.providerID}/${clean.id}`
    const next = [
      clean,
      ...this.modelRecentsGet(bot).filter((entry) => `${entry.providerID}/${entry.id}` !== key),
    ].slice(0, MODEL_RECENTS_LIMIT)
    this.stmt(
      `INSERT INTO store_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(`model_recents:${bot}`, JSON.stringify(next))
  }

  // -- background runs -----------------------------------------------------

  runCreate(input: RunCreateInput): RunRow {
    const ts = now()
    this.stmt(
      `INSERT OR IGNORE INTO runs
         (id, bot, title, prompt, model, deliver, channel, idem_key, session_id,
          status, attempts, last_error, result_text, created_at, updated_at,
          started_at, finished_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'starting', 0, NULL, NULL, ?, ?,
               NULL, NULL, NULL)`,
    ).run(
      input.id,
      input.bot,
      input.title ?? null,
      input.prompt,
      input.model ?? null,
      input.deliver,
      input.channel ?? null,
      input.idemKey ?? null,
      ts,
      ts,
    )
    const created = this.row<RunRow>("SELECT * FROM runs WHERE id = ?", input.id)
    if (created !== null) return created
    if (input.idemKey !== undefined && input.idemKey !== null) {
      const existing = this.runGetByKey(input.bot, input.idemKey)
      if (existing !== null) return existing
    }
    throw new Error(`store: run ${JSON.stringify(input.id)} was not created`)
  }

  runGet(id: string): RunRow | null {
    return this.row<RunRow>("SELECT * FROM runs WHERE id = ?", id)
  }

  runGetByKey(bot: string, key: string): RunRow | null {
    return this.row<RunRow>(
      "SELECT * FROM runs WHERE bot = ? AND idem_key = ?",
      bot,
      key,
    )
  }

  runGetBySession(session_id: string): RunRow | null {
    if (session_id === "") return null
    return this.row<RunRow>(
      "SELECT * FROM runs WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      session_id,
    )
  }

  /** Newest-first runs for one bot. */
  runList(bot: string, limit = 20): RunRow[] {
    const bounded = Math.max(1, Math.min(100, Math.floor(limit)))
    return this.rows<RunRow>(
      "SELECT * FROM runs WHERE bot = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      bot,
      bounded,
    )
  }

  /** Every run a gateway restart must resume, oldest first. */
  runListUnfinished(): RunRow[] {
    return this.rows<RunRow>(
      "SELECT * FROM runs WHERE status IN ('starting','running','delivering') ORDER BY created_at, rowid",
    )
  }

  runMarkRunning(id: string, session_id: string): RunRow | null {
    const ts = now()
    this.stmt(
      `UPDATE runs
          SET session_id = ?, status = 'running',
              started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE id = ?`,
    ).run(session_id, ts, ts, id)
    return this.runGet(id)
  }

  runSetDelivering(id: string, result_text: string, last_error?: string | null): RunRow | null {
    this.stmt(
      `UPDATE runs
          SET status = 'delivering', result_text = ?, last_error = ?, updated_at = ?
        WHERE id = ?`,
    ).run(result_text, last_error ?? null, now(), id)
    return this.runGet(id)
  }

  runRecordAttemptFailure(id: string, error: string): RunRow | null {
    this.stmt(
      `UPDATE runs
          SET attempts = attempts + 1, last_error = ?, updated_at = ?
        WHERE id = ?`,
    ).run(error, now(), id)
    return this.runGet(id)
  }

  runMarkDelivered(id: string): RunRow | null {
    const ts = now()
    this.stmt(
      `UPDATE runs
          SET status = 'delivered', delivered_at = ?, finished_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(ts, ts, ts, id)
    return this.runGet(id)
  }

  runMarkDone(id: string): RunRow | null {
    const ts = now()
    this.stmt(
      `UPDATE runs
          SET status = 'done', finished_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(ts, ts, id)
    return this.runGet(id)
  }

  runMarkFailed(id: string, error: string): RunRow | null {
    const ts = now()
    this.stmt(
      `UPDATE runs
          SET status = 'failed', last_error = ?, finished_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(error, ts, ts, id)
    return this.runGet(id)
  }

  runDelete(id: string): void {
    this.stmt("DELETE FROM runs WHERE id = ?").run(id)
  }

  // -- internals ------------------------------------------------------------

  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (statement === undefined) {
      statement = this.db.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  private row<T>(sql: string, ...params: SqlValue[]): T | null {
    const value = this.stmt(sql).get(...params)
    return value === undefined ? null : (value as unknown as T)
  }

  private rows<T>(sql: string, ...params: SqlValue[]): T[] {
    return this.stmt(sql).all(...params) as unknown as T[]
  }

  private mustRow<T>(sql: string, ...params: SqlValue[]): T {
    const value = this.row<T>(sql, ...params)
    if (value === null) throw new Error(`store: expected a row from ${JSON.stringify(sql)}`)
    return value
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {
        // Rollback can fail only if the transaction is already gone; the
        // original error is the useful one.
      }
      throw error
    }
  }
}
