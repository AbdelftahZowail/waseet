/**
 * Router — inbound traffic in, turns out.
 *
 * Source of truth: `docs/CONTRACTS.md` §3 (rooms, bindings, pairing), §4
 * (dedupe + delivery ledger, crash honesty), §5 (context blocks), §11 (tool
 * surface: MCP bridge + legacy HTTP aliases) and §12 (ops).
 *
 * One `inbound()` call walks a fixed pipeline, in this order:
 *
 *   allowlist → dedupe → room-kind guard → room row → approval buttons →
 *   slash commands → conversation turn
 *
 * The conversation turn is the only place that owes a chat reply, so it is the
 * only place that opens a delivery obligation: enqueue → claim → prompt →
 * render → delivered. Any crash between claim and delivery leaves an
 * `attempting` row, which `reconcile()` turns into one visibly marked
 * `[recovered]` message (or an abandoned row), never a silent resend.
 *
 * Turns steer by default: while one is live for a session, a second inbound is
 * admitted into the *running* turn (`delivery:"steer"`) and settles on the same
 * renderer — one answer covers both obligations. Approval cards deny
 * themselves after `permissions.timeoutMin` (§10); boot recovery re-shows asks
 * and forms a dead gateway left pending, denying only the ones with no
 * reachable lane, so no session can hang on an orphaned card.
 *
 * Everything is injected — engine client, store, config, adapters — so the
 * same class serves the gateway, the smoke tests and (later) the bot bus.
 * Adapters are read lazily through `adapters()`: on `SIGHUP` the registry
 * rebuilds every instance and the router never holds a stale one.
 *
 * The HTTP surface here is the §11 tool RPC: `toolCall` is the one shared
 * implementation behind both the legacy `/tool/*` aliases and the MCP bridge
 * (`mcp.ts`). Every legacy request must carry `x-waseet-token` matching
 * `<dataDir>/plugin-token` (constant-time); anything else is a 401 JSON answer
 * before any work happens.
 */

import { createHash, timingSafeEqual } from "node:crypto"
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path"

import type {
  Adapter,
  CommandEntry,
  FileRef,
  Inbound,
  InboundOutcome,
  MsgRef,
  OutButton,
  OutFile,
  OutMessage,
  RoomRef,
  SendResult,
} from "../adapters/kit.js"
import { planOut, splitForCaps } from "../adapters/kit.js"
import { loadAccountUsage, usageLine, usageLines } from "./account-usage.js"
import { claudeUsageLines, loadClaudeUsage } from "./claude-usage.js"
import { botOfJob, isFileJob, jobDetail, jobLine, splitJobs } from "./jobs.js"
import type { Config } from "./config.js"
import { BotBus } from "./bus.js"
import { readHome, sanitizeName, writeHomeFile } from "./context.js"
import { EngineHttpError, EngineTimeoutError, type EngineClient, type EngineCommandInfo, type EngineMessage, type EngineModel, type ContextUsage } from "./engine.js"
import {
  approveDraft,
  ensureLearnerAgent,
  learningPaths,
  listDrafts,
  listLibrary,
  rejectDraft,
  readDraft,
  reviewSessionPermissions,
  type Draft,
  type DraftAction,
  type LearningPaths,
} from "./learning.js"
import { TELEGRAM_TOOLS, toolsWithSendFile, type ToolDefinition } from "./mcp.js"
import { ensureBotAgent } from "./prompt.js"
import { RunsManager, parseChannelRef } from "./runs.js"
import type TelegramAdapter from "../adapters/telegram/index.js"
import {
  permissionCardMessages,
  StreamRenderer,
  type RenderDeliveryState,
  type RenderHandle,
  type RenderTarget,
  type SavedReplySegment,
} from "./render.js"
import {
  buildReviewPrompt,
  digestForReview,
  type ReviewMessage,
} from "./review-prompt.js"
import { DEFAULT_TYPING_INTERVAL_MS, TypingKeeper } from "./typing.js"
import { MODEL_RECENTS_LIMIT } from "./store.js"
import type { InboundQueueRow, ObligationRow, RoomKind, RoomRow, SessionKind, Store } from "./store.js"
import type {
  AutomationInfo,
  EngineEvent,
  FormCancelledData,
  FormCreatedData,
  FormField,
  FormInfo,
  FormRepliedData,
  ModelRef,
  PermissionAsk,
} from "./types.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RouterLogLevel = "info" | "warn" | "error"

/** JSON-lines logger, same shape as `gateway.ts`'s `Logger`. */
export type RouterLog = (
  level: RouterLogLevel,
  msg: string,
  extra?: Record<string, unknown>,
) => void

export interface RouterDeps {
  engine: EngineClient
  store: Store
  config: Config
  /** Live adapter instances by adapter id (re-read on every use). */
  adapters: () => Map<string, Adapter>
  log: RouterLog
  /** Gateway boot stamp; doubles as the ledger owner stamp (§4). */
  startedAt: string
}

/** One mounted HTTP route (§11). Structurally a `HealthRoute`. */
export interface ToolRoute {
  method: "GET" | "POST"
  path: string
  handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
}

/** Where a legacy HTTP alias takes its arguments from. */
type ToolBodySource = "body" | "query" | "none"

/** A canonical tool result plus the HTTP status its legacy alias should use. */
interface ToolOutcome {
  status: number
  body: { ok: boolean; [key: string]: unknown }
}

/** The message a rejected approval gets. */
type ApprovalDecision = "once" | "reject"

/** One live turn per session: what it still owes and whether it lost frames. */
interface ActiveTurn {
  /** Every obligation id this turn's single answer settles. */
  obligations: Set<string>
  /** Set by the renderer's `onStreamGap`; verified against REST at turn end. */
  gap: boolean
  /** Settles when the turn is over (success or failure). */
  done: Promise<void>
  /** The lane and adapter instance this turn renders into. */
  roomID: string
  adapter: Adapter | undefined
  /** The terminal event has passed: nothing steered now would be rendered. */
  ended: boolean
  /** Live renderer handle while the turn is rendering (shutdown flush). */
  handle?: RenderHandle
  /** Latest persisted reply state for a newly steered obligation. */
  deliveryState?: RenderDeliveryState
  /** True for a turn started outside the gateway and mirrored into a DM lane. */
  mirror?: boolean
  /** True when the lane moved away / mirroring was cancelled. */
  cancelled?: boolean
  /** Lanes this turn already sent into through its own channel_send call. */
  channelSentRooms: Set<string>
  /** Inbox items the engine has already handed to the model. */
  deliveredInbox?: Set<string>
  /** Steered messages still waiting, by inbox id: what to do once they land. */
  waitingSteers?: Map<string, () => void>
}

/** One pending approval card's kill switch. */
interface RecoveryEntry {
  sessionID: string
  rows: ObligationRow[]
  ready: Promise<void>
  resolveReady: () => void
  started?: boolean
}

interface TurnTranscript {
  segments: RenderTarget[]
  finalText: string | null
  finalSegmentIndex: number | null
  ended: boolean
  userText: string | null
  /** True when the current turn's start boundary was located. */
  startFound: boolean
}

interface PendingMirrorAttach {
  sessionID: string
  roomID: string
  cancelled: boolean
}

interface PendingAsk {
  /** `null` when `permissions.timeoutMin` is 0 (timeout disabled). */
  timer: NodeJS.Timeout | null
  sessionID: string
  roomID: string
  at: number
  /** Epoch ms when the enforced timeout fires; null when disabled. */
  deadline?: number | null
  /** Configured timeout budget in minutes (<= 0 disables). */
  timeoutMin?: number
  /** True while an engine decision is in flight (blocks double replies). */
  answering?: boolean
  /** Room snapshot used to re-arm and announce the timeout. */
  room?: RoomRow
  /** The original card, kept so a failed answer can re-arm its timer. */
  ask?: PermissionAsk
  /** False until every chunk of the card has been delivered. */
  delivered?: boolean
  /** True while a card re-send attempt is in flight. */
  retrying?: boolean
  /** Next index into the card re-send delay schedule. */
  retryStep?: number
  /** Unref'd timer that re-sends an undelivered card. */
  retryTimer?: NodeJS.Timeout | null
  /** Set after the failed-timeout notice has been sent once. */
  timeoutWarned?: boolean
  /** True only while expireAsk's engine call or probe is in flight. */
  expiring?: boolean
  /** Latest person's answer received while expiry's engine call is in flight. */
  queuedAnswer?: {
    adapter: Adapter
    room: RoomRow
    decision: ApprovalDecision
    confirmation: string
    reason: string | null
  } | null
}

/**
 * One pending form answer (engine v2 `form.created`). A lane owns at most one
 * card; the answer object is built up field by field until it can be sent
 * through `POST /api/session/{id}/form/{id}/reply`.
 */
interface PendingForm {
  form: FormInfo
  sessionID: string
  bot: string
  roomID: string
  /** Field key → chosen value. */
  answer: Record<string, unknown>
  /** Short callback token → one selectable option. */
  tokens: Map<string, { field: FormField; value: unknown }>
  /** Named selections in the order they are numbered for text replies. */
  options: Array<{ field: FormField; value: unknown; label: string }>
  ref: MsgRef | undefined
  timer: NodeJS.Timeout | null
  submitted: boolean
  /** False until the card has been delivered. */
  delivered?: boolean
  /** True while a card re-send attempt is in flight. */
  retrying?: boolean
  /** Next index into the card re-send delay schedule. */
  retryStep?: number
  /** Unref'd timer that re-sends an undelivered card. */
  retryTimer?: NodeJS.Timeout | null
}

/** Resolved learning-loop settings for one bot (global defaults + bot.json). */
interface LearningSettings {
  enabled: boolean
  reviewEvery: number
  transcriptChars: number
  timeoutSec: number
  autoApply: boolean
  curatorEnabled: boolean
  curatorHour: number
  /**
   * `fork` reviews the session itself: the live conversation is forked and the
   * rules are appended, so the reviewer reads the real context and the prompt
   * cache survives. `digest` is the old flattened transcript.
   */
  mode: "fork" | "digest"
  /** Above this context size a fork is skipped and the digest is used. */
  forkMaxTokens: number
}

/** What one review produced: the drafts it wrote, what auto-apply installed, or why it failed. */
interface AppliedDraft {
  name: string
  action: DraftAction
  tier: string
  reason: string
  files: string[]
  target: string
  archived?: string
}

interface ReviewOutcome {
  drafts: Draft[]
  applied: AppliedDraft[]
  error: string | null
}

/** A file extension → MIME table for `send_file`; anything else is a blob. */
const FILE_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  pdf: "application/pdf",
  json: "application/json",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  html: "text/html",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
}

/** Telegram Bot API caps one bot upload at 50 MB; this is the platform limit. */
const MAX_FILE_BYTES = 50 * 1024 * 1024

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * The SSE filter for one turn. §1: filters are repeated `types=` params, no
 * wildcards — "*" is expanded here, once, so the wire stays exact.
 */
const TURN_EVENTS: readonly string[] = [
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.tool.progress",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "form.created",
  "form.replied",
  "form.cancelled",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.inbox.delivered",
]

type TelegramBotSurface = Pick<TelegramAdapter, "botCall" | "observationReport">

/**
 * The gateway's own commands. They are handled in-process (they must work
 * mid-turn, before any engine round trip), and they always take precedence
 * over an engine command of the same name.
 */
const OUR_COMMANDS: ReadonlyArray<{ name: string; description: string }> = [
  { name: "help", description: "this list, ours and the engine's" },
  { name: "new", description: "start a clean task session in this lane" },
  { name: "anchor", description: "open the bot's anchor session" },
  { name: "resume", description: "switch this lane to another session [n|id|title]" },
  { name: "sessions", description: "list sessions this lane can switch to [page | all]" },
  { name: "disconnect", description: "unbind this lane's session; it keeps running" },
  { name: "bot", description: "switch this DM to another bot home [name] (alias /use)" },
  { name: "models", description: "switch this session's model" },
  { name: "verbose", description: "progress display: off | tools | thoughts" },
  { name: "compact", description: "compact this session now" },
  { name: "btw", description: "ask a side question without interrupting [question]" },
  { name: "jobs", description: "reminders and scheduled jobs: see, pause, run, delete" },
  { name: "undo", description: "delete the last exchange from the chat" },
  { name: "approve", description: "approve the pending card in this lane" },
  { name: "deny", description: "deny the pending card; the reason is passed back" },
  { name: "stop", description: "stop the turn that is running" },
  { name: "status", description: "bot, lane, session, room and engine facts" },
  { name: "usage", description: "Claude and OpenCode limits, plus this session's tokens" },
  { name: "reflect", description: "review this conversation and draft skills" },
  { name: "review", description: "skill drafts: inspect, approve, reject" },
  { name: "curate", description: "maintenance pass over the skill library" },
  { name: "learning", description: "automatic reviews: on | off | auto | every | mode | curator | stop | status" },
  { name: "policy", description: "room etiquette + mention gate (groups)" },
  { name: "proactive", description: "may this bot speak unprompted: on | off" },
  { name: "fork", description: "fork this session and continue on the copy" },
  { name: "export", description: "send this session's transcript as a JSON file" },
]

/** Telegram's shortened command list: one sessions entry, plus `/more`. */
const TELEGRAM_SESSIONS_COMMAND = {
  name: "sessions",
  description: "your sessions: pick one, or [n | title | all] (alias /resume)",
}
const TELEGRAM_MORE_COMMAND = {
  name: "more",
  description: "less common actions, and all commands",
}

/** The gateway commands a channel advertises: byte-identical off Telegram. */
function ourCommandsFor(adapter?: Adapter): ReadonlyArray<{ name: string; description: string }> {
  if (adapter?.caps.keyboards !== true) return OUR_COMMANDS
  const list: Array<{ name: string; description: string }> = []
  for (const entry of OUR_COMMANDS) {
    if (entry.name === "resume") continue
    if (entry.name === "sessions") {
      list.push(TELEGRAM_SESSIONS_COMMAND)
      continue
    }
    list.push(entry)
  }
  list.push(TELEGRAM_MORE_COMMAND)
  return list
}

/** Actions on the Telegram `/more` menu; anything else is ignored. */
const MORE_ACTIONS: ReadonlyArray<string> = [
  "status",
  "models",
  "verbose",
  "usage",
  "compact",
  "undo",
  "review",
  "export",
  "bot",
]

/** `GET /api/command` is cached per bot home for this long (§3 chat commands). */
const COMMANDS_TTL_MS = 60_000

/**
 * A location the engine has not loaded yet answers `[]` and fills in a moment
 * later (measured: 150 ms – 6 s on a cold home), so an empty list is retried
 * briefly and then trusted for only a second.
 */
const COMMANDS_EMPTY_RETRY_MS: readonly number[] = [250, 750]
const COMMANDS_EMPTY_TTL_MS = 1_000

/** A failed list fetch is retried sooner than a successful one is refreshed. */
const COMMANDS_FAILURE_TTL_MS = 5_000

/** `/help` shows at most this many engine commands. */
const HELP_NATIVE_LIMIT = 40

/** `/help` stays under this many characters (some channels truncate hard). */
const HELP_MAX_CHARS = 3_000

/** Descriptions longer than this are clipped in `/help` so entries fit. */
const HELP_DESCRIPTION_LIMIT = 90

/** A command turn that never emits a terminal event is released after this. */
const COMMAND_TURN_TIMEOUT_MS = 10 * 60_000
/** Title generation lags the turn a little; a few spaced retries catch it. */
const SESSIONS_PAGE_SIZE = 8
/** Telegram keyboards fit 3×3 buttons comfortably; other channels keep 8/row. */
const SESSIONS_KEYBOARD_PAGE_SIZE = 9
const SESSIONS_KEYBOARD_COLUMNS = 3
const SESSION_BUTTON_TITLE_LIMIT = 14
const SESSION_TEXT_TITLE_LIMIT = 200
const MODELS_PAGE_SIZE = 8
/** Keyboards fit more: 5 rows of 3. */
const MODELS_KEYBOARD_PAGE_SIZE = 15
const SESSION_LINEAGE_LIMIT = 16
/** A slow quota upstream must not hold the `/usage` reply. */
const USAGE_TIMEOUT_MS = 16_000

/** A chat model row plus whether it belongs to the picker's Recent section. */
export interface OrderedModel extends EngineModel {
  recent: boolean
}

const modelRefKey = (model: { id: string; providerID: string }): string =>
  `${model.providerID}/${model.id}`

function isChatModel(model: EngineModel): boolean {
  if (model.enabled === false) return false
  if (model.type !== undefined && model.type !== null && model.type !== "chat") return false
  return true
}

/**
 * Picker order: Recents first (current session model leading, newest picks
 * after it, max five, unavailable skipped), then every other chat model by
 * release date newest first. Missing dates sort last; ties keep engine order.
 */
export function orderModels(
  models: readonly EngineModel[],
  recents: ReadonlyArray<{ id: string; providerID: string }>,
  current: { id: string; providerID: string } | null = null,
): OrderedModel[] {
  const available: EngineModel[] = []
  const byKey = new Map<string, EngineModel>()
  for (const model of models) {
    if (!isChatModel(model)) continue
    const key = modelRefKey(model)
    if (byKey.has(key)) continue
    byKey.set(key, model)
    available.push(model)
  }
  const recentKeys: string[] = []
  const seen = new Set<string>()
  const consider = (ref: { id: string; providerID: string } | null): void => {
    if (ref === null || recentKeys.length >= MODEL_RECENTS_LIMIT) return
    const key = modelRefKey(ref)
    if (seen.has(key) || !byKey.has(key)) return
    seen.add(key)
    recentKeys.push(key)
  }
  consider(current)
  for (const ref of recents) consider(ref)
  const out: OrderedModel[] = recentKeys.map((key) => ({ ...byKey.get(key)!, recent: true }))
  const rest = available
    .filter((model) => !seen.has(modelRefKey(model)))
    .map((model, index) => ({ model, index }))
  rest.sort((a, b) => {
    const released = (model: EngineModel): number | null =>
      typeof model.released === "number" && Number.isFinite(model.released) ? model.released : null
    const ra = released(a.model)
    const rb = released(b.model)
    if (ra === null && rb === null) return a.index - b.index
    if (ra === null) return 1
    if (rb === null) return -1
    if (rb !== ra) return rb - ra
    return a.index - b.index
  })
  for (const item of rest) out.push({ ...item.model, recent: false })
  return out
}
const TOPIC_TITLE_RETRY_MS = 3_000
const TOPIC_TITLE_ATTEMPTS = 4
/** From the start of a turn: long enough for a slow title model. */
const TOPIC_TITLE_TURN_ATTEMPTS = 20

/** Short probe used to tell a running session from an idle one at boot. */
const RECOVERY_PROBE_MS = 150

/** One plain sentence when an interrupted turn has no determinable answer. */
const INCOMPLETE_REPLY =
  "Your reply may be incomplete — the turn ended without a final answer."

/** Approval cards deny themselves after this many minutes (§10). */
const DEFAULT_PERMISSION_TIMEOUT_MIN = 10

/** A form card is withdrawn after this many minutes (0 disables). */
const DEFAULT_FORM_TIMEOUT_MIN = 10

/** Numbered-form selections live at most this long; the form timer wins. */
const FORM_TOKEN_TTL_MS = 30 * 60_000

/** Why a boot reconcile denied an ask the previous gateway left pending. */
const STALE_ASK_REASON = "stale after gateway restart"
const MAX_INBOUND_ATTEMPTS = 3

/** `/health`'s own engine probe budget is 1 s; `/status` mirrors it. */
const STATUS_TIMEOUT_MS = 1_000
const JOBS_PAGE_SIZE = 9
const JOB_WATCH_MS = 5 * 60_000
/** Usage is read at most this often, and only while sessions work. */
const USAGE_SAMPLE_MS = 20 * 60_000
/** A `prompt` job's turn starts within this long of the job firing. */
const JOB_START_WINDOW_MS = 10 * 60_000
/** MEMORY.md loads into every session, so it stays small. */
const MEMORY_MAX_CHARS = 6_000
/** Telegram allows only a fixed set of reactions; it has no hourglass. */
const WAITING_REACTION = "👀"
const COMPACT_WAIT_MS = 15 * 60_000
const SIDE_QUESTION_TIMEOUT_MS = 3 * 60_000
const SIDE_QUESTION_RULES =
  "The user asked a quick side question while the main work continues separately. " +
  "Answer only that question from the conversation above, briefly and directly. " +
  "Don't continue the main work and don't call tools. If the answer isn't in the conversation, say so."

const MAX_BODY_BYTES = 1_024 * 1_024

const APPROVE = /^approve:(\S+)$/
const DENY = /^deny:(\S+)$/

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function askIsAnswering(pending: PendingAsk): boolean {
  return pending.answering === true
}

function formIsSubmitted(pending: PendingForm): boolean {
  return pending.submitted === true
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** Constant-time token compare; hashing first equalises lengths. */
function safeEqual(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given, "utf8").digest()
  const b = createHash("sha256").update(expected, "utf8").digest()
  return timingSafeEqual(a, b)
}

/** Short, unambiguous session reference for chat replies. */
function shortID(sessionID: string): string {
  return sessionID.length <= 6 ? sessionID : sessionID.slice(-6)
}

/** `124782` → `124,782`; non-finite and negatives read as 0. */
function count(value: number | undefined): string {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
  return number.toLocaleString("en-US")
}

/** `2026-12-12 02:20` in local time, or `—` when the stamp is unusable. */
function stamp(at: number | undefined): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return "—"
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, "0")
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  )
}

/** Filesystem path with the home directory abbreviated for chat. */
function shortPath(path: string): string {
  const home = homedir()
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** One-line, length-bounded command description for `/help`. */
function clipDescription(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim()
  return collapsed.length > limit ? `${collapsed.slice(0, Math.max(1, limit - 1))}…` : collapsed
}

/** One-line, length-bounded button label. */
function clipLabel(text: string, limit = 34): string {
  return clipDescription(text, limit)
}

/** The first sentence of a draft reason, flattened and capped for one line. */
function firstSentence(text: string, limit = 160): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat === "") return "(no reason given)"
  const stop = /[.!?](?:\s|$)/.exec(flat)
  const sentence = stop === null ? flat : flat.slice(0, stop.index + 1)
  return sentence.length > limit ? `${sentence.slice(0, Math.max(1, limit - 1))}…` : sentence
}

/** One announced draft: name — action — first reason sentence (files) — tier. */
function draftAnnouncementLine(meta: {
  name: string
  action: string
  reason: string
  files: string[]
  tier: string
}): string {
  const files = meta.files.length > 1 ? ` (${meta.files.length} files)` : ""
  return `• ${meta.name} — ${meta.action} — ${firstSentence(meta.reason)}${files} — ${meta.tier}`
}

/**
 * The chat announcement for one review: auto-applied drafts first, then the
 * ones still waiting. Empty when the review produced no drafts at all.
 */
function reviewAnnouncement(outcome: ReviewOutcome): string {
  const lines: string[] = []
  if (outcome.applied.length > 0) {
    lines.push("✅ auto-applied")
    for (const draft of outcome.applied) lines.push(draftAnnouncementLine(draft))
  }
  if (outcome.drafts.length > 0) {
    lines.push("🆕 pending — /review")
    for (const draft of outcome.drafts) lines.push(draftAnnouncementLine(draft.meta))
  }
  return lines.join("\n")
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

function roomRefOf(room: RoomRow): RoomRef {
  const ref: RoomRef = {
    adapter: room.adapter,
    channelRef: room.channel_ref,
    kind: room.kind as RoomKind,
  }
  if (room.thread_id !== null && room.thread_id !== undefined && room.thread_id !== "") {
    ref.threadId = room.thread_id
    ref.threadKind = room.thread_kind === "dm" ? "dm" : "forum"
  }
  return ref
}

/** MIME type by file extension (exact table); unknown extensions are blobs. */
function mimeForFile(path: string): string {
  const ext = extname(path).replace(/^\./, "").toLowerCase()
  return FILE_MIME[ext] ?? "application/octet-stream"
}

/** Inbound attachment ceilings (§3 media): photos are small, documents larger. */
const PHOTO_MAX_BYTES = 10 * 1024 * 1024
const DOCUMENT_MAX_BYTES = 20 * 1024 * 1024
/** Image MIME types passed through untouched; a HEIC is the provider's call. */
const IMAGE_PASS_THROUGH: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
])

/**
 * A Telegram photo ref has no file name (only a file id and size); documents
 * always carry a name when the client has one. The size policy needs the
 * distinction: 10 MB for photos, 20 MB for documents.
 */
function isPhotoRef(ref: FileRef): boolean {
  const noName = ref.name === undefined || ref.name === ""
  const mime = (ref.mime ?? "").toLowerCase()
  return noName && (mime === "" || mime === "image/jpeg")
}

/** Human megabytes for a refusal line (`12.3 MB`). */
function formatBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`
}

/**
 * The MIME + filename an inbound attachment is admitted as. Telegram photo
 * refs carry no name, so those become `photo.<ext>`; a document keeps its own
 * MIME and (when it has one) its own name.
 */
function attachmentMeta(ref: FileRef): { mime: string; name: string } {
  const mime = ref.mime === undefined || ref.mime === "" ? "" : ref.mime
  const name = ref.name === undefined || ref.name === "" ? "" : ref.name
  if (mime === "" && name === "") return { mime: "image/jpeg", name: "photo.jpg" }
  if (name !== "") {
    return { mime: mime === "" ? "application/octet-stream" : mime, name }
  }
  const lower = mime.toLowerCase()
  const ext =
    lower === "image/png"
      ? "png"
      : lower === "image/webp"
        ? "webp"
        : lower === "image/gif"
          ? "gif"
          : lower === "image/heic"
            ? "heic"
            : "jpg"
  return {
    mime: mime === "" ? "application/octet-stream" : mime,
    name: lower.startsWith("image/") ? `photo.${ext}` : "file.bin",
  }
}

function userMessageText(message: EngineMessage): string | null {
  const top = (message as { text?: unknown }).text
  if (typeof top === "string" && top.trim() !== "") return top
  const content = messageText(message)
  return content === "" ? null : content
}

function messageText(message: EngineMessage): string {
  if (!Array.isArray(message.content)) return ""
  const parts: string[] = []
  for (const part of message.content) {
    if (part.type === "text" && typeof part.text === "string" && part.text !== "") {
      parts.push(part.text)
    }
  }
  return parts.join("\n").trim()
}

function parsePayload(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json)
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** `fetch`-free timeout wrapper for the `/status` engine probe. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms)
    timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export class Router {
  private readonly engine: EngineClient
  private readonly store: Store
  private readonly config: Config
  private readonly adapterSource: () => Map<string, Adapter>
  private readonly log: RouterLog
  private readonly startedAt: string
  /** `<repo>` — `config/waseet.json` lives one level down; homes are `bots/<name>`. */
  private readonly repoRoot: string
  /** Per-adapter stable proxy that delegates to the current adapter instance. */
  private readonly adapterProxies = new Map<string, { proxy: Adapter; last: Adapter }>()
  /** Sessions whose dead-owner obligations are being recovered in background. */
  private readonly recovering = new Map<string, RecoveryEntry>()
  private recoveryPrepared = false
  private recoveryStarted = false
  private formsRestored = false
  private recoveryGroups: Array<{ sessionID: string; rows: ObligationRow[] }> = []
  private recoveryTask: Promise<void> | null = null
  private recoveryControllers = new Set<AbortController>()
  private shuttingDown = false
  private mirrorStarted = false
  private readonly mirrorControllers = new Set<AbortController>()
  private readonly mirroring = new Set<string>()
  /** Per-lane inbound processing chains (ordered admission, not full turns). */
  private readonly laneChains = new Map<string, Promise<void>>()
  /** Resolves to let the next inbound in a lane proceed past this one. */
  private readonly laneHandoffs = new Map<string, () => void>()
  /** Durable queue row for the in-flight inbound (prompt-admission marker). */
  private readonly inboundRows = new Map<string, InboundQueueRow>()
  /** Inbounds that already reached prompt admission in this process. */
  private readonly promptedInbounds = new Set<string>()
  /** Boot queue replay runs once. */
  private readonly watchTimers: Array<ReturnType<typeof setInterval>> = []
  /** Something ran since the last usage sample. */
  private sessionsWorked = false
  /** Sessions with a `/compact` in progress. */
  private readonly compacting = new Set<string>()
  private inboundReplayStarted = false
  /** Mirror attaches that are reading the transcript, not yet rendering. */
  private readonly pendingMirrors = new Map<number, PendingMirrorAttach>()
  private pendingMirrorSeq = 0
  /** One-time boot scan for pending approvals in DM-bound sessions (#19). */
  private approvalsBootScanned = false
  /** Per-session turn chain: a second DM waits for the first turn to close. */
  private readonly turns = new Map<string, Promise<void>>()
  /** The turn currently running per session; a second inbound steers into it. */
  private readonly active = new Map<string, ActiveTurn>()
  /** Live approval cards → their timeout. Cleared by a button or by firing. */
  private readonly asks = new Map<string, PendingAsk>()
  /** Ask ids already answered (bounded), so a duplicate tap cannot answer again. */
  private readonly answeredAsks = new Map<string, number>()
  /** Latest approval card per lane, for numbered text replies (1 yes / 2 no). */
  private readonly numberedAsks = new Map<string, string>()
  /** Card re-send backoff for undelivered approvals (tests shorten it). */
  private askRedeliverDelaysMs: number[] = [5_000, 15_000, 30_000, 60_000]
  /** Card re-send backoff for undelivered forms (tests shorten it). */
  private formRedeliverDelaysMs: number[] = [5_000, 15_000, 30_000, 60_000]
  /** Retry gap after a failed timeout denial (tests shorten it). */
  private timeoutRetryDelayMs = 60_000
  /** Pending form cards, one per lane. */
  private readonly forms = new Map<string, PendingForm>()
  private formTokenSeq = 0
  /** Name each topic currently shows, by room id, so an unchanged one is not renamed again. */
  private readonly topicNames = new Map<string, string>()
  /** Location directory per session (immutable), so foreign-session gating is cheap. */
  private readonly sessionDirs = new Map<string, string>()
  /** Last room card PUT per session — move-frequency only, never per turn. */
  private readonly roomCards = new Map<string, string>()
  /** Topic lanes Telegram said are gone (deleted topic); never picked again this process. */
  private readonly deadLanes = new Set<string>()
  /** Last `compliance` instruction entry state per session (`on` | `off`); one change, one PUT. */
  private readonly complianceEntries = new Map<string, string>()
  /** One log line when the entries route is unavailable; room_info still answers. */
  private roomCardDegraded = false
  /** In-flight lane birth per room, so concurrent inbounds share one session. */
  private readonly laneBirths = new Map<string, Promise<string>>()
  /** One review per bot at a time; `/reflect` reports instead of stacking. */
  private readonly reviews = new Map<string, Promise<ReviewOutcome>>()
  /** Bot homes whose reviewer agent has been written this process. */
  private readonly learnerReady = new Set<string>()
  /** Running review: its abort switch and its engine session. */
  private readonly reviewAborts = new Map<string, AbortController>()
  private readonly reviewSessions = new Map<string, string>()
  /** Daily library-maintenance pass (decay/merge proposals). */
  private curatorTimer: NodeJS.Timeout | undefined
  /** Bot-to-bot bus: behaviour lives in the module, wiring lives here. */
  private readonly bus: BotBus
  /** Background runs: persistence, watching and delivery live in runs.ts. */
  private readonly runs: RunsManager
  /** Gap-repair send failures already logged (once per session). */
  private readonly gapSendWarned = new Set<string>()
  /** Bus note-entry delivery failures already logged (once per bot). */
  private readonly busNoteWarned = new Set<string>()
  /**
   * Engine command lists per bot home (absolute path), 60 s TTL. `ok:false`
   * marks a failed fetch: it retries after 5 s rather than serving "no
   * commands" for a full minute, and it never throws to the caller.
   */
  private readonly commandCache = new Map<
    string,
    { at: number; ok: boolean; list: EngineCommandInfo[] }
  >()

  constructor(deps: RouterDeps) {
    this.engine = deps.engine
    this.store = deps.store
    this.config = deps.config
    this.adapterSource = deps.adapters
    this.log = deps.log
    this.startedAt = deps.startedAt
    this.repoRoot = resolve(dirname(deps.config.path), "..")
    this.bus = new BotBus({
      getBot: (name) => this.store.botGet(name),
      getCurrentBinding: (name) =>
        this.store.currentBindingGet(name) ?? this.store.anchorGet(name),
      prompt: (sessionID, text, delivery) => this.engine.prompt(sessionID, text, delivery),
      noteAdd: (toBot, from, text) => this.store.noteAdd(toBot, from, text),
      noteFlush: (toBot, sessionID) => this.flushBusNotes(toBot, sessionID),
    })
    this.runs = new RunsManager({
      engine: this.engine,
      store: this.store,
      config: this.config,
      log: this.log,
      botHome: (bot) => this.botHome(bot),
      defaultModelFor: (bot) => this.creationModelFor(bot),
      deliver: async (sessionID, bot, text, channel) => {
        const sent = await this.runReactiveSend(
          sessionID,
          (adapter, room) => this.sendSplit(adapter, room, text),
          bot,
          channel,
        )
        if (!sent.ok) {
          const error = sent.outcome.body.error
          return { ok: false, error: typeof error === "string" ? error : "send failed" }
        }
        this.syncTopicTitle(sent.room, sessionID, 1)
        this.log("info", "run result delivered", {
          bot,
          room: sent.room.id,
          session: sessionID,
        })
        return { ok: true }
      },
    })
  }

  /** Gateway start/stop wiring for background-run recovery. */
  startRuns(): void {
    this.runs.start()
  }

  async stopRuns(): Promise<void> {
    await this.runs.stop()
  }

  // -------------------------------------------------------------------------
  // Inbound pipeline
  // -------------------------------------------------------------------------

  /** One inbound message, all the way through. Never throws to the caller. */
  async inbound(msg: Inbound): Promise<void> {
    await this.inboundResult(msg)
  }

  private inboundKey(msg: Inbound): string {
    return `${msg.room.adapter}:${msg.msgRef.id}`
  }

  private laneOfRoomRef(room: Inbound["room"]): string {
    return room.threadId === undefined
      ? `${room.adapter}:${room.channelRef}`
      : `${room.adapter}:${room.channelRef}:t${room.threadId}`
  }

  /** Store only JSON-safe routing fields (attachment refs + target lane). */
  private inboundPayload(msg: Inbound): string {
    const stored = {
      room: msg.room,
      sender: msg.sender,
      msgRef: msg.msgRef,
      text: msg.text,
      ...(msg.file === undefined ? {} : { file: msg.file }),
      ...(msg.mentionsBot === undefined ? {} : { mentionsBot: msg.mentionsBot }),
      ...(msg.botAuthored === undefined ? {} : { botAuthored: msg.botAuthored }),
      ...(msg.targetSession === undefined ? {} : { targetSession: msg.targetSession }),
      ...(msg.callbackRef === undefined ? {} : { callbackRef: msg.callbackRef }),
    }
    return JSON.stringify(stored)
  }

  private inboundFromPayload(row: InboundQueueRow): Inbound {
    const parsed = JSON.parse(row.payload_json) as Partial<Inbound>
    const adapter = typeof parsed.room?.adapter === "string" ? parsed.room.adapter : row.adapter
    const channelRef =
      typeof parsed.room?.channelRef === "string" ? parsed.room.channelRef : row.lane_id
    const room = {
      adapter,
      channelRef,
      kind:
        parsed.room?.kind === "group" || parsed.room?.kind === "botroom"
          ? parsed.room.kind
          : ("dm" as const),
      ...(parsed.room?.threadId === undefined ? {} : { threadId: parsed.room.threadId }),
      ...(parsed.room?.threadKind === undefined ? {} : { threadKind: parsed.room.threadKind }),
    }
    return {
      room,
      sender: parsed.sender ?? { externalId: "", name: "" },
      msgRef: parsed.msgRef ?? { id: row.msg_id },
      text: typeof parsed.text === "string" ? parsed.text : "",
      ...(parsed.file === undefined ? {} : { file: parsed.file }),
      ...(parsed.mentionsBot === undefined ? {} : { mentionsBot: parsed.mentionsBot }),
      ...(parsed.botAuthored === undefined ? {} : { botAuthored: parsed.botAuthored }),
      ...(parsed.targetSession === undefined ? {} : { targetSession: parsed.targetSession }),
      ...(parsed.callbackRef === undefined ? {} : { callbackRef: parsed.callbackRef }),
      raw: {},
    }
  }

  /**
   * Same pipeline as `inbound`, resolving with whether the inbound completed or
   * failed. Acceptance is signalled synchronously after the durable queue write
   * (attachments refs + target lane), so the Telegram poll loop never waits on
   * an engine call; processing is ordered per lane outside that loop.
   */
  async inboundResult(msg: Inbound, onAccepted?: () => void): Promise<InboundOutcome> {
    let stored: { row: InboundQueueRow | null; duplicate: boolean }
    try {
      stored = this.store.inboundEnqueue(
        msg.room.adapter,
        msg.msgRef.id,
        this.laneOfRoomRef(msg.room),
        this.inboundPayload(msg),
      )
    } catch (error) {
      const message = messageOf(error)
      this.log("error", "inbound could not be stored", {
        adapter: msg.room.adapter,
        msgId: msg.msgRef.id,
        error: message,
      })
      // While stopping, leave it unconfirmed: the platform redelivers it.
      if (!this.shuttingDown) onAccepted?.()
      return { ok: false, error: message }
    }
    onAccepted?.()
    if (stored.duplicate || stored.row === null) return { ok: true }
    // Stored: the next process replays it.
    if (this.shuttingDown) return { ok: false, error: "gateway is shutting down" }
    // These answer or stop the very turn the lane may be waiting on.
    if (this.isControlInbound(msg, stored.row.lane_id)) {
      return await this.driveQueuedInbound(stored.row, msg, false)
    }
    return await this.submitQueuedInbound(stored.row, msg, false)
  }

  /** Stop, side questions, approval and form answers never wait behind other lane messages. */
  private isControlInbound(msg: Inbound, lane: string): boolean {
    if (msg.botAuthored === true) return false
    const text = msg.text.trim()
    const id = msg.msgRef.id
    if (id.startsWith("stop:") || /^\/(?:stop|approve|deny|btw)(?:@\S+)?(?:\s|$)/i.test(text)) return true
    if (id.startsWith("cbq:") && /^cmd:(?:stop|form):|^cmd:run:stop$/.test(text)) return true
    if (APPROVE.test(text) || DENY.test(text)) return true
    if (/^form(?:\s|$)/i.test(text)) return this.forms.has(lane)
    return /^\d{1,2}$/.test(text) && (this.forms.has(lane) || this.numberedAsks.has(lane))
  }

  /** Queue one stored row behind the lane's previous admission gate. */
  private submitQueuedInbound(
    row: InboundQueueRow,
    msg: Inbound,
    replay: boolean,
  ): Promise<InboundOutcome> {
    const lane = row.lane_id
    const key = this.inboundKey(msg)
    let releaseHandoff: () => void = () => {}
    const handoff = new Promise<void>((resolve) => {
      releaseHandoff = resolve
    })
    this.laneHandoffs.set(key, releaseHandoff)
    let resolveOutcome: (outcome: InboundOutcome) => void = () => {}
    const outcome = new Promise<InboundOutcome>((resolve) => {
      resolveOutcome = resolve
    })
    const previous = this.laneChains.get(lane) ?? Promise.resolve()
    const step = previous.then(
      async () => {
        if (this.shuttingDown) {
          resolveOutcome({ ok: false, error: "gateway is shutting down" })
          return
        }
        const drive = this.driveQueuedInbound(row, msg, replay)
        void drive.then(
          (result) => resolveOutcome(result),
          (error) => resolveOutcome({ ok: false, error: messageOf(error) }),
        )
        await Promise.race([handoff, drive.then(() => undefined, () => undefined)])
      },
      async () => {
        if (this.shuttingDown) {
          resolveOutcome({ ok: false, error: "gateway is shutting down" })
          return
        }
        const drive = this.driveQueuedInbound(row, msg, replay)
        void drive.then(
          (result) => resolveOutcome(result),
          (error) => resolveOutcome({ ok: false, error: messageOf(error) }),
        )
        await Promise.race([handoff, drive.then(() => undefined, () => undefined)])
      },
    )
    const settled = step.then(
      () => undefined,
      () => undefined,
    )
    this.laneChains.set(lane, settled)
    void settled.finally(() => {
      if (this.laneChains.get(lane) === settled) this.laneChains.delete(lane)
      if (this.laneHandoffs.get(key) === releaseHandoff) this.laneHandoffs.delete(key)
    })
    return outcome
  }

  /**
   * A message sent mid-turn waits for the running step. It carries a reaction
   * until the engine hands it over; then progress continues below it.
   */
  private trackWaitingSteer(state: ActiveTurn, msg: Inbound, roomID: string, adapter: Adapter, inboxID: string): void {
    if (typeof inboxID !== "string" || inboxID === "") return
    const landed = (): void => {
      if (state.roomID === roomID) state.handle?.restartActivity()
    }
    if (state.deliveredInbox?.has(inboxID) === true) {
      landed()
      return
    }
    const react = (emoji: string): Promise<void> =>
      Promise.resolve(adapter.react?.(msg.room, msg.msgRef, emoji)).catch((error) =>
        this.log("warn", "waiting reaction failed", { error: messageOf(error) }),
      )
    const shown = react(WAITING_REACTION)
    ;(state.waitingSteers ??= new Map()).set(inboxID, () => {
      void shown.then(() => react(""))
      landed()
    })
  }

  /** Let the next inbound in this lane proceed (called at prompt admission). */
  private markLaneHandoff(msg: Inbound): void {
    const key = this.inboundKey(msg)
    const release = this.laneHandoffs.get(key)
    if (release === undefined) return
    this.laneHandoffs.delete(key)
    release()
  }

  /** Persist that this inbound's prompt is about to be admitted (crash dedupe). */
  private recordInboundPrompt(msg: Inbound, sessionID: string, prompt: string): void {
    const key = this.inboundKey(msg)
    const row = this.inboundRows.get(key)
    if (row === undefined) return
    try {
      this.store.inboundQueueSetPrompted(row.seq, sessionID, prompt)
    } catch (error) {
      this.log("warn", "inbound prompt marker persist failed", {
        msgId: msg.msgRef.id,
        error: messageOf(error),
      })
    }
  }

  /** The engine accepted this inbound's prompt in this process. */
  private markPromptAdmitted(msg: Inbound): void {
    this.promptedInbounds.add(this.inboundKey(msg))
  }

  private isPromptLikeInbound(msg: Inbound): boolean {
    const text = msg.text.trim()
    if (msg.botAuthored === true) return text !== ""
    if (text === "" || text.startsWith("/")) return false
    if (msg.msgRef.id.startsWith("cbq:") || msg.msgRef.id.startsWith("stop:") || msg.msgRef.id.startsWith("press:")) {
      return false
    }
    if (/^(approve|deny):/.test(text) || /^form(?:\s|$)/i.test(text)) return false
    if (/^\d{1,2}$/.test(text)) return false
    if (msg.targetSession !== undefined) return false
    return true
  }

  /** True when the engine already has this inbound's text (inbox or transcript). */
  private async promptAlreadyAdmitted(sessionID: string, promptText: string): Promise<boolean> {
    const wanted = promptText.trim()
    if (wanted === "") return false
    const digest = (text: string): string => text.trim()
    try {
      const inboxApi = this.engine as unknown as {
        inboxList?: (id: string) => Promise<Array<{ type?: string; payload?: { text?: unknown } }>>
      }
      if (typeof inboxApi.inboxList === "function") {
        const items = await inboxApi.inboxList(sessionID)
        for (const item of items) {
          if (item?.type !== "user") continue
          const text = item.payload?.text
          if (typeof text === "string" && digest(text) === wanted) return true
        }
      }
    } catch {
      // Undetectable via inbox; still try the transcript, then prefer replay.
    }
    try {
      const messages = await this.engine.messages(sessionID, {
        type: "user",
        order: "desc",
        limit: 50,
      })
      for (const message of Array.isArray(messages) ? messages : []) {
        const text = userMessageText(message)
        if (text !== null && digest(text) === wanted) return true
      }
    } catch {
      return false
    }
    return false
  }

  private async driveQueuedInbound(
    initial: InboundQueueRow,
    msg: Inbound,
    replay: boolean,
  ): Promise<InboundOutcome> {
    const key = this.inboundKey(msg)
    let row = initial
    if (replay && row.session_id !== null && row.prompt_text !== null) {
      if (await this.promptAlreadyAdmitted(row.session_id, row.prompt_text)) {
        this.store.inboundQueueDelete(row.seq)
        this.log("info", "queued inbound already admitted; replay skipped", {
          adapter: msg.room.adapter,
          msgId: msg.msgRef.id,
          session: row.session_id,
        })
        return { ok: true }
      }
    }
    let attempts = 0
    for (;;) {
      if (this.shuttingDown) return { ok: false, error: "gateway is shutting down" }
      const started = this.store.inboundQueueStart(initial.seq)
      row = started ?? row
      attempts = Math.max(attempts + 1, row.attempts)
      this.inboundRows.set(key, row)
      this.promptedInbounds.delete(key)
      try {
        const outcome = (await this.route(msg)) ?? { ok: true }
        this.store.inboundQueueDelete(initial.seq)
        return outcome
      } catch (error) {
        const message = messageOf(error)
        this.log("error", "inbound failed", {
          adapter: msg.room.adapter,
          msgId: msg.msgRef.id,
          attempt: attempts,
          error: message,
        })
        if (this.shuttingDown) return { ok: false, error: message }
        const prompted = this.promptedInbounds.has(key)
        if (!prompted && attempts < MAX_INBOUND_ATTEMPTS) {
          this.store.inboundQueueRetry(initial.seq, message)
          this.inboundRows.delete(key)
          await new Promise<void>((resolve) => setTimeout(resolve, 200 * attempts))
          continue
        }
        this.store.inboundQueueFail(initial.seq, message)
        this.inboundRows.delete(key)
        try {
          await this.sendText(
            this.adapterOf(msg.room.adapter),
            msg.room,
            `⚠ something failed while handling that: ${message}`,
          )
        } catch {
          // Best effort notice; the original failure was already logged.
        }
        return { ok: false, error: message }
      } finally {
        this.inboundRows.delete(key)
        this.promptedInbounds.delete(key)
      }
    }
  }

  /** Replay stored-but-unfinished inbounds after a restart (once). */
  private replayQueuedInbounds(): void {
    if (this.inboundReplayStarted || this.shuttingDown) return
    this.inboundReplayStarted = true
    let rows: InboundQueueRow[]
    try {
      rows = this.store.inboundQueuePending()
    } catch (error) {
      this.log("warn", "inbound queue replay scan failed", { error: messageOf(error) })
      return
    }
    if (rows.length === 0) return
    this.log("info", "replaying stored inbounds", { count: rows.length })
    for (const row of rows) {
      let msg: Inbound
      try {
        msg = this.inboundFromPayload(row)
      } catch (error) {
        this.store.inboundQueueFail(row.seq, `bad payload: ${messageOf(error)}`)
        continue
      }
      void this.submitQueuedInbound(row, msg, true)
    }
  }

  private persistTurnDelivery(state: RenderDeliveryState, obligations: Iterable<string>): void {
    const json = JSON.stringify(state)
    for (const id of obligations) {
      try {
        this.store.obligationSetDelivery(id, json)
      } catch (error) {
        this.log("warn", "delivery state persist failed", {
          obligation: id,
          error: messageOf(error),
        })
      }
    }
  }

  private async route(msg: Inbound): Promise<InboundOutcome | void> {
    const adapterID = msg.room.adapter
    const adapter = this.adapterOf(adapterID)
    if (adapter === undefined) {
      this.log("warn", "inbound for an adapter that is not running", { adapter: adapterID })
      return
    }

    // a) Allowlist — pairing row or an explicit `channels.<id>.allow` entry.
    if (!this.isAllowed(adapterID, msg.sender.externalId)) {
      this.log("info", "inbound from an unpaired sender", {
        adapter: adapterID,
        externalId: msg.sender.externalId,
      })
      // A group is not the place to teach pairing: stay silent there so a
      // stranger's message never becomes bot chatter.
      if (msg.room.kind === "group") return
      await this.sendText(
        adapter,
        msg.room,
        `Not paired. Your ID is ${msg.sender.externalId}. Tell your operator session: ` +
          `\`waseet pair ${adapterID} ${msg.sender.externalId}\``,
      )
      return
    }

    // b) Persisted dedupe — the unique index is the gate (§4).
    // A message with no text or file is not a turn (service messages,
    // contentless edits). Dropping it early keeps rooms and sessions honest
    // for every adapter, not just the ones that filter at the edge.
    if (msg.text.trim() === "" && msg.file === undefined) {
      this.log("info", "contentless inbound dropped", {
        adapter: adapterID,
        msgId: msg.msgRef.id,
      })
      return
    }


    // c) Room-kind guards — group rooms and bot rooms land later.
    if (msg.room.kind === "group") {
      await this.sendText(adapter, msg.room, "Group rooms arrive in M8.")
      return
    }
    if (msg.room.kind === "botroom") {
      await this.sendText(adapter, msg.room, "Bot rooms arrive in M7.5.")
      return
    }

    // d) Room row — created on first contact, keyed
    //    `<adapter>:<channelRef>` for the main lane and
    //    `<adapter>:<channelRef>:t<threadId>` for a topic lane (§3).
    const roomID =
      msg.room.threadId === undefined
        ? `${adapterID}:${msg.room.channelRef}`
        : `${adapterID}:${msg.room.channelRef}:t${msg.room.threadId}`
    let room = this.store.roomGet(roomID)
    if (room === null) {
      const defaultBot = this.channelString(adapterID, "defaultBot")
      if (defaultBot === null) {
        await this.sendText(adapter, msg.room, "no default bot configured for this channel")
        return
      }
      room = this.store.roomUpsert({
        id: roomID,
        adapter: adapterID,
        channel_ref: msg.room.channelRef,
        kind: msg.room.kind,
        bot_name: defaultBot,
        thread_id: msg.room.threadId ?? null,
        thread_kind: msg.room.threadKind ?? null,
      })
      this.store.botAdd(defaultBot)
      this.log("info", "room created", {
        room: room.id,
        bot: defaultBot,
        kind: room.kind,
        thread: room.thread_id,
      })
    }
    // LRU signal for reactive lane choice: the user is here right now.
    this.store.roomTouch(room.id)
    if (
      !msg.msgRef.id.startsWith("cbq:") &&
      !msg.msgRef.id.startsWith("stop:") &&
      !msg.msgRef.id.startsWith("press:")
    ) {
      this.store.chatLogAdd(room.id, "in", msg.msgRef.id)
    }

    // d3) Explicit target: resolve and switch the lane before
    // any turn machinery reads the session. Works on the first turn, before
    // the lane had a session; keeps the active pointer/binding/card in step.
    if (typeof msg.targetSession === "string" && msg.targetSession.trim() !== "") {
      await this.applyInboundTarget(room, msg.targetSession)
      room = this.store.roomGet(room.id) ?? room
    }

    const text = msg.text.trim()

    // A bot composed this text (its button, its inline result): it is a turn for
    // the model and never a callback, approval, form answer or command.
    if (msg.botAuthored === true) return await this.conversation(msg, adapter, room)

    // d2) Button callbacks are tokens, never model input. `/resume`'s widget
    //     and the switch notices both speak this tiny vocabulary.
    if (msg.msgRef.id.startsWith("cbq:")) {
      const callback = /^cmd:([a-z][a-z_-]*)(?::(\S+))?$/.exec(text)
      if (callback !== null) {
        const ref = roomRefOf(room)
        const arg = callback[2]
        if (callback[1] === "resume") {
          if (arg === undefined) await this.listSessions(adapter, room, ref, 0)
          else await this.switchLaneTo(adapter, room, ref, arg)
          return
        }
        if (callback[1] === "sessions") {
          if (arg === "all") {
            await this.listSessions(adapter, room, ref, 0, true, msg.callbackRef)
            return
          }
          const page = arg === undefined ? 0 : Number.parseInt(arg, 10)
          await this.listSessions(
            adapter,
            room,
            ref,
            Number.isFinite(page) && page > 0 ? page : 0,
            false,
            msg.callbackRef,
          )
          return
        }
        if (callback[1] === "sessions-all") {
          const page = arg === undefined ? 0 : Number.parseInt(arg, 10)
          await this.listSessions(
            adapter,
            room,
            ref,
            Number.isFinite(page) && page > 0 ? page : 0,
            true,
            msg.callbackRef,
          )
          return
        }
        if (callback[1] === "stop" && arg !== undefined && adapter.caps.keyboards === true) {
          // The Stop button names its own session: the lane may have moved on
          // to another one since the button was drawn.
          try {
            const interrupted = await this.engine.interrupt(arg)
            this.log("info", "interrupt requested", {
              bot: room.bot_name,
              session: arg,
              interrupted,
            })
            await this.sendText(adapter, ref, interrupted ? "stopped" : "Nothing is running.")
          } catch (error) {
            await this.sendText(adapter, ref, `⚠ stop failed: ${messageOf(error)}`)
          }
          return
        }
        if (callback[1] === "run" && arg !== undefined && adapter.caps.keyboards === true) {
          if (!MORE_ACTIONS.includes(arg)) return
          await this.command(msg, adapter, room, `/${arg}`)
          return
        }
        if (callback[1] === "more" && adapter.caps.keyboards === true) {
          if (arg === undefined) {
            await this.showMoreMenu(adapter, room, ref, msg.callbackRef)
            return
          }
          if (arg === "all") {
            await this.showAllCommands(adapter, room, ref, msg.callbackRef)
            return
          }
          return
        }
        if (callback[1] === "models" && arg === "default") {
          const live = room.active_session_id
          const model = live === null ? null : await this.sessionModelOf(live)
          if (model !== null) {
            const set = await this.setDefaultModel(`${model.providerID}/${model.id}`, room.bot_name)
            if (!set.ok) await this.sendText(adapter, ref, `⚠ ${set.error}`)
          }
          await this.listModels(adapter, room, ref, 0, msg.callbackRef)
          return
        }
        if (callback[1] === "models") {
          const page = arg === undefined ? 0 : Number.parseInt(arg, 10)
          await this.listModels(
            adapter,
            room,
            ref,
            Number.isFinite(page) && page > 0 ? page : 0,
            msg.callbackRef,
          )
          return
        }
        if (callback[1] === "jobs" || callback[1] === "job") {
          await this.jobsCallback(adapter, room, ref, callback[1], arg ?? "0", msg.callbackRef)
          return
        }
        if (callback[1] === "model" && arg !== undefined) {
          await this.switchModel(adapter, room, ref, arg)
          return
        }
        if (callback[1] === "draft" && arg !== undefined) {
          await this.showDraft(adapter, room, room.bot_name, arg)
          return
        }
        if (callback[1] === "approve" && arg !== undefined) {
          await this.approveOne(adapter, room, room.bot_name, arg)
          return
        }
        if (callback[1] === "reject" && arg !== undefined) {
          await this.rejectOne(adapter, room, room.bot_name, arg)
          return
        }
        if (callback[1] === "form" && arg !== undefined) {
          await this.formSelect(adapter, room, arg)
          return
        }
      }
    }

    // e) Approval buttons — the only buttons v1 renders (§10).
    const approve = APPROVE.exec(text)
    const deny = DENY.exec(text)
    if (approve !== null || deny !== null) {
      const askID = approve !== null ? approve[1] : deny?.[1]
      if (askID === undefined) return
      return await this.approvalReply(
        adapter,
        room,
        askID,
        approve !== null ? "once" : "reject",
        approve !== null ? "✅ approved" : "🚫 denied",
      )
    }

    // e2) Numbered fallback: while a form is open a digit answers the FORM
    //     first; otherwise a bare 1/2 answers this lane's live approval card.
    if (/^\d{1,2}$/.test(text)) {
      if (await this.numberedFormSelection(adapter, room, text)) return
      if (await this.numberedApproval(adapter, room, text)) return
    }

    // e3) Text answers for an open form (`form <field> <value>`, `form submit`,
    //     `form cancel`). Only exact `form` tokens are consumed — a message
    //     like "formal question" is prose, not a form command.
    if (/^form(?:\s|$)/i.test(text) && this.forms.has(room.id)) {
      await this.formTextCommand(adapter, room, text)
      return
    }

    // g) Slash commands.
    if (text.startsWith("/")) {
      // A command is confirmed at the platform once dispatched; command turns
      // may queue behind a long reply.
      return await this.command(msg, adapter, room, text)
    }

    // h) Group etiquette: a group room is deaf unless addressed (policy-aware).
    if (this.mentionRequired(room) && msg.mentionsBot !== true) {
      this.log("info", "group message ignored (not addressed)", {
        room: room.id,
        bot: room.bot_name,
        msgId: msg.msgRef.id,
      })
      return
    }

    // i) Conversation.
    return await this.conversation(msg, adapter, room)
  }

  /** Sessions whose running turn renders into this room. */
  private sessionsRendering(ref: RoomRef): Set<string> {
    const roomID =
      ref.threadId === undefined
        ? `${ref.adapter}:${ref.channelRef}`
        : `${ref.adapter}:${ref.channelRef}:t${ref.threadId}`
    const sessions = new Set<string>()
    for (const [sessionID, turn] of this.active) {
      if (turn.roomID === roomID) sessions.add(sessionID)
    }
    return sessions
  }

  /**
   * Whether an inbound would run in the session already streaming into its room.
   * One room has one output stream, so a request/response channel must refuse
   * `"other"`. `"idle"` means no turn is registered for the room (yet).
   */
  inboundSession(ref: RoomRef, text: string, target?: string): "idle" | "same" | "other" {
    const running = this.sessionsRendering(ref)
    if (running.size === 0) return "idle"
    const row = this.store.roomGet(`${ref.adapter}:${ref.channelRef}`)
    if (row === null) return "other"
    let destination: string | null
    if (target === "anchor") {
      destination = this.store.anchorGet(row.bot_name)?.session_id ?? null
    } else if (target !== undefined) {
      destination = target
    } else {
      // Gateway commands answer in place and start no turn; `/stop` has to get
      // through even when the lane has since moved.
      const command = /^\/(\S*)/.exec(text.trim())?.[1]?.toLowerCase()
      const adapter = this.adapterOf(ref.adapter)
      if (
        command !== undefined &&
        (command === "" ||
          OUR_COMMANDS.some((c) => c.name === command) ||
          (command === "more" && adapter?.caps.keyboards === true))
      ) {
        return "same"
      }
      // A queued /new applies to conversation turns, not to engine commands.
      destination =
        command === undefined && (row.pending_new ?? 0) === 1 ? null : this.laneLiveSession(row)
    }
    return destination !== null && running.has(destination) ? "same" : "other"
  }

  // -------------------------------------------------------------------------
  // Allow / channel config
  // -------------------------------------------------------------------------

  private isAllowed(adapterID: string, externalId: string): boolean {
    if (this.store.pairingHas(adapterID, externalId)) return true
    const configured = this.config.get(`channels.${adapterID}.allow`)
    const allow = Array.isArray(configured) ? configured : []
    return allow.some((entry) => entry === externalId)
  }

  private channelString(adapterID: string, key: string): string | null {
    const value = this.config.get(`channels.${adapterID}.${key}`)
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null
  }

  /**
   * Resolve and apply an explicit inbound target (`"anchor"` or a workspace
   * session id) the same way `/anchor` / `/resume` move a lane: single
   * occupancy, active pointer, bot binding, room card, stale-card cleanup.
   * Works before the lane has ever birthed a session. Throws a readable error
   * when the target is not a session of this room's bot workspace.
   */
  private async applyInboundTarget(room: RoomRow, rawTarget: string): Promise<void> {
    const target = rawTarget.trim()
    if (target === "") return
    const bot = room.bot_name
    let chosen: string
    let kind: SessionKind = "anchor"
    if (target === "anchor") {
      chosen = await this.ensureBotAnchor(bot)
      kind = "anchor"
    } else {
      let rows: Array<{ id: string; title: string | null; updated: number }>
      try {
        rows = await this.resumableSessionRows(bot)
      } catch (error) {
        throw new Error(`could not resolve target session: ${messageOf(error)}`)
      }
      if (!rows.some((session) => session.id === target)) {
        throw new Error(`target session ${target} is not a session of bot ${bot}`)
      }
      chosen = target
      const anchor = this.store.anchorGet(bot)?.session_id ?? null
      kind = anchor === chosen ? "anchor" : "task"
    }

    // Every read above awaited: re-read the lane before mutating it.
    const current = this.store.roomGet(room.id) ?? room
    const from = current.active_session_id
    this.stopMirrorInRoom(current.id, chosen)
    this.store.roomSetPendingNew(current.id, false)
    this.takeSession(current, chosen)
    if (target === "anchor") this.store.roomSetAnchor(current.id, chosen)
    this.store.currentBindingSet(bot, chosen, kind)
    if (
      from !== null &&
      from !== "" &&
      from !== chosen &&
      this.store.roomFindActive(from) === null
    ) {
      await this.clearRoomCard(from)
    }
    const after = this.store.roomGet(current.id) ?? current
    await this.syncRoomCard(after, chosen)
    this.log("info", "inbound target switched", {
      bot,
      room: current.id,
      from,
      to: chosen,
      target: rawTarget,
    })
    this.maybeMirrorRunning(after, chosen)
  }

  /** The bot's persistent anchor session, created on first use. */
  private async ensureBotAnchor(bot: string): Promise<string> {
    const existing = this.store.anchorGet(bot)
    if (existing !== null) return existing.session_id
    const created = await this.engine.sessionCreate({
      title: `${bot} anchor`,
      agent: `waseet-${bot}`,
      model: await this.creationModelFor(bot),
      location: { directory: this.botHome(bot) },
    })
    // Two callers can race to create the anchor; the first row written wins.
    const raced = this.store.anchorGet(bot)
    if (raced !== null) {
      if (raced.session_id !== created.id) {
        void this.engine.sessionArchive(created.id).catch(() => {})
      }
      return raced.session_id
    }
    this.store.botAdd(bot)
    const anchor = this.store.anchorSet(bot, created.id)
    this.log("info", "anchor session created", { bot, session: anchor.session_id })
    return anchor.session_id
  }

  /** Default model for new sessions: bot.json `model`, else the global `model` (`provider/model[#variant]`). */
  private defaultModelFor(bot: string): ModelRef | undefined {
    // bot.json is seeded with `model: null`, which means "use the global one".
    const raw = this.config.getOwn("model", bot) ?? this.config.get("model")
    if (typeof raw !== "string") return undefined
    const text = raw.trim()
    if (text === "") return undefined
    const hash = text.indexOf("#")
    const ref = hash === -1 ? text : text.slice(0, hash)
    const variant = hash === -1 ? undefined : text.slice(hash + 1)
    const slash = ref.indexOf("/")
    if (slash <= 0 || slash === ref.length - 1) return undefined
    const providerID = ref.slice(0, slash)
    const id = ref.slice(slash + 1)
    return variant === undefined || variant === ""
      ? { providerID, id }
      : { providerID, id, variant }
  }

  /** Set this bot's default model. An unknown model is refused, not saved. */
  private async setDefaultModel(
    value: unknown,
    bot: string | null,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (value !== null || bot === null) {
      if (typeof value !== "string") return { ok: false, error: 'model must be "provider/id"' }
      const ref = value.split("#")[0] ?? ""
      const home = this.botHome(bot ?? this.channelString("telegram", "defaultBot") ?? "ada")
      try {
        const models = await this.engine.models(home)
        if (!models.some((model) => `${model.providerID}/${model.id}` === ref)) {
          return { ok: false, error: `no model called ${JSON.stringify(ref)}` }
        }
      } catch (error) {
        return { ok: false, error: `could not check the model: ${messageOf(error)}` }
      }
    }
    this.config.set("model", value, bot === null ? {} : { bot })
    this.log("info", "default model set", { bot, model: value })
    return { ok: true }
  }

  /**
   * The model a newly created session starts with: the bot's saved default,
   * else the engine's default for the bot home. Passing it explicitly keeps
   * the session on the model /new and /status name (the engine's own default
   * for a model-less create can differ).
   */
  private async creationModelFor(bot: string): Promise<ModelRef | undefined> {
    const configured = this.defaultModelFor(bot)
    if (configured !== undefined) return configured
    if (typeof this.engine.defaultModel !== "function") return undefined
    return (await this.engine.defaultModel(this.botHome(bot))) ?? undefined
  }

  /**
   * `/btw` as a side thread in its own topic. The session it came from keeps
   * its lane and keeps running. False when this chat or engine can't do it.
   */
  private async openSideThread(
    adapter: Adapter,
    room: RoomRow,
    sessionID: string,
    question: string,
  ): Promise<boolean> {
    if (room.kind !== "dm" || adapter.createTopic === undefined) return false
    const from = roomRefOf(room)
    let side: string | undefined
    try {
      side = (await this.engine.sessionSide(sessionID, question)).id
      const topic = await adapter.createTopic(from, question)
      const lane = this.store.roomUpsert({
        id: `${room.adapter}:${topic.channelRef}:t${topic.threadId}`,
        adapter: room.adapter,
        channel_ref: topic.channelRef,
        kind: room.kind,
        bot_name: room.bot_name,
        thread_id: topic.threadId ?? null,
        thread_kind: topic.threadKind ?? null,
      })
      this.takeSession(lane, side)
      const link = async (to: RoomRef, target: RoomRef, text: string, label: string): Promise<void> => {
        const url = adapter.laneLink?.(target)
        await adapter
          .send(to, { text, silent: true, ...(url === undefined ? {} : { buttonRows: [[{ label, value: "", url }]] }) })
          .catch(() => undefined)
      }
      await link(topic, from, `💬 ${question}`, "↩ Back to main chat")
      await link(from, topic, "💬 Answering that in its own topic. This chat carries on.", "Open side chat ›")
      // It started before the topic was bound, so attach by hand.
      void this.handleExternalStart(side, "btw")
      return true
    } catch (error) {
      this.log("warn", "side thread failed; answering inline", { session: sessionID, error: messageOf(error) })
      if (side !== undefined) await this.engine.sessionDelete(side).catch(() => {})
      return false
    }
  }

  /** Compact a session, then say so with the context size before and after. */
  private async compactAndReport(adapter: Adapter, room: RoomRef, sessionID: string): Promise<void> {
    const controller = new AbortController()
    this.recoveryControllers.add(controller)
    const usageNow = (): Promise<ContextUsage | null> =>
      withTimeout(this.engine.contextUsage(sessionID), 5_000, "context usage").catch(() => null)
    let notice: SendResult | undefined
    let text: string | null
    try {
      const before = await usageNow()
      type Outcome = { ok: true } | { ok: false; error: string }
      // Listening starts before the request: the stream has no replay.
      const fromStream = (async (): Promise<Outcome> => {
        for await (const event of this.engine.events(
          ["session.compaction.ended", "session.compaction.failed"],
          { signal: controller.signal },
        )) {
          if (event.type === "session.compaction.ended" && event.data.sessionID === sessionID) return { ok: true }
          if (event.type === "session.compaction.failed" && event.data.sessionID === sessionID) {
            return { ok: false, error: event.data.error.message }
          }
        }
        return await new Promise<Outcome>(() => {})
      })().catch(() => new Promise<Outcome>(() => {}))
      await this.engine.compact(sessionID, "steer")
      notice = await adapter
        .send(room, { text: `Compacting${before === null ? "" : ` ${count(before.estimatedTotal)} tokens`}…`, silent: true })
        .catch(() => undefined)
      // The count catches an ending the stream missed.
      const fromCount = (async (): Promise<Outcome> => {
        const deadline = Date.now() + COMPACT_WAIT_MS
        while (Date.now() < deadline && !controller.signal.aborted) {
          await this.sleepMs(5_000)
          const now = before === null ? null : await usageNow()
          if (now !== null && before !== null && now.compactionCount > before.compactionCount) return { ok: true }
        }
        return { ok: false, error: "no result after 15 minutes" }
      })()
      const outcome = await Promise.race([fromStream, fromCount])
      if (outcome.ok) {
        const after = await usageNow()
        text = "✓ Compacted"
        if (before !== null && after !== null) {
          const saved = before.estimatedTotal > 0 ? Math.round((1 - after.estimatedTotal / before.estimatedTotal) * 100) : 0
          text += `: ${count(before.estimatedTotal)} → ${count(after.estimatedTotal)} tokens${saved > 0 ? ` (${saved}% smaller)` : ""}`
        }
      } else {
        text = `⚠ compaction failed: ${outcome.error}`
      }
    } catch (error) {
      text = `⚠ compaction failed: ${messageOf(error)}`
    } finally {
      controller.abort()
      this.recoveryControllers.delete(controller)
    }
    if (this.shuttingDown) return
    await this.sendText(adapter, room, text)
    if (notice?.ok === true && notice.ref !== undefined) {
      await Promise.resolve(adapter.remove?.(room, notice.ref)).catch(() => {})
    }
  }

  /** The model a session actually answers with: its row when set, else the usage route. */
  private async sessionModelOf(sessionID: string): Promise<ModelRef | null> {
    try {
      const info = await withTimeout(this.engine.sessionGet(sessionID), STATUS_TIMEOUT_MS, "session info")
      if (info.model !== undefined) return info.model
      const usage = await withTimeout(
        this.engine.contextUsage(sessionID),
        STATUS_TIMEOUT_MS,
        "context usage",
      )
      return usage?.window.model ?? null
    } catch {
      return null
    }
  }

  /** Anthropic models: the compliance policy is never loaded there (account-ban risk). */
  private static isClaudeModel(model: ModelRef | null): boolean {
    if (model === null) return false
    return /claude|anthropic/i.test(model.id) || /claude|anthropic/i.test(model.providerID)
  }

  /**
   * Keep a session's `compliance` instruction entry in step: the bot's
   * COMPLIANCE.md is loaded only for non-Claude models. The file is re-read on
   * every sync, so an edited policy reaches the next synced session. One
   * PUT/DELETE per state change; never throws.
   */
  private async syncComplianceEntry(
    bot: string,
    sessionID: string,
    knownModel?: ModelRef,
  ): Promise<void> {
    try {
      const file = join(this.botHome(bot), "COMPLIANCE.md")
      if (!existsSync(file)) return
      const text = readFileSync(file, "utf8")
      if (text.trim() === "") return
      const model =
        knownModel ??
        (await this.sessionModelOf(sessionID)) ??
        (await this.creationModelFor(bot)) ??
        null
      const want = Router.isClaudeModel(model) ? "off" : "on"
      if (this.complianceEntries.get(sessionID) === want) return
      if (want === "on") {
        await this.engine.instructionPut(sessionID, "compliance", text)
      } else {
        await this.engine.instructionDelete(sessionID, "compliance")
      }
      this.complianceEntries.set(sessionID, want)
      this.log("info", "compliance entry synced", {
        bot,
        session: sessionID,
        state: want,
        model: model === null ? null : `${model.providerID}/${model.id}`,
      })
    } catch (error) {
      this.log("warn", "compliance entry sync failed", {
        bot,
        session: sessionID,
        error: messageOf(error),
      })
    }
  }

  private botHome(bot: string): string {
    return join(this.repoRoot, "bots", bot)
  }

  /** A bot exists when the store knows it (not archived) or its home has bot.json. */
  private botExists(bot: string): boolean {
    const row = this.store.botGet(bot)
    if (row !== null) return row.archived_at === null
    return existsSync(join(this.botHome(bot), "bot.json"))
  }

  /**
   * Bot homes on disk: a directory under `bots/` that carries a `bot.json`.
   * This is the same truth the gateway and the CLI use, so a home added while
   * the gateway runs is switchable without a restart.
   */
  private availableBots(): string[] {
    const root = join(this.repoRoot, "bots")
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "bot.json")))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b))
    } catch {
      return []
    }
  }

  private adapterOf(adapterID: string): Adapter | undefined {
    const current = this.adapterSource().get(adapterID)
    if (current === undefined) return undefined
    let cached = this.adapterProxies.get(adapterID)
    if (cached === undefined) {
      const source = (): Adapter | undefined => {
        const now = this.adapterSource().get(adapterID)
        if (now !== undefined) cached!.last = now
        return now ?? cached!.last
      }
      const target: Record<string, unknown> = { id: adapterID }
      const proxy = new Proxy(target, {
        get: (_target, prop) => {
          if (prop === "id") return adapterID
          const active = source()
          if (prop === "caps") return active?.caps ?? { edit: false, buttons: false, threads: false, files: false, typing: false, maxLen: 4096, markdown: "none" as const }
          if (typeof prop !== "string") return undefined
          if (prop === "send" && active === undefined) {
            return async () => ({ ok: false, error: `adapter ${adapterID} is not running` })
          }
          if (prop === "edit" && active === undefined) {
            return async () => {
              throw new Error(`adapter ${adapterID} is not running`)
            }
          }
          if (prop === "remove" && active === undefined) return async () => {}
          const value = active === undefined ? undefined : (active as unknown as Record<string, unknown>)[prop]
          if (typeof value === "function") return value.bind(active)
          return value
        },
      }) as unknown as Adapter
      cached = { proxy, last: current }
      this.adapterProxies.set(adapterID, cached)
      return proxy
    }
    cached.last = current
    return cached.proxy
  }

  // -------------------------------------------------------------------------
  // Delivery
  // -------------------------------------------------------------------------

  /** Reply into a room. A failed send is logged, never thrown back at ingress. */
  private async sendText(
    adapter: Adapter | undefined,
    room: RoomRef,
    text: string,
  ): Promise<SendResult | undefined> {
    if (adapter === undefined) {
      this.log("warn", "reply dropped: adapter not running", { adapter: room.adapter })
      return undefined
    }
    try {
      const result = await adapter.send(room, { text })
      if (!result.ok) {
        this.log("warn", "reply send failed", { adapter: room.adapter, error: result.error ?? null })
      }
      return result
    } catch (error) {
      this.log("warn", "reply send threw", { adapter: room.adapter, error: messageOf(error) })
      return undefined
    }
  }

  // -------------------------------------------------------------------------
  // Approvals
  // -------------------------------------------------------------------------

  /** The only place a chat message answers a permission. */
  private async approvalReply(
    adapter: Adapter,
    room: RoomRow,
    askID: string,
    decision: ApprovalDecision,
    confirmation: string,
    reason: string | null = null,
  ): Promise<void> {
    // The ask names the session that asked: with several lanes live, the
    // bot's global pointer may point at a different conversation entirely.
    // Without a recorded ask, the lane's own live session is the only safe
    // fallback — never the bot-wide binding.
    if (this.answeredAsks.has(askID) && this.asks.get(askID) === undefined) {
      this.log("info", "approval already answered", { ask: askID })
      return
    }
    const pendingAsk = this.asks.get(askID)
    const sessionID = pendingAsk === undefined ? this.laneLiveSession(room) : pendingAsk.sessionID
    if (sessionID === null) {
      await this.sendText(adapter, roomRefOf(room), "Nothing is awaiting an approval yet.")
      return
    }
    // Claim the card and disarm its timeout before the engine hears it, so a
    // late timer can never reply over a real decision and a concurrent second
    // answer cannot send a second decision. The card stays pending until the
    // engine accepts the reply: on failure it stays answerable with its timer
    // re-armed for the remaining budget.
    const pending = this.asks.get(askID)
    if (pending !== undefined) {
      if (pending.answering === true) {
        this.log("info", "approval already being answered", { session: sessionID, ask: askID })
        if (pending.expiring === true) {
          pending.queuedAnswer = { adapter, room, decision, confirmation, reason }
        }
        return
      }
      pending.answering = true
      this.clearAskTimers(pending)
    }
    try {
      await this.engine.permissionReply(sessionID, askID, decision, reason)
    } catch (error) {
      let gone = false
      if (pending !== undefined && this.asks.get(askID) === pending) {
        const state = await this.askStateAtEngine(sessionID, askID)
        if (this.asks.get(askID) === pending) {
          if (state === "gone") gone = true
          else {
            pending.answering = false
            this.rearmAsk(askID, pending, room)
            if (pending.delivered === false) this.scheduleAskRedelivery(askID, pending)
          }
        }
      }
      this.log("warn", "permission reply failed", {
        session: sessionID,
        ask: askID,
        error: messageOf(error),
      })
      await this.sendText(
        adapter,
        roomRefOf(room),
        `⚠ could not answer that approval: ${messageOf(error)}`,
      )
      if (gone && pending !== undefined && this.asks.get(askID) === pending) {
        this.clearAskTimers(pending)
        this.asks.delete(askID)
        this.releaseNumberedAsk(pending.roomID, askID)
        if (pending.roomID !== room.id) this.releaseNumberedAsk(room.id, askID)
      }
      return
    }
    this.markAskAnswered(askID)
    if (pending !== undefined && this.asks.get(askID) === pending) {
      this.clearAskTimers(pending)
      this.asks.delete(askID)
    }
    const askRoomID = pending?.roomID ?? room.id
    this.releaseNumberedAsk(askRoomID, askID)
    if (askRoomID !== room.id) this.releaseNumberedAsk(room.id, askID)
    await this.sendText(adapter, roomRefOf(room), confirmation)
    return undefined
  }

  /** Remember a settled ask id so a duplicate tap is a no-op. */
  private markAskAnswered(askID: string): void {
    if (this.answeredAsks.has(askID)) return
    if (this.answeredAsks.size >= 512) {
      const oldest = this.answeredAsks.keys().next().value
      if (oldest !== undefined) this.answeredAsks.delete(oldest)
    }
    this.answeredAsks.set(askID, Date.now())
  }

  /** Re-arm a failed approval's timeout for what remains of its original budget. */
  private rearmAsk(askID: string, pending: PendingAsk, fallbackRoom: RoomRow): void {
    if (this.shuttingDown) return
    const configured = Number(
      this.config.get("permissions.timeoutMin") ?? DEFAULT_PERMISSION_TIMEOUT_MIN,
    )
    const minutes =
      pending.timeoutMin ?? (Number.isFinite(configured) ? configured : DEFAULT_PERMISSION_TIMEOUT_MIN)
    if (!Number.isFinite(minutes) || minutes <= 0) {
      pending.timer = null
      return
    }
    const room = pending.room ?? this.store.roomGet(pending.roomID) ?? fallbackRoom
    const deadline = pending.deadline ?? Date.now() + minutes * 60_000
    pending.deadline = deadline
    pending.room = room
    const ask: PermissionAsk = pending.ask ?? {
      id: askID,
      sessionID: pending.sessionID,
      action: "",
      resources: [],
    }
    const remaining = deadline - Date.now()
    const delay = remaining > 0 ? remaining : this.timeoutRetryDelayMs
    if (pending.timer !== null) clearTimeout(pending.timer)
    const timer = setTimeout(() => {
      pending.timer = null
      void this.expireAsk(pending.sessionID, room, ask, minutes)
    }, delay)
    timer.unref()
    pending.timer = timer
  }

  private clearAskTimers(pending: PendingAsk): void {
    if (pending.timer !== null && pending.timer !== undefined) clearTimeout(pending.timer)
    pending.timer = null
    if (pending.retryTimer !== null && pending.retryTimer !== undefined) {
      clearTimeout(pending.retryTimer)
    }
    pending.retryTimer = null
  }

  private async askStateAtEngine(
    sessionID: string,
    askID: string,
  ): Promise<"gone" | "open" | "unknown"> {
    if (typeof this.engine.permissions !== "function") return "unknown"
    try {
      const pending = await this.engine.permissions(sessionID)
      if (!Array.isArray(pending)) return "unknown"
      return pending.some((ask) => ask?.id === askID) ? "open" : "gone"
    } catch {
      return "unknown"
    }
  }

  /**
   * Arm the enforced approval timeout (§10). `permissions.timeoutMin` (default
   * 10) is the budget; `0` — or anything non-positive — disables it. The timer
   * is unref'd so a pending card never holds the process open.
   */
  private watchAsk(
    sessionID: string,
    room: RoomRow,
    ask: PermissionAsk,
    delivered = true,
  ): void {
    const configured = Number(
      this.config.get("permissions.timeoutMin") ?? DEFAULT_PERMISSION_TIMEOUT_MIN,
    )
    const minutes = Number.isFinite(configured) ? configured : DEFAULT_PERMISSION_TIMEOUT_MIN
    const previous = this.asks.get(ask.id)
    if (previous !== undefined) this.clearAskTimers(previous)

    const at = Date.now()
    const deadline = minutes <= 0 ? null : at + minutes * 60_000
    const pending: PendingAsk = {
      timer: null,
      sessionID,
      roomID: room.id,
      at,
      deadline,
      timeoutMin: minutes,
      answering: false,
      room,
      ask,
      delivered,
      retrying: false,
      retryStep: 0,
      retryTimer: null,
    }
    this.asks.set(ask.id, pending)
    // Recorded for the numbered-text fallback even when Telegram buttons are
    // unavailable — the card's "Reply with 1 to Approve" is the only path.
    if (delivered) this.numberedAsks.set(room.id, ask.id)
    else if (this.numberedAsks.get(room.id) === ask.id) {
      this.numberedAsks.delete(room.id)
      const next = this.newestAskForRoom(room.id)
      if (next !== null) this.numberedAsks.set(room.id, next)
    }
    if (!delivered) this.scheduleAskRedelivery(ask.id, pending)
    if (minutes <= 0) {
      this.log("info", "approval timeout disabled", { session: sessionID, ask: ask.id })
      return
    }

    const timer = setTimeout(() => {
      pending.timer = null
      void this.expireAsk(sessionID, room, ask, minutes)
    }, minutes * 60_000)
    timer.unref()
    pending.timer = timer
    this.log("info", "approval timeout armed", {
      session: sessionID,
      ask: ask.id,
      minutes,
    })
  }

  private scheduleAskRedelivery(askID: string, pending: PendingAsk): void {
    if (this.shuttingDown) return
    if (pending.delivered !== false || pending.retrying === true) return
    if (this.asks.get(askID) !== pending) return
    if (pending.retryTimer !== null && pending.retryTimer !== undefined) return
    const step = pending.retryStep ?? 0
    const delays = this.askRedeliverDelaysMs
    const delay = delays.length === 0 ? 60_000 : (delays[Math.min(step, delays.length - 1)] ?? 60_000)
    pending.retryStep = step + 1
    const timer = setTimeout(() => {
      pending.retryTimer = null
      void this.redeliverAsk(askID, pending)
    }, delay)
    timer.unref()
    pending.retryTimer = timer
  }

  private async removeStaleCard(
    adapter: Adapter,
    room: RoomRow,
    ref: MsgRef,
    detail: Record<string, unknown>,
  ): Promise<void> {
    try {
      await adapter.remove(roomRefOf(room), ref)
    } catch (error) {
      this.log("warn", "stale card cleanup failed", { ...detail, error: messageOf(error) })
    }
  }

  private async redeliverAsk(askID: string, pending: PendingAsk): Promise<void> {
    if (this.shuttingDown) return
    if (this.asks.get(askID) !== pending || pending.delivered !== false) return
    if (pending.retrying === true) return
    if (pending.retryTimer !== null && pending.retryTimer !== undefined) {
      clearTimeout(pending.retryTimer)
      pending.retryTimer = null
    }
    pending.retrying = true
    let ok = false
    try {
      const state = await this.askStateAtEngine(pending.sessionID, askID)
      if (
        this.asks.get(askID) !== pending ||
        pending.delivered !== false ||
        askIsAnswering(pending)
      ) {
        return
      }
      if (state === "gone") {
        this.clearAskTimers(pending)
        this.asks.delete(askID)
        this.releaseNumberedAsk(pending.roomID, askID)
        this.log("info", "approval card redelivery dropped: ask gone", {
          session: pending.sessionID,
          ask: askID,
        })
        return
      }
      const room = pending.room ?? this.store.roomGet(pending.roomID)
      const ask = pending.ask
      const adapter = room === undefined || room === null ? undefined : this.adapterOf(room.adapter)
      if (room !== undefined && room !== null && ask !== undefined && adapter !== undefined) {
        ok = true
        const sentRefs: MsgRef[] = []
        for (const out of permissionCardMessages(ask, adapter.caps)) {
          if (
            this.asks.get(askID) !== pending ||
            pending.delivered !== false ||
            askIsAnswering(pending)
          ) {
            for (const ref of sentRefs) {
              await this.removeStaleCard(adapter, room, ref, { session: pending.sessionID, ask: askID })
            }
            return
          }
          try {
            const result = await adapter.send(roomRefOf(room), out)
            if (!result.ok) {
              ok = false
              break
            }
            if (result.ref !== undefined) {
              if (this.asks.get(askID) !== pending) {
                await this.removeStaleCard(adapter, room, result.ref, {
                  session: pending.sessionID,
                  ask: askID,
                })
                for (const ref of sentRefs) {
                  await this.removeStaleCard(adapter, room, ref, { session: pending.sessionID, ask: askID })
                }
                return
              }
              sentRefs.push(result.ref)
            } else if (this.asks.get(askID) !== pending) {
              return
            }
          } catch {
            ok = false
            break
          }
        }
      }
    } finally {
      pending.retrying = false
    }
    if (this.asks.get(askID) !== pending || pending.delivered !== false) return
    if (ok) {
      pending.delivered = true
      if (pending.retryTimer !== null && pending.retryTimer !== undefined) {
        clearTimeout(pending.retryTimer)
        pending.retryTimer = null
      }
      if (this.newestAskForRoom(pending.roomID) === askID) {
        this.numberedAsks.set(pending.roomID, askID)
      }
      this.log("info", "approval card redelivered", {
        session: pending.sessionID,
        ask: askID,
      })
      return
    }
    this.scheduleAskRedelivery(askID, pending)
  }

  /** The newest still-pending approval card in one lane, if any. */
  private newestAskForRoom(roomID: string): string | null {
    let newest: PendingAsk | undefined
    let newestID: string | null = null
    for (const [id, pending] of this.asks) {
      if (pending.roomID !== roomID || pending.delivered === false) continue
      // Map insertion order is oldest→newest, so `>=` lets a same-ms newer
      // card win the tie instead of keeping the older one.
      if (newest === undefined || pending.at >= newest.at) {
        newest = pending
        newestID = id
      }
    }
    return newestID
  }

  /** Hand the numbered reply to the lane's next pending card, if there is one. */
  private releaseNumberedAsk(roomID: string, askID: string): void {
    if (this.numberedAsks.get(roomID) !== askID) return
    const next = this.newestAskForRoom(roomID)
    if (next === null) this.numberedAsks.delete(roomID)
    else this.numberedAsks.set(roomID, next)
  }

  /**
   * Numbered-text approval fallback: with `caps.buttons` off the card says
   * "Reply with 1 to Approve / 2 to Deny", and this is the path that turns
   * that reply into the engine's decision.
   */
  private async numberedApproval(
    adapter: Adapter,
    room: RoomRow,
    text: string,
  ): Promise<boolean> {
    const askID = this.numberedAsks.get(room.id)
    if (askID === undefined) return false
    if (!this.asks.has(askID)) {
      this.numberedAsks.delete(room.id)
      return false
    }
    // With several cards open a bare number could answer the wrong one.
    const open = [...this.asks]
      .filter(([, ask]) => ask.roomID === room.id && ask.delivered !== false)
      .map(([id]) => id)
    if (open.length > 1) {
      const lines = open.map((id) => `approve:${id}\ndeny:${id}`).join("\n")
      await this.sendText(
        adapter,
        roomRefOf(room),
        `${open.length} approvals are waiting. Reply with one of these lines:\n${lines}`,
      )
      return true
    }
    // Only the tokens the card teaches are actionable. An unrecognised digit
    // gets a usage line — it must never deny a live card by accident.
    if (text !== "1" && text !== "2") {
      await this.sendText(adapter, roomRefOf(room), "Reply 1 to approve or 2 to deny.")
      return true
    }
    await this.approvalReply(
      adapter,
      room,
      askID,
      text === "1" ? "once" : "reject",
      text === "1" ? "✅ approved" : "🚫 denied",
    )
    return true
  }

  // -------------------------------------------------------------------------
  // /disconnect — unbind the lane, keep the session
  // -------------------------------------------------------------------------

  /**
   * `/disconnect` unbinds this lane: no active session, no queued `/new`, no
   * stale room card. The session itself is untouched — it keeps running and is
   * reachable again through `/resume` (or `/sessions`).
   */
  private async disconnect(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    args: string,
  ): Promise<void> {
    room = this.store.roomGet(room.id) ?? room
    const active = room.active_session_id
    const anchor = room.anchor_session_id
    const previous =
      active !== null && active !== "" ? active : anchor !== null && anchor !== "" ? anchor : null

    this.stopMirrorInRoom(room.id, "")
    this.store.roomSetActive(room.id, "")
    this.store.roomSetAnchor(room.id, "")
    this.store.roomSetPendingNew(room.id, false)
    const pendingForm = this.forms.get(room.id)
    if (pendingForm !== undefined) this.clearPendingForm(pendingForm)

    if (previous !== null) await this.clearRoomCard(previous)
    this.log("info", "lane disconnected", {
      bot: room.bot_name,
      room: room.id,
      session: previous,
      note: args.trim() === "" ? null : clipDescription(args.trim(), 80),
    })
    await this.sendText(
      adapter,
      roomRef,
      previous === null
        ? "This lane has no session bound."
        : `🔌 disconnected ${shortID(previous)} — it keeps running; /resume ${shortID(previous)} or /sessions to come back.`,
    )
  }

  // -------------------------------------------------------------------------
  // /bot (alias /use) — same-chat switching between bot homes, DM only
  // -------------------------------------------------------------------------

  /**
   * `/bot <name>` moves this DM lane to another bot home. The lane's current
   * session is released exactly as `/disconnect` releases it — no active
   * session, no lane anchor, no queued `/new`, no stale room card — and the
   * session itself keeps running, reachable again through `/resume` or
   * `/sessions`. A fresh session is then queued, so the lane's next real
   * message is born in the new home and titled by that message.
   *
   * Groups keep one persistent bot per room; switching is DM-only this round.
   */
  private async switchBot(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    args: string,
  ): Promise<void> {
    room = this.store.roomGet(room.id) ?? room
    const current = room.bot_name
    const bots = this.availableBots()

    if (room.kind !== "dm") {
      await this.sendText(
        adapter,
        roomRef,
        "Bot switching is DM-only — groups keep one persistent bot per room.",
      )
      return
    }

    const wanted = args.trim().toLowerCase()
    if (wanted === "") {
      const listed = bots.map((name) => (name === current ? `${name} (current)` : name))
      await this.sendText(
        adapter,
        roomRef,
        `bots: ${listed.join(", ") || "none"}\n` +
          "Use /bot <name> (alias /use) to switch this DM to another bot.",
      )
      return
    }

    const target = bots.find((name) => name.toLowerCase() === wanted)
    if (target === undefined) {
      await this.sendText(
        adapter,
        roomRef,
        `No bot named "${clipLabel(wanted, 40)}". Available: ${bots.join(", ") || "none"}.`,
      )
      return
    }

    if (target === current) {
      await this.sendText(
        adapter,
        roomRef,
        `Already on ${current} — nothing changed; /bot <name> switches.`,
      )
      return
    }

    // Release exactly like /disconnect: no active session, no lane anchor, no
    // queued /new. The session keeps running and stays reachable via /resume.
    const active = room.active_session_id
    const anchor = room.anchor_session_id
    const previous =
      active !== null && active !== "" ? active : anchor !== null && anchor !== "" ? anchor : null

    this.stopMirrorInRoom(room.id, "")
    this.store.roomSetActive(room.id, "")
    this.store.roomSetAnchor(room.id, "")
    this.store.roomSetBot(room.id, target)
    this.store.roomSetPendingNew(room.id, true)
    const pendingForm = this.forms.get(room.id)
    if (pendingForm !== undefined) this.clearPendingForm(pendingForm)
    // The card describes the room the old session was born into; the new home
    // gets its own card at birth (`syncRoomCard` on the first turn).
    if (previous !== null) await this.clearRoomCard(previous)

    this.store.botAdd(target)
    this.log("info", "lane switched bot", {
      from: current,
      to: target,
      room: room.id,
      session: previous,
    })
    await this.sendText(
      adapter,
      roomRef,
      previous === null
        ? `🤖 switched to ${target} — your next message starts a fresh ${target} session; /bot ${current} switches back.`
        : `🤖 switched to ${target} — your next message starts fresh there; /resume ${shortID(previous)} or /sessions reaches the old session, /bot ${current} switches back.`,
    )
  }

  // -------------------------------------------------------------------------
  // Forms (engine v2) — one pending card per lane, reply through the route
  // -------------------------------------------------------------------------

  private async formCreated(
    adapter: Adapter,
    room: RoomRow,
    data: FormCreatedData,
    restored?: { answer?: Record<string, unknown> },
  ): Promise<void> {
    // Engine shape: `form.created.data = {form: Form.Info}` (sessionID nested).
    const form = data.form
    if (typeof form?.id !== "string" || form.id === "") return
    const fields = Array.isArray(form.fields)
      ? form.fields.filter(
          (field): field is FormField =>
            typeof field === "object" &&
            field !== null &&
            typeof field.key === "string" &&
            field.key !== "",
        )
      : []
    if (fields.length === 0) return

    const previous = this.forms.get(room.id)
    if (previous !== undefined) this.clearPendingForm(previous)

    const pending: PendingForm = {
      form: { ...form, fields },
      sessionID: form.sessionID,
      bot: room.bot_name,
      roomID: room.id,
      answer: restored?.answer === undefined ? {} : { ...restored.answer },
      tokens: new Map(),
      options: [],
      ref: undefined,
      timer: null,
      submitted: false,
      delivered: false,
      retrying: false,
      retryStep: 0,
      retryTimer: null,
    }
    this.forms.set(room.id, pending)

    // One short token per selectable option; callback data stays a token.
    for (const field of fields) {
      for (const choice of formChoices(field)) {
        if (pending.options.length >= 20) break
        this.formTokenSeq += 1
        const token = `f${this.formTokenSeq}`
        pending.tokens.set(token, { field, value: choice.value })
        pending.options.push({ field, value: choice.value, label: choice.label })
      }
    }
    this.persistPendingForm(pending)

    try {
      const sent = await adapter.send(roomRefOf(room), this.formCardOut(pending, adapter))
      if (this.forms.get(room.id) !== pending || pending.submitted === true) {
        if (sent.ok && sent.ref !== undefined) {
          await this.removeStaleCard(adapter, room, sent.ref, { room: room.id, form: form.id })
        }
        return
      }
      if (sent.ok) {
        pending.delivered = true
        pending.ref = sent.ref
      }
    } catch (error) {
      this.log("warn", "form card send failed", { room: room.id, form: form.id, error: messageOf(error) })
    }

    const configured = Number(this.config.get("forms.timeoutMin") ?? DEFAULT_FORM_TIMEOUT_MIN)
    const minutes = Number.isFinite(configured) ? configured : DEFAULT_FORM_TIMEOUT_MIN
    if (minutes > 0) {
      const timer = setTimeout(() => {
        void this.expireForm(room, pending)
      }, minutes * 60_000)
      timer.unref()
      pending.timer = timer
    }
    this.log("info", "form card opened", {
      bot: room.bot_name,
      room: room.id,
      form: form.id,
      fields: fields.length,
    })
    if (this.forms.get(room.id) === pending && pending.delivered !== true) {
      this.scheduleFormRedelivery(pending)
    }
  }

  private persistPendingForm(pending: PendingForm): void {
    this.store.metaSet(
      `form:${pending.roomID}`,
      JSON.stringify({ roomID: pending.roomID, form: pending.form, answer: pending.answer }),
    )
  }

  private formCardOut(pending: PendingForm, adapter: Adapter): OutMessage {
    const text = this.formText(pending)
    const buttons =
      adapter.caps.buttons === true
        ? [...pending.tokens.entries()].slice(0, 20).map(([token, choice]) => ({
            label: clipLabel(`${formFieldTitle(choice.field)}: ${formChoiceLabel(choice.value)}`),
            value: `cmd:form:${token}`,
          }))
        : undefined
    return { text, ...(buttons === undefined || buttons.length === 0 ? {} : { buttons }) }
  }

  private scheduleFormRedelivery(pending: PendingForm): void {
    if (this.shuttingDown) return
    if (pending.delivered !== false || pending.retrying === true) return
    if (this.forms.get(pending.roomID) !== pending) return
    if (pending.retryTimer !== null && pending.retryTimer !== undefined) return
    const step = pending.retryStep ?? 0
    const delays = this.formRedeliverDelaysMs
    const delay = delays.length === 0 ? 60_000 : (delays[Math.min(step, delays.length - 1)] ?? 60_000)
    pending.retryStep = step + 1
    const timer = setTimeout(() => {
      pending.retryTimer = null
      void this.redeliverForm(pending)
    }, delay)
    timer.unref()
    pending.retryTimer = timer
  }

  private async redeliverForm(pending: PendingForm): Promise<void> {
    if (this.shuttingDown) return
    if (this.forms.get(pending.roomID) !== pending || pending.delivered !== false) return
    if (pending.retrying === true || pending.submitted === true) return
    if (pending.retryTimer !== null && pending.retryTimer !== undefined) {
      clearTimeout(pending.retryTimer)
      pending.retryTimer = null
    }
    pending.retrying = true
    let ok = false
    let ref: MsgRef | undefined
    try {
      const room = this.store.roomGet(pending.roomID)
      const adapter = room === null ? undefined : this.adapterOf(room.adapter)
      if (room !== null && adapter !== undefined) {
        const result = await adapter.send(roomRefOf(room), this.formCardOut(pending, adapter))
        if (result.ok) {
          ok = true
          ref = result.ref
          if (
            this.forms.get(pending.roomID) !== pending ||
            formIsSubmitted(pending)
          ) {
            if (ref !== undefined) {
              await this.removeStaleCard(adapter, room, ref, { room: pending.roomID, form: pending.form.id })
            }
            return
          }
        }
      }
    } catch {
      ok = false
    } finally {
      pending.retrying = false
    }
    if (
      this.forms.get(pending.roomID) !== pending ||
      pending.delivered !== false ||
      formIsSubmitted(pending)
    ) {
      return
    }
    if (ok) {
      pending.delivered = true
      pending.ref = ref
      if (pending.retryTimer !== null && pending.retryTimer !== undefined) {
        clearTimeout(pending.retryTimer)
        pending.retryTimer = null
      }
      this.log("info", "form card redelivered", { room: pending.roomID, form: pending.form.id })
      return
    }
    this.scheduleFormRedelivery(pending)
  }

  /** Title, field lines, numbered choices and the text-answer syntax. */
  private formText(pending: PendingForm): string {
    const lines = [`📝 ${pending.form.title}`]
    lines.push("")
    pending.form.fields.forEach((field, index) => {
      const selected = formHasAnswer(pending.answer[field.key])
        ? ` → ${formValueLabel(pending.answer[field.key])}`
        : ""
      const required = field.required === true ? " *" : ""
      lines.push(`${index + 1}. ${formFieldTitle(field)} — ${field.type}${required}${selected}`)
    })
    if (pending.options.length > 0) {
      lines.push("", "choices:")
      pending.options.forEach((option, index) => {
        lines.push(`${index + 1}. ${formFieldTitle(option.field)}: ${option.label}`)
      })
    }
    lines.push(
      "",
      pending.options.length > 0
        ? "Reply with a number to pick a choice, form <field>=<value> for text, form submit, or form cancel."
        : "Reply form <field>=<value> to answer, form submit, or form cancel.",
    )
    return lines.join("\n")
  }

  /** Re-render the card in place after a selection (or say one line). */
  private async refreshFormCard(
    adapter: Adapter,
    room: RoomRow,
    pending: PendingForm,
    confirmation: string,
  ): Promise<void> {
    if (pending.ref !== undefined && adapter.caps.edit === true) {
      try {
        await adapter.edit(roomRefOf(room), pending.ref, this.formText(pending))
        return
      } catch (error) {
        this.log("warn", "form card edit failed", { room: room.id, error: messageOf(error) })
      }
    }
    await this.sendText(adapter, roomRefOf(room), confirmation)
  }

  /** A button (`cmd:form:<token>`) or numbered text selection. */
  private async formSelect(adapter: Adapter, room: RoomRow, token: string): Promise<void> {
    const pending = this.forms.get(room.id)
    if (pending === undefined) {
      await this.sendText(adapter, roomRefOf(room), "That form is no longer open.")
      return
    }
    const choice = pending.tokens.get(token)
    if (choice === undefined) {
      await this.sendText(adapter, roomRefOf(room), "That choice is no longer available.")
      return
    }
    this.formSetAnswer(pending, choice.field, choice.value)
    await this.formAdvance(adapter, room, pending, false)
  }

  private async numberedFormSelection(
    adapter: Adapter,
    room: RoomRow,
    text: string,
  ): Promise<boolean> {
    const pending = this.forms.get(room.id)
    if (pending === undefined || pending.delivered === false) return false
    const index = Number.parseInt(text, 10) - 1
    const choice = pending.options[index]
    if (choice === undefined) {
      await this.sendText(
        adapter,
        roomRefOf(room),
        `No option ${text} in this form — reply with one of the numbered choices.`,
      )
      return true
    }
    this.formSetAnswer(pending, choice.field, choice.value)
    await this.formAdvance(adapter, room, pending, false)
    return true
  }

  /** `form <field>=<value>`, `form submit`, `form cancel`. */
  private async formTextCommand(
    adapter: Adapter,
    room: RoomRow,
    text: string,
  ): Promise<void> {
    const pending = this.forms.get(room.id)
    if (pending === undefined) return
    const rest = text.replace(/^form\b/i, "").trim()
    if (rest === "" || rest.toLowerCase() === "help") {
      await this.sendText(adapter, roomRefOf(room), this.formText(pending))
      return
    }
    if (rest.toLowerCase() === "cancel") {
      this.clearPendingForm(pending)
      await this.sendText(adapter, roomRefOf(room), "form cancelled — nothing was sent.")
      return
    }
    if (rest.toLowerCase() === "submit") {
      await this.formAdvance(adapter, room, pending, true)
      return
    }

    const match = /^(.+?)(?:\s*=\s*|\s+)([\s\S]+)$/.exec(rest)
    if (match === null) {
      await this.sendText(adapter, roomRefOf(room), "Use form <field>=<value> (or form <field> <value>).")
      return
    }
    const wanted = match[1]!.trim()
    const raw = match[2]!.trim()
    const fieldIndex = /^\d+$/.test(wanted) ? Number.parseInt(wanted, 10) - 1 : -1
    const field =
      fieldIndex >= 0
        ? pending.form.fields[fieldIndex]
        : pending.form.fields.find(
            (candidate) =>
              candidate.key.toLowerCase() === wanted.toLowerCase() ||
              formFieldTitle(candidate).toLowerCase() === wanted.toLowerCase(),
          )
    if (field === undefined) {
      await this.sendText(
        adapter,
        roomRefOf(room),
        `No field "${clipLabel(wanted, 40)}" in this form.`,
      )
      return
    }
    const parsed = formParseValue(field, raw)
    if (!parsed.ok) {
      await this.sendText(adapter, roomRefOf(room), `⚠ ${parsed.error}`)
      return
    }
    this.formSetAnswer(pending, field, parsed.value)
    await this.formAdvance(adapter, room, pending, false)
  }

  private formSetAnswer(pending: PendingForm, field: FormField, value: unknown): void {
    if (field.type === "multiselect") {
      const current = Array.isArray(pending.answer[field.key])
        ? [...(pending.answer[field.key] as unknown[])]
        : []
      const at = current.findIndex((entry) => JSON.stringify(entry) === JSON.stringify(value))
      if (at >= 0) current.splice(at, 1)
      else current.push(value)
      pending.answer[field.key] = current
    } else {
      pending.answer[field.key] = value
    }
    if (this.forms.get(pending.roomID) === pending) this.persistPendingForm(pending)
  }

  /**
   * After one answer: refresh the card, and submit as soon as the form is
   * complete (every required field answered; a multi-field form also wants its
   * optional fields or an explicit `form submit`).
   */
  private async formAdvance(
    adapter: Adapter,
    room: RoomRow,
    pending: PendingForm,
    force: boolean,
  ): Promise<void> {
    const confirmation = Object.keys(pending.answer)
      .map((key) => {
        const field = pending.form.fields.find((candidate) => candidate.key === key)
        return `${field === undefined ? key : formFieldTitle(field)} → ${formValueLabel(pending.answer[key])}`
      })
      .join("\n")
    await this.refreshFormCard(adapter, room, pending, confirmation === "" ? "✓" : confirmation)

    const fields = pending.form.fields
    const missingRequired = fields.some(
      (field) => field.required === true && !formHasAnswer(pending.answer[field.key]),
    )
    if (missingRequired) return
    const unanswered = fields.filter((field) => !formHasAnswer(pending.answer[field.key]))
    if (!force && fields.length > 1 && unanswered.length > 0) return

    await this.submitForm(adapter, room, pending)
  }

  private async submitForm(
    adapter: Adapter,
    room: RoomRow,
    pending: PendingForm,
  ): Promise<void> {
    if (pending.submitted) return
    pending.submitted = true
    const title = pending.form.title
    try {
      await this.engine.formReply(pending.sessionID, pending.form.id, pending.answer)
      this.clearPendingForm(pending, false)
      await this.sendText(adapter, roomRefOf(room), `✅ ${title} sent.`)
      this.log("info", "form answered", {
        bot: pending.bot,
        room: room.id,
        session: pending.sessionID,
        form: pending.form.id,
        fields: Object.keys(pending.answer),
      })
    } catch (error) {
      pending.submitted = false
      await this.sendText(adapter, roomRefOf(room), `⚠ form reply failed: ${messageOf(error)}`)
      this.log("warn", "form reply failed", {
        room: room.id,
        form: pending.form.id,
        error: messageOf(error),
      })
    }
  }

  private formReplied(room: RoomRow, data: FormRepliedData): void {
    const pending = this.forms.get(room.id)
    if (pending === undefined || pending.form.id !== data.id) return
    this.clearPendingForm(pending)
    this.log("info", "form confirmed by the engine", { room: room.id, form: data.id })
  }

  private async formCancelled(
    adapter: Adapter,
    room: RoomRow,
    data: FormCancelledData,
  ): Promise<void> {
    const pending = this.forms.get(room.id)
    if (pending === undefined || pending.form.id !== data.id) return
    this.clearPendingForm(pending)
    this.log("info", "form cancelled", { room: room.id, form: data.id })
    await this.sendText(adapter, roomRefOf(room), "form cancelled — nothing was sent.")
  }

  private async expireForm(room: RoomRow, pending: PendingForm): Promise<void> {
    if (this.forms.get(room.id) !== pending) return
    this.clearPendingForm(pending)
    this.log("warn", "form expired", { room: room.id, form: pending.form.id })
    await this.sendText(this.adapterOf(room.adapter), roomRefOf(room), "⏱ form expired — nothing was sent.")
  }

  private clearPendingForm(pending: PendingForm, stopTimer = true): void {
    if (stopTimer && pending.timer !== null) clearTimeout(pending.timer)
    pending.timer = null
    if (pending.retryTimer !== null && pending.retryTimer !== undefined) {
      clearTimeout(pending.retryTimer)
    }
    pending.retryTimer = null
    pending.tokens.clear()
    if (this.forms.get(pending.roomID) === pending) {
      this.forms.delete(pending.roomID)
      this.store.metaDelete(`form:${pending.roomID}`)
    }
  }

  /** The timer fired: deny the ask at the engine and say so in the room. */
  private async expireAsk(
    sessionID: string,
    room: RoomRow,
    ask: PermissionAsk,
    minutes: number,
  ): Promise<void> {
    if (this.shuttingDown) return
    const current = this.asks.get(ask.id)
    if (
      current === undefined ||
      current.answering === true ||
      current.sessionID !== sessionID ||
      current.roomID !== room.id
    ) {
      return
    }
    if (current.timer !== null) clearTimeout(current.timer)
    current.timer = null
    const retryDelays = [150, 400]
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) {
        await sleep(retryDelays[attempt - 1] ?? 400)
        if (this.asks.get(ask.id) !== current) return
        if (askIsAnswering(current) || current.timer !== null) return
      }
      if (this.asks.get(ask.id) !== current) return
      if (askIsAnswering(current) || current.timer !== null) return
      if (this.shuttingDown) return
      current.answering = true
      current.expiring = true
      let succeeded = false
      try {
        await this.engine.permissionReply(sessionID, ask.id, "reject", "approval timed out")
        succeeded = true
      } catch (error) {
        lastError = error
        this.log("warn", "approval timeout reply failed", {
          session: sessionID,
          ask: ask.id,
          attempt: attempt + 1,
          error: messageOf(error),
        })
      } finally {
        current.answering = false
        current.expiring = false
      }
      const queued = current.queuedAnswer
      current.queuedAnswer = null
      if (succeeded) {
        if (this.asks.get(ask.id) === current) {
          this.clearAskTimers(current)
          this.asks.delete(ask.id)
        }
        this.releaseNumberedAsk(room.id, ask.id)
        await this.sendText(
          this.adapterOf(room.adapter),
          roomRefOf(room),
          "⏱ approval timed out — denied.",
        )
        this.log("warn", "approval timed out; denied", {
          session: sessionID,
          ask: ask.id,
          minutes,
        })
        return
      }
      if (queued !== undefined && queued !== null) {
        if (this.asks.get(ask.id) === current) {
          await this.approvalReply(
            queued.adapter,
            queued.room,
            ask.id,
            queued.decision,
            queued.confirmation,
            queued.reason,
          )
        }
        return
      }
      if (this.asks.get(ask.id) !== current) return
    }
    if (this.asks.get(ask.id) !== current) return
    if (this.shuttingDown) return
    current.answering = true
    current.expiring = true
    let state: "gone" | "open" | "unknown"
    try {
      state = await this.askStateAtEngine(sessionID, ask.id)
    } finally {
      current.answering = false
      current.expiring = false
    }
    const queuedAfterProbe = current.queuedAnswer
    current.queuedAnswer = null
    if (this.asks.get(ask.id) !== current) return
    if (state === "gone") {
      this.clearAskTimers(current)
      this.asks.delete(ask.id)
      this.releaseNumberedAsk(room.id, ask.id)
      await this.sendText(
        this.adapterOf(room.adapter),
        roomRefOf(room),
        "⏱ approval timed out — denied.",
      )
      this.log("warn", "approval timed out; denied", {
        session: sessionID,
        ask: ask.id,
        minutes,
      })
      return
    }
    if (queuedAfterProbe !== undefined && queuedAfterProbe !== null) {
      await this.approvalReply(
        queuedAfterProbe.adapter,
        queuedAfterProbe.room,
        ask.id,
        queuedAfterProbe.decision,
        queuedAfterProbe.confirmation,
        queuedAfterProbe.reason,
      )
      return
    }
    const sendRoom = current.room ?? this.store.roomGet(current.roomID) ?? room
    if (current.timeoutWarned !== true) {
      const sent = await this.sendText(
        this.adapterOf(sendRoom.adapter),
        roomRefOf(sendRoom),
        "⚠ could not close that approval — it is still open, so you can still answer it.",
      )
      if (sent?.ok === true) current.timeoutWarned = true
    }
    if (this.asks.get(ask.id) !== current || askIsAnswering(current) || current.timer !== null) return
    if (current.timer !== null) clearTimeout(current.timer)
    const timer = setTimeout(() => {
      current.timer = null
      void this.expireAsk(sessionID, sendRoom, ask, minutes)
    }, this.timeoutRetryDelayMs)
    timer.unref()
    current.timer = timer
    this.log("warn", "approval timeout failed; will retry", {
      session: sessionID,
      ask: ask.id,
      error: lastError === undefined ? null : messageOf(lastError),
    })
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  private async command(
    msg: Inbound,
    adapter: Adapter,
    room: RoomRow,
    text: string,
  ): Promise<InboundOutcome | void> {
    // Never act on the row route() read before its awaits: a /resume or a
    // reactive move may have changed this lane in the meantime.
    room = this.store.roomGet(room.id) ?? room
    const roomRef = roomRefOf(room)
    const bot = room.bot_name

    // First token after "/" is the name (case-insensitive), the rest of the
    // line is the argument text, trimmed. `/review since main` → name
    // "review", args "since main".
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text)
    const name = (match?.[1] ?? "").toLowerCase()
    const args = (match?.[2] ?? "").trim()

    switch (name) {
      case "help":
        await this.sendText(adapter, roomRef, await this.helpText(bot, adapter))
        // Keep the platform's own "/" menu in step with the engine's command
        // list (it changes as plugins/skills come and go at a bot home).
        if (adapter.setCommands !== undefined) {
          void adapter.setCommands(await this.commandMenu(bot, adapter)).catch(() => {})
        }
        return

      case "new": {
        // Deferred creation: no session exists until the next message, so no
        // empty "task" session is left behind and the title comes from what
        // the user actually says. /anchor cancels the queue. The queue flag is
        // set before any engine await so a rapid next message cannot race it.
        this.store.roomSetPendingNew(room.id, true)
        // The state effect is already in place; the next lane message may
        // follow the flag while the label lookup finishes.
        this.markLaneHandoff(msg)
        const nextModel = (await this.creationModelFor(bot)) ?? null
        const nextLabel =
          nextModel === null ? "engine default" : `${nextModel.providerID}/${nextModel.id}`
        await this.sendText(
          adapter,
          roomRef,
          `Fresh session queued — your next message starts it, and its title comes from that message. model: ${nextLabel} (your last /models pick carries over as the default). /anchor cancels and opens the bot's anchor.`,
        )
        return
      }

      case "anchor": {
        if (room.kind !== "dm") {
          const roomSession = room.anchor_session_id
          // The bot's anchor is private even when it was recorded as this room's home.
          const isPrivate = roomSession === (this.store.anchorGet(bot)?.session_id ?? null)
          if (roomSession === null || roomSession === "" || isPrivate) {
            await this.sendText(
              adapter,
              roomRef,
              "No session here yet — send me a message first and I'll create one.",
            )
            return
          }
          this.store.roomSetPendingNew(room.id, false)
          this.stopMirrorInRoom(room.id, roomSession)
          this.takeSession(room, roomSession)
          this.store.currentBindingSet(bot, roomSession, "anchor")
          await this.syncRoomCard(this.store.roomGet(room.id) ?? room, roomSession)
          await this.sendText(
            adapter,
            roomRef,
            `Back on this room's session (${shortID(roomSession)}) — one continuous conversation.`,
          )
          this.syncTopicTitle(room, roomSession, 1)
          this.maybeMirrorRunning(this.store.roomGet(room.id) ?? room, roomSession)
          return
        }

        let anchorID: string
        try {
          anchorID = await this.ensureBotAnchor(bot)
        } catch (error) {
          await this.sendText(
            adapter,
            roomRef,
            `⚠ could not open ${bot}'s anchor: ${messageOf(error)}`,
          )
          return
        }
        const current = this.store.roomGet(room.id) ?? room
        this.store.roomSetPendingNew(current.id, false)
        if (current.active_session_id === anchorID) {
          await this.sendText(
            adapter,
            roomRef,
            `Already on ${bot}'s anchor (${shortID(anchorID)}) — one continuous conversation.`,
          )
          return
        }
        this.stopMirrorInRoom(current.id, anchorID)
        this.takeSession(current, anchorID)
        this.store.currentBindingSet(bot, anchorID, "anchor")
        await this.syncRoomCard(this.store.roomGet(current.id) ?? current, anchorID)
        await this.sendText(
          adapter,
          roomRef,
          `Back on ${bot}'s anchor (${shortID(anchorID)}) — one continuous conversation.`,
        )
        this.syncTopicTitle(current, anchorID, 1)
        this.maybeMirrorRunning(this.store.roomGet(current.id) ?? current, anchorID)
        return
      }

      case "resume":
      case "sessions": {
        const target = args.trim()
        if (adapter.caps.keyboards === true) {
          // Telegram: one command under two names. /sessions <n> switches,
          // /sessions page <n> pages; bare opens the picker on page 1.
          if (target === "") {
            await this.listSessions(adapter, room, roomRef, 0)
            return
          }
          if (target.toLowerCase() === "all") {
            await this.listSessions(adapter, room, roomRef, 0, true)
            return
          }
          const pageMatch = /^page\s+(\d+)$/i.exec(target)
          if (pageMatch !== null) {
            const requested = Number.parseInt(pageMatch[1]!, 10)
            const page = Number.isFinite(requested) && requested > 0 ? requested - 1 : 0
            await this.listSessions(adapter, room, roomRef, page)
            return
          }
          await this.switchLaneTo(adapter, room, roomRef, target)
          return
        }
        if (name === "resume") {
          if (target === "") await this.listSessions(adapter, room, roomRef, 0)
          else await this.switchLaneTo(adapter, room, roomRef, target)
          return
        }
        const raw = target.toLowerCase()
        if (raw === "all") {
          await this.listSessions(adapter, room, roomRef, 0, true)
          return
        }
        const requested = Number.parseInt(raw, 10)
        const page = Number.isFinite(requested) && requested > 0 ? requested - 1 : 0
        await this.listSessions(adapter, room, roomRef, page)
        return
      }

      case "more": {
        if (adapter.caps.keyboards !== true) {
          await this.nativeCommand(msg, adapter, room, name, args)
          return
        }
        await this.showMoreMenu(adapter, room, roomRef)
        return
      }

      case "disconnect": {
        await this.disconnect(adapter, room, roomRef, args)
        return
      }

      case "bot":
      case "use": {
        await this.switchBot(adapter, room, roomRef, args)
        return
      }

      case "approve": {
        const askID = args.trim() || this.newestAskForRoom(room.id)
        if (askID === null) {
          await this.sendText(adapter, roomRef, "Nothing is awaiting an approval in this lane.")
          return
        }
        await this.approvalReply(adapter, room, askID, "once", "✅ approved")
        return
      }

      case "deny": {
        const askID = this.newestAskForRoom(room.id)
        if (askID === null) {
          await this.sendText(adapter, roomRef, "Nothing is awaiting an approval in this lane.")
          return
        }
        const reason = args.trim() === "" ? null : args.trim()
        await this.approvalReply(
          adapter,
          room,
          askID,
          "reject",
          reason === null ? "🚫 denied" : `🚫 denied — ${reason}`,
          reason,
        )
        return
      }

      case "models": {
        const requested = Number.parseInt(args.trim(), 10)
        const page = Number.isFinite(requested) && requested > 0 ? requested - 1 : 0
        await this.listModels(adapter, room, roomRef, page)
        return
      }

      case "compact": {
        const live = this.laneLiveSession(room)
        if (live === null) {
          await this.sendText(adapter, roomRef, "Nothing to compact yet.")
          return
        }
        if (this.compacting.has(live)) {
          await this.sendText(adapter, roomRef, "Already compacting; I'll tell you when it's done.")
          return
        }
        this.compacting.add(live)
        // Not awaited: the lane stays usable while the summary is written.
        void this.compactAndReport(adapter, roomRef, live).finally(() => this.compacting.delete(live))
        return
      }

      case "btw": {
        const question = args.trim()
        if (question === "") {
          await this.sendText(adapter, roomRef, "Use /btw <question>. It won't interrupt what I'm doing.")
          return
        }
        const live = this.laneLiveSession(room)
        if (live === null) {
          await this.sendText(adapter, roomRef, "No conversation here yet. Just send your question as a normal message.")
          return
        }
        if (await this.openSideThread(adapter, room, live, question)) return
        // No topics here, or no side threads in this engine: one plain answer.
        let text: string
        try {
          void Promise.resolve(adapter.typing?.(roomRef, true)).catch(() => {})
          const answer = await this.engine.generate(
            live,
            `${SIDE_QUESTION_RULES}\n\nSide question: ${question}`,
            AbortSignal.timeout(SIDE_QUESTION_TIMEOUT_MS),
          )
          text = answer === "" ? "⚠ /btw got no answer. Try asking again." : `💬 ${answer}`
        } catch (error) {
          text = `⚠ /btw failed: ${messageOf(error)}`
        }
        await this.sendText(adapter, roomRef, text)
        return
      }

      case "reflect": {
        const live = this.laneLiveSession(room)
        await this.reviewCommand(adapter, room, bot, live, "turn")
        return
      }

      case "review": {
        await this.listDraftsInChat(adapter, room, bot)
        return
      }

      case "curate": {
        const live = this.laneLiveSession(room)
        await this.reviewCommand(adapter, room, bot, live, "curator")
        return
      }

      case "policy": {
        const current = this.roomPolicy(room)
        const text = args.trim()
        if (text === "") {
          const lines = [
            `room: ${room.id} (${room.kind})`,
            `mention gate: ${this.mentionRequired(room) ? "on — only when addressed" : "off — answers every message"}`,
            `instructions: ${current.text === "" ? "none" : current.text}`,
            "",
            "Use /policy <text> to set guidance, /policy mention on|off, /policy off to clear.",
          ]
          await this.sendText(adapter, roomRef, lines.join("\n"))
          return
        }
        if (text === "off") {
          this.saveRoomPolicy(room, { text: "", mentionOnly: null })
          await this.sendText(adapter, roomRef, "Room policy cleared (mention gate falls back to the config default).")
          return
        }
        const mention = /^mention\s+(on|off)$/i.exec(text)
        if (mention !== null) {
          this.saveRoomPolicy(room, { text: current.text, mentionOnly: mention[1]!.toLowerCase() === "on" })
          await this.sendText(
            adapter,
            roomRef,
            mention[1]!.toLowerCase() === "on"
              ? "Mention gate on: I answer only when addressed here."
              : "Mention gate off: I answer every message in this room.",
          )
          return
        }
        this.saveRoomPolicy(room, { text, mentionOnly: current.mentionOnly })
        await this.sendText(adapter, roomRef, "Room policy saved; it rides every turn in this room.")
        return
      }

      case "proactive": {
        const action = args.trim().toLowerCase() || "status"
        if (action === "status") {
          await this.sendText(
            adapter,
            roomRef,
            `proactive messages: ${this.proactiveEnabled(bot) ? "on" : "off"} (this bot)`,
          )
          return
        }
        if (action === "on" || action === "off") {
          this.config.set("behavior.proactive", action === "on", { bot })
          await this.sendText(
            adapter,
            roomRef,
            action === "on"
              ? "Proactive messages on: I may message you when something is worth saying."
              : "Proactive messages off: I only answer, never initiate.",
          )
          return
        }
        await this.sendText(adapter, roomRef, "Use /proactive on | off | status.")
        return
      }

      case "fork": {
        const live = this.laneLiveSession(room)
        if (live === null) {
          await this.sendText(adapter, roomRef, "Nothing to fork yet — send a message first.")
          return
        }
        try {
          const forked = await this.engine.sessionFork(live)
          this.store.roomSetPendingNew(room.id, false)
          this.takeSession(room, forked.id)
          this.store.currentBindingSet(bot, forked.id, "task")
          // The original is displaced out of this lane (it may still live in
          // another); the copy now inherits this lane and needs its card.
          if (this.store.roomFindActive(live) === null) await this.clearRoomCard(live)
          await this.syncRoomCard(room, forked.id)
          const label = args.trim() === "" ? "" : ` "${args.trim()}"`
          await this.sendText(
            adapter,
            roomRef,
            `⑂ forked ${shortID(live)} → ${shortID(forked.id)}${label}. This lane now continues on the copy; the original is untouched.`,
          )
          this.syncTopicTitle(room, forked.id, 1)
        } catch (error) {
          await this.sendText(adapter, roomRef, `⚠ fork failed: ${messageOf(error)}`)
        }
        return
      }

      case "export": {
        const live = this.laneLiveSession(room)
        if (live === null) {
          await this.sendText(adapter, roomRef, "No session to export yet.")
          return
        }
        if (adapter.caps.fileOut !== true || typeof adapter.sendFile !== "function") {
          await this.sendText(adapter, roomRef, "This channel cannot receive files.")
          return
        }
        try {
          const messages = await this.engine.messagesAll(live)
          const payload = JSON.stringify({ session: live, exportedAt: new Date().toISOString(), messages }, null, 2)
          const file = new TextEncoder().encode(payload)
          const result = await adapter.sendFile(roomRef, {
            data: file,
            filename: `${live}.json`,
            mime: "application/json",
            caption: `session ${shortID(live)} · ${messages.length} messages`,
          })
          if (!result.ok) await this.sendText(adapter, roomRef, `⚠ export failed: ${result.error ?? "unknown"}`)
        } catch (error) {
          await this.sendText(adapter, roomRef, `⚠ export failed: ${messageOf(error)}`)
        }
        return
      }

      case "jobs": {
        const [first = "", second = ""] = args.trim().split(/\s+/)
        if (/^(pause|resume|run|delete)$/.test(first) && /^\d+$/.test(second)) {
          const job = splitJobs(await this.jobsFor(room)).live[Number(second) - 1]
          await this.sendText(
            adapter,
            roomRef,
            job === undefined ? "No job with that number. Send /jobs for the list." : await this.jobAction(job, first),
          )
          return
        }
        await this.listJobs(adapter, room, roomRef, 0, false)
        return
      }

      case "usage": {
        await this.sendText(adapter, roomRef, await this.usageText(room))
        return
      }

      case "learning": {
        const parts = args.trim().toLowerCase().split(/\s+/).filter((part) => part !== "")
        const asGlobal = parts.includes("global")
        const words = parts.filter((part) => part !== "global")
        const action = words[0] ?? "status"
        const argument = words[1] ?? ""
        const scope = asGlobal ? "global" : "this bot"
        if (action === "status") {
          const settings = this.learningSettings(bot)
          const running = this.reviewSessions.get(bot)
          const lines = [
            `automatic reviews: ${settings.enabled ? "on" : "off"} (${scope})`,
            `after ${settings.reviewEvery === 0 ? "never" : `${settings.reviewEvery} tool calls`}`,
            `review context: ${settings.mode === "fork" ? "fork of the session (cache-friendly)" : "transcript digest"}`,
            `auto-apply: ${settings.autoApply ? "on" : "off"} (${scope})`,
            `nightly curator: ${settings.curatorEnabled ? `${String(settings.curatorHour).padStart(2, "0")}:00` : "off"}`,
            running === undefined ? "running: none" : `running: review ${shortID(running)}`,
            "manual /reflect always works",
          ]
          await this.sendText(adapter, roomRef, lines.join("\n"))
          return
        }
        if (action === "stop") {
          const session = this.reviewSessions.get(bot)
          if (session === undefined) {
            await this.sendText(adapter, roomRef, "No review is running.")
            return
          }
          this.reviewAborts.get(bot)?.abort()
          try {
            await this.engine.interrupt(session)
          } catch (error) {
            this.log("warn", "review stop interrupt failed", { bot, session, error: messageOf(error) })
          }
          await this.sendText(adapter, roomRef, "⏹ stopping the running review.")
          return
        }
        if (action === "on" || action === "off") {
          const enabled = action === "on"
          this.config.set("learning.enabled", enabled, asGlobal ? {} : { bot })
          await this.sendText(
            adapter,
            roomRef,
            enabled
              ? `Automatic reviews on (${scope}).`
              : `Automatic reviews off (${scope}). /reflect still runs one on demand; /learning stop kills a running review.`,
          )
          return
        }
        if (action === "auto") {
          if (argument === "on" || argument === "off") {
            const enabled = argument === "on"
            this.config.set("learning.autoApply", enabled, asGlobal ? {} : { bot })
            await this.sendText(
              adapter,
              roomRef,
              enabled
                ? `Auto-apply on (${scope}): fresh skill drafts install as soon as a review finishes.`
                : `Auto-apply off (${scope}): drafts wait for /review.`,
            )
            return
          }
          await this.sendText(adapter, roomRef, "Use /learning auto on | off (add `global` for every bot).")
          return
        }
        if (action === "every") {
          const every = Number.parseInt(argument, 10)
          if (!/^\d+$/.test(argument) || every < 0) {
            await this.sendText(
              adapter,
              roomRef,
              "Use /learning every <n> — a whole number of tool calls, 0 = never (add `global` for every bot).",
            )
            return
          }
          this.config.set("learning.reviewEvery", every, asGlobal ? {} : { bot })
          await this.sendText(
            adapter,
            roomRef,
            every === 0
              ? `Automatic reviews off (${scope}): 0 = never. /reflect still runs one on demand.`
              : `Automatic reviews every ${every} tool calls (${scope}).`,
          )
          return
        }
        if (action === "mode") {
          if (argument === "fork" || argument === "digest") {
            this.config.set("learning.mode", argument, asGlobal ? {} : { bot })
            await this.sendText(
              adapter,
              roomRef,
              argument === "fork"
                ? `Review mode fork (${scope}): the conversation is forked, so the reviewer reads the real ` +
                    "session and the prompt cache survives. The curator still audits a fresh session."
                : `Review mode digest (${scope}): the reviewer reads a flattened transcript, not the session.`,
            )
            return
          }
          await this.sendText(
            adapter,
            roomRef,
            "Use /learning mode fork | digest (add `global` for every bot).",
          )
          return
        }
        if (action === "curator") {
          if (argument === "on" || argument === "off") {
            const enabled = argument === "on"
            this.config.set("learning.curator.enabled", enabled, asGlobal ? {} : { bot })
            await this.sendText(
              adapter,
              roomRef,
              enabled ? `Nightly curator on (${scope}).` : `Nightly curator off (${scope}).`,
            )
            return
          }
          if (/^\d+$/.test(argument)) {
            const hour = Number.parseInt(argument, 10)
            if (hour >= 0 && hour <= 23) {
              this.config.set("learning.curator.hour", hour, {})
              await this.sendText(
                adapter,
                roomRef,
                `Nightly curator at ${String(hour).padStart(2, "0")}:00 — global (the gateway runs one timer).`,
              )
              return
            }
          }
          await this.sendText(
            adapter,
            roomRef,
            "Use /learning curator on | off, or /learning curator <hour 0-23> — the hour is global.",
          )
          return
        }
        await this.sendText(
          adapter,
          roomRef,
          "Use /learning on | off | auto | every | mode | curator | stop | status (add `global` for every bot).",
        )
        return
      }

      case "undo": {
        await this.undoLastExchange(adapter, room, roomRef)
        return
      }

      case "verbose": {
        const parts = args.trim().toLowerCase().split(/\s+/).filter((part) => part !== "")
        const asGlobal = parts[0] === "global"
        const wanted = asGlobal ? (parts[1] ?? "") : (parts[0] ?? "")
        const current = this.verboseFor(bot)
        if (wanted === "") {
          const scope = this.verboseScope(bot)
          await this.sendText(
            adapter,
            roomRef,
            `verbose: ${current} (${scope})\n` +
              "/verbose off | tools | thoughts — this bot\n" +
              "/verbose global off | tools | thoughts — every bot",
          )
          return
        }
        const level: "off" | "tools" | "thoughts" | null =
          wanted === "off" || wanted === "none" || wanted === "quiet"
            ? "off"
            : wanted === "tools" || wanted === "on"
              ? "tools"
              : wanted === "thoughts" || wanted === "full" || wanted === "all"
                ? "thoughts"
                : null
        if (level === null) {
          await this.sendText(adapter, roomRef, "Use /verbose off, /verbose tools, or /verbose thoughts (add `global` for every bot).")
          return
        }
        try {
          if (asGlobal) this.config.set("verbose.level", level)
          else this.config.set("verbose.level", level, { bot })
        } catch (error) {
          await this.sendText(adapter, roomRef, `⚠ could not save: ${messageOf(error)}`)
          return
        }
        await this.sendText(
          adapter,
          roomRef,
          `verbose: ${level} (${asGlobal ? "global" : bot}) — takes effect on the next turn.`,
        )
        return
      }

      case "stop": {
        // Interrupt the lane's OWN live session only. Falling back to the
        // bot-wide binding here is how /stop in one chat killed another chat's
        // turn; `laneLiveSession` reads lane state, never the global pointer.
        const live = this.laneLiveSession(room)
        if (live === null) {
          await this.sendText(adapter, roomRef, "Nothing is running.")
          return
        }
        try {
          const interrupted = await this.engine.interrupt(live)
          this.log("info", "interrupt requested", {
            bot,
            session: live,
            interrupted,
          })
          await this.sendText(adapter, roomRef, "stopped")
        } catch (error) {
          await this.sendText(adapter, roomRef, `⚠ stop failed: ${messageOf(error)}`)
        }
        return
      }

      case "status": {
        await this.sendText(adapter, roomRef, await this.statusText(bot, room))
        return
      }

      case "":
        // A bare "/" is not a command; show the list instead of answering
        // "unknown command".
        await this.sendText(adapter, roomRef, await this.helpText(bot, adapter))
        return

      default:
        await this.nativeCommand(msg, adapter, room, name, args)
    }
  }

  /**
   * The platform's native command menu for one bot: our gateway commands
   * first, then the engine's commands at that bot's home, deduped (ours win).
   * Same union `/help` prints — this is just the form adapters register as a
   * real menu (`setMyCommands` for Telegram). Never throws; a dead engine
   * degrades the menu to the gateway commands.
   */
  async commandMenu(bot: string, adapter?: Adapter): Promise<CommandEntry[]> {
    const keyboards = adapter?.caps.keyboards === true
    const menu: CommandEntry[] = ourCommandsFor(adapter).map((entry) => ({
      name: entry.name,
      description: entry.description,
    }))
    const taken = new Set(menu.map((entry) => entry.name))
    // Telegram lists only `sessions`, but typed /resume still wins, so an
    // engine command named `resume` must not reappear in the menu or /help.
    if (keyboards) taken.add("resume")

    const native = await this.commandList(this.botHome(bot)).catch(() => [])
    for (const entry of native) {
      const name = entry.name.replace(/^\//, "").trim().toLowerCase()
      // Menu names are platform tokens, not prose: keep the safe shape only.
      if (!/^[a-z0-9_]{1,32}$/.test(name) || taken.has(name)) continue
      taken.add(name)
      const description =
        entry.description === undefined ? name : clipDescription(entry.description, 96)
      menu.push({ name, description: description.length < 3 ? name : description })
    }
    return menu
  }

  /**
   * `/help` — our gateway commands, then the engine's commands for this bot's
   * home (`GET /api/command`, same 60 s cache). Plain text on purpose: every
   * adapter renders it, and the whole message stays under ~3000 chars.
   */
  private async helpText(bot: string, adapter?: Adapter): Promise<string> {
    const lines = ["waseet — one gateway, your bots.", "", "commands:"]
    for (const entry of ourCommandsFor(adapter)) lines.push(`/${entry.name} — ${entry.description}`)

    const listed = await this.commandList(this.botHome(bot))
    const native =
      adapter?.caps.keyboards === true
        ? listed.filter((entry) => entry.name.replace(/^\//, "").trim().toLowerCase() !== "resume")
        : listed
    if (native.length > 0) {
      lines.push("", "native:")
      let used = lines.join("\n").length + 1
      let shown = 0
      for (const entry of native) {
        if (shown >= HELP_NATIVE_LIMIT) break
        const description = entry.description === undefined
          ? ""
          : clipDescription(entry.description, HELP_DESCRIPTION_LIMIT)
        const line = description === "" ? entry.name : `${entry.name} — ${description}`
        // Reserve room for the "+N more" line before adding another entry.
        if (used + line.length + 1 > HELP_MAX_CHARS - 24) break
        lines.push(line)
        used += line.length + 1
        shown += 1
      }
      const rest = native.length - shown
      if (rest > 0) lines.push(`+${rest} more`)
    }

    return lines.join("\n")
  }

  /**
   * The engine commands visible at a bot home, cached 60 s. Never throws: a
   * failed fetch is logged and yields `[]`, so a dead engine degrades the
   * slash surface to "unknown command" instead of failing ingress.
   *
   * Empty is not authoritative: a location the engine has not loaded yet
   * answers `[]` and fills in shortly after (verified against v2.4.5), so an
   * empty answer is retried briefly and cached for one second — never for the
   * full TTL, which would make a brand-new bot's first command look unknown.
   */
  private async commandList(home: string, refresh = false): Promise<EngineCommandInfo[]> {
    const cached = this.commandCache.get(home)
    if (!refresh && cached !== undefined) {
      const ttl = cached.ok
        ? cached.list.length === 0
          ? COMMANDS_EMPTY_TTL_MS
          : COMMANDS_TTL_MS
        : COMMANDS_FAILURE_TTL_MS
      if (Date.now() - cached.at < ttl) return cached.list
    }

    try {
      let list = await this.engine.commands(home)
      for (const waitMs of COMMANDS_EMPTY_RETRY_MS) {
        if (list.length > 0) break
        await sleep(waitMs)
        list = await this.engine.commands(home)
      }
      this.commandCache.set(home, { at: Date.now(), ok: true, list })
      if (list.length === 0) {
        this.log("info", "engine command list is empty for this home", { home })
      }
      return list
    } catch (error) {
      this.log("warn", "engine command list unavailable", {
        home,
        error: messageOf(error),
      })
      this.commandCache.set(home, { at: Date.now(), ok: false, list: [] })
      return []
    }
  }

  /**
   * A slash command the engine owns. Found in the bot home's command list →
   * executed as a turn (below). Not found → one explicit reply; the raw text
   * is never handed to the model, so a typo cannot start a conversation.
   *
   * A miss refreshes the cached list once before refusing: command
   * registration is eventually consistent per location, so a snapshot taken
   * before a `command.updated` reload must not make a real command look
   * unknown. A genuine typo costs one extra GET.
   */
  private async nativeCommand(
    msg: Inbound,
    adapter: Adapter,
    room: RoomRow,
    name: string,
    args: string,
  ): Promise<void> {
    const home = this.botHome(room.bot_name)
    let found = (await this.commandList(home)).find(
      (entry) => entry.name.toLowerCase() === name,
    )
    if (found === undefined) {
      found = (await this.commandList(home, true)).find(
        (entry) => entry.name.toLowerCase() === name,
      )
    }
    if (found === undefined) {
      await this.sendText(
        adapter,
        roomRefOf(room),
        `Unknown command \`${name}\`. Send /help to see what's available.`,
      )
      return
    }
    await this.commandTurn(msg, room, found.name, args)
  }

  /**
   * One engine command as one turn: same ledger (idempotent sha256 obligation),
   * same renderer, same gap verification as a conversation turn — only the
   * sender differs (the engine's command route instead of a prompt).
   *
   * Commands are SERIALISED, never steered. A command that arrives while a
   * turn is live is queued behind it (`enqueueTurn`) and runs as its own turn
   * with its own renderer, because a command is an instruction ("run review
   * now"), not a remark to fold into the answer in flight. The five native
   * commands above stay immediate by never entering this path, which is what
   * keeps `/stop` able to reach a live run.
   */
  private async commandTurn(
    msg: Inbound,
    room: RoomRow,
    name: string,
    args: string,
  ): Promise<void> {
    const bot = room.bot_name
    // A native command runs in the lane's current session; only a real message
    // starts the session queued by /new.
    let sessionID = await this.sessionForRoom(bot, room, false)
    // Re-read after the await (S2): the lane may have been switched meanwhile.
    room = this.store.roomGet(room.id) ?? room
    if (
      room.active_session_id !== null &&
      room.active_session_id !== "" &&
      room.active_session_id !== sessionID
    ) {
      sessionID = room.active_session_id
    }
    // Durable room card, same as a conversation turn; deduped, so a command
    // does not re-PUT an unchanged card.
    await this.syncRoomCard(room, sessionID)
    const obligationID = this.stageObligation(room, msg, bot, sessionID)

    let settle: () => void = () => {}
    const done = new Promise<void>((resolve) => {
      settle = resolve
    })
    const state: ActiveTurn = {
      obligations: new Set([obligationID]),
      gap: false,
      done,
      roomID: room.id,
      adapter: this.adapterOf(room.adapter),
      ended: false,
      channelSentRooms: new Set<string>(),
    }
    // The turn queue keeps the order from here; the lane must stay usable.
    this.markLaneHandoff(msg)
    try {
      await this.enqueueTurn(sessionID, async () => {
        // Claimed only once the turn actually starts: while queued behind a
        // live turn, `active` must keep pointing at that turn so a concurrent
        // inbound steers into the running renderer, not into this command.
        this.active.set(sessionID, state)
        try {
          await this.runTurn(
            sessionID,
            room,
            bot,
            state,
            async () => {
              await this.engine.commandExecute(sessionID, name, args)
              // The obligation recovers the reply; replaying would run it twice.
              this.markPromptAdmitted(msg)
              const row = this.inboundRows.get(this.inboundKey(msg))
              if (row !== undefined) this.store.inboundQueueDelete(row.seq)
            },
            { watchdogMs: COMMAND_TURN_TIMEOUT_MS },
          )
        } finally {
          if (this.active.get(sessionID) === state) this.active.delete(sessionID)
        }
      })
    } finally {
      settle()
    }

    this.rememberRoom(sessionID, room)
  }

  /**
   * The session a lane talks to, birthing one on first contact.
   *
   * - A lane with an active session keeps it.
   * - A DM's main lane (no thread) falls back to the bot's anchor, so the
   *   original private conversation keeps its one continuous life.
   * - Every other lane — a topic, or a group/bot-room main lane — owns its
   *   session, so two rooms never share a transcript. `/resume` can still move
   *   any session between lanes atomically; lanes are routing, not ownership.
   */
  private async sessionForRoom(
    bot: string,
    room: RoomRow,
    consumePending = true,
  ): Promise<string> {
    // Two inbounds can land in a fresh lane milliseconds apart (Telegram
    // delivers a service message plus the real one). Without single-flight
    // both see "no active session" and birth two sessions for one lane — the
    // observed double reply with two titles.
    const inflight = this.laneBirths.get(room.id)
    if (inflight !== undefined) return await inflight
    const birth = this.birthLaneSession(bot, room, consumePending)
    this.laneBirths.set(room.id, birth)
    try {
      return await birth
    } finally {
      this.laneBirths.delete(room.id)
    }
  }

  private async birthLaneSession(
    bot: string,
    staleRoom: RoomRow,
    consumePending: boolean,
  ): Promise<string> {
    // `route()` read its row before this lane could be switched. Re-read, and
    // re-read again after every engine await, so a move is never overwritten
    // by a birth that started earlier.
    let room = this.store.roomGet(staleRoom.id) ?? staleRoom

    // `/new` queues a fresh session instead of creating an empty one: the
    // session is born on the first real message, untitled, so the engine names
    // it after that message. A command turn does not consume the queue.
    if ((room.pending_new ?? 0) === 1 && consumePending) {
      const created = await this.engine.sessionCreate({
        agent: `waseet-${bot}`,
        model: await this.creationModelFor(bot),
        location: { directory: this.botHome(bot) },
      })
      room = this.store.roomGet(room.id) ?? room
      const previous = room.active_session_id
      this.stopMirrorInRoom(room.id, created.id)
      this.store.roomSetPendingNew(room.id, false)
      this.store.roomTakeSession(created.id, room.id)
      this.store.currentBindingSet(bot, created.id, "task")
      // The session this lane replaced is out of every lane now: no stale card.
      if (previous !== null && previous !== "" && this.store.roomFindActive(previous) === null) {
        await this.clearRoomCard(previous)
      }
      await this.flushBusNotes(bot, created.id)
      this.log("info", "queued session started", { bot, session: created.id, room: room.id })
      return created.id
    }

    const active = room.active_session_id
    if (active !== null && active !== "") return active

    // A lane whose session was moved elsewhere falls back to its own anchor
    // before anything is created — lanes keep their life when a session
    // leaves. If another lane is currently using that anchor, this lane cannot
    // re-adopt it without breaking single occupancy: it starts a new life.
    const laneAnchor = room.anchor_session_id
    if (laneAnchor !== null && laneAnchor !== "") {
      if (this.laneMayTake(room, laneAnchor)) {
        this.takeSession(room, laneAnchor)
        // Moving the anchor into this lane re-homes it: refresh its card so it
        // no longer describes the lane it came from.
        await this.syncRoomCard(room, laneAnchor)
        await this.flushBusNotes(bot, laneAnchor)
        return laneAnchor
      }
      this.log("info", "lane anchor is live in another lane; birthing a replacement", {
        bot,
        room: room.id,
        anchor: laneAnchor,
      })
    }

    const home = this.botHome(bot)
    let sessionID: string
    let createdHere = false
    // A DM's main lane funnels into the bot anchor (§0): one continuous
    // conversation across private chats. Every other lane — a topic, or a
    // group/bot-room main lane — owns its session, so two rooms can never
    // share one transcript.
    const dmMain = this.isMainDmLane(room)

    if (dmMain) {
      let anchor = this.store.anchorGet(bot)
      if (anchor === null) {
        const created = await this.engine.sessionCreate({
          title: `${bot} anchor`,
          agent: `waseet-${bot}`,
          model: await this.creationModelFor(bot),
          location: { directory: home },
        })
        // Two DM lanes can race to create the anchor; the first row written
        // wins so both lanes end up on the same session.
        anchor = this.store.anchorGet(bot)
        if (anchor === null) {
          this.store.botAdd(bot)
          anchor = this.store.anchorSet(bot, created.id)
          createdHere = true
          this.log("info", "anchor session created", { bot, session: anchor.session_id })
        } else if (anchor.session_id !== created.id) {
          // Lost the race: the winner's session is the anchor, and this empty
          // duplicate never becomes one.
          void this.engine.sessionArchive(created.id).catch(() => {})
        }
      }
      sessionID = anchor.session_id
    } else {
      // A topic lane is a lane, not a clone of the anchor: its own session so
      // several lanes can run at once. The title keeps it recognisable in
      // /resume and in the session list.
      const created = await this.engine.sessionCreate({
        agent: `waseet-${bot}`,
        model: await this.creationModelFor(bot),
        location: { directory: home },
      })
      sessionID = created.id
      createdHere = true
      this.log("info", "lane session created", {
        bot,
        session: sessionID,
        room: room.id,
        thread: room.thread_id,
      })
    }

    // /resume can move the bot anchor into a topic lane. A main DM lane must
    // then not point at it too (that is exactly the two-lanes-one-transcript
    // leak); it gets its own session instead.
    if (!this.laneMayTake(room, sessionID)) {
      const created = await this.engine.sessionCreate({
        agent: `waseet-${bot}`,
        model: await this.creationModelFor(bot),
        location: { directory: home },
      })
      this.log("info", "anchor is live in another lane; birthing a lane session", {
        bot,
        room: room.id,
        anchor: sessionID,
        session: created.id,
      })
      sessionID = created.id
      createdHere = true
    }

    // Someone switched this lane while the engine was creating. That explicit
    // choice wins; the fresh session stays unbound (and is archived when this
    // birth created it, so it never shows up as a mystery in /sessions). A
    // freshly created bot anchor is kept, not archived: it is shared state.
    room = this.store.roomGet(room.id) ?? room
    const switched = room.active_session_id
    if (switched !== null && switched !== "" && switched !== sessionID) {
      this.log("warn", "lane was switched during birth; keeping the lane's session", {
        bot,
        room: room.id,
        created: sessionID,
        kept: switched,
      })
      const isBotAnchor = sessionID === (this.store.anchorGet(bot)?.session_id ?? null)
      if (createdHere && !isBotAnchor) {
        void this.engine.sessionArchive(sessionID).catch(() => {})
      }
      await this.flushBusNotes(bot, switched)
      return switched
    }

    this.store.roomSetAnchor(room.id, sessionID)
    this.takeSession(room, sessionID)
    this.store.currentBindingSet(bot, sessionID, "anchor")
    await this.flushBusNotes(bot, sessionID)
    return sessionID
  }

  /**
   * Ledger first, then claim: from here on a crash is visible instead of
   * silent (§4). Also hands any crash leftovers picked up by the claim to
   * recovery. Returns the obligation id this inbound owes.
   */
  private stageObligation(
    room: RoomRow,
    msg: Inbound,
    bot: string,
    sessionID: string,
  ): string {
    const obligationID = sha256Hex(`${room.adapter}:${room.id}:${msg.msgRef.id}`)
    this.store.obligationEnqueue(
      room.adapter,
      room.id,
      { bot, session_id: sessionID, room_id: room.id },
      obligationID,
    )
    const claimed = this.store.obligationClaim(process.pid, this.startedAt)
    const owed = claimed.find((row) => row.obligation_id === obligationID)

    // The claim also picks up crash leftovers; hand those to recovery rather
    // than leaving them owned and forgotten.
    const strays = claimed.filter((row) => row.obligation_id !== obligationID)
    if (strays.length > 0) {
      this.registerRecoveryRows(strays)
      if (this.recoveryStarted) void this.startRecovery()
    }

    if (owed === undefined) {
      this.log("warn", "obligation was not claimable; delivering anyway", {
        obligation: obligationID,
      })
    }
    return obligationID
  }

  /**
   * A DM's main lane (the chat itself, no topic). The bot anchor is shared
   * across these on purpose (§0/§3), so it is the one lane where a session may
   * be pointed at from more than one room. Everything else is single-occupancy.
   */
  private isMainDmLane(room: RoomRow): boolean {
    return (
      room.kind === "dm" &&
      (room.thread_id === null || room.thread_id === undefined || room.thread_id === "")
    )
  }

  /**
   * A lane may take `sessionID` when no other lane holds it. The one exception
   * is the documented DM funnel: main lanes of private chats share the bot
   * anchor (§0). A topic lane holding it always blocks, because /resume may
   * deliberately move the anchor into a topic.
   */
  private laneMayTake(room: RoomRow, sessionID: string): boolean {
    const owner = this.store.roomFindActive(sessionID)
    if (owner === null || owner.id === room.id) return true
    return this.isMainDmLane(room) && this.isMainDmLane(owner)
  }

  /**
   * The session a lane is talking to right now — lane state only. The bot's
   * `bindings` row is deliberately not consulted: one lane's global pointer is
   * exactly how a turn used to land in another conversation (§3 isolation).
   * After `/disconnect` the lane has no live session until its next birth; it
   * must not fall back to the bot anchor here (that is what made /stop and
   * /status keep answering after a disconnect).
   */
  private laneLiveSession(row: RoomRow): string | null {
    const room = this.store.roomGet(row.id) ?? row
    if (room.active_session_id !== null && room.active_session_id !== "") {
      return room.active_session_id
    }
    const anchor = room.anchor_session_id
    if (anchor !== null && anchor !== "" && this.laneMayTake(room, anchor)) {
      return anchor
    }
    return null
  }

  /** Record which room a session last answered in (per session, not per bot). */
  private rememberRoom(sessionID: string, room: RoomRow): void {
    this.store.sessionLastRoomSet(sessionID, room.id)
    this.store.lastRoomSet(room.bot_name, room.id)
  }

  /**
   * Put `sessionID` in this lane, releasing it from any other lane first.
   * The bot anchor is the documented exception: a DM's main lane shares it
   * across private chats (§0), so it is pointed at without being released.
   */
  private takeSession(room: RoomRow, sessionID: string): void {
    const anchor = this.store.anchorGet(room.bot_name)?.session_id ?? null
    if (this.isMainDmLane(room) && anchor === sessionID && this.laneMayTake(room, sessionID)) {
      // The DM funnel: private-chat main lanes share the anchor. Reached only
      // while no topic lane owns it, so single occupancy still holds.
      this.stopMirrorInRoom(room.id, sessionID)
      this.store.roomSetActive(room.id, sessionID)
      return
    }
    const previousOwner = this.store.roomFindActive(sessionID)
    if (previousOwner !== null && previousOwner.id !== room.id) {
      this.stopMirrorInRoom(previousOwner.id, "")
    }
    this.stopMirrorInRoom(room.id, sessionID)
    this.store.roomTakeSession(sessionID, room.id)
  }

  /**
   * The compact room card: adapter, kind, chat ref, topic/thread, bot, and the
   * room policy line when it carries rules. Nothing else — no time, memory or
   * journal; prompts stay bare and this card rides a durable instruction entry.
   */
  private roomCard(room: RoomRow): string {
    const parts = [
      `adapter: ${room.adapter}`,
      `kind: ${room.kind}`,
      `chat: ${room.channel_ref}`,
    ]
    if (room.thread_id !== null && room.thread_id !== "") {
      const kind =
        room.thread_kind === null || room.thread_kind === "" ? "" : ` (${room.thread_kind})`
      parts.push(`topic: ${room.thread_id}${kind}`)
    }
    parts.push(`bot: ${room.bot_name}`)
    const policy = this.roomPolicy(room).text.trim()
    return `room — ${parts.join("; ")}${policy === "" ? "" : `; policy: ${policy}`}`
  }

  /**
   * PUT this session's room card under the instruction-entry key `room`.
   *
   * Called at lane birth, a move, `/resume` and `/anchor` — never on an
   * ordinary turn: an unchanged card is skipped, because every PUT makes the
   * engine append a "supersedes" notice to history. A foreign session carries
   * no card (the room is not its world). A failure is logged once and
   * degrades: `room_info` still answers, and a birth or turn never fails.
   */
  private async syncRoomCard(room: RoomRow, sessionID: string): Promise<void> {
    try {
      if (await this.isForeignSession(room.bot_name, sessionID)) {
        if (this.roomCards.has(sessionID)) await this.clearRoomCard(sessionID)
        return
      }
      const card = this.roomCard(room)
      if (this.roomCards.get(sessionID) === card) return
      await this.engine.instructionPut(sessionID, "room", card)
      this.roomCards.set(sessionID, card)
    } catch (error) {
      this.noteRoomCardDegraded(error)
    }
  }

  /**
   * Drain a bot's queued context notes into the target session's durable
   * instruction entry key `bus.notes`, then consume the queue (`noteTake`).
   * One PUT per delivery, never per turn; a later note PUT supersedes the
   * entry (the engine already announced the old batch at a step boundary).
   * A failure re-queues the notes and logs once per bot; it never fails a turn.
   */
  private async flushBusNotes(bot: string, sessionID: string): Promise<void> {
    const notes = this.store.noteTake(bot)
    if (notes.length === 0) return
    const value = notes.map((note) => ({ from: note.from_bot, text: note.text }))
    try {
      await this.engine.instructionPut(sessionID, "bus.notes", value)
      this.busNoteWarned.delete(bot)
    } catch (error) {
      for (const note of notes) this.store.noteAdd(bot, note.from_bot, note.text)
      if (!this.busNoteWarned.has(bot)) {
        this.busNoteWarned.add(bot)
        this.log("warn", "bus notes entry delivery failed; notes kept queued", {
          bot,
          session: sessionID,
          error: messageOf(error),
        })
      }
    }
  }

  /**
   * Remove a session's room card — one call is the whole contract. `/disconnect`
   * uses it, and any session losing its lane must not keep describing one.
   * The same move drops its `bus.notes` entry: a session with no lane carries
   * neither card nor notes. Never throws.
   */
  private async clearRoomCard(sessionID: string): Promise<void> {
    this.roomCards.delete(sessionID)
    try {
      await this.engine.instructionDelete(sessionID, "room")
    } catch (error) {
      this.noteRoomCardDegraded(error)
    }
    try {
      await this.engine.instructionDelete(sessionID, "bus.notes")
    } catch (error) {
      this.noteRoomCardDegraded(error)
    }
  }

  /** One warning, then silence: the entries route degrades to room_info. */
  private noteRoomCardDegraded(error: unknown): void {
    if (this.roomCardDegraded) return
    this.roomCardDegraded = true
    this.log("warn", "room card entries unavailable; room_info still answers", {
      error: messageOf(error),
    })
  }

  private async statusText(bot: string, room: RoomRow): Promise<string> {
    room = this.store.roomGet(room.id) ?? room
    const engine = await withTimeout(this.engine.info(), STATUS_TIMEOUT_MS, "engine info").then(
      (info) => `ok (${typeof info.version === "string" ? info.version : "unknown version"})`,
      (error: unknown) => `unreachable (${messageOf(error)})`,
    )
    const uptimeSec = Math.max(0, Math.round((Date.now() - Date.parse(this.startedAt)) / 1_000))
    const live = this.laneLiveSession(room)
    const lane =
      room.thread_id === null || room.thread_id === undefined
        ? "main lane"
        : `topic ${room.thread_id}${room.thread_kind === "dm" ? " (dm)" : ""}`
    const title = live === null ? null : await this.sessionTitle(live)

    // Everything below is one session read plus one cached HTTP call: the
    // numbers a session's own transcript already carries, and the account's
    // quota windows. A failure is a word, never an exception.
    const facts = live === null ? null : await this.sessionFacts(live)
    const account = await withTimeout(loadAccountUsage(), STATUS_TIMEOUT_MS * 4, "account usage").catch(
      (error: unknown) => ({ ok: false as const, error: messageOf(error), fetchedAt: Date.now() }),
    )

    const lines = [
      `bot: ${bot} · lane: ${lane}`,
      `session: ${live === null ? "none" : `${shortID(live)}${title === null ? "" : ` "${title}"`}`}`,
      ...((room.pending_new ?? 0) === 1 ? ["pending: next message starts a fresh session"] : []),
      `lane anchor: ${
        room.anchor_session_id === null ? "none" : shortID(room.anchor_session_id)
      } · anchor: ${this.store.anchorGet(bot) === null ? "none" : shortID(this.store.anchorGet(bot)!.session_id)}`,
      `room: ${room.adapter}:${room.channel_ref} (${room.kind})`,
    ]

    if (facts !== null) {
      lines.push(
        `model: ${facts.model}`,
        `created: ${stamp(facts.created)} · active: ${stamp(facts.updated)}`,
        `context: ${facts.context}`,
        `tokens: ${facts.tokens}`,
        `running: ${this.active.has(live!) ? "yes" : "no"}`,
      )
    }

    lines.push(
      `account: ${usageLine(account)}`,
      `engine: ${engine} · uptime: ${uptimeSec}s`,
    )
    return lines.join("\n")
  }

  /**
   * The per-session numbers `/status` prints: model route, stamps, context
   * occupancy and the token split with its cache hit rate. Every field is
   * optional — an engine that answers nothing degrades to `unknown`.
   */
  private async sessionFacts(sessionID: string): Promise<{
    model: string
    created: number
    updated: number
    context: string
    tokens: string
  }> {
    const info = await withTimeout(this.engine.sessionGet(sessionID), STATUS_TIMEOUT_MS, "session info").catch(
      () => null,
    )
    const usage = await withTimeout(this.engine.contextUsage(sessionID), STATUS_TIMEOUT_MS, "context usage").catch(
      () => null,
    )
    const tokens = info?.tokens
    const input = tokens?.input ?? 0
    const read = tokens?.cache.read ?? 0
    const billable = input + read
    const hitRate = billable > 0 ? Math.round((read / billable) * 100) : null
    // A session row can carry no model (it inherits the engine default); the
    // usage route names the model it actually ran on, so prefer that.
    const route = info?.model ?? usage?.window.model
    const model = route === undefined ? "unknown" : `${route.id} (${route.providerID})`
    const limit = usage?.window.limit ?? 0
    const total = usage?.estimatedTotal ?? 0
    const percent = limit > 0 ? ` (${Math.min(100, Math.round((total / limit) * 100))}%)` : ""
    return {
      model,
      created: info?.time.created ?? 0,
      updated: info?.time.updated ?? 0,
      context: limit > 0 ? `~${count(total)} / ${count(limit)}${percent}` : total > 0 ? `~${count(total)} tokens` : "unknown",
      tokens:
        `${count(tokens?.output)} out · ${count(input)} in · ` +
        `${count(read)} cached` +
        (hitRate === null ? "" : ` (${hitRate}% hit)`) +
        (tokens?.cache.write ? ` · ${count(tokens.cache.write)} written` : ""),
    }
  }

  // -------------------------------------------------------------------------
  // Learning loop — reviews, drafts, curator
  // -------------------------------------------------------------------------

  /** Global skill store: everything the owner runs reads this one. */
  private globalSkillsRoot(): string {
    const xdg = process.env.XDG_CONFIG_HOME
    const base = xdg !== undefined && xdg !== "" ? xdg : join(homedir(), ".config")
    return join(base, "opencode", "skills")
  }

  private draftPaths(bot: string): LearningPaths {
    return learningPaths(this.botHome(bot), this.globalSkillsRoot())
  }

  /** Room etiquette: free-form guidance for the model + the mention gate. */
  private roomPolicy(room: RoomRow): { text: string; mentionOnly: boolean | null } {
    const raw = room.policy_json
    if (raw === null || raw === "") return { text: "", mentionOnly: null }
    try {
      const parsed = JSON.parse(raw) as { text?: unknown; mentionOnly?: unknown }
      if (typeof parsed === "object" && parsed !== null) {
        return {
          text: typeof parsed.text === "string" ? parsed.text : "",
          mentionOnly: typeof parsed.mentionOnly === "boolean" ? parsed.mentionOnly : null,
        }
      }
    } catch {
      // A hand-written string is still valid guidance: show it to the model.
    }
    return { text: raw, mentionOnly: null }
  }

  private saveRoomPolicy(room: RoomRow, next: { text: string; mentionOnly: boolean | null }): void {
    const empty = next.text === "" && next.mentionOnly === null
    this.store.roomSetPolicy(room.id, empty ? null : JSON.stringify(next))
  }

  /** Groups: speak only when addressed, unless the room or config says otherwise. */
  private mentionRequired(room: RoomRow): boolean {
    if (room.kind !== "group") return false
    const roomPolicy = this.roomPolicy(room).mentionOnly
    if (roomPolicy !== null) return roomPolicy
    return this.config.get("groups.mentionOnly") !== false
  }

  private proactiveEnabled(bot: string): boolean {
    return this.config.getForBot("behavior.proactive", bot) !== false
  }

  private learningSettings(bot: string): LearningSettings {
    const number = (key: string, fallback: number): number => {
      const value = this.config.getForBot(`learning.${key}`, bot)
      return typeof value === "number" && Number.isFinite(value) ? value : fallback
    }
    const flag = (key: string, fallback: boolean): boolean => {
      const value = this.config.getForBot(`learning.${key}`, bot)
      return typeof value === "boolean" ? value : fallback
    }
    const hour = Math.min(23, Math.max(0, Math.round(number("curator.hour", 3))))
    const rawMode = this.config.getForBot("learning.mode", bot)
    return {
      enabled: flag("enabled", true),
      reviewEvery: Math.max(0, Math.round(number("reviewEvery", 10))),
      transcriptChars: Math.max(2000, Math.round(number("transcriptChars", 20_000))),
      timeoutSec: Math.max(30, Math.round(number("timeoutSec", 180))),
      autoApply: flag("autoApply", true),
      curatorEnabled: flag("curator.enabled", true),
      curatorHour: hour,
      mode: rawMode === "digest" ? "digest" : "fork",
      forkMaxTokens: Math.max(10_000, Math.round(number("forkMaxTokens", 250_000))),
    }
  }

  /**
   * The reviewer agent is generated next to the bot, with edits limited to
   * `drafts/`: a review can propose, never install.
   */
  private async ensureLearner(bot: string): Promise<string> {
    const agentId = `waseet-${bot}-reviewer`
    if (this.learnerReady.has(bot)) return agentId
    const result = ensureLearnerAgent(this.botHome(bot), bot, agentId)
    if (result.changed) this.log("info", "reviewer agent written", { bot, path: result.path })
    this.learnerReady.add(bot)
    return agentId
  }

  /** Engine messages → the reviewer's transcript (text + tool lines, no reasoning). */
  private digestOf(messages: EngineMessage[], maxChars: number): string {
    const rows: ReviewMessage[] = []
    for (const message of messages) {
      const role = message.type === "user" ? "user" : message.type === "assistant" ? "assistant" : null
      if (role === null) continue
      const texts: string[] = []
      const tools: string[] = []
      // A user message carries its text on the message itself; its `content`
      // array is empty (verified on the wire).
      const topText = typeof (message as unknown as { text?: unknown }).text === "string"
        ? (message as unknown as { text: string }).text
        : ""
      for (const part of message.content ?? []) {
        const record = part as {
          type?: string
          text?: string
          name?: string
          state?: { input?: unknown }
        }
        if (record.type === "text" && typeof record.text === "string" && record.text.trim() !== "") {
          texts.push(record.text)
        }
        if (record.type === "tool") {
          const name = typeof record.name === "string" && record.name !== "" ? record.name : "tool"
          const gist = this.toolGist(record.state?.input)
          tools.push(gist === "" ? name : `${name} · ${gist}`)
        }
      }
      const text = texts.length > 0 ? texts.join("\n\n").trim() : topText.trim()
      if (text === "" && tools.length === 0) continue
      rows.push({ role, text, tools })
    }
    return digestForReview(rows, maxChars)
  }

  private toolGist(input: unknown): string {
    if (typeof input !== "object" || input === null) return ""
    const fields = input as Record<string, unknown>
    for (const key of [
      "command",
      "description",
      "query",
      "path",
      "filePath",
      "url",
      "pattern",
      "prompt",
    ]) {
      const value = fields[key]
      if (typeof value === "string" && value.trim() !== "") {
        return value.replace(/\s+/g, " ").trim().slice(0, 80)
      }
    }
    return ""
  }

  /**
   * One review, in a session of its own at the bot home.
   *
   * Two shapes, one setting (`learning.mode`):
   *   • `fork` (default) — the finished conversation is forked, the session is
   *     fenced to `drafts/` with session-scoped permissions, and the review
   *     rules are appended to it. The reviewer reads the real context, and
   *     because agent, system prompt and every copied message are identical,
   *     the provider's prefix cache still hits: only the appended rules are new.
   *   • `digest` — a fresh session plus a flattened transcript, used for the
   *     curator (nothing to fork) and as the fallback when the source session is
   *     too large to duplicate.
   *
   * Either way the reviewer writes drafts under `drafts/`; auto-apply installs
   * the fresh ones and reports exactly what landed. The review session is
   * always deleted once the run is over (fork or digest, success or failure),
   * so the session list stays the owner's own conversations.
   */
  private async reviewNow(
    bot: string,
    sessionID: string | null,
    kind: "turn" | "curator",
    abort?: AbortController,
  ): Promise<ReviewOutcome> {
    const paths = this.draftPaths(bot)
    const settings = this.learningSettings(bot)
    let reviewSession: string | null = null
    try {
      const agentId = await this.ensureLearner(bot)
      // The fork needs the conversation and a context cheap enough to copy. The
      // fork itself is the first engine call, so it lands as soon after the
      // turn as possible (a later turn would change what is copied).
      const forking = await this.forkViable(sessionID, kind, settings)
      let messages: EngineMessage[] = []
      if (!forking && sessionID !== null && kind === "turn") {
        try {
          // Newest first, then reversed: the digest keeps the tail, so it must
          // be fed the tail. (The route's default order is oldest-first.)
          messages = (await this.engine.messages(sessionID, { limit: 60, order: "desc" })).reverse()
        } catch {
          messages = []
        }
      }
      const before = new Set(listDrafts(paths.home).map((draft) => draft.meta.id))
      const prompt = buildReviewPrompt({
        bot,
        agentId,
        home: paths.home,
        skills: listLibrary(paths),
        kind: forking ? "fork" : kind,
        transcript: forking ? "" : kind === "turn" ? this.digestOf(messages, settings.transcriptChars) : "",
      })
      let target: string
      if (forking && sessionID !== null) {
        const fork = await this.engine.sessionFork(sessionID)
        target = fork.id
        reviewSession = fork.id
        this.reviewSessions.set(bot, fork.id)
        // Fence the fork without touching its agent: session rules ride on top
        // of the agent's, so the system prompt — and the cache — stay intact.
        await this.engine.sessionPatch(fork.id, {
          title: `skill review · ${new Date().toISOString().slice(11, 16)}`,
          permissions: reviewSessionPermissions(paths.home),
        })
      } else {
        const created = await this.createReviewSession(paths.home, agentId)
        target = created.id
        reviewSession = created.id
        this.reviewSessions.set(bot, created.id)
      }
      await this.runReviewTurn(target, prompt, settings.timeoutSec * 1000, abort?.signal)
      const fresh = listDrafts(paths.home).filter((draft) => !before.has(draft.meta.id))
      if (fresh.length === 0) {
        // A review that drafted nothing must say so; anything else means the
        // reviewer answered the conversation instead of reviewing it.
        const ending = await this.reviewEnding(target)
        if (!ending.includes("Nothing to save")) {
          this.log("warn", "review did not report its outcome", {
            bot,
            kind,
            session: target,
            ending,
          })
        }
      }
      const applied: ReviewOutcome["applied"] = []
      const unapplied: Draft[] = []
      if (settings.autoApply) {
        for (const draft of fresh) {
          try {
            const result = approveDraft(paths, draft.meta.id)
            if (!result.ok || result.target === undefined) {
              this.log("warn", "auto-apply failed", {
                bot,
                draft: draft.meta.id,
                error: result.error ?? null,
              })
              unapplied.push(draft)
              continue
            }
            applied.push({
              name: draft.meta.name,
              action: draft.meta.action,
              tier: draft.meta.tier,
              reason: draft.meta.reason,
              files: draft.meta.files,
              target: result.target,
              archived: result.archived,
            })
          } catch (error) {
            this.log("warn", "auto-apply failed", {
              bot,
              draft: draft.meta.id,
              error: messageOf(error),
            })
            unapplied.push(draft)
          }
        }
      } else {
        unapplied.push(...fresh)
      }
      this.log("info", "skill review finished", {
        bot,
        kind,
        mode: forking ? "fork" : "digest",
        drafts: fresh.length,
        applied: applied.length,
        autoApplied: settings.autoApply,
        session: target,
      })
      return { drafts: unapplied, applied, error: null }
    } catch (error) {
      this.log("warn", "skill review failed", { bot, kind, error: messageOf(error) })
      return { drafts: [], applied: [], error: messageOf(error) }
    } finally {
      this.reviewSessions.delete(bot)
      if (reviewSession !== null) {
        // The review is over, so its session has no further use: forks and
        // digest sessions would otherwise pile up in /sessions next to the
        // owner's own lanes. Delete after success and failure alike.
        try {
          await this.engine.sessionDelete(reviewSession)
          this.log("info", "review session deleted", { bot, kind, session: reviewSession })
        } catch (error) {
          this.log("warn", "review session delete failed", {
            bot,
            kind,
            session: reviewSession,
            error: messageOf(error),
          })
        }
      }
    }
  }

  /**
   * Whether this review can fork the source session. A fork copies the whole
   * context, so a session close to the window is left to the digest path
   * instead of being doubled (and possibly compacted mid-review).
   */
  private async forkViable(
    sessionID: string | null,
    kind: "turn" | "curator",
    settings: LearningSettings,
  ): Promise<boolean> {
    if (kind !== "turn" || sessionID === null || settings.mode !== "fork") return false
    const usage = await this.engine.contextUsage(sessionID)
    if (usage === null) return true
    if (usage.estimatedTotal > settings.forkMaxTokens) {
      this.log("info", "skill review falls back to digest", {
        session: sessionID,
        estimatedTotal: usage.estimatedTotal,
        forkMaxTokens: settings.forkMaxTokens,
      })
      return false
    }
    return true
  }

  /** The newest assistant text of a review session, clipped — for the log. */
  private async reviewEnding(sessionID: string): Promise<string> {
    try {
      // Newest first: the last thing the reviewer said is the outcome line.
      const messages = await this.engine.messages(sessionID, { limit: 4, order: "desc" })
      for (const message of messages) {
        if (message.type !== "assistant") continue
        const texts: string[] = []
        for (const part of message.content ?? []) {
          const record = part as { type?: string; text?: string }
          if (record.type === "text" && typeof record.text === "string") texts.push(record.text)
        }
        const text = texts.join(" ").replace(/\s+/g, " ").trim()
        if (text !== "") return text.slice(0, 200)
      }
    } catch {
      return ""
    }
    return ""
  }

  /**
   * Run one review turn and wait for its terminal event. `waitForIdle` alone
   * is not enough: it answers immediately when the admitted turn has not
   * started, which let the gateway delete a review mid-turn (observed live).
   * The event stream is subscribed before the prompt, like the renderer does.
   */
  private async runReviewTurn(
    sessionID: string,
    prompt: string,
    timeoutMs: number,
    stopped?: AbortSignal,
  ): Promise<void> {
    const controller = new AbortController()
    let finished = false
    const watch = (async () => {
      for await (const event of this.engine.events(
        ["session.execution.succeeded", "session.execution.failed"],
        { signal: controller.signal },
      )) {
        if (
          event.type !== "session.execution.succeeded" &&
          event.type !== "session.execution.failed"
        ) {
          continue
        }
        if (event.data.sessionID !== sessionID) continue
        finished = true
        return
      }
    })().catch(() => {})
    // Give the stream a moment to connect: there is no replay, and the prompt
    // could finish a fast turn before the subscription is live.
    await new Promise((resolve) => setTimeout(resolve, 250))
    await this.engine.prompt(sessionID, prompt, "steer")
    const deadline = Date.now() + timeoutMs
    while (!finished && Date.now() < deadline) {
      if (stopped?.aborted === true) throw new Error("review stopped")
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    controller.abort()
    await watch.catch(() => {})
    if (!finished) throw new Error("review turn did not finish")
  }

  /**
   * A freshly written project agent is picked up by the engine's watcher, but
   * the first create can race the scan on a cold home. One retry covers it.
   */
  private async createReviewSession(home: string, agentId: string): Promise<{ id: string }> {
    const input = {
      title: `skill review · ${new Date().toISOString().slice(11, 16)}`,
      agent: agentId,
      location: { directory: home },
    }
    try {
      return await this.engine.sessionCreate(input)
    } catch (error) {
      this.log("warn", "review session create retried", { agent: agentId, error: messageOf(error) })
      await new Promise((resolve) => setTimeout(resolve, 1200))
      return await this.engine.sessionCreate(input)
    }
  }

  /**
   * Auto trigger: a turn that used enough tools may have taught something.
   * Fire-and-forget — the reply is already delivered and must not wait.
   */
  private async maybeReview(
    adapter: Adapter | undefined,
    room: RoomRow,
    bot: string,
    sessionID: string,
    since: number,
  ): Promise<void> {
    const settings = this.learningSettings(bot)
    if (!settings.enabled || settings.reviewEvery <= 0 || this.reviews.has(bot)) return
    let messages: EngineMessage[]
    try {
      // Newest first: a session longer than the page must count its recent
      // tool calls, not the ones it opened with.
      messages = await this.engine.messages(sessionID, { limit: 60, order: "desc" })
    } catch {
      return
    }
    let calls = 0
    for (const message of messages) {
      if ((message.time?.created ?? 0) < since) continue
      for (const part of message.content ?? []) if (part.type === "tool") calls += 1
    }
    if (calls < settings.reviewEvery) return

    const abort = new AbortController()
    this.reviewAborts.set(bot, abort)
    const job = this.reviewNow(bot, sessionID, "turn", abort)
    this.reviews.set(bot, job)
    try {
      const outcome = await job
      const announcement = reviewAnnouncement(outcome)
      if (announcement !== "") {
        await this.sendText(adapter, roomRefOf(room), announcement)
      }
    } finally {
      this.reviews.delete(bot)
      this.reviewAborts.delete(bot)
    }
  }

  /** `/reflect` and `/curate`: run now, report the outcome in the lane. */
  private async reviewCommand(
    adapter: Adapter,
    room: RoomRow,
    bot: string,
    sessionID: string | null,
    kind: "turn" | "curator",
  ): Promise<void> {
    const roomRef = roomRefOf(room)
    const running = this.reviews.get(bot)
    if (running !== undefined) {
      await this.sendText(adapter, roomRef, "A review is already running — its drafts land here when it finishes.")
      return
    }
    const label = kind === "curator" ? "Auditing the skill library" : "Reviewing this conversation"
    await this.sendText(adapter, roomRef, `🔍 ${label}…`)
    const abort = new AbortController()
    this.reviewAborts.set(bot, abort)
    const job = this.reviewNow(bot, sessionID, kind, abort)
    this.reviews.set(bot, job)
    let outcome: ReviewOutcome
    try {
      outcome = await job
    } finally {
      this.reviews.delete(bot)
      this.reviewAborts.delete(bot)
    }
    if (outcome.error !== null) {
      await this.sendText(adapter, roomRef, `⚠ review failed: ${outcome.error}`)
      return
    }
    const announcement = reviewAnnouncement(outcome)
    if (announcement !== "") await this.sendText(adapter, roomRef, announcement)
    if (outcome.drafts.length === 0) {
      if (outcome.applied.length === 0) await this.sendText(adapter, roomRef, "Nothing to save.")
      return
    }
    await this.sendDraftList(adapter, room, outcome.drafts)
  }

  /** `/review`: pending drafts with open / approve / reject buttons. */
  private async listDraftsInChat(
    adapter: Adapter,
    room: RoomRow,
    bot: string,
  ): Promise<void> {
    const drafts = listDrafts(this.botHome(bot))
    if (drafts.length === 0) {
      await this.sendText(
        adapter,
        roomRefOf(room),
        "No drafts. /reflect reviews this conversation now; /curate audits the library.",
      )
      return
    }
    await this.sendDraftList(adapter, room, drafts)
  }

  private async sendDraftList(
    adapter: Adapter,
    room: RoomRow,
    drafts: Draft[],
  ): Promise<void> {
    const shown = drafts.slice(0, 3)
    const lines = [
      `skill drafts (${drafts.length}) — approve installs into the tier, reject deletes:`,
      "",
    ]
    shown.forEach((draft, index) => {
      lines.push(
        `${index + 1}. ${draft.meta.name} · ${draft.meta.action} → ${draft.meta.tier} — ${draft.meta.reason}`.slice(0, 320),
      )
    })
    if (drafts.length > shown.length) lines.push(`+${drafts.length - shown.length} more after these`)

    const buttons: Array<{ label: string; value: string }> = []
    for (const draft of shown) {
      const name = clipLabel(draft.meta.name)
      buttons.push({ label: `open · ${name}`, value: `cmd:draft:${draft.meta.id}` })
      buttons.push({ label: `approve · ${name}`, value: `cmd:approve:${draft.meta.id}` })
      buttons.push({ label: `reject · ${name}`, value: `cmd:reject:${draft.meta.id}` })
    }
    try {
      await adapter.send(roomRefOf(room), { text: lines.join("\n"), buttons })
    } catch (error) {
      this.log("warn", "draft list send failed", { room: room.id, error: messageOf(error) })
    }
  }

  private async showDraft(adapter: Adapter, room: RoomRow, bot: string, id: string): Promise<void> {
    const draft = readDraft(this.botHome(bot), id)
    if (draft === null) {
      await this.sendText(adapter, roomRefOf(room), "That draft is gone.")
      return
    }
    const header = `${draft.meta.name} · ${draft.meta.action} → ${draft.meta.tier}\n${draft.meta.reason}\n\n`
    await this.sendText(adapter, roomRefOf(room), `${header}${draft.skill}`.slice(0, 3800))
  }

  private async approveOne(adapter: Adapter, room: RoomRow, bot: string, id: string): Promise<void> {
    const result = approveDraft(this.draftPaths(bot), id)
    if (!result.ok) {
      await this.sendText(adapter, roomRefOf(room), `⚠ ${result.error ?? "approve failed"}`)
      return
    }
    const archived = result.archived === undefined ? "" : " (previous copy archived)"
    await this.sendText(
      adapter,
      roomRefOf(room),
      `✅ installed${archived}: ${shortPath(result.target ?? "")}`,
    )
  }

  private async rejectOne(adapter: Adapter, room: RoomRow, bot: string, id: string): Promise<void> {
    const ok = rejectDraft(this.botHome(bot), id)
    await this.sendText(
      adapter,
      roomRefOf(room),
      ok ? "🗑 draft discarded." : "That draft is gone.",
    )
  }

  /** Daily library maintenance: merge/decay proposals as drafts, never edits. */
  private scheduleCurator(): void {
    if (this.curatorTimer !== undefined) clearTimeout(this.curatorTimer)
    const configured = this.config.get("learning.curator.hour")
    const hour = Math.min(23, Math.max(0, Math.round(typeof configured === "number" ? configured : 3)))
    const now = new Date()
    const next = new Date(now)
    next.setHours(hour, 0, 0, 0)
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
    const delay = Math.min(next.getTime() - now.getTime(), 2 ** 31 - 1)
    this.curatorTimer = setTimeout(() => {
      void this.runCurator().finally(() => this.scheduleCurator())
    }, delay)
    this.curatorTimer.unref()
  }

  start(): void {
    this.syncAgentPrompts()
    this.scheduleCurator()
  }

  /**
   * Write every bot's agent file from `prompt.ts`, once per boot. The engine
   * reads that file as the session system prompt, so this is what makes an
   * existing bot pick up a prompt change without a hand edit; an unchanged
   * file is left untouched (byte compare), so nothing is rewritten needlessly.
   */
  private syncAgentPrompts(): void {
    for (const bot of this.store.botList()) {
      const home = this.botHome(bot.name)
      try {
        const result = ensureBotAgent(home, bot.name)
        if (result.changed) this.log("info", "agent prompt written", { bot: bot.name, path: result.path })
        // The reviewer's file carries the same "be active" stance; keeping it in
        // sync here means a review never runs against a stale reviewer prompt.
        const reviewer = ensureLearnerAgent(home, bot.name, `waseet-${bot.name}-reviewer`)
        if (reviewer.changed) {
          this.log("info", "reviewer agent written", { bot: bot.name, path: reviewer.path })
        }
      } catch (error) {
        this.log("warn", "agent prompt write failed", { bot: bot.name, error: messageOf(error) })
      }
    }
  }

  /**
   * Where a nightly curator announcement goes: the bot's most recently used
   * private chat. A curator has no room of its own, and groups are never the
   * place for unprompted learning noise. `null` when the bot has no DM.
   */
  private curatorRoom(bot: string): RoomRow | null {
    const dms = this.store.roomListByBot(bot).filter((room) => room.kind === "dm")
    if (dms.length === 0) return null
    const recency = (room: RoomRow): number =>
      Date.parse(room.last_active_at ?? room.created_at ?? "") || 0
    return [...dms].sort((left, right) => recency(right) - recency(left))[0] ?? null
  }

  private async runCurator(): Promise<void> {
    for (const bot of this.store.botList()) {
      const settings = this.learningSettings(bot.name)
      if (!settings.enabled || !settings.curatorEnabled) continue
      if (this.reviews.has(bot.name)) continue
      const anchor = this.store.anchorGet(bot.name)
      const abort = new AbortController()
      this.reviewAborts.set(bot.name, abort)
      const job = this.reviewNow(bot.name, anchor === null ? null : anchor.session_id, "curator", abort)
      this.reviews.set(bot.name, job)
      try {
        const outcome = await job
        const announcement = reviewAnnouncement(outcome)
        if (announcement !== "") {
          const room = this.curatorRoom(bot.name)
          if (room === null) {
            this.log("info", "curator announcement skipped: no dm room", {
              bot: bot.name,
              drafts: outcome.drafts.length + outcome.applied.length,
            })
          } else {
            const adapter = this.adapterOf(room.adapter)
            if (adapter === undefined) {
              this.log("warn", "curator announcement skipped: adapter not running", {
                bot: bot.name,
                adapter: room.adapter,
                drafts: outcome.drafts.length + outcome.applied.length,
              })
            } else {
              await this.sendText(adapter, roomRefOf(room), announcement)
            }
          }
        }
        this.log("info", "curator finished", { bot: bot.name, drafts: outcome.drafts.length, error: outcome.error })
      } finally {
        this.reviews.delete(bot.name)
        this.reviewAborts.delete(bot.name)
      }
    }
  }

  /**
   * The bot's progress level: `bots/<name>/bot.json` → `verbose.level` first,
   * then the global default. Scope is the bot, never the lane.
   */
  private verboseFor(bot: string): "off" | "tools" | "thoughts" {
    const configured = String(this.config.getForBot("verbose.level", bot) ?? "off")
    return configured === "tools" || configured === "thoughts" ? configured : "off"
  }

  /** Whether the bot has its own verbose level, or inherits the global one. */
  private verboseScope(bot: string): "bot" | "global" {
    return this.config.getOwn("verbose.level", bot) !== undefined ? "bot" : "global"
  }

  /** A session's title, or null when the engine cannot say (never throws). */
  private async sessionTitle(sessionID: string): Promise<string | null> {
    try {
      const info = await this.engine.sessionGet(sessionID)
      return typeof info.title === "string" && info.title.trim() !== "" ? info.title.trim() : null
    } catch {
      return null
    }
  }

  // -------------------------------------------------------------------------
  // Lanes — several sessions in one chat, /resume, and reactive delivery
  // -------------------------------------------------------------------------

  /** Live, top-level sessions at this bot's home, newest first, with timestamps. */
  private async resumableSessionRows(
    bot: string,
  ): Promise<Array<{ id: string; title: string | null; updated: number }>> {
    const home = this.botHome(bot)
    const list = await this.engine.sessionList(home)
    return list
      .filter((session) => {
        // Belt and braces: verify the directory client-side. The endpoint's
        // old `location[directory]` filter was silently ignored, which once
        // let /resume bind a lane to a coding session in another directory.
        const dir = session.location?.directory ?? ""
        return dir === home && (session.time?.archived ?? 0) === 0 && session.parentID === undefined
      })
      .sort(
        (a, b) =>
          (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0),
      )
      .map((session) => ({
        id: session.id,
        title:
          typeof session.title === "string" && session.title.trim() !== ""
            ? session.title.trim()
            : null,
        updated: session.time?.updated ?? session.time?.created ?? 0,
      }))
  }

  /** Live, top-level sessions at this bot's home, newest first. */
  private async resumableSessions(
    bot: string,
  ): Promise<Array<{ id: string; title: string | null }>> {
    const rows = await this.resumableSessionRows(bot)
    return rows.map((session) => ({ id: session.id, title: session.title }))
  }

  /**
   * Live, top-level sessions outside every bot home — the "rest" of the
   * engine's sessions. This is the sanctioned route to a coding session the
   * default list deliberately hides; the `dir === home` guard in
   * `resumableSessions` stays exactly as it is.
   */
  private async foreignSessions(): Promise<Array<{ id: string; title: string | null }>> {
    const root = join(this.repoRoot, "bots")
    const list = await this.engine.sessionListAll()
    return list
      .filter((session) => {
        const dir = session.location?.directory ?? ""
        const inBotHome = dir === root || dir.startsWith(`${root}${sep}`)
        return !inBotHome && (session.time?.archived ?? 0) === 0 && session.parentID === undefined
      })
      .sort(
        (a, b) =>
          (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0),
      )
      .map((session) => ({
        id: session.id,
        title:
          typeof session.title === "string" && session.title.trim() !== ""
            ? session.title.trim()
            : null,
      }))
  }

  /** A session's location directory, cached: a session's location never changes. */
  private async sessionDirectory(sessionID: string): Promise<string | null> {
    const cached = this.sessionDirs.get(sessionID)
    if (cached !== undefined) return cached
    try {
      const info = await this.engine.sessionGet(sessionID)
      const dir = info.location?.directory ?? ""
      if (dir === "") return null
      this.sessionDirs.set(sessionID, dir)
      return dir
    } catch {
      return null
    }
  }

  /** A session outside this bot's home has its own agent and world: the chat only steers it. */
  private async isForeignSession(bot: string, sessionID: string): Promise<boolean> {
    const dir = await this.sessionDirectory(sessionID)
    return dir !== null && dir !== this.botHome(bot)
  }

  /**
   * Keep a threaded lane's topic name in step with the session it holds: the
   * engine titles a session from its first message, so the topic is renamed
   * during the first turn, after every turn and on every switch. Best-effort
   * and idempotent per topic; `topics.autoRename: false` turns it off.
   */
  private syncTopicTitle(room: RoomRow, sessionID: string, attemptsLeft = TOPIC_TITLE_ATTEMPTS): void {
    const thread = room.thread_id
    if (thread === null || thread === undefined || thread === "") return
    if (this.config.get("topics.autoRename") === false) return

    void (async () => {
      const title = await this.sessionTitle(sessionID)
      if (title === null) {
        if (attemptsLeft > 1 && this.store.roomGet(room.id)?.active_session_id === sessionID) {
          const timer = setTimeout(
            () => this.syncTopicTitle(room, sessionID, attemptsLeft - 1),
            TOPIC_TITLE_RETRY_MS,
          )
          timer.unref?.()
        }
        return
      }
      // Only rename while this lane still talks to that session: a switch or
      // a bg message may have moved it on.
      const current = this.store.roomGet(room.id)
      if (current === null || current.active_session_id !== sessionID) return
      if (this.topicNames.get(current.id) === title) return
      const adapter = this.adapterOf(current.adapter)
      if (adapter?.renameTopic === undefined) return
      try {
        await adapter.renameTopic(roomRefOf(current), title)
        this.topicNames.set(current.id, title)
        this.log("info", "topic renamed to session title", {
          room: current.id,
          session: sessionID,
          title,
        })
      } catch (error) {
        if (/not.modified/i.test(messageOf(error))) {
          this.topicNames.set(current.id, title)
          return
        }
        this.log("warn", "topic rename failed", {
          room: current.id,
          session: sessionID,
          error: messageOf(error),
        })
      }
    })()
  }

  /**
   * `/sessions [page | all]` — switchable sessions as text plus buttons. The
   * default list is the bot-home sessions; `all` is the rest of the engine
   * (every foreign, live, top-level session). Numbers continue across both,
   * so `/resume <n>` means the same thing in the list and in the command.
   */
  private async listSessions(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    page = 0,
    all = false,
    editRef?: MsgRef,
  ): Promise<void> {
    let rows: Array<{ id: string; title: string | null }>
    let botCount: number
    try {
      // One bot-list fetch per render: it is the count `all` numbers from.
      const botRows = await this.resumableSessions(room.bot_name)
      botCount = botRows.length
      rows = all ? await this.foreignSessions() : botRows
    } catch (error) {
      await this.sendText(adapter, roomRef, `⚠ could not list sessions: ${messageOf(error)}`)
      return
    }
    const keyboards = adapter.caps.keyboards === true
    if (rows.length === 0) {
      const text = all
        ? "No other engine sessions right now."
        : "No sessions to switch to yet."
      if (keyboards) {
        const row: OutButton[][] = [
          [
            all
              ? { label: "bots", value: "cmd:sessions:0" }
              : { label: "all", value: "cmd:sessions:all" },
          ],
        ]
        await this.editOrSendRows(adapter, room, roomRef, editRef, text, row, "session list")
        return
      }
      const buttons = [
        all
          ? { label: "bots", value: "cmd:sessions:0" }
          : { label: "all", value: "cmd:sessions:all" },
      ]
      try {
        await adapter.send(roomRef, { text, buttons })
      } catch (error) {
        this.log("warn", "session list send failed", { room: room.id, error: messageOf(error) })
      }
      return
    }
    // Telegram renders 3×3 buttons per page and edits the picker in place.
    if (keyboards) {
      const pages = Math.max(1, Math.ceil(rows.length / SESSIONS_KEYBOARD_PAGE_SIZE))
      const current = Math.min(Math.max(0, page), pages - 1)
      const start = current * SESSIONS_KEYBOARD_PAGE_SIZE
      const slice = rows.slice(start, start + SESSIONS_KEYBOARD_PAGE_SIZE)
      const here = room.active_session_id
      const offset = all ? botCount : 0
      const header = all
        ? `other engine sessions ${current + 1}/${pages} (${rows.length}) — numbers continue after ${botCount} — tap one, or /sessions <n|title>`
        : `sessions ${current + 1}/${pages} (${rows.length}) — tap one, or /sessions <n|title>`
      const lines = [header, ""]
      slice.forEach((session, index) => {
        const number = offset + start + index + 1
        const mark = session.id === here ? "  ← here" : ""
        const title = clipLabel(session.title ?? "(untitled)", SESSION_TEXT_TITLE_LIMIT)
        lines.push(`${number}. ${title} — ${shortID(session.id)}${mark}`)
      })
      const choices: OutButton[] = slice.map((session, index) => ({
        label:
          `${session.id === here ? "● " : ""}${offset + start + index + 1} · ` +
          clipLabel(session.title ?? shortID(session.id), SESSION_BUTTON_TITLE_LIMIT),
        value: `cmd:resume:${session.id}`,
      }))
      const buttonRows: OutButton[][] = []
      for (let i = 0; i < choices.length; i += SESSIONS_KEYBOARD_COLUMNS) {
        buttonRows.push(choices.slice(i, i + SESSIONS_KEYBOARD_COLUMNS))
      }
      const nav: OutButton[] = []
      if (current > 0) {
        nav.push({
          label: "◀ prev",
          value: all ? `cmd:sessions-all:${current - 1}` : `cmd:sessions:${current - 1}`,
        })
      }
      nav.push(
        all
          ? { label: "bots", value: "cmd:sessions:0" }
          : { label: "all", value: "cmd:sessions:all" },
      )
      if (current < pages - 1) {
        nav.push({
          label: "next ▶",
          value: all ? `cmd:sessions-all:${current + 1}` : `cmd:sessions:${current + 1}`,
        })
      }
      buttonRows.push(nav)
      await this.editOrSendRows(adapter, room, roomRef, editRef, lines.join("\n"), buttonRows, "session list")
      return
    }
    // Paged, never truncated: every session stays reachable by number,
    // `/sessions <page>`, or the prev/next buttons.
    const pages = Math.max(1, Math.ceil(rows.length / SESSIONS_PAGE_SIZE))
    const current = Math.min(Math.max(0, page), pages - 1)
    const start = current * SESSIONS_PAGE_SIZE
    const slice = rows.slice(start, start + SESSIONS_PAGE_SIZE)
    const here = room.active_session_id
    // `all` rows are numbered after the bot list, so a number never means two
    // sessions and `/resume <n>` reaches either list without a mode flag.
    const offset = all ? botCount : 0

    const header = all
      ? `other engine sessions ${current + 1}/${pages} (${rows.length}) — numbers continue after ${botCount}; /resume <n|id|title>, or tap one:`
      : `sessions ${current + 1}/${pages} (${rows.length}) — /resume <n|id|title>, or tap one:`
    const lines = [header, ""]
    slice.forEach((session, index) => {
      const number = offset + start + index + 1
      const mark = session.id === here ? "  ← here" : ""
      lines.push(`${number}. ${session.title ?? "(untitled)"} — ${shortID(session.id)}${mark}`)
    })

    const buttons: Array<{ label: string; value: string }> = slice.map((session, index) => ({
      label: `${offset + start + index + 1}. ${clipLabel(session.title ?? shortID(session.id))}`,
      value: `cmd:resume:${session.id}`,
    }))
    if (current > 0) {
      buttons.push({
        label: "◀ prev",
        value: all ? `cmd:sessions-all:${current - 1}` : `cmd:sessions:${current - 1}`,
      })
    }
    buttons.push(
      all
        ? { label: "bots", value: "cmd:sessions:0" }
        : { label: "all", value: "cmd:sessions:all" },
    )
    if (current < pages - 1) {
      buttons.push({
        label: "next ▶",
        value: all ? `cmd:sessions-all:${current + 1}` : `cmd:sessions:${current + 1}`,
      })
    }

    try {
      await adapter.send(roomRef, { text: lines.join("\n"), buttons })
    } catch (error) {
      this.log("warn", "session list send failed", { room: room.id, error: messageOf(error) })
    }
  }

  /** Edit an inline menu in place; on rejection send a fresh message instead. */
  private async editOrSendRows(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    editRef: MsgRef | undefined,
    text: string,
    buttonRows: OutButton[][],
    what: string,
  ): Promise<void> {
    if (editRef !== undefined) {
      try {
        await adapter.edit(roomRef, editRef, text, { buttonRows })
        return
      } catch (error) {
        this.log("warn", `${what} edit failed; sending a new one`, {
          room: room.id,
          error: messageOf(error),
        })
      }
    }
    try {
      const result = await adapter.send(roomRef, { text, buttonRows })
      if (!result.ok) {
        this.log("warn", `${what} send failed`, { room: room.id, error: result.error ?? null })
      }
    } catch (error) {
      this.log("warn", `${what} send failed`, { room: room.id, error: messageOf(error) })
    }
  }

  /** Telegram `/more`: a compact menu of common actions plus all commands. */
  private async showMoreMenu(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    editRef?: MsgRef,
  ): Promise<void> {
    const buttonRows: OutButton[][] = [
      [
        { label: "Status", value: "cmd:run:status" },
        { label: "Models", value: "cmd:run:models" },
        { label: "Progress", value: "cmd:run:verbose" },
      ],
      [
        { label: "Usage", value: "cmd:run:usage" },
        { label: "Compact", value: "cmd:run:compact" },
        { label: "Undo", value: "cmd:run:undo" },
      ],
      [
        { label: "Review", value: "cmd:run:review" },
        { label: "Export", value: "cmd:run:export" },
        { label: "Bot", value: "cmd:run:bot" },
      ],
      [{ label: "All commands", value: "cmd:more:all" }],
    ]
    await this.editOrSendRows(adapter, room, roomRef, editRef, "More", buttonRows, "more menu")
  }

  /** Telegram More → All commands: the `/help` text plus a Back button. */
  private async showAllCommands(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    editRef?: MsgRef,
  ): Promise<void> {
    // helpText is capped near 3000 chars, comfortably inside Telegram's 4096.
    const text = await this.helpText(room.bot_name, adapter)
    const buttonRows: OutButton[][] = [[{ label: "‹ Back", value: "cmd:more" }]]
    await this.editOrSendRows(adapter, room, roomRef, editRef, text, buttonRows, "all commands")
  }

  /** `/models` — the session's model, paged, as tappable buttons. */
  private async listModels(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    page = 0,
    editRef?: MsgRef,
  ): Promise<void> {
    let rows: EngineModel[]
    try {
      rows = await this.engine.models(this.botHome(room.bot_name))
    } catch (error) {
      await this.sendText(adapter, roomRef, `⚠ could not list models: ${messageOf(error)}`)
      return
    }
    // Callback data is capped at 64 bytes; a model that cannot fit is not
    // offered as a button.
    const tappable = rows.filter(
      (model) => Buffer.byteLength(`cmd:model:${model.providerID}|${model.id}`, "utf8") <= 64,
    )
    if (tappable.length === 0) {
      await this.sendText(adapter, roomRef, "No switchable models right now.")
      return
    }
    const live = room.active_session_id
    const activeTitle = live === null ? null : await this.sessionTitle(live)
    const sessionModel = live === null ? null : await this.sessionModelOf(live)
    const ordered = orderModels(tappable, this.store.modelRecentsGet(room.bot_name), sessionModel)
    if (ordered.length === 0) {
      await this.sendText(adapter, roomRef, "No switchable models right now.")
      return
    }
    const keyboards = adapter.caps.keyboards === true
    const size = keyboards ? MODELS_KEYBOARD_PAGE_SIZE : MODELS_PAGE_SIZE
    const pages = Math.max(1, Math.ceil(ordered.length / size))
    const current = Math.min(Math.max(0, page), pages - 1)
    const start = current * size
    const slice = ordered.slice(start, start + size)
    const currentKey = sessionModel === null ? null : modelRefKey(sessionModel)
    const fallback = this.defaultModelFor(room.bot_name)
    if (keyboards) {
      const isHere = (model: EngineModel): boolean =>
        currentKey !== null && modelRefKey(model) === currentKey
      const text = [
        `models ${current + 1}/${pages} (${ordered.length}) — tap one for this session`,
        `new sessions: ${fallback === undefined ? "OpenCode's default" : `${fallback.providerID}/${fallback.id}`}`,
        "",
        ...slice.map(
          (model, index) =>
            `${start + index + 1}. ${model.name} — ${model.providerID}${isHere(model) ? "  ← here" : ""}`,
        ),
      ].join("\n")
      const choices: OutButton[] = slice.map((model, index) => ({
        label: `${isHere(model) ? "● " : ""}${start + index + 1} · ${clipLabel(model.name, SESSION_BUTTON_TITLE_LIMIT)}`,
        value: `cmd:model:${model.providerID}|${model.id}`,
      }))
      const buttonRows: OutButton[][] = []
      for (let i = 0; i < choices.length; i += SESSIONS_KEYBOARD_COLUMNS) {
        buttonRows.push(choices.slice(i, i + SESSIONS_KEYBOARD_COLUMNS))
      }
      const nav: OutButton[] = []
      if (current > 0) nav.push({ label: "◀ prev", value: `cmd:models:${current - 1}` })
      if (current < pages - 1) nav.push({ label: "next ▶", value: `cmd:models:${current + 1}` })
      if (nav.length > 0) buttonRows.push(nav)
      if (sessionModel !== null && (fallback === undefined || modelRefKey(fallback) !== currentKey)) {
        buttonRows.push([{ label: "★ Use this session's model by default", value: "cmd:models:default" }])
      }
      await this.editOrSendRows(adapter, room, roomRef, editRef, text, buttonRows, "model list")
      return
    }

    const lines = [
      `models ${current + 1}/${pages} (${ordered.length})${activeTitle === null ? "" : ` — now: ${activeTitle}`}`,
    ]
    let section: "recent" | "newest" | null = null
    slice.forEach((model, index) => {
      const nextSection = model.recent ? "recent" : "newest"
      if (nextSection !== section) {
        lines.push("", nextSection === "recent" ? "Recent" : "Newest")
        section = nextSection
      }
      const mark = currentKey !== null && modelRefKey(model) === currentKey ? " ✓" : ""
      lines.push(`${start + index + 1}. ${model.name} — ${model.providerID}/${model.id}${mark}`)
    })
    const buttons: Array<{ label: string; value: string }> = slice.map((model) => {
      const marked = currentKey !== null && modelRefKey(model) === currentKey
      return {
        label: clipLabel(`${model.name}${marked ? " ✓" : ""}`),
        value: `cmd:model:${model.providerID}|${model.id}`,
      }
    })
    if (current > 0) buttons.push({ label: "◀ prev", value: `cmd:models:${current - 1}` })
    if (current < pages - 1) buttons.push({ label: "next ▶", value: `cmd:models:${current + 1}` })
    try {
      await adapter.send(roomRef, { text: lines.join("\n"), buttons })
    } catch (error) {
      this.log("warn", "model list send failed", { room: room.id, error: messageOf(error) })
    }
  }

  /** Apply `cmd:model:<provider>|<id>` to the lane's live session. */
  private async switchModel(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    raw: string,
  ): Promise<void> {
    const split = raw.indexOf("|")
    if (split <= 0) {
      await this.sendText(adapter, roomRef, "Unknown model choice.")
      return
    }
    const providerID = raw.slice(0, split)
    const id = raw.slice(split + 1)
    const live = this.laneLiveSession(room)
    if (live === null) {
      await this.sendText(adapter, roomRef, "No session to switch yet.")
      return
    }
    try {
      await this.engine.setModel(live, { providerID, id })
      await this.syncComplianceEntry(room.bot_name, live, { providerID, id })
      this.store.modelRecentsRecord(room.bot_name, { providerID, id })
      await this.sendText(
        adapter,
        roomRef,
        `Model → ${providerID}/${id} (this session only)`,
      )
      this.log("info", "session model switched", { bot: room.bot_name, session: live, providerID, model: id })
    } catch (error) {
      await this.sendText(adapter, roomRef, `⚠ could not switch model: ${messageOf(error)}`)
    }
  }

  /**
   * `/undo` — delete the last exchange from the chat: the bot's reply and the
   * user message that triggered it. Telegram lets a bot delete its own
   * messages and (in a private chat) incoming ones; in a group the user half
   * may be refused, so each delete is best-effort.
   *
   * Chat-only on purpose: the engine still holds the turn in its transcript.
   */
  private async undoLastExchange(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
  ): Promise<void> {
    const log = this.store.chatLogRecent(room.id, 10)
    // The /undo message itself is the newest inbound; it is not the target.
    while (log.length > 0 && log[log.length - 1]?.direction === "in") log.pop()
    const lastOut = [...log].reverse().find((entry) => entry.direction === "out")
    const lastIn = [...log].reverse().find((entry) => entry.direction === "in")
    if (lastOut === undefined && lastIn === undefined) {
      await this.sendText(adapter, roomRef, "Nothing to undo in this lane.")
      return
    }

    const deleted: string[] = []
    const refused: string[] = []
    for (const [label, entry] of [
      ["reply", lastOut],
      ["message", lastIn],
    ] as const) {
      if (entry === undefined) continue
      try {
        await adapter.remove(roomRef, { id: entry.msg_id, chat: roomRef.channelRef })
        deleted.push(label)
      } catch {
        refused.push(label)
      }
    }
    if (deleted.length === 0) {
      await this.sendText(
        adapter,
        roomRef,
        "Couldn't delete that here (Telegram only lets a bot remove its own messages outside DMs).",
      )
      return
    }
    await this.sendText(
      adapter,
      roomRef,
      `Undone: removed ${deleted.join(" + ")}${refused.length > 0 ? ` (couldn't remove ${refused.join(" + ")})` : ""}. The session still remembers the turn.`,
    )
  }

  /**
   * `/resume <n|id|title>` — bind this lane to another session. A session
   * lives in one lane at a time, so it is moved out of any other lane; the
   * lane it left keeps its own anchor. This is the deliberate difference from
   * Hermes' topic mode: lanes are routing, never ownership isolation.
   */
  private async switchLaneTo(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    target: string,
  ): Promise<{ id: string; title: string | null } | null> {
    const bot = room.bot_name
    const wanted = target.trim()
    let botRows: Array<{ id: string; title: string | null }>
    try {
      botRows = await this.resumableSessions(bot)
    } catch (error) {
      await this.sendText(adapter, roomRef, `⚠ could not read sessions: ${messageOf(error)}`)
      return null
    }

    // The rest list is fetched lazily and once per resolution: only a number
    // past the bot list, an id/title that missed it, or the ses… fallback
    // needs it.
    let foreignRows: Array<{ id: string; title: string | null }> | null = null
    const rest = async (): Promise<Array<{ id: string; title: string | null }>> => {
      if (foreignRows === null) foreignRows = await this.foreignSessions()
      return foreignRows
    }
    const byTitle = (
      rows: Array<{ id: string; title: string | null }>,
    ): { id: string; title: string | null } | undefined =>
      rows.find((session) =>
        (session.title ?? "").toLowerCase().startsWith(wanted.toLowerCase()),
      )

    let picked: { id: string; title: string | null } | undefined
    try {
      if (/^\d+$/.test(wanted)) {
        const index = Number.parseInt(wanted, 10) - 1
        if (index >= 0 && index < botRows.length) {
          picked = botRows[index]
        } else if (index >= botRows.length) {
          const rows = await rest()
          const foreignIndex = index - botRows.length
          picked = foreignIndex < rows.length ? rows[foreignIndex] : undefined
        }
      }
      // Exact id: either list. A title prefix only after no id matched, and
      // the bot list is searched before the rest.
      if (picked === undefined) picked = botRows.find((session) => session.id === wanted)
      if (picked === undefined) picked = (await rest()).find((session) => session.id === wanted)
      if (picked === undefined) picked = byTitle(botRows)
      if (picked === undefined) picked = byTitle(await rest())
      // A full ses… id the engine knows is always followable, even when it is
      // archived, parented, or at another bot's home (outside both lists).
      if (picked === undefined && /^ses[A-Za-z0-9_-]*$/i.test(wanted)) {
        try {
          const info = await this.engine.sessionGet(wanted)
          picked = {
            id: info.id,
            title:
              typeof info.title === "string" && info.title.trim() !== ""
                ? info.title.trim()
                : null,
          }
        } catch {
          picked = undefined
        }
      }
    } catch (error) {
      await this.sendText(adapter, roomRef, `⚠ could not read sessions: ${messageOf(error)}`)
      return null
    }
    if (picked === undefined) {
      await this.sendText(
        adapter,
        roomRef,
        `No session matches "${clipLabel(wanted, 40)}" — /sessions lists them.`,
      )
      return null
    }

    // Every read above awaited, so the row `route()` captured may be stale:
    // re-read the lane now and act only on this state.
    room = this.store.roomGet(room.id) ?? room
    this.rememberRoom(picked.id, room)
    this.store.roomSetPendingNew(room.id, false)
    const from = room.active_session_id
    if (from === picked.id) {
      await this.sendText(adapter, roomRef, `This lane is already on ${shortID(picked.id)}.`)
      return picked
    }
    // Move, don't copy: the session leaves any other lane in the same step.
    const after = await this.moveLaneToSession(room, picked.id, from)
    await this.announceSwitch(adapter, roomRef, from, picked.id)
    this.syncTopicTitle(after, picked.id, 1)
    return picked
  }

  /**
   * Put `sessionID` into `room` as a normal switch: single occupancy (it
   * leaves every other lane), the bot binding, the replaced session's card
   * cleared when that session is now out of every lane, and the new room card
   * synced. `from` is the session the lane pointed at before (null/"" when
   * none). The caller announces the switch (announceSwitch) and syncs the
   * topic title; this helper only does the state move and its log line.
   * Shared by `/resume` (switchLaneTo) and reactive delivery (a background
   * session taking a lane to contact the user).
   */
  private async moveLaneToSession(
    room: RoomRow,
    sessionID: string,
    from: string | null,
  ): Promise<RoomRow> {
    this.stopMirrorInRoom(room.id, sessionID)
    this.takeSession(room, sessionID)
    this.store.currentBindingSet(room.bot_name, sessionID, "anchor")
    // The session this lane used to hold may now be out of every lane: clear
    // its card then, so it does not describe a room it no longer belongs to.
    // (A DM anchor shared by other private chats is still held, so keep it.)
    if (
      from !== null &&
      from !== "" &&
      from !== sessionID &&
      this.store.roomFindActive(from) === null
    ) {
      await this.clearRoomCard(from)
    }
    const after = this.store.roomGet(room.id) ?? room
    await this.syncRoomCard(after, sessionID)
    this.log("info", "lane switched", { bot: room.bot_name, room: room.id, from, to: sessionID })
    this.maybeMirrorRunning(after, sessionID)
    return after
  }

  /**
   * The switch widget: one line saying where the lane went, plus buttons to go
   * back or browse. Used by `/resume` / `resume_session`, so every explicit
   * selection is visible and reversible from the chat.
   */
  private async announceSwitch(
    adapter: Adapter,
    roomRef: RoomRef,
    fromID: string | null,
    toID: string,
    note = "↪ switched this lane to",
  ): Promise<{ ok: boolean; error?: string }> {
    const title = await this.sessionTitle(toID)
    const buttons: Array<{ label: string; value: string }> = []
    if (fromID !== null && fromID !== toID) {
      const fromTitle = await this.sessionTitle(fromID)
      buttons.push({
        label: `← back to ${clipLabel(fromTitle ?? shortID(fromID))}`,
        value: `cmd:resume:${fromID}`,
      })
    }
    buttons.push({ label: "sessions", value: "cmd:resume" })
    try {
      const result = await adapter.send(roomRef, {
        text: `${note} "${title ?? "untitled"}" (${shortID(toID)})`,
        buttons,
      })
      if (result.ok) return { ok: true }
      const error = result.error ?? "send failed"
      this.log("warn", "switch notice failed", { room: roomRef.channelRef, error })
      return { ok: false, error }
    } catch (error) {
      const message = messageOf(error)
      this.log("warn", "switch notice failed", { room: roomRef.channelRef, error: message })
      return { ok: false, error: message }
    }
  }

  /**
   * Ordered lane plans for a reactive send (`channel_send` / `send_file`) from
   * `sessionID`. The tool names no lane; the gateway decides where in the
   * channel the message goes:
   *   1. the lane the sender already talks in — the active lane when its
   *      session is the sender (stay put: the reply is already where the user
   *      is typing), else the sender's own lane when it lives in one and that
   *      is not the active lane (an old session messaging again speaks where
   *      it lives; a main "All" lane only counts when the chat has no topics
   *      at all) — delivered there directly;
   *   2. then every other lane, **least-recently-used (oldest last activity)
   *      first** — the sender is moved into it as a normal switch, the switch
   *      notice (with the back-to-the-replaced-session button) goes out, and
   *      the message follows. Topic lanes come before a chat's main "All"
   *      lane while topics exist; a single-lane bot just gets its active lane.
   * Lanes whose topic is gone (`deadLanes`) are skipped.
   */
  private reactivePlans(
    bot: string,
    sessionID: string,
    forcedLanes: RoomRow[] | null = null,
  ): Array<{ room: RoomRow; previous: string | null; switched: boolean }> | null {
    // The chat this session belongs to. The bot-global `lastRoom` is only the
    // last resort: using it first routed one conversation's proactive message
    // into whichever chat the bot answered last (the cross-room leak).
    let lanes: RoomRow[]
    if (forcedLanes !== null) {
      // The caller pinned the chat: its lanes only, same picker inside.
      lanes = forcedLanes.filter((lane) => !this.deadLanes.has(lane.id))
    } else {
      const ownLane = this.store.roomFindActive(sessionID)
      const sessionRoomID = ownLane === null ? this.store.sessionLastRoomGet(sessionID) : null
      const sessionRoom = ownLane ?? (sessionRoomID === null ? null : this.store.roomGet(sessionRoomID))
      const last = this.store.lastRoomGet(bot)
      const known = sessionRoom ?? (last === null ? null : this.store.roomGet(last.room_id))
      if (known === null) return null
      lanes = this.store
        .roomListLanes(bot, known.adapter, known.channel_ref)
        .filter((lane) => !this.deadLanes.has(lane.id))
    }
    if (lanes.length === 0) return null

    const isTopic = (lane: RoomRow): boolean =>
      lane.thread_id !== null && lane.thread_id !== undefined && lane.thread_id !== ""
    const recency = (lane: RoomRow): number =>
      Date.parse(lane.last_active_at ?? lane.created_at ?? "") || 0
    const threaded = lanes.filter(isTopic)
    const active = ([...lanes].sort((a, b) => recency(b) - recency(a))[0] ?? lanes[0])!

    const own = lanes.find((lane) => lane.active_session_id === sessionID && lane.id !== active.id)
    const stay =
      active.active_session_id === sessionID
        ? active
        : own !== undefined && (threaded.length === 0 || isTopic(own))
          ? own
          : null

    const plans: Array<{ room: RoomRow; previous: string | null; switched: boolean }> = []
    if (stay !== null) {
      plans.push({ room: stay, previous: stay.active_session_id, switched: false })
    }
    // Least-recently-used first; topics before the main "All" lane while
    // topics exist. `active` sorts last among its peers (it is the newest).
    const pool = [...(threaded.length > 0 ? threaded : lanes)].sort(
      (a, b) => recency(a) - recency(b),
    )
    for (const lane of pool) {
      if (lane.id === stay?.id) continue
      if (plans.some((plan) => plan.room.id === lane.id)) continue
      plans.push({
        room: lane,
        previous: lane.active_session_id,
        switched: lane.active_session_id !== sessionID,
      })
    }
    if (!plans.some((plan) => plan.room.id === active.id) && active.id !== stay?.id) {
      plans.push({
        room: active,
        previous: active.active_session_id,
        switched: active.active_session_id !== sessionID,
      })
    }
    return plans.length > 0 ? plans : null
  }

  /** Telegram's "this topic is gone" failures (deleted topic / dead thread). */
  private deadLaneError(error: string): boolean {
    return /topic|thread|not found|invalid/i.test(error)
  }

  /** Bot + ordered lane plans for a reactive send, after the shared guards. */
  private async reactiveTargets(
    sessionID: string,
    knownBot: string | null = null,
    forceChannel: string | null = null,
  ): Promise<
    | { ok: true; bot: string; plans: Array<{ room: RoomRow; previous: string | null; switched: boolean }> }
    | { ok: false; outcome: ToolOutcome }
  > {
    const bot: string | null = knownBot ?? (await this.resolveBotForSession(sessionID))
    if (bot === null) {
      return {
        ok: false,
        outcome: { status: 200, body: { ok: false, error: "no bot is bound to this session" } },
      }
    }
    if (!this.proactiveEnabled(bot)) {
      return {
        ok: false,
        outcome: {
          status: 200,
          body: { ok: false, error: "proactive messages are off for this bot (/proactive on)" },
        },
      }
    }
    if (forceChannel !== null) {
      // A pinned chat (a background run's configured channel): only the lanes
      // of that chat are considered; which lane inside it is still chosen
      // natively by reactivePlans.
      const parsed = parseChannelRef(forceChannel)
      if (parsed === null) {
        return {
          ok: false,
          outcome: {
            status: 200,
            body: {
              ok: false,
              error: `channel must look like "adapter:chat", got ${JSON.stringify(forceChannel)}`,
            },
          },
        }
      }
      const lanes = this.store.roomListLanes(bot, parsed.adapter, parsed.channelRef)
      if (lanes.length === 0) {
        return {
          ok: false,
          outcome: {
            status: 200,
            body: { ok: false, error: `bot ${bot} has no chat ${JSON.stringify(forceChannel)}` },
          },
        }
      }
      const plans = this.reactivePlans(bot, sessionID, lanes)
      if (plans === null) {
        return {
          ok: false,
          outcome: {
            status: 200,
            body: { ok: false, error: `no usable lane in chat ${JSON.stringify(forceChannel)}` },
          },
        }
      }
      return { ok: true, bot, plans }
    }
    const plans = this.reactivePlans(bot, sessionID)
    if (plans === null) {
      return {
        ok: false,
        outcome: { status: 200, body: { ok: false, error: "no room has been used yet" } },
      }
    }
    return { ok: true, bot, plans }
  }

  /**
   * Deliver one reactive message (channel_send text, send_file upload) through
   * the lane plan list: stay-put lane first, then least-recently-used lanes
   * with a normal switch (notice + back button, then the message). A lane
   * Telegram reports as gone is remembered in `deadLanes` and the next plan is
   * tried, so a deleted topic never swallows the delivery.
   */
  private async runReactiveSend(
    sessionID: string,
    deliver: (adapter: Adapter, room: RoomRow) => Promise<SendResult>,
    knownBot: string | null = null,
    forceChannel: string | null = null,
  ): Promise<
    | { ok: true; bot: string; room: RoomRow; switched: boolean; result: SendResult }
    | { ok: false; outcome: ToolOutcome }
  > {
    const targets = await this.reactiveTargets(sessionID, knownBot, forceChannel)
    if (!targets.ok) return targets
    const { bot, plans } = targets
    let lastError = "send failed"
    for (const plan of plans) {
      let room = this.store.roomGet(plan.room.id) ?? plan.room
      const adapter = this.adapterOf(room.adapter)
      if (adapter === undefined) {
        lastError = `adapter ${room.adapter} is not running`
        continue
      }
      if (plan.switched) {
        // Notice first, while the lane still talks to its old session: a dead
        // topic fails here and the next plan (older/live lane) is tried.
        const notice = await this.announceSwitch(adapter, roomRefOf(room), plan.previous, sessionID)
        if (!notice.ok) {
          lastError = notice.error ?? "switch notice failed"
          if (this.deadLaneError(lastError)) this.deadLanes.add(room.id)
          continue
        }
        room = await this.moveLaneToSession(room, sessionID, plan.previous)
        this.syncTopicTitle(room, sessionID, 1)
      }
      let result: SendResult
      try {
        result = await deliver(adapter, room)
      } catch (error) {
        result = { ok: false, error: messageOf(error) }
      }
      if (result.ok) {
        return { ok: true, bot, room, switched: plan.switched, result }
      }
      lastError = result.error ?? "send failed"
      if (this.deadLaneError(lastError)) this.deadLanes.add(room.id)
      if (plan.switched) {
        // Best effort: hand the lane back to the session it had, so a failed
        // switch leaves no session squatting in a lane with no message.
        const back = plan.previous ?? ""
        if (back === "") {
          this.stopMirrorInRoom(room.id, "")
          this.store.roomSetActive(room.id, "")
        } else await this.moveLaneToSession(room, back, sessionID)
      }
    }
    this.log("warn", "reactive send failed on every lane", { bot, session: sessionID, error: lastError })
    return { ok: false, outcome: { status: 200, body: { ok: false, error: lastError } } }
  }

  /**
   * Lanes for a `stay` send, newest activity first. Dead topics are filtered
   * and the caller tries the rest without switching any lane or binding.
   */
  private stayRooms(bot: string): RoomRow[] {
    const recency = (room: RoomRow): number =>
      Date.parse(room.last_active_at ?? room.created_at ?? "") || 0
    const lastID = this.store.lastRoomGet(bot)?.room_id ?? null
    const rooms = this.store
      .roomListByBot(bot)
      .filter((room) => room.kind === "dm" && !this.deadLanes.has(room.id))
    const touched = rooms.some((room) => room.last_active_at !== null && room.last_active_at !== "")
    return rooms.sort((left, right) => {
      if (!touched && lastID !== null) {
        if (left.id === lastID) return -1
        if (right.id === lastID) return 1
      }
      return recency(right) - recency(left)
    })
  }

  private async runStaySend(
    bot: string,
    text: string,
    channel: string | null = null,
  ): Promise<
    | { ok: true; room: RoomRow; result: SendResult }
    | { ok: false; outcome: ToolOutcome }
  > {
    if (!this.botExists(bot)) {
      return {
        ok: false,
        outcome: { status: 200, body: { ok: false, error: `unknown bot ${JSON.stringify(bot)}` } },
      }
    }
    if (!this.proactiveEnabled(bot)) {
      return {
        ok: false,
        outcome: {
          status: 200,
          body: { ok: false, error: "proactive messages are off for this bot (/proactive on)" },
        },
      }
    }
    let rooms: RoomRow[]
    if (channel !== null) {
      const parsed = parseChannelRef(channel)
      if (parsed === null) {
        return {
          ok: false,
          outcome: {
            status: 200,
            body: { ok: false, error: `channel must look like "adapter:chat", got ${JSON.stringify(channel)}` },
          },
        }
      }
      const recency = (room: RoomRow): number =>
        Date.parse(room.last_active_at ?? room.created_at ?? "") || 0
      rooms = this.store
        .roomListLanes(bot, parsed.adapter, parsed.channelRef)
        .filter((room) => !this.deadLanes.has(room.id))
        .sort((a, b) => recency(b) - recency(a))
      if (rooms.length === 0) {
        return {
          ok: false,
          outcome: {
            status: 200,
            body: { ok: false, error: `bot ${bot} has no chat ${JSON.stringify(channel)}` },
          },
        }
      }
    } else {
      rooms = this.stayRooms(bot)
    }
    if (rooms.length === 0) {
      return {
        ok: false,
        outcome: { status: 200, body: { ok: false, error: "no room has been used yet" } },
      }
    }
    let lastError = "send failed"
    for (const candidate of rooms) {
      const room = this.store.roomGet(candidate.id) ?? candidate
      const adapter = this.adapterOf(room.adapter)
      if (adapter === undefined) {
        lastError = `adapter ${room.adapter} is not running`
        continue
      }
      let result: SendResult
      try {
        result = await this.sendSplit(adapter, room, text)
      } catch (error) {
        result = { ok: false, error: messageOf(error) }
      }
      if (result.ok) return { ok: true, room, result }
      lastError = result.error ?? "send failed"
      if (this.deadLaneError(lastError)) {
        this.deadLanes.add(room.id)
        continue
      }
      break
    }
    this.log("warn", "stay send failed", { bot, error: lastError })
    return { ok: false, outcome: { status: 200, body: { ok: false, error: lastError } } }
  }

  /** Send text of any length; the last message's result stands for the whole. */
  private async sendSplit(adapter: Adapter, room: RoomRow, text: string): Promise<SendResult> {
    let result: SendResult = { ok: false, error: "nothing to send" }
    for (const chunk of splitForCaps(text, adapter.caps.maxLen)) {
      result = await adapter.send(roomRefOf(room), { text: chunk })
      if (!result.ok) return result
    }
    return result
  }

  /** Record a successful channel_send against the running turn (mirror guard). */
  private noteTurnChannelSend(sessionID: string, roomID: string): void {
    const turn = this.active.get(sessionID)
    if (turn === undefined) return
    turn.channelSentRooms.add(roomID)
    if (turn.deliveryState === undefined) {
      turn.deliveryState = { segments: [], channelSentRooms: [...turn.channelSentRooms] }
    } else {
      turn.deliveryState.channelSentRooms = [...turn.channelSentRooms]
    }
    this.persistTurnDelivery(turn.deliveryState, turn.obligations)
  }

  private async runSend(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    const botField = stringField(input, "bot")
    const text = stringField(input, "text")
    const stay = input.stay === true
    const channelField = stringField(input, "channel")
    if (text === null) {
      return {
        status: 400,
        body: {
          ok: false,
          error:
            sessionID === null && botField !== null
              ? "bot and text are required"
              : "sessionID and text are required",
        },
      }
    }
    if (!stay && sessionID === null && botField === null) {
      return { status: 400, body: { ok: false, error: "sessionID and text are required" } }
    }

    if (stay || sessionID === null) {
      let bot = botField
      if (sessionID !== null) {
        bot = await this.resolveBotForSession(sessionID)
        if (bot === null) {
          return {
            status: 200,
            body: { ok: false, error: "no bot is bound to this session" },
          }
        }
        if (botField !== null && botField !== bot) {
          return {
            status: 200,
            body: { ok: false, error: "a session can only send as its own bot" },
          }
        }
      }
      if (bot === null) {
        return { status: 400, body: { ok: false, error: "sessionID and text are required" } }
      }
      const sent = await this.runStaySend(bot, text, channelField)
      if (!sent.ok) return sent.outcome
      const { room, result } = sent
      if (sessionID !== null) this.noteTurnChannelSend(sessionID, room.id)
      this.log("info", "tool send delivered", {
        bot,
        room: room.id,
        ...(sessionID === null ? {} : { session: sessionID }),
        thread: room.thread_id,
        stay: true,
      })
      return {
        status: 200,
        body: { ok: true, ref: result.ref ?? null, bot, room: room.id },
      }
    }

    const sent = await this.runReactiveSend(
      sessionID,
      (adapter, room) => this.sendSplit(adapter, room, text),
      null,
      channelField,
    )
    if (!sent.ok) return sent.outcome
    const { bot, room, switched, result } = sent
    if (sessionID !== null) this.noteTurnChannelSend(sessionID, room.id)
    this.log("info", "tool send delivered", {
      bot,
      room: room.id,
      session: sessionID,
      thread: room.thread_id,
      ...(switched ? { switched: true } : {}),
    })
    return {
      status: 200,
      body: {
        ok: true,
        ref: result.ref ?? null,
        bot,
        room: room.id,
        ...(switched ? { switched: true } : {}),
      },
    }
  }

  // -------------------------------------------------------------------------
  // Conversation — the one path that owes a reply
  // -------------------------------------------------------------------------

  /**
   * Turn one inbound attachment into the engine's `files` payload.
   *
   * A channel that cannot download files still runs the turn: the model is
   * told, in one prepended line, that the attachment exists but its contents
   * are unavailable. A failed download is the caller's to report — it comes
   * back as `error` and no prompt is sent.
   */
  private async attachmentFor(
    msg: Inbound,
    adapter: Adapter,
  ): Promise<{
    files: Array<{ uri: string; name: string }> | undefined
    notice: string
    error?: string
  }> {
    const ref = msg.file
    if (ref === undefined) return { files: undefined, notice: "" }
    if (adapter.caps.files !== true || typeof adapter.fetchFile !== "function") {
      return {
        files: undefined,
        notice:
          "(the user sent an attachment this channel cannot download — no file contents are available for this turn)",
      }
    }

    // Size/MIME admission happens before any download: an oversize or
    // unsupported image is a visible refusal, never a wasted fetch or a silent
    // turn. Photos cap at 10 MB, documents at 20 MB (the engine's own limit).
    const photo = isPhotoRef(ref)
    const limit = photo ? PHOTO_MAX_BYTES : DOCUMENT_MAX_BYTES
    const kind = photo ? "photo" : "document"
    if (typeof ref.size === "number" && Number.isFinite(ref.size) && ref.size > limit) {
      return {
        files: undefined,
        notice: "",
        error: `${kind} is too large (${formatBytes(ref.size)}) — the limit is ${formatBytes(limit)}`,
      }
    }
    const declaredMime = (ref.mime ?? "").toLowerCase()
    if (declaredMime.startsWith("image/") && !IMAGE_PASS_THROUGH.has(declaredMime)) {
      return {
        files: undefined,
        notice: "",
        error: `${ref.mime} is not supported — send JPEG, PNG, WebP, GIF or HEIC`,
      }
    }

    try {
      const blob = await adapter.fetchFile(ref)
      const bytes = Buffer.from(await blob.arrayBuffer())
      // The platform can under-report (or omit) `file_size`; the byte count is
      // authoritative and is checked before the base64 payload is built.
      if (bytes.length > limit) {
        return {
          files: undefined,
          notice: "",
          error: `${kind} is too large (${formatBytes(bytes.length)}) — the limit is ${formatBytes(limit)}`,
        }
      }
      const { mime, name } = attachmentMeta(ref)
      return {
        files: [{ uri: `data:${mime};base64,${bytes.toString("base64")}`, name }],
        notice: "",
      }
    } catch (error) {
      return { files: undefined, notice: "", error: messageOf(error) }
    }
  }

  private async conversation(
    msg: Inbound,
    adapter: Adapter,
    room: RoomRow,
  ): Promise<InboundOutcome | void> {
    const bot = room.bot_name
    // The lane's live session; the main lane's first message births the anchor,
    // a topic lane births its own.
    let sessionID = await this.sessionForRoom(bot, room)
    await this.waitForRecovery(sessionID)

    // Hot path (S2): the row `route()` captured is a snapshot and
    // `sessionForRoom` awaited an engine call. Re-read the lane before acting;
    // if it was switched while we were birthing/reading, follow the lane.
    room = this.store.roomGet(room.id) ?? room
    if (
      room.active_session_id !== null &&
      room.active_session_id !== "" &&
      room.active_session_id !== sessionID
    ) {
      this.log("info", "lane moved during turn prep; following the lane", {
        bot,
        room: room.id,
        from: sessionID,
        to: room.active_session_id,
      })
      sessionID = room.active_session_id
    }

    // Compliance entry (non-Claude only) rides the session like the room card.
    await this.syncComplianceEntry(bot, sessionID)

    // A prompt is the user's message and nothing else. Persona and memory are
    // native instruction sources the engine loads (§5), so no volatile [turn]
    // block, digest, anchoring line or identity notice rides a prompt. A
    // session outside this bot's home is only steered (bare text, as before);
    // a group keeps the one `[Name]:` prefix because several people share it.
    let foreign = await this.isForeignSession(bot, sessionID)
    const compose = (): string =>
      foreign || room.kind !== "group"
        ? msg.text
        : `[${sanitizeName(msg.sender.name)}]: ${msg.text}`
    let composed = compose()

    // The attachment is fetched before the ledger opens: a download failure is
    // a chat-visible answer with no turn owed, exactly like any failed attachment.
    const attachment = await this.attachmentFor(msg, adapter)
    if (attachment.error !== undefined) {
      await this.sendText(
        adapter,
        roomRefOf(room),
        `⚠ could not read your attachment: ${attachment.error}`,
      )
      return
    }
    const hasFiles = attachment.files !== undefined && attachment.files.length > 0

    // Final re-read before the ledger opens: the attachment fetch awaited, so
    // an old lane snapshot must never decide which session this turn enters.
    // If the lane moved, follow it.
    const laneNow = this.store.roomGet(room.id) ?? room
    const laneActive = laneNow.active_session_id
    if (laneActive !== null && laneActive !== "" && laneActive !== sessionID) {
      this.log("info", "lane moved during composition; following the lane", {
        bot,
        room: room.id,
        from: sessionID,
        to: laneActive,
      })
      sessionID = laneActive
      const foreignNow = await this.isForeignSession(bot, sessionID)
      if (foreignNow !== foreign) {
        foreign = foreignNow
        composed = compose()
      }
    }
    room = laneNow

    // A channel without a download path still runs: one line tells the model
    // the attachment exists but its contents are out of reach.
    const prompt = attachment.notice === "" ? composed : `${attachment.notice}\n${composed}`

    // Durable room card (instruction entry, move-frequency): the prompt itself
    // stays bare. An unchanged card costs a map lookup, never a PUT.
    // Ledger first: from here on a crash is visible instead of silent (§4).
    const obligationID = this.stageObligation(room, msg, bot, sessionID)

    // The session carries the card of whoever renders it. A turn may end
    // during the write, so re-read the live turn after the await.
    let running = this.active.get(sessionID)
    if (running?.ended === true) {
      await running.done
      running = this.active.get(sessionID)
    }
    await this.syncRoomCard(room, sessionID)

    // Steering (§4): a turn is already live in this session, so this inbound
    // rides it. The prompt is delivered "steer" — the engine folds it into the
    // running turn and the one renderer that is already streaming answers both.
    if (running !== undefined) {
      running.obligations.add(obligationID)
      if (running.deliveryState !== undefined) {
        this.persistTurnDelivery(running.deliveryState, running.obligations)
      }
      this.recordInboundPrompt(msg, sessionID, prompt)
      const steer = this.engine.prompt(sessionID, prompt, "steer", attachment.files)
      try {
        const item = await steer
        this.trackWaitingSteer(running, msg, room.id, adapter, item.id)
        this.markPromptAdmitted(msg)
        this.markLaneHandoff(msg)
        this.log("info", "steer delivered into the running turn", {
          bot,
          session: sessionID,
          obligation: obligationID,
        })
      } catch (error) {
        // Out of the turn's set first: a failed steer must not be settled as
        // delivered when the running turn finally ends.
        running.obligations.delete(obligationID)
        this.store.obligationMark(obligationID, "failed", messageOf(error))
        this.log("error", "steer failed", {
          bot,
          session: sessionID,
          obligation: obligationID,
          error: messageOf(error),
        })
        if (hasFiles && error instanceof EngineHttpError) {
          await this.sendText(
            adapter,
            roomRefOf(room),
            `⚠ the engine refused the attachment: ${messageOf(error)}`,
          )
        }
        this.rememberRoom(sessionID, room)
        return { ok: false, error: messageOf(error) }
      }
      this.rememberRoom(sessionID, room)
      // The reply streams wherever the running turn renders, which may not be here.
      return running.roomID === room.id && running.adapter === adapter
        ? { ok: true }
        : { ok: true, steered: true }
    }

    let settle: () => void = () => {}
    const done = new Promise<void>((resolve) => {
      settle = resolve
    })
    const state: ActiveTurn = {
      obligations: new Set([obligationID]),
      gap: false,
      done,
      roomID: room.id,
      adapter: this.adapterOf(room.adapter),
      ended: false,
      channelSentRooms: new Set<string>(),
    }
    // Set only when the prompt itself is rejected, so a later turn failure
    // (a stream error, a gap mismatch) never masquerades as an attachment 400.
    let promptError: unknown
    try {
      await this.enqueueTurn(sessionID, async () => {
        // R3: claim INSIDE the enqueue. Claiming before it left a window where
        // a second inbound saw `active` while no turn had started, and its
        // steer could fold into a queued turn's renderer instead of this one.
        this.active.set(sessionID, state)
        try {
          await this.runTurn(sessionID, room, bot, state, async () => {
            try {
              this.recordInboundPrompt(msg, sessionID, prompt)
              await this.engine.prompt(sessionID, prompt, "steer", attachment.files)
              this.markPromptAdmitted(msg)
              this.markLaneHandoff(msg)
            } catch (error) {
              promptError = error
              throw error
            }
          })
        } finally {
          if (this.active.get(sessionID) === state) this.active.delete(sessionID)
        }
      })
    } catch (error) {
      if (hasFiles && promptError instanceof EngineHttpError) {
        // The engine said no to the attachment, so no turn ran: say which side
        // refused and fall through, still recording the room as the last one.
        await this.sendText(
          adapter,
          roomRefOf(room),
          `⚠ the engine refused the attachment: ${messageOf(promptError)}`,
        )
      } else {
        throw error
      }
    } finally {
      settle()
    }

    this.rememberRoom(sessionID, room)
  }

  /**
   * One turn, start to finish: render the stream, wait for the terminal event,
   * verify any stream gap against REST, then settle EVERY obligation that
   * steered into it.
   *
   * `send` is the turn's only difference by kind: a conversation sends the
   * composed prompt, an engine command sends `commandExecute`. Rendering,
   * gap verification and ledger settlement are shared verbatim.
   */
  private async runTurn(
    sessionID: string,
    room: RoomRow,
    bot: string,
    state: ActiveTurn,
    send: () => Promise<void>,
    options: {
      watchdogMs?: number
      events?: AsyncIterable<EngineEvent>
      initialState?: RenderDeliveryState
      beforeEvents?: (handle: RenderHandle) => Promise<void>
      mirror?: boolean
      activityPreamble?: string
      suppressFinalAnswer?: () => boolean
    } = {},
  ): Promise<void> {
    const adapter = this.adapterOf(room.adapter)
    if (adapter === undefined) {
      for (const id of state.obligations) {
        this.store.obligationMark(id, "failed", `adapter ${room.adapter} is not running`)
      }
      this.log("warn", "turn dropped: adapter not running", {
        bot,
        session: sessionID,
        adapter: room.adapter,
      })
      if (this.active.get(sessionID) === state) this.active.delete(sessionID)
      return
    }

    if (
      state.channelSentRooms.size === 0 &&
      Array.isArray(options.initialState?.channelSentRooms)
    ) {
      for (const roomID of options.initialState.channelSentRooms) state.channelSentRooms.add(roomID)
    }

    // Typing indicator (Hermes-style): re-armed across the whole turn — a
    // one-shot on/off cannot express Telegram's ~5s action expiry.
    const typingEnabled = this.config.get("typing.enabled") !== false
    const keeper = new TypingKeeper(adapter, {
      enabled: typingEnabled,
      intervalMs: Number(this.config.get("typing.intervalMs") ?? DEFAULT_TYPING_INTERVAL_MS),
      log: (level, message, fields) => this.log(level, message, fields),
    })
    keeper.start(roomRefOf(room))

    // Only reasoning written during THIS turn may be shown: the transcript
    // includes every earlier turn, and picking the latest part blindly showed
    // a stale thought from a previous question.
    const turnStartedAt = Date.now()
    const renderer = new StreamRenderer(adapter, {
      // The keeper owns the indicator when enabled.
      typing: !typingEnabled,
      verbose: options.mirror === true ? "thoughts" : this.verboseFor(bot),
      // The Stop button names the session this turn belongs to, never the lane.
      stopValue: `cmd:stop:${sessionID}`,
      // Reasoning streams live (`session.reasoning.*`), which is the primary
      // path; this transcript read is only the fallback for a provider that
      // stores reasoning without streaming it. It must return the NEWEST
      // reasoning part of this turn: the page is newest-first, so taking the
      // last match in the loop showed the turn's (or an earlier step's) first
      // thought forever instead of the latest one.
      reasoningTail: async () => {
        try {
          const messages = await this.engine.messages(sessionID, { limit: 40, order: "desc" })
          for (const message of messages) {
            const created = message.time?.created ?? 0
            if (created < turnStartedAt - 3000) continue
            for (const part of message.content ?? []) {
              if (part.type === "reasoning" && typeof part.text === "string" && part.text.trim() !== "") {
                return part.text
              }
            }
          }
          return null
        } catch {
          return null
        }
      },
      // Every reasoning part of this turn, oldest message first, for the
      // Telegram progress log. Empty strings keep part indexes aligned.
      reasoningParts: async () => {
        try {
          const messages = await this.engine.messages(sessionID, { limit: 40, order: "desc" })
          const out: Array<{ messageID: string; texts: string[] }> = []
          for (const message of messages) {
            const created = message.time?.created ?? 0
            if (created < turnStartedAt - 3000) continue
            if (message.type !== "assistant") continue
            const texts: string[] = []
            for (const part of message.content ?? []) {
              if (part.type !== "reasoning") continue
              texts.push(typeof part.text === "string" ? part.text : "")
            }
            out.push({ messageID: message.id, texts })
          }
          return out.reverse()
        } catch {
          return []
        }
      },
      // A tool call's success/failure frame can be lost to a gift-less gap;
      // the transcript part carries `state.metadata.output`. Read-only, capped.
      toolTail: async (id: string) => {
        try {
          const messages = await this.engine.messages(sessionID, { limit: 30, order: "desc" })
          for (const message of messages) {
            for (const raw of message.content ?? []) {
              if (raw.type !== "tool") continue
              const part = raw as unknown as {
                id?: unknown
                callID?: unknown
                toolCallID?: unknown
                state?: { status?: unknown; output?: unknown; metadata?: { output?: unknown } }
                metadata?: { output?: unknown }
              }
              const callID =
                typeof part.callID === "string"
                  ? part.callID
                  : typeof part.toolCallID === "string"
                    ? part.toolCallID
                    : typeof part.id === "string"
                      ? part.id
                      : ""
              if (callID !== id) continue
              const status = typeof part.state?.status === "string" ? part.state.status : ""
              const output =
                part.state?.metadata?.output ??
                part.state?.output ??
                part.metadata?.output
              return {
                status:
                  status === "error" || status === "failed"
                    ? ("failed" as const)
                    : status === "completed" || status === "success"
                      ? ("done" as const)
                      : undefined,
                output: typeof output === "string" ? output : undefined,
              }
            }
          }
          return null
        } catch {
          return null
        }
      },
      onFormCreated: (form) => {
        void this.formCreated(adapter, room, form)
      },
      onFormReplied: (data) => {
        this.formReplied(room, data)
      },
      onFormCancelled: (data) => {
        void this.formCancelled(adapter, room, data)
      },
      log: {
        info: (message) => this.log("info", message, { session: sessionID }),
        warn: (message) => this.log("warn", message, { session: sessionID }),
        error: (message) => this.log("error", message, { session: sessionID }),
      },
      // A gap marker inside an open turn means deltas were lost; remember it
      // and reconcile against the transcript when the turn ends.
      onStreamGap: () => {
        state.gap = true
      },
      // Remember what we sent so /undo can delete it later.
      onSent: (ref) => this.store.chatLogAdd(room.id, "out", ref.id),
      // Enforcement (§10): every card gets a hard deadline.
      onPermissionAsk: (ask, _replyHint, delivered) =>
        this.watchAsk(sessionID, room, ask, delivered ?? true),
      initialState: options.initialState,
      deferActivityCleanup: true,
      ...(options.activityPreamble === undefined ? {} : { activityPreamble: options.activityPreamble }),
      ...(options.suppressFinalAnswer === undefined
        ? {}
        : { suppressFinalAnswer: options.suppressFinalAnswer }),
      onDeliveryState: (delivery) => {
        delivery.channelSentRooms = [...state.channelSentRooms]
        state.deliveryState = delivery
        this.persistTurnDelivery(delivery, state.obligations)
      },
    })
    // Subscribe before prompting: the stream has no replay, so the renderer
    // must be listening before the turn can emit its first delta.
    let releaseGate: () => void = () => {}
    const gate = new Promise<void>((resolveGate) => {
      releaseGate = resolveGate
    })
    const rawEvents =
      options.events ??
      this.engine.events([...TURN_EVENTS], {
        ...(this.shuttingDown ? { signal: AbortSignal.abort() } : {}),
      })
    const events = this.followSteers(
      sessionID,
      (async function* () {
        await gate
        yield* rawEvents
      })(),
      state,
    )
    const handle = renderer.render(sessionID, events, roomRefOf(room))
    state.handle = handle
    try {
      if (options.beforeEvents !== undefined) await options.beforeEvents(handle)
      releaseGate()
      // "steer" on an idle session starts the turn immediately; the same
      // delivery is what injects a mid-turn message into a live one.
      await send()
      if (!this.shuttingDown) {
        this.syncTopicTitle(room, sessionID, TOPIC_TITLE_TURN_ATTEMPTS)
      }
      await this.awaitTurnEnd(sessionID, handle, options.watchdogMs)
      state.ended = true
      if (state.cancelled === true && !this.shuttingDown) {
        for (const id of state.obligations) {
          this.store.obligationMark(id, "abandoned", "lane moved away from the mirrored turn")
        }
        this.log("info", "mirrored turn cancelled: lane moved", {
          session: sessionID,
          room: room.id,
        })
        return
      }
      if (this.shuttingDown) {
        this.log("info", "turn interrupted by shutdown; left for recovery", {
          bot,
          session: sessionID,
          obligations: [...state.obligations],
        })
        return
      }
      try {
        if (state.gap) await this.verifyGap(sessionID, room, adapter, handle.text(), state)
      } finally {
        await handle.finishActivity()
      }
      for (const id of state.obligations) this.store.obligationMark(id, "delivered")
      this.log("info", "turn delivered", {
        bot,
        session: sessionID,
        obligations: [...state.obligations],
        gapVerified: state.gap,
      })
      // Learning loop: a tool-heavy turn may have taught something. Never
      // blocks the reply, and never runs while another review is in flight.
      void this.maybeReview(adapter, room, bot, sessionID, turnStartedAt)
    } catch (error) {
      handle.abort()
      if (!this.shuttingDown && state.cancelled !== true) {
        for (const id of state.obligations) this.store.obligationMark(id, "failed", messageOf(error))
        this.log("error", "turn failed", {
          bot,
          session: sessionID,
          obligations: [...state.obligations],
          error: messageOf(error),
        })
      }
      throw error
    } finally {
      keeper.stop()
      state.channelSentRooms.clear()
      for (const landed of state.waitingSteers?.values() ?? []) landed()
      state.waitingSteers?.clear()
      if (this.active.get(sessionID) === state) this.active.delete(sessionID)
      // The engine names a new session from its first message; a threaded
      // lane's topic follows that name (and every later rename).
      this.syncTopicTitle(room, sessionID)
    }
  }

  /**
   * The turn's event stream as the renderer sees it, tracking inbox deliveries
   * and marking the turn ended on its terminal event.
   */
  private async *followSteers(
    sessionID: string,
    events: AsyncIterable<EngineEvent>,
    state: ActiveTurn,
  ): AsyncGenerator<EngineEvent> {
    const source = events[Symbol.asyncIterator]()
    try {
      for (;;) {
        const step = await source.next()
        if (step.done === true) return
        const event = step.value
        if (event.type === "unhandled") {
          const data = event.raw.data as { sessionID?: unknown; inboxID?: unknown } | undefined
          if (event.raw.type === "session.inbox.delivered" && typeof data?.inboxID === "string") {
            if (data.sessionID === sessionID) {
              ;(state.deliveredInbox ??= new Set()).add(data.inboxID)
              const landed = state.waitingSteers?.get(data.inboxID)
              state.waitingSteers?.delete(data.inboxID)
              landed?.()
            }
          }
        } else if (
          (event.type === "session.execution.succeeded" ||
            event.type === "session.execution.failed" ||
            event.type === "session.execution.interrupted") &&
          event.data.sessionID === sessionID
        ) {
          state.ended = true
        }
        yield event
      }
    } finally {
      // Not awaited: a pending read would hold `return()` until the next frame.
      void source.return?.()
    }
  }

  /**
   * Wait for the renderer's terminal event. Conversation turns simply wait; an
   * engine command may return 204 without starting a turn at all (a pure state
   * command), which would leave the renderer waiting for an execution event
   * that never comes — and hold this session's turn chain forever. So command
   * turns carry a watchdog: on expiry the renderer closes with whatever it
   * delivered and the obligations settle as usual.
   */
  private async awaitTurnEnd(
    sessionID: string,
    handle: RenderHandle,
    watchdogMs: number | undefined,
  ): Promise<void> {
    if (watchdogMs === undefined) {
      await handle.done
      return
    }

    let timer: NodeJS.Timeout | undefined
    const watchdog = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), watchdogMs)
      timer.unref()
    })
    try {
      const outcome = await Promise.race([handle.done.then(() => "done" as const), watchdog])
      if (outcome === "timeout") {
        handle.abort()
        this.log("warn", "command turn watchdog fired; settling with delivered text", {
          session: sessionID,
          watchdogMs,
        })
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * A gap ate a slice of the turn. REST is the only truth: compare the final
   * transcript text with what the stream delivered and repair the difference —
   * edit the existing answer message where the adapter can, otherwise append
   * only the missing bytes. No recovery marker.
   */
  private async verifyGap(
    sessionID: string,
    room: RoomRow,
    adapter: Adapter,
    delivered: string,
    state?: ActiveTurn,
  ): Promise<void> {
    let final: string | null = null
    try {
      final = await this.lastAssistantText(sessionID)
    } catch (error) {
      this.log("warn", "gap verify: transcript unreadable", {
        session: sessionID,
        error: messageOf(error),
      })
      return
    }
    if (final === null) {
      this.log("warn", "gap verify: no assistant text in the transcript", { session: sessionID })
      return
    }

    const F = final.trim()
    const D = delivered.trim()
    if (F === D) {
      this.log("info", "gap verify: stream and transcript agree", {
        session: sessionID,
        chars: F.length,
      })
      return
    }

    const segments = state?.deliveryState?.segments ?? []
    const lastSegment = segments[segments.length - 1]
    const firstRef = lastSegment?.refs[0] ?? null
    const extendsDelivered = F.startsWith(D)
    const tail = extendsDelivered ? F.slice(D.length).trimStart() : F
    if (adapter.caps.edit && firstRef !== null) {
      const plan = planOut({ text: F }, adapter.caps)
      try {
        const existing = lastSegment?.refs.map((ref) => ref ?? undefined) ?? []
        for (let index = 0; index < plan.chunks.length; index += 1) {
          const chunk = plan.chunks[index] ?? ""
          const ref = existing[index]
          if (ref !== undefined) {
            if ((lastSegment?.texts[index] ?? "") !== chunk) {
              await adapter.edit(roomRefOf(room), ref, chunk)
              if (lastSegment !== undefined) lastSegment.texts[index] = chunk
              if (lastSegment !== undefined) lastSegment.deliveredText = F
              if (state?.deliveryState !== undefined) {
                this.persistTurnDelivery(state.deliveryState, state.obligations)
              }
            }
          } else {
            const sent = await adapter.send(roomRefOf(room), { text: chunk })
            if (!sent.ok) throw new Error(sent.error ?? "gap repair send failed")
            if (lastSegment !== undefined && sent.ref !== undefined) lastSegment.refs[index] = sent.ref
          }
        }
        this.log("info", "gap verify: repaired existing answer", {
          session: sessionID,
          delivered: D.length,
          final: F.length,
          appended: extendsDelivered,
        })
      } catch (error) {
        this.noteGapSendFailure(sessionID, error)
      }
      return
    }

    try {
      if (extendsDelivered && tail !== "") {
        await adapter.send(roomRefOf(room), { text: tail })
        this.log("info", "gap verify: appended the missing tail", {
          session: sessionID,
          chars: tail.length,
        })
      } else if (tail !== "") {
        await adapter.send(roomRefOf(room), { text: tail })
        this.log("warn", "gap verify: transcript diverged; sent transcript text", {
          session: sessionID,
          delivered: D.length,
          final: F.length,
        })
      }
    } catch (error) {
      this.noteGapSendFailure(sessionID, error)
    }
  }

  /** A gap-repair send that throws must never fail a turn that already landed. */
  private noteGapSendFailure(sessionID: string, error: unknown): void {
    if (this.gapSendWarned.has(sessionID)) return
    this.gapSendWarned.add(sessionID)
    this.log("warn", "gap verify: repair send failed (turn still settled)", {
      session: sessionID,
      error: messageOf(error),
    })
  }

  /**
   * Serialise turns per session: the engine queues prompts, but two concurrent
   * renderers on one session would interleave text. Commands bypass this and
   * stay live — `/stop` has to reach a running turn.
   */
  private enqueueTurn<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(sessionID) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.turns.set(sessionID, settled)
    return run.finally(() => {
      if (this.turns.get(sessionID) === settled) this.turns.delete(sessionID)
    })
  }

  // -------------------------------------------------------------------------
  // Boot recovery + graceful stop (§4)
  // -------------------------------------------------------------------------

  /** Claim dead-owner obligations synchronously so boot can reserve sessions. */
  prepareRecovery(): void {
    if (this.recoveryPrepared) return
    this.recoveryPrepared = true
    const claimed = this.store.obligationClaim(process.pid, this.startedAt)
    this.log("info", "reconcile claimed obligations", { claimed: claimed.length })
    if (claimed.length > 0) this.registerRecoveryRows(claimed)
  }

  private kickRecoveryEntry(sessionID: string, entry: RecoveryEntry): Promise<void> {
    if (entry.started === true) return Promise.resolve()
    entry.started = true
    return this.recoverSession(sessionID, entry)
  }

  private registerRecoveryRows(rows: ObligationRow[]): void {
    const bySession = new Map<string, ObligationRow[]>()
    for (const row of rows) {
      const payload = parsePayload(row.payload_json)
      const sessionID = typeof payload.session_id === "string" ? payload.session_id : ""
      if (sessionID === "") {
        this.log("warn", "obligation has no session payload; left attempting (ambiguous)", {
          obligation: row.obligation_id,
        })
        continue
      }
      const list = bySession.get(sessionID) ?? []
      list.push(row)
      bySession.set(sessionID, list)
    }
    for (const [sessionID, list] of bySession) {
      const existing = this.recovering.get(sessionID)
      if (existing !== undefined) {
        existing.rows.push(...list)
        continue
      }
      let resolveReady: () => void = () => {}
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve
      })
      const entry: RecoveryEntry = { sessionID, rows: list, ready, resolveReady }
      this.recovering.set(sessionID, entry)
      this.recoveryGroups.push({ sessionID, rows: list })
      if (this.recoveryStarted) {
        void this.kickRecoveryEntry(sessionID, entry)
      }
    }
  }

  private releaseRecoveryEntry(sessionID: string, entry: RecoveryEntry): void {
    if (this.recovering.get(sessionID) === entry) this.recovering.delete(sessionID)
    entry.resolveReady()
  }

  private async waitForRecovery(sessionID: string): Promise<void> {
    const entry = this.recovering.get(sessionID)
    if (entry !== undefined) await entry.ready
  }

  /** Start background recovery; never awaited by gateway boot. */
  startRecovery(): Promise<void> {
    if (!this.recoveryPrepared) this.prepareRecovery()
    this.recoveryStarted = true
    this.replayQueuedInbounds()
    if (!this.approvalsBootScanned) {
      this.approvalsBootScanned = true
      void this.scanDmLaneApprovals()
    }
    const groups = this.recoveryGroups.splice(0)
    const restore = this.formsRestored
      ? Promise.resolve()
      : ((this.formsRestored = true), this.restorePendingForms())
    const previous = this.recoveryTask ?? Promise.resolve()
    const recover =
      groups.length > 0
        ? Promise.all(
            groups.map((group) => {
              const entry = this.recovering.get(group.sessionID)
              return entry === undefined
                ? Promise.resolve()
                : this.kickRecoveryEntry(group.sessionID, entry)
            }),
          ).then(() => undefined)
        : previous
    const task = Promise.all([restore, recover]).then(() => undefined)
    this.recoveryTask = task
    return task
  }

  /** Compatibility: claim synchronously, recover in background. */
  reconcile(): Promise<void> {
    this.prepareRecovery()
    return this.startRecovery()
  }

  /** Resolve the session's current lane; alternative lookups re-check binding. */
  private laneForSession(
    sessionID: string,
    preferredRoomID?: string,
  ): { room: RoomRow; adapter: Adapter } | null {
    const candidates: RoomRow[] = []
    if (preferredRoomID !== undefined && preferredRoomID !== "") {
      const preferred = this.store.roomGet(preferredRoomID)
      if (preferred !== null && preferred.active_session_id === sessionID) candidates.push(preferred)
    }
    const active = this.store.roomFindActive(sessionID)
    if (active !== null && active.active_session_id === sessionID) {
      if (!candidates.some((room) => room.id === active.id)) candidates.push(active)
    }
    if (candidates.length === 0) {
      const lastID = this.store.sessionLastRoomGet(sessionID)
      if (lastID !== null && lastID !== "") {
        const last = this.store.roomGet(lastID)
        if (last !== null && last.active_session_id === sessionID) candidates.push(last)
      }
    }
    for (const room of candidates) {
      const adapter = this.adapterOf(room.adapter)
      if (adapter !== undefined) return { room, adapter }
    }
    return null
  }

  private abandonRecoveryRows(
    rows: ObligationRow[],
    reason: string,
    fields: Record<string, unknown> = {},
  ): void {
    for (const row of rows) this.store.obligationMark(row.obligation_id, "abandoned", reason)
    this.log("warn", "obligation abandoned", { reason, ...fields })
  }

  private async scanDmLaneApprovals(): Promise<void> {
    let rooms: RoomRow[]
    try {
      rooms = this.store.roomListActiveDmLanes()
    } catch {
      return
    }
    const seenSessions = new Set<string>()
    for (const room of rooms) {
      if (this.shuttingDown) return
      const fresh = this.store.roomGet(room.id) ?? room
      const sessionID = fresh.active_session_id
      if (sessionID === null || sessionID === "") continue
      if (seenSessions.has(sessionID)) continue
      seenSessions.add(sessionID)
      if (this.recovering.has(sessionID) || this.active.has(sessionID) || this.mirroring.has(sessionID)) {
        continue
      }
      const adapter = this.adapterOf(fresh.adapter)
      if (adapter === undefined) continue
      let pending: PermissionAsk[]
      try {
        pending = await this.engine.permissions(sessionID)
      } catch {
        continue
      }
      for (const ask of Array.isArray(pending) ? pending : []) {
        if (this.shuttingDown) return
        if (ask === null || typeof ask.id !== "string" || this.asks.has(ask.id)) continue
        let delivered = true
        for (const out of permissionCardMessages(ask, adapter.caps)) {
          try {
            const sent = await adapter.send(roomRefOf(fresh), out)
            if (!sent.ok) {
              delivered = false
              break
            }
          } catch {
            delivered = false
            break
          }
        }
        this.watchAsk(sessionID, fresh, ask, delivered)
        this.log("info", "pending approval restored for DM lane", {
          session: sessionID,
          room: fresh.id,
          ask: ask.id,
          delivered,
        })
      }
    }
  }

  private async rejectPendingAsks(sessionID: string): Promise<void> {
    if (this.shuttingDown) return
    let pending: PermissionAsk[]
    try {
      pending = await this.engine.permissions(sessionID)
    } catch (error) {
      this.log("warn", "pending ask scan failed", {
        session: sessionID,
        error: messageOf(error),
      })
      return
    }
    let rejected = 0
    for (const ask of Array.isArray(pending) ? pending : []) {
      try {
        await this.engine.permissionReply(sessionID, ask.id, "reject", STALE_ASK_REASON)
        rejected += 1
        this.log("info", "orphan pending ask denied: no reachable lane", {
          session: sessionID,
          ask: ask.id,
        })
      } catch (error) {
        this.log("warn", "orphan pending ask deny failed", {
          session: sessionID,
          ask: ask.id,
          error: messageOf(error),
        })
      }
    }
    this.log("info", "stale asks rejected", {
      session: sessionID,
      pending: Array.isArray(pending) ? pending.length : 0,
      rejected,
    })
  }

  /** Synchronous mirror guard: current DM Telegram lane + no chat run. */
  private mirrorBindingOk(sessionID: string, roomID: string): RoomRow | null {
    if (this.shuttingDown) return null
    const room = this.store.roomGet(roomID)
    if (room === null) return null
    if (room.active_session_id !== sessionID) return null
    if (room.kind !== "dm" || room.adapter !== "telegram") return null
    if (this.adapterOf(room.adapter) === undefined) return null
    const run = this.store.runGetBySession(sessionID)
    if (run !== null && run.deliver === "chat") return null
    return room
  }

  /** Async mirror eligibility check (adds the child-session rejection). */
  private async mirrorEligible(sessionID: string, roomID: string): Promise<boolean> {
    if (this.mirrorBindingOk(sessionID, roomID) === null) return false
    try {
      const info = await this.engine.sessionGet(sessionID)
      if (typeof info.parentID === "string" && info.parentID !== "") return false
    } catch {
      return false
    }
    return this.mirrorBindingOk(sessionID, roomID) !== null
  }

  private async recoverSession(sessionID: string, entry: RecoveryEntry): Promise<void> {
    const controller = new AbortController()
    this.recoveryControllers.add(controller)
    let subscription: {
      events: AsyncIterable<EngineEvent>
      first: Promise<void>
      close: () => void
    } | null = null
    const release = (): void => {
      this.releaseRecoveryEntry(sessionID, entry)
    }
    try {
      if (this.shuttingDown) return
      const primary = entry.rows[0]!
      const mirror = entry.rows.some((row) => parsePayload(row.payload_json).mirror === true)

      let lane: { room: RoomRow; adapter: Adapter } | null = null
      if (mirror) {
        const stored = this.store.roomGet(primary.room_id)
        const adapter = stored === null ? undefined : this.adapterOf(stored.adapter)
        if (
          stored !== null &&
          adapter !== undefined &&
          stored.active_session_id === sessionID
        ) {
          lane = { room: stored, adapter }
        }
      } else {
        lane = this.laneForSession(sessionID, primary.room_id)
      }
      if (lane === null) {
        if (!mirror) await this.rejectPendingAsks(sessionID)
        this.abandonRecoveryRows(
          entry.rows,
          mirror ? "mirror lane is no longer bound to the session" : "session has no current lane",
          { session: sessionID, adapter: primary.adapter, room: primary.room_id },
        )
        return
      }
      let room = lane.room
      let adapter = lane.adapter
      if (mirror && !(await this.mirrorEligible(sessionID, room.id))) {
        this.abandonRecoveryRows(entry.rows, "mirror lane is no longer eligible", {
          session: sessionID,
          room: room.id,
        })
        return
      }

      // Subscribe before reading the transcript (SSE has no replay).
      subscription = this.subscribeRecoveryEvents(sessionID, controller)
      await Promise.race([subscription.first, this.sleepMs(3_000)])

      let archived = false
      let child = false
      try {
        const session = await this.engine.sessionGet(sessionID)
        archived = session.time?.archived !== undefined
        child = typeof session.parentID === "string" && session.parentID !== ""
      } catch (error) {
        subscription.close()
        await this.rejectPendingAsks(sessionID)
        this.abandonRecoveryRows(entry.rows, `session ${sessionID} unreadable: ${messageOf(error)}`, {
          session: sessionID,
          error: messageOf(error),
        })
        return
      }
      if (archived) {
        subscription.close()
        await this.rejectPendingAsks(sessionID)
        this.abandonRecoveryRows(entry.rows, "session is archived", { session: sessionID })
        return
      }
      if (mirror && child) {
        subscription.close()
        this.abandonRecoveryRows(entry.rows, "mirror session is a child session", {
          session: sessionID,
        })
        return
      }

      const transcript = await this.readTurnTranscript(sessionID)
      const probe = await this.probeSessionIdle(sessionID)
      const idle = probe === true ? true : probe === false ? false : transcript.ended
      let pendingAsks: PermissionAsk[] = []
      try {
        pendingAsks = await this.engine.permissions(sessionID)
      } catch {
        pendingAsks = []
      }

      let initialState: RenderDeliveryState | undefined
      for (const row of entry.rows) {
        if (typeof row.delivery_json !== "string" || row.delivery_json === "") continue
        try {
          const parsed = JSON.parse(row.delivery_json) as RenderDeliveryState
          if (parsed !== null && typeof parsed === "object" && Array.isArray(parsed.segments)) {
            initialState = parsed
            break
          }
        } catch {
          // Ignore corrupt delivery state; transcript still recovers the text.
        }
      }
      if (this.shuttingDown) return

      const startFound = transcript.startFound
      const recoveryInitial = startFound ? initialState : undefined
      let settle: () => void = () => {}
      const done = new Promise<void>((resolve) => {
        settle = resolve
      })
      const state: ActiveTurn = {
        obligations: new Set(entry.rows.map((row) => row.obligation_id)),
        gap: false,
        done,
        roomID: room.id,
        adapter,
          ended: false,
        channelSentRooms: new Set<string>(
          Array.isArray(recoveryInitial?.channelSentRooms) ? recoveryInitial.channelSentRooms : [],
        ),
        ...(mirror ? { mirror: true } : {}),
        ...(recoveryInitial !== undefined ? { deliveryState: recoveryInitial } : {}),
      }
      const preamble = this.quoteFirstLine(transcript.userText)
      const seenAsks = new Set<string>()
      const syntheticAsks = pendingAsks.map((ask) => {
        seenAsks.add(ask.id)
        return {
          type: "permission.asked" as const,
          id: `recover-ask-${ask.id}`,
          created: Date.now(),
          data: ask,
        } as EngineEvent
      })

      const verifyLane = (): { room: RoomRow; adapter: Adapter } | null => {
        if (mirror) {
          const current = this.mirrorBindingOk(sessionID, room.id)
          if (current === null) return null
          const currentAdapter = this.adapterOf(current.adapter)
          return currentAdapter === undefined ? null : { room: current, adapter: currentAdapter }
        }
        return this.laneForSession(sessionID, room.id)
      }

      if (idle) {
        subscription.close()
        subscription = null
        const finalText = transcript.finalText ?? INCOMPLETE_REPLY
        const targets: RenderTarget[] = !startFound
          ? [{ text: INCOMPLETE_REPLY, identity: null }]
          : this.recoveryTargets(transcript, recoveryInitial, finalText)
        const events = (async function* (): AsyncGenerator<EngineEvent> {
          for (const ask of syntheticAsks) yield ask
          yield {
            type: "session.execution.succeeded",
            id: `recover-done-${sessionID}`,
            created: Date.now(),
            data: { sessionID },
          } as EngineEvent
        })()
        try {
          await this.enqueueTurn(sessionID, async () => {
            if (this.shuttingDown) return
            const verified = verifyLane()
            if (verified === null) {
              if (!mirror) await this.rejectPendingAsks(sessionID)
              this.abandonRecoveryRows(entry.rows, "session has no current lane", {
                session: sessionID,
                room: room.id,
              })
              return
            }
            room = verified.room
            adapter = verified.adapter
            state.roomID = room.id
            state.adapter = adapter
            this.active.set(sessionID, state)
            const bot = room.bot_name
            try {
              await this.runTurn(sessionID, room, bot, state, async () => {}, {
                events,
                ...(mirror ? { mirror: true } : {}),
                ...(recoveryInitial !== undefined ? { initialState: recoveryInitial } : {}),
                ...(mirror && preamble !== undefined ? { activityPreamble: preamble } : {}),
                beforeEvents: async (handle) => {
                  const suppressed =
                    mirror === true && state.channelSentRooms.has(room.id)
                  if (!suppressed) await handle.syncTranscript(targets, { closed: true })
                },
                ...(mirror
                  ? { suppressFinalAnswer: () => state.channelSentRooms.has(room.id) }
                  : {}),
              })
            } finally {
              if (this.active.get(sessionID) === state) this.active.delete(sessionID)
            }
          })
        } finally {
          settle()
        }
      } else {
        const logActivity =
          mirror ||
          (this.verboseFor(room.bot_name) === "thoughts" &&
            adapter.caps.progressLog === true &&
            adapter.caps.edit === true)
        const syncTargets = startFound ? transcript.segments : []
        const source = subscription.events
        const events = (async function* (): AsyncGenerator<EngineEvent> {
          for (const ask of syntheticAsks) yield ask
          for await (const event of source) {
            if (event.type === "permission.asked") {
              const id = event.data.id
              if (seenAsks.has(id)) continue
              seenAsks.add(id)
            }
            yield event
          }
        })()
        try {
          await this.enqueueTurn(sessionID, async () => {
            if (this.shuttingDown) return
            const verified = verifyLane()
            if (verified === null) {
              if (!mirror) await this.rejectPendingAsks(sessionID)
              this.abandonRecoveryRows(entry.rows, "session has no current lane", {
                session: sessionID,
                room: room.id,
              })
              return
            }
            room = verified.room
            adapter = verified.adapter
            state.roomID = room.id
            state.adapter = adapter
            this.active.set(sessionID, state)
            this.releaseRecoveryEntry(sessionID, entry)
            const bot = room.bot_name
            try {
              await this.runTurn(sessionID, room, bot, state, async () => {}, {
                events,
                ...(mirror ? { mirror: true } : {}),
                ...(recoveryInitial !== undefined ? { initialState: recoveryInitial } : {}),
                ...(mirror && preamble !== undefined ? { activityPreamble: preamble } : {}),
                beforeEvents: async (handle) => {
                  if (syncTargets.length > 0) {
                    await handle.syncTranscript(syncTargets, {
                      closed: false,
                      mode: logActivity ? "activity" : "answer",
                    })
                  }
                },
                ...(mirror
                  ? { suppressFinalAnswer: () => state.channelSentRooms.has(room.id) }
                  : {}),
              })
            } finally {
              if (this.active.get(sessionID) === state) this.active.delete(sessionID)
            }
          })
        } finally {
          settle()
        }
      }
    } catch (error) {
      if (!this.shuttingDown) {
        for (const row of entry.rows) {
          this.store.obligationMark(row.obligation_id, "failed", messageOf(error))
        }
        this.log("error", "recovery failed", {
          session: sessionID,
          error: messageOf(error),
        })
        await this.rejectPendingAsks(sessionID)
      }
    } finally {
      subscription?.close()
      controller.abort()
      this.recoveryControllers.delete(controller)
      release()
    }
  }

  private async restorePendingForms(): Promise<void> {
    const rows = this.store.metaListPrefix("form:")
    for (const row of rows) {
      let parsed: { form?: FormInfo; roomID?: string; answer?: unknown } | null = null
      try {
        parsed = JSON.parse(row.value) as { form?: FormInfo; roomID?: string; answer?: unknown }
      } catch {
        this.store.metaDelete(row.key)
        continue
      }
      const form = parsed?.form
      const roomID = parsed?.roomID ?? row.key.slice("form:".length)
      const room = this.store.roomGet(roomID)
      const adapter = room === null ? undefined : this.adapterOf(room.adapter)
      if (form === undefined || room === null || adapter === undefined) {
        if (room === null || adapter === undefined) this.store.metaDelete(row.key)
        continue
      }
      const answer = isPlainObject(parsed?.answer) ? parsed.answer : undefined
      await this.formCreated(adapter, room, { form }, answer === undefined ? undefined : { answer })
    }
  }

  private recoveryTargets(
    transcript: TurnTranscript,
    initialState: RenderDeliveryState | undefined,
    finalText: string,
  ): RenderTarget[] {
    if (!transcript.startFound) return [{ text: finalText, identity: null }]
    const segments = transcript.segments
    const saved = initialState?.segments ?? []
    const finalIndex =
      transcript.finalSegmentIndex !== null && transcript.finalSegmentIndex >= 0
        ? transcript.finalSegmentIndex
        : transcript.finalText !== null && segments.length > 0
          ? segments.length - 1
          : -1
    const finalIdentity =
      finalIndex >= 0 && finalIndex < segments.length
        ? (segments[finalIndex]?.identity ?? null)
        : null
    if (saved.length === 0) {
      return [
        {
          text: finalText,
          identity: transcript.finalText !== null ? finalIdentity : null,
        },
      ]
    }
    const selected = new Set<number>()
    for (const segment of saved) {
      let match = -1
      if (segment.identity !== undefined && segment.identity !== null) {
        match = segments.findIndex(
          (target, index) =>
            !selected.has(index) && target.identity === segment.identity,
        )
      }
      if (match < 0) {
        const delivered = segment.deliveredText ?? ""
        let bestScore = 0
        for (let index = 0; index < segments.length; index += 1) {
          if (selected.has(index)) continue
          const text = segments[index]!.text
          let score = 0
          if (delivered !== "" && delivered === text) score = 4
          else if (delivered !== "" && text.startsWith(delivered)) score = 3
          else if (delivered !== "" && delivered.startsWith(text)) score = 2
          if (score > bestScore) {
            bestScore = score
            match = index
          }
        }
      }
      if (match >= 0) selected.add(match)
    }
    const indices = [...selected].sort((a, b) => a - b)
    const targets: RenderTarget[] = indices.map((index) => {
      const target = segments[index]!
      return index === finalIndex && transcript.finalText !== null
        ? { text: finalText, identity: target.identity ?? null }
        : { text: target.text, identity: target.identity ?? null }
    })
    if (transcript.finalText === null) {
      if (targets.length === 0 || targets[targets.length - 1]?.text !== finalText) {
        targets.push({ text: finalText, identity: null })
      }
      return targets
    }
    if (finalIndex >= 0 && !selected.has(finalIndex)) {
      if (targets.length === 0 || targets[targets.length - 1]?.text !== finalText) {
        targets.push({ text: finalText, identity: finalIdentity })
      }
    }
    if (targets.length === 0) return [{ text: finalText, identity: finalIdentity }]
    return targets
  }

  private subscribeRecoveryEvents(
    sessionID: string,
    controller: AbortController,
  ): { events: AsyncIterable<EngineEvent>; first: Promise<void>; close: () => void } {
    const queue: EngineEvent[] = []
    let wake: (() => void) | null = null
    let done = false
    let error: unknown = null
    let resolvedFirst = false
    let resolveFirst: () => void = () => {}
    const first = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    const notify = (): void => {
      if (wake !== null) {
        const fn = wake
        wake = null
        fn()
      }
    }
    const events = this.engine.events([...TURN_EVENTS], { signal: controller.signal })
    const iterator = events[Symbol.asyncIterator]()
    void (async () => {
      try {
        for (;;) {
          const step = await iterator.next()
          if (step.done === true) break
          queue.push(step.value)
          if (!resolvedFirst) {
            resolvedFirst = true
            resolveFirst()
          }
          notify()
        }
      } catch (caught) {
        error = caught
      } finally {
        done = true
        if (!resolvedFirst) {
          resolvedFirst = true
          resolveFirst()
        }
        notify()
      }
    })()
    return {
      first,
      events: (async function* (): AsyncGenerator<EngineEvent> {
        for (;;) {
          const next = queue.shift()
          if (next !== undefined) {
            yield next
            continue
          }
          if (done) {
            if (error !== null && !controller.signal.aborted) throw error
            return
          }
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        }
      })(),
      close: () => {
        controller.abort()
        done = true
        notify()
        try {
          void iterator.return?.()
        } catch {
          // Subscription already gone.
        }
      },
    }
  }

  private async probeSessionIdle(sessionID: string): Promise<boolean | null> {
    const probe = this.engine
      .waitForIdle(sessionID, RECOVERY_PROBE_MS)
      .then(() => true)
      .catch((error: unknown) => {
        if (
          error instanceof EngineTimeoutError ||
          (error instanceof Error && error.name === "EngineTimeoutError") ||
          /did not go idle|timed out|timeout/i.test(messageOf(error))
        ) {
          return false
        }
        return null
      })
    const timeout = new Promise<false>((resolve) => {
      setTimeout(() => resolve(false), RECOVERY_PROBE_MS + 50)
    })
    return await Promise.race([probe, timeout])
  }

  private async readTurnTranscript(sessionID: string): Promise<TurnTranscript> {
    const pageSize = 200
    const currentDesc: EngineMessage[] = []
    let idleSeen = 0
    let ended = false
    let boundaryFound = false
    let genuineEnd = false
    let cursor: string | undefined
    let fallbackTruncated = false
    let pages = 0
    let sawAny = false
    const seenCursors = new Set<string>()
    const engineWithPage = this.engine as unknown as {
      messagePage?: (
        id: string,
        query: { limit?: number; order?: "asc" | "desc"; cursor?: string },
      ) => Promise<{ data: EngineMessage[]; cursor?: string }>
    }

    while (!boundaryFound && pages < 50) {
      let data: EngineMessage[]
      let next: string | undefined
      if (typeof engineWithPage.messagePage === "function") {
        const page = await engineWithPage.messagePage(sessionID, {
          order: "desc",
          limit: pageSize,
          ...(cursor === undefined ? {} : { cursor }),
        })
        data = Array.isArray(page.data) ? [...page.data] : []
        next = page.cursor
        if (data.length >= 2) {
          const first = data[0]?.time?.created
          const last = data[data.length - 1]?.time?.created
          if (typeof first === "number" && typeof last === "number" && first < last) {
            data.reverse()
          }
        }
      } else {
        if (pages > 0) {
          genuineEnd = false
          break
        }
        const raw = await this.engine.messages(sessionID, { order: "desc", limit: pageSize })
        data = Array.isArray(raw) ? [...raw] : []
        if (data.length >= 2) {
          const first = data[0]?.time?.created
          const last = data[data.length - 1]?.time?.created
          if (typeof first === "number" && typeof last === "number" && first < last) {
            data.reverse()
          }
        }
        next = undefined
        if (data.length < pageSize) genuineEnd = true
        else fallbackTruncated = true
      }
      pages += 1
      if (data.length === 0) {
        genuineEnd = true
        break
      }
      sawAny = true
      for (const message of data) {
        const type = message?.type
        if (idleSeen === 0) {
          if (type === "idle") {
            idleSeen = 1
            if (currentDesc.length === 0) {
              // Trailing idle: the latest turn ended; keep scanning for the
              // previous idle which marks this turn's start.
              ended = true
            } else {
              // Content newer than the last idle: a running/interrupted turn.
              ended = false
              boundaryFound = true
              break
            }
          } else if (type === "user" || type === "assistant") {
            currentDesc.push(message)
          }
        } else {
          if (type === "idle") {
            boundaryFound = true
            break
          }
          if (type === "user" || type === "assistant") currentDesc.push(message)
        }
      }
      if (boundaryFound) break
      if (next === undefined) {
        if (!fallbackTruncated) genuineEnd = true
        break
      }
      if (seenCursors.has(next)) break
      seenCursors.add(next)
      cursor = next
    }

    const startFound = boundaryFound || genuineEnd
    if (!startFound) {
      return {
        segments: [],
        finalText: null,
        finalSegmentIndex: null,
        ended,
        userText: null,
        startFound: false,
      }
    }
    if (!boundaryFound && genuineEnd && idleSeen === 0) {
      const latestUser = currentDesc.findIndex((message) => message.type === "user")
      if (latestUser >= 0) currentDesc.splice(latestUser + 1)
    }
    const turnMessages = [...currentDesc].reverse()
    const segments: RenderTarget[] = []
    let finalText: string | null = null
    let finalSegmentIndex: number | null = null
    let userText: string | null = null
    for (const message of turnMessages) {
      if (message.type !== "user") continue
      const text = userMessageText(message)
      if (text !== null && text.trim() !== "") {
        userText = text
        break
      }
    }
    const assistants = turnMessages.filter((message) => message.type === "assistant")
    const lastAssistant = assistants[assistants.length - 1]
    for (const message of assistants) {
      const content = Array.isArray(message.content) ? message.content : []
      let ordinal = 0
      let addedForMessage = 0
      for (const part of content) {
        if (part?.type !== "text") continue
        const text = typeof part.text === "string" ? part.text : ""
        const thisOrdinal = ordinal
        ordinal += 1
        if (text.trim() === "") continue
        const identity =
          typeof message.id === "string" && message.id !== ""
            ? `text:${message.id}#${thisOrdinal}`
            : null
        if (lastAssistant !== undefined && message.id === lastAssistant.id) {
          finalSegmentIndex = segments.length
        }
        segments.push({ text, identity })
        addedForMessage += 1
      }
      if (addedForMessage === 0) {
        const fallback = userMessageText(message)
        if (fallback !== null && fallback.trim() !== "") {
          const identity =
            typeof message.id === "string" && message.id !== ""
              ? `text:${message.id}#0`
              : null
          if (lastAssistant !== undefined && message.id === lastAssistant.id) {
            finalSegmentIndex = segments.length
          }
          segments.push({ text: fallback, identity })
        }
      }
    }
    if (lastAssistant !== undefined) {
      const text = messageText(lastAssistant)
      const content = Array.isArray(lastAssistant.content) ? lastAssistant.content : []
      const finish = typeof lastAssistant.finish === "string" ? lastAssistant.finish : ""
      const tool =
        finish === "tool-calls" ||
        content.some((part) => (part as { type?: unknown }).type === "tool")
      if (text !== "" && !tool) {
        finalText = text
        if (finalSegmentIndex === null) finalSegmentIndex = segments.length - 1
        else if (segments.length > 0) finalSegmentIndex = segments.length - 1
      }
    }
    void sawAny
    return { segments, finalText, finalSegmentIndex, ended, userText, startFound: true }
  }

  // -------------------------------------------------------------------------
  // Mirror turns started elsewhere into a Telegram DM lane
  // -------------------------------------------------------------------------

  // -- jobs: the engine's automations, as the owner sees them ----------------

  /** All bots' jobs in the owner's Telegram DM, this bot's own anywhere else. */
  private async jobsFor(room: RoomRow): Promise<AutomationInfo[]> {
    const jobs = await this.engine.automationList()
    const bots = resolve(dirname(this.botHome(room.bot_name)))
    const ours = jobs.filter((job) => resolve(dirname(job.directory)) === bots)
    if (room.adapter === "telegram" && room.kind === "dm") return ours
    return room.kind === "dm" ? ours.filter((job) => botOfJob(job) === room.bot_name) : []
  }

  private async listJobs(
    adapter: Adapter,
    room: RoomRow,
    roomRef: RoomRef,
    page: number,
    finished: boolean,
    editRef?: MsgRef,
  ): Promise<void> {
    let split: ReturnType<typeof splitJobs>
    try {
      split = splitJobs(await this.jobsFor(room))
    } catch (error) {
      await this.sendText(adapter, roomRef, `⚠ could not read the jobs: ${messageOf(error)}`)
      return
    }
    const rows = finished ? split.done : split.live
    const pages = Math.max(1, Math.ceil(rows.length / JOBS_PAGE_SIZE))
    const current = Math.min(Math.max(0, page), pages - 1)
    const start = current * JOBS_PAGE_SIZE
    const slice = rows.slice(start, start + JOBS_PAGE_SIZE)
    const keyboards = adapter.caps.keyboards === true
    const text = [
      rows.length === 0
        ? finished ? "No finished jobs." : "No jobs yet. Just ask me, e.g. “remind me at 6 to call the bank”."
        : `${finished ? "finished jobs" : "jobs"} ${current + 1}/${pages} (${rows.length})${keyboards ? " — tap one" : ""}`,
      ...(rows.length === 0 ? [] : [""]),
      ...slice.map((job, index) => jobLine(job, start + index + 1)),
      ...(keyboards || rows.length === 0 ? [] : ["", "/jobs pause | resume | run | delete <number>"]),
    ].join("\n")
    if (!keyboards) {
      await this.sendText(adapter, roomRef, text)
      return
    }
    const kind = finished ? "done" : "live"
    const choices: OutButton[] = slice.map((job, index) => ({
      label: `${job.status === "paused" ? "⏸ " : job.lastOutcome === "failed" ? "⚠ " : ""}${start + index + 1} · ${clipLabel(job.name, SESSION_BUTTON_TITLE_LIMIT)}`,
      value: `cmd:job:show.${job.id}`,
    }))
    const buttonRows: OutButton[][] = []
    for (let i = 0; i < choices.length; i += SESSIONS_KEYBOARD_COLUMNS) {
      buttonRows.push(choices.slice(i, i + SESSIONS_KEYBOARD_COLUMNS))
    }
    const nav: OutButton[] = []
    if (current > 0) nav.push({ label: "◀ prev", value: `cmd:jobs:${kind}.${current - 1}` })
    if (current < pages - 1) nav.push({ label: "next ▶", value: `cmd:jobs:${kind}.${current + 1}` })
    if (finished) nav.push({ label: "‹ Back", value: "cmd:jobs:live.0" })
    else if (split.done.length > 0) nav.push({ label: `finished (${split.done.length})`, value: "cmd:jobs:done.0" })
    if (nav.length > 0) buttonRows.push(nav)
    await this.editOrSendRows(adapter, room, roomRef, editRef, text, buttonRows, "job list")
  }

  private async jobsCallback(
    adapter: Adapter,
    room: RoomRow,
    ref: RoomRef,
    kind: string,
    arg: string,
    editRef: MsgRef | undefined,
  ): Promise<void> {
    const [action = "", rest = ""] = arg.split(".")
    if (kind === "jobs") {
      await this.listJobs(adapter, room, ref, Number.parseInt(rest, 10) || 0, action === "done", editRef)
      return
    }
    const find = async (): Promise<AutomationInfo | undefined> =>
      (await this.jobsFor(room).catch(() => [])).find((job) => job.id === rest)
    let job = await find()
    let note = ""
    if (job !== undefined && action !== "show" && action !== "ask") {
      note = await this.jobAction(job, action)
      job = await find()
    }
    if (job === undefined) {
      await this.listJobs(adapter, room, ref, 0, false, editRef)
      return
    }
    const id = job.id
    const row: OutButton[] = []
    if (job.status === "active" && job.trigger.type !== "event") row.push({ label: "▶ Run now", value: `cmd:job:run.${id}` })
    if (job.status === "active") row.push({ label: "⏸ Pause", value: `cmd:job:pause.${id}` })
    if (job.status === "paused") row.push({ label: "▶ Resume", value: `cmd:job:resume.${id}` })
    if (!isFileJob(job)) {
      row.push(
        action === "ask"
          ? { label: "Yes, delete it", value: `cmd:job:delete.${id}` }
          : { label: "✕ Delete", value: `cmd:job:ask.${id}` },
      )
    }
    const back = [{ label: "‹ Back", value: `cmd:jobs:${job.status === "done" ? "done" : "live"}.0` }]
    const text = `${jobDetail(job)}${note === "" ? "" : `\n\n${note}`}`
    await this.editOrSendRows(adapter, room, ref, editRef, text, row.length > 0 ? [row, back] : [back], "job")
  }

  private async jobAction(job: AutomationInfo, action: string): Promise<string> {
    try {
      if (action === "delete") {
        if (isFileJob(job)) return `“${job.name}” is kept in a file and would come back. Pause it instead.`
        await this.engine.automationDelete(job.id)
        return `Deleted “${job.name}”.`
      }
      if (action !== "pause" && action !== "resume" && action !== "run") return ""
      await this.engine.automationDo(job.id, action)
      return action === "pause" ? `Paused “${job.name}”.` : action === "resume" ? `Resumed “${job.name}”.` : `Started “${job.name}”.`
    } catch (error) {
      return `⚠ that didn't work: ${messageOf(error)}`
    }
  }

  /** One periodic check for failed jobs, plus the usage history while sessions work. */
  startWatch(): void {
    const jobs = setInterval(() => void this.checkJobs(), JOB_WATCH_MS)
    jobs.unref()
    const usage = setInterval(() => {
      if (!this.sessionsWorked && this.active.size === 0) return
      this.sessionsWorked = false
      void loadClaudeUsage().catch(() => {})
      void loadAccountUsage().catch(() => {})
    }, USAGE_SAMPLE_MS)
    usage.unref()
    this.watchTimers.push(jobs, usage)
  }

  private async checkJobs(): Promise<void> {
    const jobs = await this.engine.automationList().catch(() => [])
    for (const job of jobs) {
      if (job.lastOutcome === "failed") await this.jobFailed(job, job.lastOutput ?? "no details")
    }
  }

  /** Tell the owner about a failing job, at most once a day per job. */
  private async jobFailed(job: AutomationInfo, reason: string): Promise<void> {
    const key = `job_failed:${job.id}`
    const ranAt = job.lastRunAt ?? 0
    const told = this.store.metaGet(key)
    if (this.shuttingDown || (told !== null && ranAt - Number(told) < 86_400_000)) return
    const owner = this.channelString("telegram", "defaultBot")
    if (owner === null) return
    this.store.metaSet(key, String(ranAt))
    const flat = reason.replace(/\s+/g, " ").trim()
    const sent = await this.runStaySend(owner, `⚠ The job “${job.name}” (${botOfJob(job)}) failed: ${flat.slice(0, 300)}\nSee /jobs.`)
    if (!sent.ok) {
      if (told === null) this.store.metaDelete(key)
      else this.store.metaSet(key, told)
    }
  }

  /** The prompt job that just fired into this session, if any. */
  private async firedJob(sessionID: string): Promise<AutomationInfo | undefined> {
    const jobs = await this.engine.automationList().catch(() => [])
    return jobs.find(
      (job) =>
        job.action.type === "prompt" &&
        "session" in job.action.to &&
        job.action.to.session === sessionID &&
        job.lastRunAt !== undefined &&
        Date.now() - job.lastRunAt < JOB_START_WINDOW_MS,
    )
  }

  private async jobTurnFailed(sessionID: string, reason: string): Promise<void> {
    // A chat that shows this session already says so.
    if (this.shuttingDown || this.store.roomFindActive(sessionID) !== null) return
    const job = await this.firedJob(sessionID)
    if (job !== undefined) await this.jobFailed(job, reason)
  }

  /** Long-lived subscription detects external turn starts; resubscribes forever. */
  startMirroring(): void {
    if (this.mirrorStarted || this.shuttingDown) return
    this.mirrorStarted = true
    void (async () => {
      let backoff = 250
      let gapAt: number | null = null
      while (!this.shuttingDown) {
        const controller = new AbortController()
        this.mirrorControllers.add(controller)
        let sawFrame = false
        try {
          for await (const event of this.engine.events(["session.execution.started", "session.execution.failed"], {
            signal: controller.signal,
          })) {
            if (this.shuttingDown || controller.signal.aborted) return
            if (!sawFrame) {
              sawFrame = true
              backoff = 250
              if (gapAt !== null) {
                const since = gapAt
                gapAt = null
                void this.scanDmLanesAfterGap(since)
              }
            }
            if (event.type === "stream.reconnected") {
              const afterMs = Number((event.data as { afterMs?: unknown }).afterMs ?? 0)
              void this.scanDmLanesAfterGap(Date.now() - (Number.isFinite(afterMs) ? afterMs : 0))
              continue
            }
            if (event.type === "session.execution.failed") {
              void this.jobTurnFailed(event.data.sessionID, messageOf(event.data.error?.message ?? "unknown error"))
              continue
            }
            if (event.type !== "session.execution.started") continue
            const sessionID = event.data.sessionID
            this.sessionsWorked = true
            void this.handleExternalStart(sessionID, event.id)
          }
          if (!this.shuttingDown && !controller.signal.aborted) {
            gapAt ??= Date.now()
            this.log("warn", "mirror watcher ended; resubscribing", { backoffMs: backoff })
          }
        } catch (error) {
          if (!this.shuttingDown && !controller.signal.aborted) {
            gapAt ??= Date.now()
            this.log("warn", "mirror watcher stopped; resubscribing", {
              error: messageOf(error),
              backoffMs: backoff,
            })
          }
        } finally {
          this.mirrorControllers.delete(controller)
        }
        if (this.shuttingDown) return
        await this.sleepMs(backoff)
        backoff = Math.min(5_000, backoff * 2)
      }
    })()
  }

  private stopMirrorInRoom(roomID: string, keepSessionID: string): void {
    for (const [sessionID, state] of [...this.active]) {
      if (state.mirror !== true || state.roomID !== roomID || sessionID === keepSessionID) continue
      state.cancelled = true
      state.handle?.abort()
    }
    for (const pending of this.pendingMirrors.values()) {
      if (pending.roomID !== roomID || pending.sessionID === keepSessionID) continue
      pending.cancelled = true
    }
  }

  /** After a mirror subscription gap, once scan DM-bound sessions for a turn. */
  private async scanDmLanesAfterGap(since: number): Promise<void> {
    let rooms: RoomRow[]
    try {
      rooms = this.store.roomListActiveDmLanes()
    } catch {
      return
    }
    for (const room of rooms) {
      if (this.shuttingDown) return
      const sessionID = room.active_session_id
      if (sessionID === null || sessionID === "") continue
      if (room.kind !== "dm" || room.adapter !== "telegram") continue
      if (this.active.has(sessionID) || this.recovering.has(sessionID) || this.mirroring.has(sessionID)) {
        continue
      }
      let running = false
      try {
        const probe = await this.probeSessionIdle(sessionID)
        running = probe === false
      } catch {
        running = false
      }
      if (!running) {
        try {
          const recent = await this.engine.messages(sessionID, { order: "desc", limit: 10 })
          running = (Array.isArray(recent) ? recent : []).some((message) => {
            const created = message.time?.created
            return (
              typeof created === "number" &&
              created >= since - 1_000 &&
              (message.type === "user" || message.type === "assistant")
            )
          })
        } catch {
          running = false
        }
      }
      if (!running) continue
      if (this.shuttingDown || this.active.has(sessionID) || this.recovering.has(sessionID) || this.mirroring.has(sessionID)) {
        continue
      }
      const current = this.store.roomGet(room.id)
      if (current === null || current.active_session_id !== sessionID) continue
      if (current.kind !== "dm" || current.adapter !== "telegram") continue
      this.mirroring.add(sessionID)
      try {
        await this.mirrorAttach(sessionID, current, `rescan-${Date.now()}`)
      } finally {
        this.mirroring.delete(sessionID)
      }
    }
  }

  private maybeMirrorRunning(room: RoomRow, sessionID: string): void {
    if (this.shuttingDown || room.kind !== "dm" || room.adapter !== "telegram") return
    if (this.active.has(sessionID) || this.recovering.has(sessionID) || this.mirroring.has(sessionID)) {
      return
    }
    const run = this.store.runGetBySession(sessionID)
    if (run !== null && run.deliver === "chat") return
    void (async () => {
      const probe = await this.probeSessionIdle(sessionID)
      if (probe !== false) return
      if (this.shuttingDown || this.active.has(sessionID) || this.mirroring.has(sessionID)) return
      const current = this.store.roomGet(room.id)
      if (current === null || current.active_session_id !== sessionID) return
      if (current.kind !== "dm" || current.adapter !== "telegram") return
      if (!(await this.mirrorEligible(sessionID, current.id))) return
      if (this.shuttingDown || this.active.has(sessionID) || this.mirroring.has(sessionID)) return
      this.mirroring.add(sessionID)
      try {
        await this.mirrorAttach(sessionID, current, `switch-${Date.now()}`)
      } finally {
        this.mirroring.delete(sessionID)
      }
    })()
  }

  private async handleExternalStart(sessionID: string, eventID: string): Promise<void> {
    if (this.shuttingDown) return
    if (this.active.has(sessionID) || this.recovering.has(sessionID) || this.mirroring.has(sessionID)) {
      return
    }
    const room = this.store.roomFindActive(sessionID)
    if (room === null || room.kind !== "dm" || room.adapter !== "telegram") return
    const run = this.store.runGetBySession(sessionID)
    if (run !== null && run.deliver === "chat") return
    if (!(await this.mirrorEligible(sessionID, room.id))) return
    if (this.shuttingDown || this.active.has(sessionID) || this.recovering.has(sessionID) || this.mirroring.has(sessionID)) {
      return
    }
    const current = this.store.roomGet(room.id)
    if (current === null || current.active_session_id !== sessionID) return
    if (current.kind !== "dm" || current.adapter !== "telegram") return
    this.mirroring.add(sessionID)
    try {
      await this.mirrorAttach(sessionID, current, eventID)
    } finally {
      this.mirroring.delete(sessionID)
    }
  }

  private quoteFirstLine(text: string | null): string | undefined {
    if (text === null) return undefined
    const first = (text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "").trim()
    if (first === "") return undefined
    const clipped = first.length > 200 ? `${first.slice(0, 199)}…` : first
    return `↪ “${clipped}”`
  }

  private stageMirrorObligation(room: RoomRow, sessionID: string, key: string): string {
    const obligationID = sha256Hex(`mirror:${room.adapter}:${room.id}:${sessionID}:${key}`)
    this.store.obligationEnqueue(
      room.adapter,
      room.id,
      { bot: room.bot_name, session_id: sessionID, room_id: room.id, mirror: true },
      obligationID,
    )
    const claimed = this.store.obligationClaim(process.pid, this.startedAt)
    const strays = claimed.filter((row) => row.obligation_id !== obligationID)
    if (strays.length > 0) {
      this.registerRecoveryRows(strays)
      if (this.recoveryStarted) void this.startRecovery()
    }
    return obligationID
  }

  private async mirrorAttach(sessionID: string, room: RoomRow, key: string): Promise<void> {
    if (this.shuttingDown) return
    if (!(await this.mirrorEligible(sessionID, room.id))) return
    if (this.shuttingDown) return
    const bound = this.mirrorBindingOk(sessionID, room.id)
    if (bound === null) return
    room = bound
    const obligationID = this.stageMirrorObligation(room, sessionID, key)
    const tokenID = ++this.pendingMirrorSeq
    const token: PendingMirrorAttach = { sessionID, roomID: room.id, cancelled: false }
    this.pendingMirrors.set(tokenID, token)
    const controller = new AbortController()
    this.recoveryControllers.add(controller)
    const subscription = this.subscribeRecoveryEvents(sessionID, controller)
    let settle: () => void = () => {}
    const done = new Promise<void>((resolve) => {
      settle = resolve
    })
    const state: ActiveTurn = {
      obligations: new Set([obligationID]),
      gap: false,
      done,
      roomID: room.id,
      adapter: this.adapterOf(room.adapter),
      ended: false,
      channelSentRooms: new Set<string>(),
      mirror: true,
    }
    const activationBlocked = (): boolean =>
      token.cancelled ||
      this.shuttingDown ||
      this.mirrorBindingOk(sessionID, room.id) === null
    const abandon = (reason: string): void => {
      if (!this.shuttingDown) {
        this.store.obligationMark(obligationID, "abandoned", reason)
        this.log("info", "mirrored turn cancelled", {
          session: sessionID,
          room: room.id,
          reason,
        })
      }
    }
    try {
      await Promise.race([subscription.first, this.sleepMs(3_000)])
      if (activationBlocked()) {
        abandon(token.cancelled ? "lane moved away from the mirrored turn" : "mirror lane is no longer eligible")
        return
      }
      const transcript = await this.readTurnTranscript(sessionID)
      if (activationBlocked()) {
        abandon(token.cancelled ? "lane moved away from the mirrored turn" : "mirror lane is no longer eligible")
        return
      }
      const probe = await this.probeSessionIdle(sessionID)
      const idle = probe === true ? true : probe === false ? false : transcript.ended
      const preamble = this.quoteFirstLine(transcript.userText)
      let pendingAsks: PermissionAsk[] = []
      try {
        pendingAsks = await this.engine.permissions(sessionID)
      } catch {
        pendingAsks = []
      }
      if (this.shuttingDown) return
      if (activationBlocked()) {
        abandon(token.cancelled ? "lane moved away from the mirrored turn" : "mirror lane is no longer eligible")
        return
      }
      const seenAsks = new Set<string>()
      const syntheticAsks = pendingAsks.map((ask) => {
        seenAsks.add(ask.id)
        return {
          type: "permission.asked" as const,
          id: `mirror-ask-${ask.id}`,
          created: Date.now(),
          data: ask,
        } as EngineEvent
      })
      if (idle) {
        subscription.close()
        const finalText = transcript.startFound
          ? (transcript.finalText ?? INCOMPLETE_REPLY)
          : INCOMPLETE_REPLY
        const targets: RenderTarget[] = [{ text: finalText, identity: null }]
        const events = (async function* (): AsyncGenerator<EngineEvent> {
          for (const ask of syntheticAsks) yield ask
          yield {
            type: "session.execution.succeeded",
            id: `mirror-done-${sessionID}`,
            created: Date.now(),
            data: { sessionID },
          } as EngineEvent
        })()
        try {
          await this.enqueueTurn(sessionID, async () => {
            if (activationBlocked()) {
              abandon(token.cancelled ? "lane moved away from the mirrored turn" : "mirror lane is no longer eligible")
              return
            }
            const verified = this.mirrorBindingOk(sessionID, room.id)
            if (verified === null) {
              abandon("mirror lane is no longer eligible")
              return
            }
            room = verified
            state.roomID = room.id
            state.adapter = this.adapterOf(room.adapter)
            this.pendingMirrors.delete(tokenID)
            this.active.set(sessionID, state)
            try {
              await this.runTurn(sessionID, room, room.bot_name, state, async () => {}, {
                events,
                mirror: true,
                ...(preamble === undefined ? {} : { activityPreamble: preamble }),
                beforeEvents: async (handle) => {
                  if (!state.channelSentRooms.has(room.id)) {
                    await handle.syncTranscript(targets, { closed: true })
                  }
                },
                suppressFinalAnswer: () => state.channelSentRooms.has(room.id),
              })
            } finally {
              if (this.active.get(sessionID) === state) this.active.delete(sessionID)
            }
          })
        } finally {
          settle()
        }
        return
      }
      const syncTargets = transcript.startFound ? transcript.segments : []
      const source = subscription.events
      const events = (async function* (): AsyncGenerator<EngineEvent> {
        for (const ask of syntheticAsks) yield ask
        for await (const event of source) {
          if (event.type === "permission.asked") {
            const id = event.data.id
            if (seenAsks.has(id)) continue
            seenAsks.add(id)
          }
          yield event
        }
      })()
      try {
        await this.enqueueTurn(sessionID, async () => {
          if (activationBlocked()) {
            abandon(token.cancelled ? "lane moved away from the mirrored turn" : "mirror lane is no longer eligible")
            return
          }
          const verified = this.mirrorBindingOk(sessionID, room.id)
          if (verified === null) {
            abandon("mirror lane is no longer eligible")
            return
          }
          room = verified
          state.roomID = room.id
          state.adapter = this.adapterOf(room.adapter)
          this.pendingMirrors.delete(tokenID)
          this.active.set(sessionID, state)
          try {
            await this.runTurn(sessionID, room, room.bot_name, state, async () => {}, {
              events,
              mirror: true,
              ...(preamble === undefined ? {} : { activityPreamble: preamble }),
              beforeEvents: async (handle) => {
                if (syncTargets.length > 0) {
                  await handle.syncTranscript(syncTargets, { closed: false, mode: "activity" })
                }
              },
              suppressFinalAnswer: () => state.channelSentRooms.has(room.id),
            })
          } finally {
            if (this.active.get(sessionID) === state) this.active.delete(sessionID)
          }
        })
      } finally {
        settle()
      }
    } catch (error) {
      if (!this.shuttingDown && !token.cancelled) {
        this.store.obligationMark(obligationID, "failed", messageOf(error))
        this.log("error", "mirror attach failed", { session: sessionID, error: messageOf(error) })
      }
    } finally {
      this.pendingMirrors.delete(tokenID)
      subscription.close()
      controller.abort()
      this.recoveryControllers.delete(controller)
      settle()
    }
  }

  private sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
    })
  }

  /** Graceful stop: bounded wait for inbound acceptance, flush replies, persist. */
  async stop(): Promise<void> {
    this.shuttingDown = true
    for (const timer of this.watchTimers) clearInterval(timer)
    for (const pending of this.asks.values()) this.clearAskTimers(pending)
    for (const pending of this.forms.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer)
      pending.timer = null
      if (pending.retryTimer !== null && pending.retryTimer !== undefined) {
        clearTimeout(pending.retryTimer)
      }
      pending.retryTimer = null
    }
    for (const controller of this.recoveryControllers) controller.abort()
    for (const controller of this.mirrorControllers) controller.abort()
    for (const [sessionID, entry] of [...this.recovering]) {
      this.releaseRecoveryEntry(sessionID, entry)
    }
    const handles = [...this.active.values()]
      .map((state) => state.handle)
      .filter((handle): handle is RenderHandle => handle !== undefined)
    await Promise.race([
      Promise.allSettled(handles.map((handle) => handle.flushAndAbort(1200))),
      new Promise<void>((resolve) => setTimeout(resolve, 1700)),
    ])
    await Promise.race([
      this.runs.stop(),
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ])
  }

  /** Newest assistant text in the transcript; `null` when there is none. */
  private async lastAssistantText(sessionID: string): Promise<string | null> {
    const messages = await this.engine.messages(sessionID, {
      type: "assistant",
      order: "desc",
      limit: 10,
    })
    for (const message of messages) {
      const text = messageText(message)
      if (text !== "") return text
    }
    return null
  }

  // -------------------------------------------------------------------------
  // Tool RPC (§11)
  // -------------------------------------------------------------------------

  /**
   * The canonical tool names. These are the exact names `tools/list` advertises
   * over MCP and the switch keys in `invokeTool`; the legacy `/tool/*` HTTP
   * routes below are thin aliases over the same implementations.
   */
  toolRoutes(): ToolRoute[] {
    return [
      {
        method: "POST",
        path: "/tool/send",
        handler: this.tool(this.httpTool("channel_send", "body")),
      },
      {
        method: "POST",
        path: "/tool/bot",
        handler: this.tool(this.httpTool("bot_message", "body")),
      },
      {
        method: "POST",
        path: "/tool/remember",
        handler: this.tool(this.httpTool("remember", "body")),
      },
      {
        method: "GET",
        path: "/tool/room",
        handler: this.tool(this.httpTool("room_info", "query")),
      },
      {
        method: "POST",
        path: "/tool/config",
        handler: this.tool(this.httpTool("gateway_config", "body")),
      },
      {
        method: "POST",
        path: "/tool/run",
        handler: this.tool(this.httpTool("run_session", "body")),
      },
      {
        method: "GET",
        path: "/tool/runs",
        handler: this.tool(this.httpTool("runs_list", "query")),
      },
    ]
  }

  /**
   * The MCP catalogue for one calling session. Capability-level gating: only
   * when a live adapter can upload is `send_file` advertised. Per-bot/room
   * refinement is a later knob; `sessionID` is accepted and unused for now.
   */
  async listToolsForSession(sessionID: string | null): Promise<readonly ToolDefinition[]> {
    const canUpload = [...this.adapterSource().values()].some(
      (adapter) => adapter.caps.fileOut === true && typeof adapter.sendFile === "function",
    )
    const tools = toolsWithSendFile(canUpload)
    // Without a session only the adapter can be checked; every call is gated again.
    const telegram =
      sessionID === null
        ? this.adapterOf("telegram") !== undefined
        : (await this.telegramAccess(sessionID)).ok
    return telegram ? [...tools, ...TELEGRAM_TOOLS] : tools
  }

  /**
   * Who may use the Telegram tools: a session of a bot with a Telegram chat
   * that is not, and does not descend from, a group-room session.
   */
  private async telegramAccess(sessionID: string): Promise<
    | { ok: true; bot: string; adapter: TelegramBotSurface; room: RoomRow | null }
    | { ok: false; error: string }
  > {
    const adapter = this.adapterOf("telegram") as (Adapter & TelegramBotSurface) | undefined
    if (adapter === undefined) return { ok: false, error: "telegram is not running" }
    const bot = await this.resolveBotForSession(sessionID)
    if (bot === null) return { ok: false, error: "no bot is bound to this session" }
    const lanes = this.store.roomListByBot(bot).filter((room) => room.adapter === "telegram")
    if (lanes.length === 0) return { ok: false, error: "this bot has no Telegram chat" }

    const lineage = await this.sessionLineage(sessionID)
    if (!lineage.ok) {
      return {
        ok: false,
        error:
          lineage.reason === "group"
            ? "the Telegram tools are not available from group rooms"
            : "cannot verify where this session comes from",
      }
    }
    const own = lineage.own

    // A session outside Telegram (a job) defaults to the latest private chat.
    const room =
      own?.adapter === "telegram"
        ? own
        : (lanes
            .filter((lane) => lane.kind === "dm")
            .sort((a, b) => (b.last_active_at ?? "").localeCompare(a.last_active_at ?? ""))[0] ?? null)
    return { ok: true, bot, adapter, room }
  }

  /**
   * Walk a session's whole parent chain, collecting its own lane and refusing
   * anything that is or descends from a non-DM room, or is nested too deep to check. Shared by
   * the Telegram tools and the background-run tools.
   */
  private async sessionLineage(sessionID: string): Promise<
    | { ok: true; own: RoomRow | null; chain: string[] }
    | { ok: false; reason: "group" | "unverifiable" }
  > {
    let own: RoomRow | null = null
    let current = sessionID
    const chain: string[] = []
    for (let depth = 0; ; depth += 1) {
      if (depth > SESSION_LINEAGE_LIMIT) return { ok: false, reason: "unverifiable" }
      if (this.store.sessionRoomKinds(current).some((kind) => kind !== "dm")) {
        return { ok: false, reason: "group" }
      }
      const last = this.store.sessionLastRoomGet(current)
      own ??= this.store.roomFindActive(current) ?? (last === null ? null : this.store.roomGet(last))
      chain.push(current)
      let parent: string | undefined
      try {
        parent = (await this.engine.sessionGet(current)).parentID ?? undefined
      } catch {
        return { ok: false, reason: "unverifiable" }
      }
      if (parent === undefined || parent === "" || parent === current) break
      current = parent
    }
    return { ok: true, own, chain }
  }

  private async runTelegramApi(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    const method = stringField(input, "method")
    if (sessionID === null || method === null) {
      return { status: 400, body: { ok: false, error: "sessionID and method are required" } }
    }
    const access = await this.telegramAccess(sessionID)
    if (!access.ok) return { status: 200, body: { ok: false, error: access.error } }
    if (/^(send|copy|forward)/i.test(method) && !this.proactiveEnabled(access.bot)) {
      return {
        status: 200,
        body: { ok: false, error: "proactive messages are off for this bot (/proactive on)" },
      }
    }
    const result = await access.adapter.botCall(
      method,
      input.params,
      access.room === null ? undefined : roomRefOf(access.room),
    )
    this.log("info", "telegram_api call", { bot: access.bot, session: sessionID, ok: result.ok })
    return { status: 200, body: result }
  }

  private async runTelegramReport(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    if (sessionID === null) {
      return { status: 400, body: { ok: false, error: "sessionID is required" } }
    }
    const access = await this.telegramAccess(sessionID)
    if (!access.ok) return { status: 200, body: { ok: false, error: access.error } }
    return { status: 200, body: access.adapter.observationReport() }
  }

  /**
   * One tool call, shared by the `/tool/*` HTTP routes and MCP `tools/call`
   * (§11). `input` is the tool's own arguments plus the session that invoked
   * it; the result is the JSON body the old routes returned, so callers see
   * identical shapes. Never throws — a failure is `{ok:false, error}`.
   */
  async toolCall(
    name: string,
    input: { sessionID?: string; [key: string]: unknown },
  ): Promise<{ ok: boolean; [key: string]: unknown }> {
    const outcome = await this.invokeTool(name, input)
    return outcome.body
  }

  /** Dispatch by canonical tool name. HTTP status is only for the aliases. */
  private async invokeTool(
    name: string,
    input: Record<string, unknown>,
  ): Promise<ToolOutcome> {
    switch (name) {
      case "channel_send":
        return await this.runSend(input)
      case "send_file":
        return await this.runSendFile(input)
      case "bot_message":
        return await this.runBot(input)
      case "remember":
        return await this.runRemember(input)
      case "room_info":
        return await this.runRoom(input)
      case "gateway_config":
        return this.runConfig(input)
      case "telegram_api":
        return await this.runTelegramApi(input)
      case "telegram_report":
        return await this.runTelegramReport(input)
      case "sessions_list":
        return await this.runSessionsList(input)
      case "resume_session":
        return await this.runResumeSession(input)
      case "run_session":
        return await this.runRunSession(input)
      case "runs_list":
        return await this.runRunsList(input)
      case "usage":
        return await this.runUsage()
      default:
        return { status: 404, body: { ok: false, error: `unknown tool ${name}` } }
    }
  }

  /**
   * Bind one canonical tool to an HTTP body/query source. Auth and the
   * unexpected-throw envelope stay in `tool()`; this only adapts the wire.
   */
  private httpTool(
    name: string,
    source: ToolBodySource,
  ): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    return async (req, res) => {
      let input: Record<string, unknown>
      if (source === "query") {
        const url = new URL(req.url ?? "/", "http://127.0.0.1")
        input = {}
        for (const [key, value] of url.searchParams) input[key] = value
        if (!("sessionID" in input)) input.sessionID = ""
      } else if (source === "body") {
        const body = await this.readJsonBody(req)
        if (body === null) {
          this.respond(res, 400, { ok: false, error: "body must be a JSON object" })
          return
        }
        input = body
      } else {
        input = {}
      }
      const outcome = await this.invokeTool(name, input)
      this.respond(res, outcome.status, outcome.body)
    }
  }

  /**
   * Auth + error envelope for every tool route: token check first (401), then
   * the handler, then an unexpected throw as a 500 JSON answer.
   */
  private tool(
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  ): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    return async (req, res) => {
      try {
        if (!this.authorized(req)) {
          this.log("warn", "tool request rejected: bad token", { path: req.url ?? null })
          this.respond(res, 401, { ok: false, error: "unauthorized" })
          return
        }
        await handler(req, res)
      } catch (error) {
        this.log("error", "tool route failed", { path: req.url ?? null, error: messageOf(error) })
        this.respond(res, 500, { ok: false, error: messageOf(error) })
      }
    }
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers["x-waseet-token"]
    const given = Array.isArray(header) ? header[0] : header
    if (typeof given !== "string" || given.trim() === "") return false
    const expected = this.pluginToken()
    return expected !== null && safeEqual(given.trim(), expected)
  }

  /** `<repo>/data/plugin-token` (or `gateway.tokenFile`), read per request. */
  private pluginToken(): string | null {
    const configured = this.config.get("gateway.tokenFile")
    const name =
      typeof configured === "string" && configured.trim() !== ""
        ? configured.trim()
        : "data/plugin-token"
    const path = isAbsolute(name) ? name : resolve(this.repoRoot, name)
    try {
      const text = readFileSync(path, "utf8").trim()
      return text === "" ? null : text
    } catch {
      this.log("warn", "plugin token unreadable", { path })
      return null
    }
  }

  /**
   * `send_file` — upload a file from the bot's workspace into the user's chat.
   * The target lane is resolved exactly like `channel_send`; this tool adds the
   * workspace containment, the size cap and the MIME/kind mapping.
   */
  private async runSendFile(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    const rawPath = stringField(input, "path")
    if (sessionID === null || rawPath === null) {
      return { status: 400, body: { ok: false, error: "sessionID and path are required" } }
    }
    const caption = stringField(input, "caption")

    const bot = await this.resolveBotForSession(sessionID)
    if (bot === null) {
      return { status: 200, body: { ok: false, error: "no bot is bound to this session" } }
    }

    const home = this.botHome(bot)
    // realpath both sides: it resolves links and rejects missing files, so no
    // `..` or symlink can carry the upload outside the bot's workspace.
    let realHome: string
    let realFile: string
    try {
      realHome = realpathSync(home)
      realFile = realpathSync(isAbsolute(rawPath) ? rawPath : join(home, rawPath))
    } catch {
      return { status: 200, body: { ok: false, error: "file not found" } }
    }
    if (realFile !== realHome && !realFile.startsWith(`${realHome}${sep}`)) {
      return { status: 200, body: { ok: false, error: "file is outside the bot workspace" } }
    }

    let size: number
    try {
      const info = statSync(realFile)
      if (!info.isFile()) {
        return { status: 200, body: { ok: false, error: "not a regular file" } }
      }
      size = info.size
    } catch {
      return { status: 200, body: { ok: false, error: "file not found" } }
    }
    // The platform's limit, not ours: a bot upload above 50 MB fails upstream.
    if (size > MAX_FILE_BYTES) {
      return {
        status: 200,
        body: { ok: false, error: "file is larger than Telegram's 50 MB bot upload limit" },
      }
    }

    let data: Uint8Array
    try {
      data = readFileSync(realFile)
    } catch {
      return { status: 200, body: { ok: false, error: "file not found" } }
    }

    const mime = mimeForFile(realFile)
    const file: OutFile = {
      data,
      filename: basename(realFile),
      mime,
      ...(caption === null ? {} : { caption }),
      ...(mime.startsWith("image/")
        ? { kind: "photo" as const }
        : mime.startsWith("audio/")
          ? { kind: "audio" as const }
          : mime.startsWith("video/")
            ? { kind: "video" as const }
            : {}),
    }

    const sent = await this.runReactiveSend(
      sessionID,
      (adapter, room) => {
        if (adapter.caps.fileOut !== true || typeof adapter.sendFile !== "function") {
          return Promise.resolve({ ok: false, error: "this channel cannot receive files" })
        }
        return adapter.sendFile(roomRefOf(room), file)
      },
      bot,
    )
    if (!sent.ok) return sent.outcome
    const messageId = sent.result.ref?.id ?? null
    this.log("info", "file sent", { bot, room: sent.room.id, messageId })
    return {
      status: 200,
      body: { ok: true, messageId, filename: file.filename },
    }
  }

  /**
   * `sessions_list` — what this bot can switch to, so the agent can answer
   * "move me to the one where we talked about X" instead of asking for an id.
   */
  private async runSessionsList(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    if (sessionID === null) {
      return { status: 400, body: { ok: false, error: "sessionID is required" } }
    }
    const bot = await this.resolveBotForSession(sessionID)
    if (bot === null) {
      return { status: 200, body: { ok: false, error: "no bot is bound to this session" } }
    }
    try {
      const rows = await this.resumableSessions(bot)
      const lane = this.store.roomFindActive(sessionID)
      const current = lane?.active_session_id ?? null
      return {
        status: 200,
        body: {
          ok: true,
          bot,
          room: lane?.id ?? null,
          current,
          sessions: rows.slice(0, 50).map((row) => ({
            id: row.id,
            title: row.title,
            current: row.id === current,
          })),
        },
      }
    } catch (error) {
      return { status: 200, body: { ok: false, error: messageOf(error) } }
    }
  }

  /** `resume_session` — switch this bot's lane to another session. */
  private async runResumeSession(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    const target =
      stringField(input, "sessionId") ??
      stringField(input, "title") ??
      stringField(input, "query")
    if (sessionID === null) {
      return { status: 400, body: { ok: false, error: "sessionID is required" } }
    }
    if (target === null) {
      return { status: 400, body: { ok: false, error: "sessionId or title is required" } }
    }
    const bot = await this.resolveBotForSession(sessionID)
    if (bot === null) {
      return { status: 200, body: { ok: false, error: "no bot is bound to this session" } }
    }
    // The session's own lane first, then the room it last answered in. The
    // bot-global last room is never consulted: a session that never appeared
    // in a chat has no business resuming whichever chat was used last.
    const lastRoomID = this.store.sessionLastRoomGet(sessionID)
    const room =
      this.store.roomFindActive(sessionID) ??
      (lastRoomID === null ? null : this.store.roomGet(lastRoomID))
    if (room === null) {
      return { status: 200, body: { ok: false, error: "no room has been used yet" } }
    }
    const adapter = this.adapterOf(room.adapter)
    if (adapter === undefined) {
      return { status: 200, body: { ok: false, error: `adapter ${room.adapter} is not running` } }
    }
    const picked = await this.switchLaneTo(adapter, room, roomRefOf(room), target)
    if (picked === null) {
      return { status: 200, body: { ok: false, error: `no session matches ${target}` } }
    }
    return {
      status: 200,
      body: { ok: true, session: picked.id, title: picked.title, room: room.id },
    }
  }

  /** Resolve the caller bot for the run tools, enforcing ancestry and own-bot rules. */
  private async runCaller(
    sessionID: string | null,
    botField: string | null,
    toolLabel: string,
  ): Promise<
    { ok: true; bot: string; chain: string[] } | { ok: false; outcome: ToolOutcome }
  > {
    if (sessionID !== null) {
      const lineage = await this.sessionLineage(sessionID)
      if (!lineage.ok) {
        return {
          ok: false,
          outcome: {
            status: 200,
            body: {
              ok: false,
              error:
                lineage.reason === "group"
                  ? `${toolLabel} is not available from group rooms`
                  : "cannot verify where this session comes from",
            },
          },
        }
      }
      const resolved = await this.resolveBotForSession(sessionID)
      if (resolved === null) {
        return {
          ok: false,
          outcome: { status: 200, body: { ok: false, error: "no bot is bound to this session" } },
        }
      }
      if (botField !== null && botField !== resolved) {
        return {
          ok: false,
          outcome: {
            status: 200,
            body: { ok: false, error: "an agent can only run its own bot" },
          },
        }
      }
      return { ok: true, bot: resolved, chain: lineage.chain }
    }
    if (botField !== null) {
      if (!this.botExists(botField)) {
        return {
          ok: false,
          outcome: {
            status: 200,
            body: { ok: false, error: `unknown bot ${JSON.stringify(botField)}` },
          },
        }
      }
      return { ok: true, bot: botField, chain: [] }
    }
    return {
      ok: false,
      outcome: { status: 400, body: { ok: false, error: "sessionID or bot is required" } },
    }
  }

  private async runRunSession(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    const botField = stringField(input, "bot")
    const prompt = stringField(input, "prompt")
    if (prompt === null) {
      return { status: 400, body: { ok: false, error: "prompt is required" } }
    }
    const caller = await this.runCaller(sessionID, botField, "run_session")
    if (!caller.ok) return caller.outcome

    if (caller.chain.some((id) => this.store.runGetBySession(id) !== null)) {
      return {
        status: 200,
        body: {
          ok: false,
          error: "run_session cannot be called from a session started by run_session",
        },
      }
    }

    const result = await this.runs.runSession({
      bot: caller.bot,
      prompt,
      title: stringField(input, "title") ?? undefined,
      model: stringField(input, "model") ?? undefined,
      deliver: typeof input.deliver === "string" ? input.deliver : undefined,
      channel: stringField(input, "channel") ?? undefined,
      key: stringField(input, "key") ?? undefined,
    })
    return { status: 200, body: result }
  }

  private async runRunsList(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    const botField = stringField(input, "bot")
    const caller = await this.runCaller(sessionID, botField, "runs_list")
    if (!caller.ok) return caller.outcome
    const rawLimit = input.limit
    const parsed =
      typeof rawLimit === "number"
        ? rawLimit
        : typeof rawLimit === "string" && rawLimit.trim() !== ""
          ? Number(rawLimit)
          : Number.NaN
    const limit = Number.isFinite(parsed) ? Math.max(1, Math.min(100, Math.floor(parsed))) : 20
    return {
      status: 200,
      body: { ok: true, bot: caller.bot, runs: await this.runs.listRuns(caller.bot, limit) },
    }
  }

  /** The bus is M7; the tool surface is frozen now so the model never changes. */
  private async runBot(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    const to = stringField(input, "to")
    const text = stringField(input, "text")
    const modeRaw = stringField(input, "mode")
    const mode =
      modeRaw === "tell" || modeRaw === "ask" || modeRaw === "context" ? modeRaw : null
    if (sessionID === null || to === null || text === null || mode === null) {
      return {
        status: 400,
        body: { ok: false, error: "sessionID, to, text and mode (tell|ask|context) are required" },
      }
    }
    const fromBot = await this.resolveBotForSession(sessionID)
    const expecting = stringField(input, "expecting") ?? undefined

    // `to: "*"` broadcasts to every other bot, in any mode.
    if (to === "*" || to === "all") {
      const delivered: string[] = []
      const failed: Array<{ bot: string; error: string }> = []
      for (const bot of this.store.botList()) {
        if (bot.name === fromBot) continue
        const result = await this.bus.deliver({
          fromBot,
          fromSession: sessionID,
          toBot: bot.name,
          text,
          mode,
          expecting,
        })
        if (result.ok) delivered.push(bot.name)
        else failed.push({ bot: bot.name, error: result.error })
      }
      this.log("info", "bot broadcast", { from: fromBot, mode, delivered, failed: failed.length })
      return { status: 200, body: { ok: true, delivered, failed } }
    }

    const result = await this.bus.deliver({
      fromBot,
      fromSession: sessionID,
      toBot: to,
      text,
      mode,
      expecting,
    })
    this.log("info", "bot message", {
      from: fromBot,
      to,
      mode,
      ok: result.ok,
      error: result.ok ? null : result.error,
    })
    return { status: 200, body: result }
  }

  private async runRemember(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    const text = stringField(input, "text")
    if (sessionID === null || text === null) {
      return { status: 400, body: { ok: false, error: "sessionID and text are required" } }
    }
    const scope = input.scope === "journal" ? "journal" : "memory"

    // Same resolution as channel_send: a subagent in a bot home may write the
    // bot's memory even though only its parent is bound.
    const bot = await this.resolveBotForSession(sessionID)
    if (bot === null) {
      return { status: 200, body: { ok: false, error: "no bot is bound to this session" } }
    }

    const home = this.botHome(bot)
    const files = await readHome(home)
    const stamp = new Date().toISOString()
    const name = scope === "journal" ? "JOURNAL.md" : "MEMORY.md"
    const current = scope === "journal" ? files.journal : files.memory

    // Append-only, dated, one bullet per fact (§5/§9 grounding).
    const addition =
      scope === "journal" ? `\n## ${stamp}\n- ${text}` : `\n- ${stamp} ${text}`
    if (scope === "memory" && current.length + addition.length > MEMORY_MAX_CHARS) {
      return {
        status: 200,
        body: {
          ok: false,
          error:
            `MEMORY.md is full (${current.length} of ${MEMORY_MAX_CHARS} characters). It loads into every session. ` +
            "Edit the file: drop stale lines, merge duplicates, move how-to detail into a skill, then add this fact.",
        },
      }
    }
    await writeHomeFile(home, name, `${current}${addition}`)

    this.log("info", "remember appended", { bot, scope, file: name })
    return {
      status: 200,
      body: { ok: true, file: join(home, name), scope, bot },
    }
  }

  private async runRoom(input: Record<string, unknown>): Promise<ToolOutcome> {
    const sessionID = stringField(input, "sessionID")
    if (sessionID === null) {
      return { status: 400, body: { ok: false, error: "sessionID is required" } }
    }

    const bot = this.botForSession(sessionID)
    if (bot === null) {
      return { status: 200, body: { ok: false, error: "no bot is bound to this session" } }
    }

    let room: RoomRow | null = this.store.roomFindActive(sessionID)
    if (room === null) {
      const sessionRoom = this.store.sessionLastRoomGet(sessionID)
      if (sessionRoom !== null) room = this.store.roomGet(sessionRoom)
    }
    if (room === null) {
      // Last resort only: this session has never been in a lane, so the bot's
      // most recently used room is the best available guess.
      const last = this.store.lastRoomGet(bot)
      if (last !== null) room = this.store.roomGet(last.room_id)
    }
    if (room === null) {
      return { status: 200, body: { ok: false, error: "no room has been used yet" } }
    }

    let policy: unknown = null
    if (room.policy_json !== null && room.policy_json !== "") {
      try {
        policy = JSON.parse(room.policy_json) as unknown
      } catch {
        policy = room.policy_json
      }
    }

    return {
      status: 200,
      body: {
        ok: true,
        bot,
        room: {
          id: room.id,
          kind: room.kind,
          adapter: room.adapter,
          channelRef: room.channel_ref,
          policy,
        },
      },
    }
  }

  private async runConfig(input: Record<string, unknown>): Promise<ToolOutcome> {
    const path = stringField(input, "path")
    if (path === null) {
      return { status: 400, body: { ok: false, error: "path is required" } }
    }
    const bot = stringField(input, "bot")
    if (input.value === undefined) {
      const value = bot === null ? this.config.get(path) : (this.config.getOwn(path, bot) ?? this.config.get(path))
      if (/token|key|secret|password/i.test(path) || (typeof value === "object" && value !== null)) {
        return { status: 200, body: { ok: false, error: "only single, non-secret values can be read" } }
      }
      return { status: 200, body: { ok: true, path, bot, value: value ?? null } }
    }
    if (path === "model") {
      const set = await this.setDefaultModel(input.value, bot)
      return { status: 200, body: set.ok ? { ok: true, path, bot, value: input.value } : set }
    }
    this.config.set(path, input.value, bot === null ? {} : { bot })
    this.log("info", "config written through the tool route", { path, bot })
    return { status: 200, body: { ok: true, path, bot } }
  }

  /** `/usage` — both quota blocks, then the lane's session when it has one. */
  private async usageText(room: RoomRow): Promise<string> {
    const failed = (error: unknown) => ({
      ok: false as const,
      error: messageOf(error),
      fetchedAt: Date.now(),
    })
    const [claude, opencode] = await Promise.all([
      withTimeout(loadClaudeUsage(), USAGE_TIMEOUT_MS, "Claude usage").catch(failed),
      withTimeout(loadAccountUsage(), USAGE_TIMEOUT_MS, "OpenCode usage").catch(failed),
    ])
    const lines = [
      claude.ok && claude.plan !== "" ? `Claude (${claude.plan})` : "Claude",
      ...claudeUsageLines(claude),
      "",
      "OpenCode Go",
      ...usageLines(opencode),
      "",
    ]
    const live = this.laneLiveSession(room)
    if (live === null) return [...lines, "This session: none yet"].join("\n")
    try {
      const info = await this.engine.sessionGet(live)
      const tokens = info.tokens
      const model =
        info.model === undefined ? "engine default" : `${info.model.providerID}/${info.model.id}`
      lines.push(
        `This session: ${info.title === undefined ? shortID(info.id) : `"${info.title}"`}`,
        `model: ${model}`,
        `tokens: in ${tokens.input} · out ${tokens.output} · reasoning ${tokens.reasoning}`,
        `cache: read ${tokens.cache.read} · write ${tokens.cache.write}`,
        `cost: ${info.cost === 0 ? "0 (subscription)" : info.cost.toFixed(4)}`,
      )
    } catch (error) {
      lines.push(`This session: unavailable (${messageOf(error)})`)
    }
    return lines.join("\n")
  }

  /** `usage` — the user's Claude and OpenCode Go quota windows, read live. */
  private async runUsage(): Promise<ToolOutcome> {
    const [claude, opencode] = await Promise.all([loadClaudeUsage(), loadAccountUsage()])
    return { status: 200, body: { ok: true, claude, opencode } }
  }

  // -------------------------------------------------------------------------
  // Session ↔ bot resolution
  // -------------------------------------------------------------------------

  /** Which bot owns `sessionID` (current binding first, then the anchor). */
  private botForSession(sessionID: string): string | null {
    const bots = this.store.botList(true)
    for (const bot of bots) {
      const binding = this.store.currentBindingGet(bot.name)
      if (binding !== null && binding.session_id === sessionID) return bot.name
    }
    for (const bot of bots) {
      const anchor = this.store.anchorGet(bot.name)
      if (anchor !== null && anchor.session_id === sessionID) return bot.name
    }
    return null
  }

  /**
   * The bot a session belongs to, for tool calls that act on the user's chat.
   *
   * A session is bound directly when it is a lane's session or a bot anchor.
   * Subagent sessions and automation children are neither — they inherit the
   * bot from their home directory (`bots/<name>`) and from their parent chain.
   * Without this, a subagent spawned in a bot home hits "no bot is bound to
   * this session" and its work can never reach the user (the live failure
   * behind the subagent-automation demo).
   */
  private async resolveBotForSession(sessionID: string, depth = 0): Promise<string | null> {
    const direct = this.botForSession(sessionID)
    if (direct !== null) return direct
    if (depth > 4) return null
    try {
      const info = await this.engine.sessionGet(sessionID)
      const dir = info.location?.directory
      if (typeof dir === "string" && dir !== "") {
        const byHome = this.store
          .botList(true)
          .find((bot) => this.botHome(bot.name) === dir)
        if (byHome !== undefined) return byHome.name
      }
      if (typeof info.parentID === "string" && info.parentID !== "" && info.parentID !== sessionID) {
        return await this.resolveBotForSession(info.parentID, depth + 1)
      }
    } catch {
      // Unknown session (deleted, or engine unreachable): no bot.
    }
    return null
  }

  // -------------------------------------------------------------------------
  // HTTP plumbing
  // -------------------------------------------------------------------------

  private async readJsonBody(
    req: IncomingMessage,
  ): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
      size += buffer.length
      if (size > MAX_BODY_BYTES) throw new Error("request body is too large")
      chunks.push(buffer)
    }
    if (size === 0) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    } catch {
      return null
    }
    return isPlainObject(parsed) ? parsed : null
  }

  private respond(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload)
    res.statusCode = status
    res.setHeader("content-type", "application/json; charset=utf-8")
    res.setHeader("cache-control", "no-store")
    res.setHeader("content-length", Buffer.byteLength(body))
    res.end(body)
  }
}

// ---------------------------------------------------------------------------
// Field helpers
// ---------------------------------------------------------------------------

/** A field's human label: its title when it has one, else its key. */
function formFieldTitle(field: FormField): string {
  return typeof field.title === "string" && field.title.trim() !== "" ? field.title.trim() : field.key
}

/** The choices a form field offers: boolean yes/no, or its declared options. */
function formChoices(field: FormField): Array<{ value: unknown; label: string }> {
  if (field.type === "boolean") {
    return [
      { value: true, label: "Yes" },
      { value: false, label: "No" },
    ]
  }
  if (Array.isArray(field.options)) {
    const choices: Array<{ value: unknown; label: string }> = []
    for (const raw of field.options as unknown[]) {
      if (typeof raw === "string" && raw !== "") {
        choices.push({ value: raw, label: raw })
        continue
      }
      if (typeof raw !== "object" || raw === null) continue
      const option = raw as { value?: unknown; label?: unknown }
      if (option.value === undefined || option.value === null) continue
      choices.push({
        value: option.value,
        label:
          typeof option.label === "string" && option.label.trim() !== ""
            ? option.label.trim()
            : String(option.value),
      })
    }
    return choices
  }
  return []
}

/** A selected value as one short label. */
function formValueLabel(value: unknown): string {
  if (Array.isArray(value)) return value.map((entry) => formChoiceLabel(entry)).join(", ")
  return formChoiceLabel(value)
}

function formChoiceLabel(value: unknown): string {
  if (typeof value === "boolean") return value ? "Yes" : "No"
  if (value === undefined || value === null) return "—"
  return clipDescription(String(value), 60)
}

/** True when a field has a usable answer (an empty multiselect does not). */
function formHasAnswer(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === "string") return value.trim() !== ""
  if (Array.isArray(value)) return value.length > 0
  return true
}

/**
 * Coerce a text answer to the field's declared type. A choice field accepts
 * either an option value or its label; numbers and booleans are parsed
 * explicitly and refuse nonsense instead of sending a wrong answer.
 */
function formParseValue(
  field: FormField,
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const text = raw.trim()
  const choices = formChoices(field)
  const match = choices.find(
    (choice) =>
      choice.label.toLowerCase() === text.toLowerCase() ||
      String(choice.value).toLowerCase() === text.toLowerCase(),
  )
  if (match !== undefined) return { ok: true, value: match.value }
  if (field.type === "single" || field.type === "multiselect" || field.type === "external") {
    if (choices.length > 0) {
      return {
        ok: false,
        error: `"${clipDescription(text, 40)}" is not one of ${choices.map((c) => c.label).join(", ")}`,
      }
    }
    return { ok: true, value: text }
  }
  if (field.type === "boolean") {
    if (/^(true|yes|on|1)$/i.test(text)) return { ok: true, value: true }
    if (/^(false|no|off|0)$/i.test(text)) return { ok: true, value: false }
    return { ok: false, error: "expected yes or no" }
  }
  if (field.type === "number" || field.type === "integer") {
    const value = Number(text)
    if (!Number.isFinite(value)) return { ok: false, error: `"${text}" is not a number` }
    if (field.type === "integer" && !Number.isInteger(value)) {
      return { ok: false, error: `"${text}" is not an integer` }
    }
    return { ok: true, value }
  }
  return { ok: true, value: text }
}

function stringField(body: Record<string, unknown>, key: string): string | null {
  const value = body[key]
  return typeof value === "string" && value !== "" ? value : null
}
