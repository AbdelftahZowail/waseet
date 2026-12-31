/**
 * StreamRenderer — engine SSE events → capability-aware chat messages.
 *
 * Source of truth: `docs/CONTRACTS.md` §1 (SSE semantics) and §2 (adapter kit +
 * degradation map). The renderer owns transcript *presentation* only: it
 * consumes an `AsyncIterable<EngineEvent>` handed to it (typically
 * `engine.events()`), consults `adapter.caps`, and never replies to the engine
 * or touches the engine client.
 *
 * Turn lifecycle:
 *   session.text.started   → open the buffer (+ typing on when supported)
 *   session.text.delta     → append; flush on the throttle boundary
 *   permission.asked       → approval card (buttons, or numbered fallback)
 *   stream.reconnected     → onStreamGap (open turns only); no chat output
 *   session.execution.*    → final flush, typing off, `done` settles
 *   session.compaction.*   → log only, never chat
 *
 * Degradation (never assumed):
 *   no caps.edit    → append only the text not delivered yet, as new messages
 *   no caps.buttons → numbered `fallbackPrompt` text, no button payload
 *   no caps.typing  → noop
 *   text > maxLen   → `planOut` / `splitForCaps` on sentence boundaries
 *
 * A `StreamRenderer` is a factory: every `render()` gets its own isolated
 * `Turn`, so one instance can serve many sessions/rooms at once.
 */

import type { Adapter, Caps, MsgRef, OutButton, OutMessage, RoomRef } from "../adapters/kit.js"
import { fallbackPrompt, planOut, splitForCaps } from "../adapters/kit.js"
import type {
  EngineEvent,
  FormCancelledData,
  FormCreatedData,
  FormRepliedData,
  PermissionAsk,
  StructuredError,
  ToolContent,
  ToolProgressData,
} from "./types.js"

/** Minimal logger surface; every member is optional so a `console`-ish or
 * adapter logger can be passed as-is. */
export interface RenderLog {
  info?: (msg: string) => void
  warn?: (msg: string) => void
  error?: (msg: string) => void
}

/**
 * Progress during a turn:
 *   - "off"      answer text only (the default since M1)
 *   - "tools"    tool calls and commands, in one progress message
 *   - "thoughts" the same plus the model's reasoning
 * The progress message is edited as work continues and stays in the chat when
 * the answer lands — nothing the renderer showed is ever deleted.
 */
export type VerboseLevel = "off" | "tools" | "thoughts"

export interface ReasoningPart {
  messageID: string
  texts: string[]
}

/** One assistant answer segment as persisted for restart recovery. */
export interface SavedReplySegment {
  refs: Array<MsgRef | null>
  texts: string[]
  deliveredText: string
  deliveredLen: number
  closed: boolean
  /** Stable transcript identity: assistant message id + text-part ordinal. */
  identity?: string
}

export interface RenderTarget {
  text: string
  identity?: string | null
}

export interface SavedToolLine {
  name: string
  gist: string
  startedAt: number
  status: "running" | "done" | "failed"
  durationMs?: number
  tail?: string
}

export interface ActivityEntry {
  kind: "thought" | "tool" | "assistant"
  id?: string
  key?: string
  text?: string
  identity?: string
  tool?: SavedToolLine
}

/** What one open turn has already put in chat, persisted by the router. */
export interface RenderDeliveryState {
  segments: SavedReplySegment[]
  progress?: { ref: MsgRef; text: string; hasButton: boolean }
  activityEntries?: ActivityEntry[]
  activityPreamble?: string
  /** Steps already shown in an earlier activity message of this turn. */
  activityRetired?: string[]
  /** Lanes a per-turn channel_send already delivered into (mirror duplicate guard). */
  channelSentRooms?: string[]
}

export interface RenderOptions {
  /** Minimum gap between incremental flushes. Default 350 ms. */
  throttleMs?: number
  /**
   * Hold before the thoughts/progress bubble's first frame, so it opens with a
   * readable line instead of one token. 0 disables the hold. Default 500 ms.
   */
  firstPaintMs?: number
  /**
   * Called after an approval card has been delivered. The renderer never
   * answers the engine itself — the gateway receives the ask and the
   * `replyHint` (the tokens a chat command should carry) and owns the reply.
   */
  onPermissionAsk?: (ask: PermissionAsk, replyHint: string, delivered?: boolean) => void
  /**
   * Form plumbing (engine v2). The renderer only forwards: the gateway owns the
   * pending-form map, the timeout and the reply route (`form/{id}/reply`).
   */
  onFormCreated?: (form: FormCreatedData) => void
  onFormReplied?: (data: FormRepliedData) => void
  onFormCancelled?: (data: FormCancelledData) => void
  /**
   * Called when a `stream.reconnected` gap marker arrives **while a turn is
   * open**. The engine has no replay, so deltas in the gap are lost; the
   * gateway reconciles via REST. One call per gap — several reconnects during
   * one turn call it several times. Ignored outside an open turn.
   */
  onStreamGap?: () => void
  log?: RenderLog
  /**
   * Renderer-driven typing on/off. Default true; pass false when the router's
   * TypingKeeper owns the indicator (it re-arms every few seconds across the
   * whole turn, which a one-shot on/off cannot express).
   */
  typing?: boolean
  /**
   * Called once per message the renderer actually creates (never on edits),
   * with its ref — the gateway uses it to remember what it can delete later
   * (`/undo`).
   */
  onSent?: (ref: MsgRef) => void
  /** Progress display for tools/commands/thoughts. Defaults to "off". */
  verbose?: VerboseLevel
  /**
   * Latest reasoning text for the turn's session, if the caller can read the
   * transcript. Used only when reasoning does not actually stream: the engine
   * may emit `session.reasoning.*` frames with an empty body and no deltas
   * (providers that store reasoning without streaming it), in which case the
   * poll is the only source.
   */
  reasoningTail?: () => Promise<string | null>
  /**
   * Fallback for a tool call whose `session.tool.success|failed|progress`
   * frame never arrived: the gateway reads the transcript part's
   * `metadata.output`. Used only while a call is still marked running.
   */
  toolTail?: (id: string) => Promise<{ status?: "done" | "failed"; output?: string } | null>
  /** Inline-keyboard value for the Stop button on live progress messages. */
  stopValue?: string
  /**
   * Stored reasoning parts of this turn's assistant messages, oldest first
   * (every reasoning part in order). Used by the chronological progress log
   * when a provider stores reasoning instead of streaming it.
   */
  reasoningParts?: () => Promise<ReasoningPart[]>
  /** State restored for a turn reattached after a gateway restart. */
  initialState?: RenderDeliveryState
  /** Persist the open turn's delivered state after every adapter push. */
  onDeliveryState?: (state: RenderDeliveryState) => void
  /** Quoted first line shown at the top of the activity message (mirrored turns). */
  activityPreamble?: string
  /** Mirrored turn: skip final text when the turn already sent into this lane. */
  suppressFinalAnswer?: () => boolean
  /** Router defers deleting the activity until gap verification finishes. */
  deferActivityCleanup?: boolean
}

export interface RenderHandle {
  /** Resolves when the turn is over; rejects if an adapter delivery failed. */
  done: Promise<void>
  /** Stop consuming, typing off. `done` settles without throwing. */
  abort(): void
  /**
   * The content most recently flushed/delivered (the full buffer as of the last
   * adapter push); `""` before the first flush.
   */
  text(): string
  /** Reconcile this turn with the transcript's assistant text segments. */
  syncTranscript(
    segments: Array<string | RenderTarget>,
    options?: { closed?: boolean; mode?: "answer" | "activity" },
  ): Promise<void>
  /** Continue progress in a new message below the newest chat message. */
  restartActivity(): void
  /** Delete the kept activity after gap verification finishes. */
  finishActivity(): Promise<void>
  /** Replace the newest segment's delivered text (gap repair). */
  syncCurrent(text: string, closed?: boolean): Promise<void>
  /** Flush buffered text, then stop consuming (graceful shutdown). */
  flushAndAbort(timeoutMs?: number): Promise<void>
}

type TerminalEvent = Extract<
  EngineEvent,
  { type: "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted" }
>

const DEFAULT_THROTTLE_MS = 800

/** One tool call's verbose line state. */
interface ToolState {
  name: string
  gist: string
  startedAt: number
  status: "running" | "done" | "failed"
  durationMs?: number
  tail?: string
}
/** How often the progress message may be edited while work runs. */
const PROGRESS_THROTTLE_MS = 500
/** Keep the progress message to one screenful. */
const PROGRESS_MAX_LINES = 8
/** How much of the reasoning to show in "thoughts" mode: a rolling window from the end. */
const THOUGHT_WINDOW_CHARS = 600
/**
 * The visible slice of reasoning: flattened to one line and kept to the newest
 * THOUGHT_WINDOW_CHARS characters, so a long thought keeps scrolling instead of
 * freezing on its opening words.
 */
function thoughtWindow(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= THOUGHT_WINDOW_CHARS) return flat
  return `…${flat.slice(-(THOUGHT_WINDOW_CHARS - 1))}`
}
/** Draft updates are cheap (no message ids, no edit limits). */
const DRAFT_THROTTLE_MS = 350
/**
 * Hold before the thoughts/progress bubble's first frame, so it opens with a
 * readable line instead of a single token (the next frame is throttle-gated,
 * so a one-token first paint sits on screen with nothing to read). The answer
 * and every other message stay immediate.
 */
const FIRST_PAINT_HOLD_MS = 100
const ERROR_LINE_LIMIT = 300
const APPROVAL_SUMMARY_LIMIT = 500
/** A tool's output tail is one short, redacted line in the scratch message. */
const TOOL_NAME_CHARS = 40
const TOOL_GIST_CHARS = 100
const ACTIVITY_TOOL_CHARS = 44
/** Running time is shown in these steps, so it costs few message edits. */
const RUNNING_STEP_MS = 15_000
const TOOL_TAIL_CHARS = 120
const TOOL_DURATION_MAX_CHARS = 14
/** Longest fixed decoration of a tool line: glyph+space, " failed", separators. */
const TOOL_STATUS_RESERVE = 3 + 7
const TOOL_SEPARATOR_CHARS = 3 // " · "
/** Constant slot reserved for every tool line; independent of its content. */
export const TOOL_LINE_SLOT =
  TOOL_STATUS_RESERVE +
  TOOL_NAME_CHARS +
  TOOL_SEPARATOR_CHARS +
  TOOL_GIST_CHARS +
  TOOL_SEPARATOR_CHARS +
  TOOL_DURATION_MAX_CHARS +
  TOOL_SEPARATOR_CHARS +
  TOOL_TAIL_CHARS
/** How often the transcript fallback may inspect a still-running call. */
const TOOL_POLL_MS = 1800
/** A call must be this old before the fallback is worth a transcript read. */
const TOOL_POLL_AFTER_MS = 1500

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

/** Platforms say this in several ways; none of them is a delivery failure. */
function isNotModifiedError(err: unknown): boolean {
  const message = errorText(err)
  return /not modified|nothing (?:to edit|changed)|exactly the same/i.test(message)
}

/** A short, one-line gist of a tool call's input. */
function summarizeToolInput(input: Record<string, unknown> | undefined): string {
  if (input === undefined) return ""
  const str = (key: string): string | undefined => {
    const value = input[key]
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
  }
  const raw =
    str("command") ??
    str("description") ??
    str("query") ??
    str("path") ??
    str("filePath") ??
    str("url") ??
    str("pattern") ??
    str("prompt")
  if (raw !== undefined) return oneLine(raw.replace(/`/g, "'"), TOOL_GIST_CHARS)
  try {
    return oneLine(JSON.stringify(input).replace(/`/g, "'"), TOOL_GIST_CHARS)
  } catch {
    return ""
  }
}

function oneLine(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim()
  return collapsed.length > limit ? `${collapsed.slice(0, Math.max(1, limit - 1))}…` : collapsed
}

/** Clip a tool name to `limit` UTF-16 units without splitting a surrogate pair. */
function clipToolName(name: string, limit: number): string {
  if (name.length <= limit) return name
  let out = ""
  let units = 0
  for (const char of name) {
    if (units + char.length > limit) break
    out += char
    units += char.length
  }
  return out
}

/**
 * One short, redacted output tail. Tool output can carry tokens and long
 * base64 blobs; the progress message still leaves the process (and a
 * screenshot can outlive it), so obvious secrets are masked and the line is
 * capped.
 */
function summarizeToolOutput(value: string | undefined): string {
  if (typeof value !== "string") return ""
  let text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
  text = text
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]")
    .replace(/\bxox[abps]-[A-Za-z0-9-]{10,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{48,}={0,2}/g, "[redacted]")
    .replace(
      /\b(api[_-]?key|token|secret|password|authorization)\b\s*[:=]\s*\S+/gi,
      "$1=[redacted]",
    )
  return oneLine(text, TOOL_TAIL_CHARS)
}

/** `1.2s` under ten seconds, whole seconds above; never `0s`. */
function formatDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000
  if (seconds < 10) return `${Math.max(0.1, Math.round(seconds * 10) / 10).toFixed(1)}s`
  return `${Math.round(seconds)}s`
}

/** Text parts of a finished tool call, plus a metadata `output` when present. */
function toolOutputText(
  content: ToolContent[] | undefined,
  metadata: Record<string, unknown> | undefined,
): string {
  const parts: string[] = []
  for (const part of content ?? []) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
      parts.push(part.text)
    }
  }
  if (parts.length === 0 && metadata !== undefined) {
    const output = metadata.output
    if (typeof output === "string" && output.trim() !== "") parts.push(output)
  }
  return parts.join("\n").trim()
}

function reasoningKey(messageID: string, ordinal: number): string {
  return `${messageID}#${ordinal}`
}

function textIdentity(messageID: unknown, ordinal: unknown): string | undefined {
  if (typeof messageID !== "string" || messageID === "") return undefined
  if (typeof ordinal !== "number" || !Number.isFinite(ordinal)) return undefined
  return `text:${messageID}#${ordinal}`
}

function summarizeExecutionError(error: StructuredError | undefined): string {
  if (error === undefined) return "unknown error"
  const message =
    typeof error.message === "string" && error.message.trim() !== "" ? error.message : error.type
  return oneLine(message, ERROR_LINE_LIMIT) || "unknown error"
}

function summarizePermission(ask: PermissionAsk): string {
  const action =
    typeof ask.action === "string" && ask.action.trim() !== "" ? ask.action.trim() : "unknown action"
  const resources = Array.isArray(ask.resources)
    ? ask.resources.filter((r): r is string => typeof r === "string" && r.trim() !== "")
    : []
  const detail = resources.length > 0 ? `${action}: ${resources.join(" ")}` : action
  const message =
    typeof ask.message === "string" && ask.message.trim() !== "" ? ask.message.trim() : ""
  return oneLine(message === "" ? detail : `${detail}\n${message}`, APPROVAL_SUMMARY_LIMIT)
}

/** The exact approval card chunks/buttons for an ask under the given caps. */
export function permissionCardMessages(
  ask: PermissionAsk,
  caps: Pick<Caps, "buttons" | "maxLen">,
): OutMessage[] {
  const buttons: OutButton[] = [
    { label: "Approve", value: `approve:${ask.id}` },
    { label: "Deny", value: `deny:${ask.id}` },
  ]
  const head = `Approval needed:\n${summarizePermission(ask)}`
  const withButtons = caps.buttons
  const text = withButtons ? head : `${head}\n\n${fallbackPrompt(buttons)}`
  const chunks = splitForCaps(text, caps.maxLen)
  const messages: OutMessage[] = []
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]
    if (chunk === undefined || chunk.length === 0) continue
    const out: OutMessage = { text: chunk }
    // Buttons ride the last chunk so they sit under the full question.
    if (withButtons && index === chunks.length - 1) out.buttons = buttons
    messages.push(out)
  }
  return messages
}

/** Public face: holds the adapter and shared options, hands out turns. */
export class StreamRenderer {
  private readonly adapter: Adapter
  private readonly throttleMs: number
  private readonly firstPaintMs: number
  private readonly onPermissionAsk: RenderOptions["onPermissionAsk"]
  private readonly onStreamGap: RenderOptions["onStreamGap"]
  private readonly log: RenderLog | undefined
  private readonly typingEnabled: boolean
  private readonly onSent: RenderOptions["onSent"]
  private readonly verbose: VerboseLevel
  private readonly reasoningTail: RenderOptions["reasoningTail"]
  private readonly toolTail: RenderOptions["toolTail"]
  private readonly stopValue: RenderOptions["stopValue"]
  private readonly reasoningParts: RenderOptions["reasoningParts"]
  private readonly onFormCreated: RenderOptions["onFormCreated"]
  private readonly onFormReplied: RenderOptions["onFormReplied"]
  private readonly onFormCancelled: RenderOptions["onFormCancelled"]
  private readonly initialState: RenderDeliveryState | undefined
  private readonly onDeliveryState: RenderOptions["onDeliveryState"]
  private readonly activityPreamble: string | undefined
  private readonly suppressFinalAnswer: RenderOptions["suppressFinalAnswer"]
  private readonly deferActivityCleanup: boolean
  private initialStatePreamble: string | undefined

  constructor(adapter: Adapter, opts: RenderOptions = {}) {
    this.adapter = adapter
    this.throttleMs =
      typeof opts.throttleMs === "number" && Number.isFinite(opts.throttleMs) && opts.throttleMs >= 0
        ? opts.throttleMs
        : DEFAULT_THROTTLE_MS
    this.firstPaintMs =
      typeof opts.firstPaintMs === "number" && Number.isFinite(opts.firstPaintMs) && opts.firstPaintMs >= 0
        ? opts.firstPaintMs
        : FIRST_PAINT_HOLD_MS
    this.onPermissionAsk = opts.onPermissionAsk
    this.onStreamGap = opts.onStreamGap
    this.log = opts.log
    this.typingEnabled = opts.typing ?? true
    this.onSent = opts.onSent
    this.verbose = opts.verbose ?? "off"
    this.reasoningTail = opts.reasoningTail
    this.toolTail = opts.toolTail
    this.stopValue = opts.stopValue
    this.reasoningParts = opts.reasoningParts
    this.onFormCreated = opts.onFormCreated
    this.onFormReplied = opts.onFormReplied
    this.onFormCancelled = opts.onFormCancelled
    this.initialState = opts.initialState
    this.onDeliveryState = opts.onDeliveryState
    this.activityPreamble = opts.activityPreamble
    this.suppressFinalAnswer = opts.suppressFinalAnswer
    this.deferActivityCleanup = opts.deferActivityCleanup === true
  }

  /**
   * Consume `source` for one turn of `sid`, posting into `room`.
   *
   * The caller owns the event stream: this method never asks the engine for
   * anything, which is what makes the renderer testable with synthetic events.
   */
  render(sid: string, source: AsyncIterable<EngineEvent>, room: RoomRef): RenderHandle {
    const turn = new Turn(
      this.adapter,
      this.throttleMs,
      this.onPermissionAsk,
      this.onStreamGap,
      this.log,
      sid,
      room,
      this.typingEnabled,
      this.onSent,
      this.verbose,
      this.reasoningTail,
      this.toolTail,
      this.stopValue,
      this.reasoningParts,
      this.onFormCreated,
      this.onFormReplied,
      this.onFormCancelled,
      this.initialState,
      this.onDeliveryState,
      this.activityPreamble,
      this.suppressFinalAnswer,
      this.deferActivityCleanup,
      this.firstPaintMs,
    )
    return turn.start(source)
  }
}

/** All state and I/O for exactly one turn. */
class Turn {
  private readonly adapter: Adapter
  private readonly caps: Caps
  private readonly throttleMs: number
  private readonly firstPaintMs: number
  private readonly onPermissionAsk: RenderOptions["onPermissionAsk"]
  private readonly onStreamGap: RenderOptions["onStreamGap"]
  private readonly log: RenderLog | undefined
  private readonly sid: string
  private readonly room: RoomRef

  private iterator: AsyncIterator<EngineEvent> | null = null

  /** Text of the currently-open assistant segment. */
  private buffer = ""
  /** Index in `buffer` where the currently-open assistant segment starts. */
  private segmentBase = 0
  /** Delivered messages for this turn, index 0 = the editable first message. */
  private refs: Array<MsgRef | undefined> = []
  /** Last text written to `refs[i]` (edit mode). */
  private texts: string[] = []
  /** Characters already delivered in append mode (no caps.edit). */
  private deliveredLen = 0
  /** Buffer snapshot at the last flush; `undefined` until the first flush. */
  private lastFlushBuffer: string | undefined
  /** Whether the last flush actually delivered (a failed edit must not be silent). */
  private lastFlushOk = true
  /** Full buffer as of the last successful adapter push; `""` before the first. */
  private deliveredText = ""
  private lastFlushAt = 0
  private turnOpen = false
  private typingOn = false
  /** False when the router's TypingKeeper owns the indicator. */
  private readonly typingEnabled: boolean
  private readonly onSent: RenderOptions["onSent"]
  private readonly verbose: VerboseLevel
  private readonly reasoningTail: RenderOptions["reasoningTail"]
  private readonly toolTail: RenderOptions["toolTail"]
  private readonly stopValue: RenderOptions["stopValue"]
  private readonly reasoningParts: RenderOptions["reasoningParts"]
  private readonly logMode: boolean
  private readonly onFormCreated: RenderOptions["onFormCreated"]
  private readonly onFormReplied: RenderOptions["onFormReplied"]
  private readonly onFormCancelled: RenderOptions["onFormCancelled"]
  private readonly onDeliveryState: RenderOptions["onDeliveryState"]

  /** Segments closed earlier in this turn, kept for restart persistence. */
  private completed: SavedReplySegment[] = []
  /** True once the current segment has been opened (even before text arrives). */
  private currentStarted = false

  /** Verbose "thoughts" activity message: one silent rolling-window message. */
  private readonly activityPreamble: string | undefined
  private readonly suppressFinalAnswer: RenderOptions["suppressFinalAnswer"]
  private readonly deferActivityCleanup: boolean
  private initialStatePreamble: string | undefined
  /** Stable identity of the assistant text part currently being delivered. */
  private currentIdentity: string | undefined
  /** Identity of the last log-mode assistant text part (final answer identity). */
  private logIdentity: string | undefined
  private pendingActivityDelete = false
  /** The message that opened the turn was delivered; any later one is mid-turn. */
  private openingDelivered = false
  private activityEntries: ActivityEntry[] = []
  /** Bumped when progress moves to a new message; late sends check it. */
  private activityEpoch = 0
  /** When the current activity bubble was first due to paint (0 = not yet). */
  private activityFirstAt = 0
  private readonly activityRetired = new Set<string>()
  /** Set while the reply that belongs above the next progress message is sent. */
  private activityHeld = false
  private runningTimer: NodeJS.Timeout | undefined
  private readonly activityThoughts = new Map<
    string,
    { messageID: string; ordinal: number; text: string; stored: boolean }
  >()
  private activityTimer: NodeJS.Timeout | undefined
  private activityPainting = false
  private logLiveEntry: ActivityEntry | undefined
  private logCurrentText = ""
  private logSegmentClosed = false
  private logSegmentSeen = false
  private logLastAssistantText = ""
  private pendingOwnerReply = false
  private activityPartsTimer: NodeJS.Timeout | undefined
  private activityPartsInFlight: Promise<void> | undefined

  /** Progress message (tools/thoughts); kept in the chat when the answer lands. */
  private progressRef: MsgRef | undefined
  /** When the current progress bubble was first due to paint (0 = not yet). */
  private progressFirstAt = 0
  private thought = ""
  private progressTimer: NodeJS.Timeout | undefined
  /** A first-frame send is in flight; a second one must not create a duplicate. */
  private progressPainting = false
  private progressBlocked = false
  /** Last text shown in the single progress message (the Stop-strip edits it). */
  private progressShownText: string | undefined
  private progressHasButton = false
  private readonly progressFlushes = new Set<Promise<void>>()
  /** Chronological log mode helpers. */
  private logLiveReasoningSeen = false
  private readonly toolNames = new Map<string, string>()
  /** Per-call state: drawn as running, then done/failed with duration + tail. */
  private readonly tools = new Map<string, ToolState>()
  /** Call ids in the order they first appeared (the fence's line order). */
  private progressOrder: string[] = []
  private toolTimer: NodeJS.Timeout | undefined
  private readonly toolFetchedAt = new Map<string, number>()
  private thoughtTimer: NodeJS.Timeout | undefined
  private thoughtFetchedAt = 0
  private lastThought = ""
  /** Native streaming preview (Telegram sendMessageDraft). */
  private drafting = false
  private draftId = 0
  /** A live reasoning event was seen this turn: the poll fallback is unused. */
  private reasoningSeen = false
  /** The current assistant message has been persisted (`text.ended`). */
  private segmentClosed = false

  private closed = false
  private settled = false
  private resolveDone: () => void = () => {}
  private rejectDone: (err: unknown) => void = () => {}

  constructor(
    adapter: Adapter,
    throttleMs: number,
    onPermissionAsk: RenderOptions["onPermissionAsk"],
    onStreamGap: RenderOptions["onStreamGap"],
    log: RenderLog | undefined,
    sid: string,
    room: RoomRef,
    typingEnabled: boolean,
    onSent: RenderOptions["onSent"],
    verbose: VerboseLevel,
    reasoningTail: RenderOptions["reasoningTail"],
    toolTail: RenderOptions["toolTail"],
    stopValue: RenderOptions["stopValue"],
    reasoningParts: RenderOptions["reasoningParts"],
    onFormCreated: RenderOptions["onFormCreated"],
    onFormReplied: RenderOptions["onFormReplied"],
    onFormCancelled: RenderOptions["onFormCancelled"],
    initialState: RenderDeliveryState | undefined,
    onDeliveryState: RenderOptions["onDeliveryState"],
    activityPreamble: string | undefined,
    suppressFinalAnswer: RenderOptions["suppressFinalAnswer"],
    deferActivityCleanup = false,
    firstPaintMs = FIRST_PAINT_HOLD_MS,
  ) {
    this.adapter = adapter
    this.caps = adapter.caps
    this.throttleMs = throttleMs
    this.firstPaintMs = firstPaintMs
    this.onPermissionAsk = onPermissionAsk
    this.onStreamGap = onStreamGap
    this.log = log
    this.sid = sid
    this.room = room
    this.typingEnabled = typingEnabled
    this.onSent = onSent
    this.verbose = verbose
    this.reasoningTail = reasoningTail
    this.toolTail = toolTail
    this.stopValue = stopValue
    this.reasoningParts = reasoningParts
    this.onFormCreated = onFormCreated
    this.onFormReplied = onFormReplied
    this.onFormCancelled = onFormCancelled
    this.onDeliveryState = onDeliveryState
    this.activityPreamble = activityPreamble
    this.suppressFinalAnswer = suppressFinalAnswer
    this.deferActivityCleanup = deferActivityCleanup
    this.logMode = verbose === "thoughts" && this.caps.progressLog === true && this.caps.edit === true
    if (initialState !== undefined) {
      this.openingDelivered = true
      this.restoreState(initialState)
    }
  }

  start(source: AsyncIterable<EngineEvent>): RenderHandle {
    const done = new Promise<void>((resolve, reject) => {
      this.resolveDone = resolve
      this.rejectDone = reject
    })
    // The handle is returned before callers attach a handler; mark the
    // rejection handled so a failure cannot surface as an unhandled rejection.
    // Awaiting `done` still observes the rejection.
    done.catch(() => {})

    void this.run(source)
    return {
      done,
      abort: () => this.abort(),
      text: () => this.deliveredText,
      syncTranscript: (segments, opts) => this.syncTranscript(segments, opts),
      syncCurrent: (text, closed) => this.syncCurrent(text, closed),
      finishActivity: () => this.finishActivity(),
      restartActivity: () => this.restartActivity(),
      flushAndAbort: (timeoutMs) => this.flushAndAbort(timeoutMs),
    }
  }

  /** Stop consuming, typing off, `done` resolves. Idempotent. */
  abort(): void {
    if (this.settled) return
    this.closed = true
    this.turnOpen = false
    this.stopThoughtPolling()
    this.stopToolPolling()
    this.stopActivityPartsPolling()
    if (this.activityTimer !== undefined) {
      clearTimeout(this.activityTimer)
      this.activityTimer = undefined
    }
    this.pendingActivityDelete = false
    if (this.logMode) void this.stripActivityButton()
    else void this.stripProgressButton()
    this.settle()
    void this.typingOff()
    this.closeSource()
  }

  // -------------------------------------------------------------------------
  // Restart persistence / transcript reconciliation
  // -------------------------------------------------------------------------

  private restoreState(state: RenderDeliveryState): void {
    if (typeof state.activityPreamble === "string" && state.activityPreamble !== "") {
      this.initialStatePreamble = state.activityPreamble
    }
    if (Array.isArray(state.activityRetired)) {
      for (const id of state.activityRetired) this.activityRetired.add(id)
    }
    if (Array.isArray(state.activityEntries)) {
      this.activityEntries = state.activityEntries.map((entry) => ({ ...entry }))
      this.logSegmentSeen = this.activityEntries.length > 0
      const live = [...this.activityEntries].reverse().find((entry) => entry.kind === "assistant")
      if (live !== undefined) {
        this.logLiveEntry = live
        this.logCurrentText = live.text ?? ""
      }
      for (const entry of this.activityEntries) {
        if (entry.kind === "tool" && typeof entry.id === "string") {
          this.toolNames.set(entry.id, entry.tool?.name ?? this.toolNames.get(entry.id) ?? "tool")
          if (entry.tool !== undefined) {
            this.tools.set(entry.id, {
              name: entry.tool.name,
              gist: entry.tool.gist,
              startedAt: entry.tool.startedAt,
              status: entry.tool.status,
              ...(entry.tool.durationMs === undefined ? {} : { durationMs: entry.tool.durationMs }),
              ...(entry.tool.tail === undefined ? {} : { tail: entry.tool.tail }),
            })
          }
          continue
        }
        if (entry.kind !== "thought" || entry.key === undefined) continue
        const [messageID, ordinalText] = entry.key.split(":")
        const ordinal = Number(ordinalText)
        if (messageID !== undefined && Number.isFinite(ordinal)) {
          this.activityThoughts.set(entry.key, {
            messageID,
            ordinal,
            text: entry.text ?? "",
            stored: true,
          })
        }
      }
      const liveThought = [...this.activityEntries].reverse().find((entry) => entry.kind === "thought")
      this.logIdentity = [...this.activityEntries].reverse().find((entry) => entry.kind === "assistant")?.identity ?? this.logIdentity
      void liveThought
    }
    const segments = Array.isArray(state.segments) ? state.segments : []
    if (segments.length === 0) {
      if (state.progress !== undefined) {
        this.progressRef = state.progress.ref
        this.progressShownText = state.progress.text
        this.progressHasButton = state.progress.hasButton
      }
      return
    }
    const last = segments[segments.length - 1]!
    this.completed = segments.slice(0, -1).map((segment) => ({
      refs: (segment.refs ?? []).map((ref) => ref ?? null),
      texts: [...(segment.texts ?? [])],
      deliveredText: segment.deliveredText ?? "",
      deliveredLen: segment.deliveredLen ?? 0,
      closed: segment.closed === true,
      ...(segment.identity === undefined ? {} : { identity: segment.identity }),
    }))
    if (last.closed !== true) {
      this.restoreCurrent(last, true)
    } else {
      this.completed.push({
        refs: (last.refs ?? []).map((ref) => ref ?? null),
        texts: [...(last.texts ?? [])],
        deliveredText: last.deliveredText ?? "",
        deliveredLen: last.deliveredLen ?? 0,
        closed: true,
        ...(last.identity === undefined ? {} : { identity: last.identity }),
      })
      this.deliveredText = last.deliveredText ?? ""
      this.lastFlushBuffer = last.deliveredText ?? ""
      this.segmentClosed = true
      this.currentStarted = false
    }
    if (state.progress !== undefined) {
      this.progressRef = state.progress.ref
      this.progressShownText = state.progress.text
      this.progressHasButton = state.progress.hasButton
    }
  }

  private restoreCurrent(segment: SavedReplySegment, open: boolean): void {
    this.refs = (segment.refs ?? []).map((ref) => (ref === null ? undefined : ref))
    this.texts = [...(segment.texts ?? [])]
    this.deliveredLen = segment.deliveredLen ?? 0
    const text = segment.deliveredText ?? ""
    this.buffer = text
    this.segmentBase = 0
    this.deliveredText = text
    this.lastFlushBuffer = text
    this.lastFlushAt = Date.now()
    this.lastFlushOk = true
    this.drafting = false
    this.turnOpen = open
    this.segmentClosed = segment.closed === true
    this.currentStarted = true
    this.currentIdentity = segment.identity
  }

  private segmentSnapshot(closed: boolean): SavedReplySegment {
    return {
      refs: this.refs.map((ref) => ref ?? null),
      texts: [...this.texts],
      deliveredText: this.lastFlushBuffer ?? "",
      deliveredLen: this.deliveredLen,
      closed,
      ...(this.currentIdentity === undefined ? {} : { identity: this.currentIdentity }),
    }
  }

  private stateSnapshot(): RenderDeliveryState {
    const segments = this.completed.map((segment) => ({
      refs: segment.refs.map((ref) => (ref === null ? null : { ...ref })),
      texts: [...segment.texts],
      deliveredText: segment.deliveredText,
      deliveredLen: segment.deliveredLen,
      closed: segment.closed,
      ...(segment.identity === undefined ? {} : { identity: segment.identity }),
    }))
    if (this.currentStarted && (this.buffer !== "" || this.lastFlushBuffer !== undefined || this.refs.length > 0)) {
      segments.push(this.segmentSnapshot(this.segmentClosed))
    }
    const state: RenderDeliveryState = { segments }
    if (this.progressRef !== undefined && this.progressShownText !== undefined) {
      state.progress = {
        ref: { ...this.progressRef },
        text: this.progressShownText,
        hasButton: this.progressHasButton,
      }
    }
    if (this.logMode) {
      state.activityEntries = this.activityEntries.map((entry) => {
        if (entry.kind !== "tool" || entry.id === undefined) return { ...entry }
        const tool = this.tools.get(entry.id)
        return tool === undefined ? { ...entry } : { ...entry, tool: { ...tool } }
      })
      const preamble = this.activityPreamble ?? (this.initialStatePreamble ?? undefined)
      if (preamble !== undefined) state.activityPreamble = preamble
      if (this.activityRetired.size > 0) state.activityRetired = [...this.activityRetired]
    }
    return state
  }

  private persistState(): void {
    const sink = this.onDeliveryState
    if (sink === undefined) return
    try {
      sink(this.stateSnapshot())
    } catch {
      // Persistence is best effort; the live delivery still happened.
    }
  }

  /** Replace the newest segment's delivered text via the normal flush path. */
  private async syncLastSegment(
    target: string | RenderTarget,
    closed: boolean,
  ): Promise<void> {
    if (this.closed) return
    const wanted: RenderTarget =
      typeof target === "string" ? { text: target, identity: null } : target
    if (!this.currentStarted) {
      const last = this.completed[this.completed.length - 1]
      if (last === undefined) {
        await this.openTurn()
        if (this.closed) return
      } else {
        // The newest segment was closed before the restart; reopen it so an
        // authoritative transcript update edits the same message.
        this.completed.pop()
        this.restoreCurrent(last, true)
      }
    }
    if (wanted.identity !== undefined && wanted.identity !== null) {
      this.currentIdentity = wanted.identity
    }
    this.buffer = wanted.text
    this.drafting = false
    if (closed) {
      this.segmentClosed = false
      await this.closeSegment(wanted.text)
      this.segmentClosed = true
      this.persistState()
    } else {
      await this.flush(false)
    }
  }

  private async syncCurrent(text: string, closed = true): Promise<void> {
    await this.syncLastSegment(text, closed)
  }

  /**
   * Align the turn's delivered segments with the transcript's assistant text
   * segments. Existing segments are edited in place (only missing bytes are
   * sent); segments not yet delivered are appended through the normal flush.
   */
  /** Text-shape score used only when a legacy saved segment has no identity. */
  private targetTextScore(delivered: string, wanted: string): number {
    if (delivered === wanted) return 4
    if (delivered !== "" && wanted.startsWith(delivered)) return 3
    if (wanted !== "" && delivered.startsWith(wanted)) return 2
    return 0
  }

  /** Update one already-closed segment in place from a transcript target. */
  private async updateClosedSegment(segment: SavedReplySegment, target: RenderTarget): Promise<void> {
    if (target.identity !== undefined && target.identity !== null) {
      if (segment.identity === undefined) segment.identity = target.identity
    }
    if (segment.deliveredText === target.text) {
      this.persistState()
      return
    }
    const plan = planOut({ text: target.text }, this.caps)
    const refs = segment.refs
    for (let index = 0; index < plan.chunks.length; index += 1) {
      const chunk = plan.chunks[index] ?? ""
      if (chunk === "") continue
      if (refs[index] !== null && refs[index] !== undefined) {
        if ((segment.texts[index] ?? "") === chunk) continue
        try {
          await this.adapter.edit(this.room, refs[index]!, chunk)
        } catch (err) {
          this.logWarn(`transcript segment edit failed, sending replacement: ${errorText(err)}`)
          const sent = await this.adapter.send(this.room, { text: chunk })
          if (!sent.ok) throw new Error(sent.error ?? "transcript segment repair send failed")
          refs[index] = sent.ref ?? null
        }
      } else {
        const sent = await this.adapter.send(this.room, { text: chunk })
        if (!sent.ok) throw new Error(sent.error ?? "transcript segment send failed")
        refs[index] = sent.ref ?? null
      }
    }
    segment.texts = plan.chunks.map((chunk, index) => {
      const existing = segment.texts[index]
      return refs[index] !== null && refs[index] !== undefined ? (plan.chunks[index] ?? existing ?? "") : existing ?? ""
    })
    // Keep texts aligned to chunks even when a platform has no refs.
    segment.texts = [...plan.chunks]
    segment.deliveredText = target.text
    segment.deliveredLen = target.text.length
    segment.closed = true
    this.persistState()
  }

  /** Align the turn's delivered segments with the transcript's assistant text
   * segments by stable identity (assistant message id + text ordinal), falling
   * back to text shape only for legacy states saved before identities existed.
   * Existing segments are edited in place; unmatched transcript segments are
   * appended through the normal flush path. */
  private async syncTranscript(
    segments: Array<string | RenderTarget>,
    options: { closed?: boolean; mode?: "answer" | "activity" } = {},
  ): Promise<void> {
    if (this.closed) return
    const targets = segments
      .map((segment): RenderTarget => {
        if (typeof segment === "string") return { text: segment, identity: null }
        return { text: segment.text, identity: segment.identity ?? null }
      })
      .filter((target) => typeof target.text === "string" && target.text.trim() !== "")
    if (targets.length === 0) return

    if (this.logMode && options.mode === "activity") {
      const used = new Set<number>()
      for (const target of targets) {
        if (typeof target.identity === "string" && this.activityRetired.has(target.identity)) continue
        const assistantEntries = this.activityEntries.filter((entry) => entry.kind === "assistant")
        let existing: ActivityEntry | undefined
        if (target.identity !== null && target.identity !== undefined) {
          existing = assistantEntries.find((entry) => entry.identity === target.identity)
        }
        if (existing === undefined) {
          let best: { entry: ActivityEntry; score: number } | undefined
          for (const entry of assistantEntries) {
            if (used.has(0)) continue
            if (entry.identity !== undefined && target.identity !== null && target.identity !== undefined) {
              if (entry.identity !== target.identity) continue
            }
            const score = this.targetTextScore(entry.text ?? "", target.text)
            if (score > 0 && (best === undefined || score > best.score)) best = { entry, score }
          }
          existing = best?.entry
        }
        if (existing === undefined && (target.identity === null || target.identity === undefined)) {
          existing = assistantEntries[targets.indexOf(target)]
        }
        if (existing !== undefined) {
          existing.text = target.text
          if (target.identity !== null && target.identity !== undefined) {
            existing.identity = target.identity
          }
        } else {
          this.activityEntries.push({
            kind: "assistant",
            text: target.text,
            ...(target.identity === null || target.identity === undefined
              ? {}
              : { identity: target.identity }),
          })
        }
      }
      const lastEntry = [...this.activityEntries].reverse().find((entry) => entry.kind === "assistant")
      if (lastEntry !== undefined) {
        this.logLiveEntry = lastEntry
        this.logCurrentText = lastEntry.text ?? ""
        this.logIdentity = lastEntry.identity
      }
      this.logSegmentSeen = this.activityEntries.length > 0
      this.scheduleActivity()
      this.persistState()
      return
    }

    const closed = options.closed === true
    const usedTargets = new Set<number>()
    const completed = [...this.completed]
    // Match existing closed segments by identity/text, never by bare position.
    for (const segment of completed) {
      let match = -1
      if (segment.identity !== undefined && segment.identity !== null) {
        match = targets.findIndex(
          (target, index) => !usedTargets.has(index) && target.identity === segment.identity,
        )
      }
      if (match < 0) {
        let bestScore = 0
        for (let index = 0; index < targets.length; index += 1) {
          if (usedTargets.has(index)) continue
          const target = targets[index]!
          const score = this.targetTextScore(segment.deliveredText ?? "", target.text)
          if (score > bestScore) {
            bestScore = score
            match = index
          }
        }
      }
      if (match < 0) continue
      usedTargets.add(match)
      await this.updateClosedSegment(segment, targets[match]!)
    }

    // The open current segment is matched the same way.
    if (this.currentStarted) {
      const delivered = this.lastFlushBuffer ?? ""
      let match = -1
      if (this.currentIdentity !== undefined && this.currentIdentity !== null) {
        match = targets.findIndex(
          (target, index) => !usedTargets.has(index) && target.identity === this.currentIdentity,
        )
      }
      if (match < 0) {
        let bestScore = 0
        for (let index = 0; index < targets.length; index += 1) {
          if (usedTargets.has(index)) continue
          const target = targets[index]!
          const score = this.targetTextScore(delivered, target.text)
          if (score > bestScore) {
            bestScore = score
            match = index
          }
        }
      }
      if (match >= 0) {
        usedTargets.add(match)
        const target = targets[match]!
        const moreAfter = targets.some((_target, index) => index > match && !usedTargets.has(index))
        const closeNow = (closed && match === targets.length - 1) || moreAfter
        if (delivered !== target.text || closeNow) {
          await this.syncLastSegment(target, closeNow)
        } else if (target.identity !== null && target.identity !== undefined) {
          this.currentIdentity = target.identity
          this.persistState()
        }
      }
    }

    // Append transcript segments not represented by any existing segment.
    for (let index = 0; index < targets.length; index += 1) {
      if (usedTargets.has(index)) continue
      usedTargets.add(index)
      const target = targets[index]!
      const lastTarget = index === targets.length - 1
      if (this.currentStarted) {
        if (!this.segmentClosed) {
          this.segmentClosed = true
          this.completed.push(this.segmentSnapshot(true))
        } else {
          this.completed.push(this.segmentSnapshot(true))
        }
        this.currentStarted = false
      }
      this.refs = []
      this.texts = []
      this.buffer = ""
      this.segmentBase = 0
      this.deliveredLen = 0
      this.deliveredText = ""
      this.lastFlushBuffer = undefined
      this.lastFlushAt = 0
      this.lastFlushOk = true
      this.drafting = false
      this.turnOpen = true
      this.segmentClosed = false
      this.currentStarted = true
      this.currentIdentity = target.identity ?? undefined
      this.buffer = target.text
      if (lastTarget && !closed) {
        await this.flush(false)
      } else {
        await this.closeSegment(target.text)
        this.segmentClosed = true
      }
    }
    this.persistState()
  }

  private async flushAndAbort(timeoutMs = 1500): Promise<void> {
    if (this.closed) return
    const work = (async () => {
      try {
        if (this.logMode) {
          await this.flushActivity()
          await this.stripActivityButton()
        } else if (this.buffer.length > 0 && this.turnOpen) {
          await this.flush(true)
        }
      } catch {
        // Shutdown must never throw.
      }
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs))
      if (typeof timer.unref === "function") timer.unref()
    })
    await Promise.race([work, timeout])
    if (timer !== undefined) clearTimeout(timer)
    this.abort()
  }

  /** Called by the router once gap verification has finished. */
  async finishActivity(): Promise<void> {
    if (!this.pendingActivityDelete) return
    this.pendingActivityDelete = false
    await this.cleanupActivity(true)
  }

  /** Strip the activity Stop button without deleting the message. */
  private async stripActivityButton(): Promise<void> {
    if (!this.logMode) return
    for (let i = 0; i < 25 && this.activityPainting; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const ref = this.progressRef
    if (ref === undefined || !this.progressHasButton) return
    const text = this.progressShownText ?? this.activityText()
    if (text === "") return
    try {
      await this.adapter.edit(this.room, ref, text)
      this.progressHasButton = false
      this.persistState()
    } catch (err) {
      this.logWarn(`activity stop-button strip failed: ${errorText(err)}`)
    }
  }

  // -------------------------------------------------------------------------
  // Event loop
  // -------------------------------------------------------------------------

  private async run(source: AsyncIterable<EngineEvent>): Promise<void> {
    let iterator: AsyncIterator<EngineEvent>
    try {
      iterator = source[Symbol.asyncIterator]()
    } catch (err) {
      this.fail(err)
      return
    }
    this.iterator = iterator

    try {
      while (!this.closed) {
        let step: IteratorResult<EngineEvent>
        try {
          step = await iterator.next()
        } catch (err) {
          if (!this.closed) this.fail(err)
          return
        }
        if (this.closed) return
        if (step.done === true) break
        await this.handleEvent(step.value)
      }

      // Stream ended without a terminal event (e.g. the subscription closed):
      // deliver what accumulated so the user is not left with a partial reply.
      if (!this.closed) await this.finishTurn(undefined)
    } catch (err) {
      this.fail(err)
    }
  }

  private async handleEvent(event: EngineEvent): Promise<void> {
    if (event.type === "stream.reconnected") {
      // Synthetic gap marker from `engine.events()`. The stream has no replay,
      // so this turn may be missing deltas; the gateway reconciles via REST.
      // Each reconnect is its own gap and fires its own callback. Outside an
      // open turn the callback is ignored, but the log still reconciles.
      if (this.turnOpen) this.emitStreamGap()
      return
    }

    if (event.type === "unhandled") {
      // `session.inbox.delivered` arrives as a raw/unhandled frame; a user
      // message landed mid-turn, so the next log entry starts a new message.
      if (event.raw.type === "session.inbox.delivered" && this.logMode) {
        const rawData = event.raw.data as { sessionID?: unknown } | undefined
        if (rawData?.sessionID === this.sid) {
          const midTurn =
            this.openingDelivered || this.logSegmentSeen || this.activityEntries.length > 0
          this.openingDelivered = true
          await this.maybeKeepLogInBetween()
          if (this.closed) return
          if (midTurn) this.pendingOwnerReply = true
        }
      }
      return
    }
    // The always-first `server.connected` frame carries no session.
    if (event.type === "server.connected") return
    // Most events carry `data.sessionID`; `form.*` nests it inside
    // `data.form` (engine `/openapi.json`: `form.created` = `{form: Form.Info}`,
    // `form.replied`/`form.cancelled` = `{id, sessionID}`). Read both shapes so
    // form events are not dropped as foreign before their case is reached.
    const rawData = event.data as unknown as {
      sessionID?: unknown
      form?: { sessionID?: unknown }
    }
    const eventSessionID =
      typeof rawData.sessionID === "string" ? rawData.sessionID : rawData.form?.sessionID
    if (eventSessionID !== this.sid) return

    switch (event.type) {
      case "session.execution.started":
        this.startThoughtPolling()
        this.startToolPolling()
        if (this.logMode) this.startActivityPartsPolling()
        return

      case "session.tool.input.started": {
        const { id, name } = event.data
        this.toolNames.set(id, name)
        if (this.logMode) {
          const state = this.tools.get(id)
          if (state !== undefined && state.name === "tool" && typeof name === "string" && name !== "") {
            state.name = name
            this.scheduleActivity()
          }
        }
        return
      }

      case "session.tool.called":
        this.onToolCalled(event.data.id, event.data.input)
        return

      case "session.tool.success":
        this.onToolSuccess(event.data.id, event.data.content, event.data.metadata)
        return

      case "session.tool.progress":
        this.onToolProgress(event.data)
        return

      case "session.tool.failed":
        this.onToolFailed(event.data.id, event.data.error)
        return

      case "session.reasoning.started":
        // A reasoning PART started, not necessarily a stream. The engine emits
        // an empty `started` + `ended ""` pair (no deltas) for providers that
        // store reasoning without streaming it, so this frame must NOT disable
        // the transcript fallback: only actual reasoning text proves the live
        // stream exists. Treating the bare part as "live" is what made
        // `thoughts` show tools only, forever.
        if (this.logMode) {
          this.touchActivityThought(event.data.assistantMessageID, event.data.ordinal)
          this.startActivityPartsPolling()
          return
        }
        if (this.verbose === "thoughts") this.progressBlocked = false
        return

      case "session.reasoning.delta":
        if (event.data.delta === "") return
        if (this.logMode) {
          this.logLiveReasoningSeen = true
          this.appendActivityThought(event.data.assistantMessageID, event.data.ordinal, event.data.delta)
          this.stopActivityPartsPolling()
          return
        }
        this.reasoningSeen = true
        this.stopThoughtPolling()
        this.onReasoningDelta(event.data.delta)
        return

      case "session.reasoning.ended": {
        // The finished frame is only evidence of live reasoning when it carries
        // text; an empty one leaves the poll fallback in charge.
        const raw = typeof event.data.text === "string" ? event.data.text : ""
        const full = raw.trim()
        if (this.logMode) {
          if (full === "") {
            this.startActivityPartsPolling()
          } else {
            this.logLiveReasoningSeen = true
            this.setActivityThought(event.data.assistantMessageID, event.data.ordinal, raw)
            this.stopActivityPartsPolling()
          }
          return
        }
        if (full === "") return
        this.reasoningSeen = true
        this.stopThoughtPolling()
        if (this.verbose !== "thoughts") return
        // The finished part is authoritative: it fills the head of the window
        // even when early deltas were lost to a reconnect.
        if (full.length > this.thought.trim().length) {
          this.thought = full
          this.progressBlocked = false
          this.scheduleProgress()
        }
        return
      }

      case "session.text.started": {
        const identity = textIdentity(event.data.assistantMessageID, event.data.ordinal)
        if (this.logMode) {
          await this.maybeKeepLogInBetween()
          if (this.closed) return
          this.logSegmentSeen = true
          this.logSegmentClosed = false
          this.logCurrentText = ""
          this.logLiveEntry = undefined
          this.logIdentity = identity
          return
        }
        // An answer is arriving: pause progress painting; the progress
        // message itself stays in the chat.
        this.pauseProgress()
        await this.openTurn()
        this.currentIdentity = identity
        return
      }

      case "session.text.ended": {
        const identity = textIdentity(event.data.assistantMessageID, event.data.ordinal)
        if (this.logMode) {
          if (identity !== undefined) this.logIdentity = identity
          if (typeof event.data.text === "string" && event.data.text !== "") {
            this.logCurrentText = event.data.text
          }
          if (this.logLiveEntry === undefined && this.logCurrentText !== "") {
            this.logLiveEntry = {
              kind: "assistant",
              text: this.logCurrentText,
              ...(this.logIdentity === undefined ? {} : { identity: this.logIdentity }),
            }
            this.activityEntries.push(this.logLiveEntry)
          } else if (this.logLiveEntry !== undefined) {
            this.logLiveEntry.text = this.logCurrentText
            if (this.logIdentity !== undefined) this.logLiveEntry.identity = this.logIdentity
          }
          this.logSegmentSeen = true
          this.logSegmentClosed = true
          this.scheduleActivity()
          return
        }
        if (identity !== undefined) this.currentIdentity = identity
        // One assistant message finished (a tool call may follow): persist it
        // now, so an earlier step's text is never folded into a later one.
        await this.closeSegment(event.data.text)
        return
      }

      case "session.text.delta": {
        const identity = textIdentity(event.data.assistantMessageID, event.data.ordinal)
        if (this.logMode) {
          this.logSegmentSeen = true
          if (identity !== undefined) this.logIdentity = identity
          this.logCurrentText += event.data.delta
          if (this.logLiveEntry === undefined) {
            this.logLiveEntry = {
              kind: "assistant",
              text: this.logCurrentText,
              ...(this.logIdentity === undefined ? {} : { identity: this.logIdentity }),
            }
            this.activityEntries.push(this.logLiveEntry)
          } else {
            this.logLiveEntry.text = this.logCurrentText
            if (this.logIdentity !== undefined) this.logLiveEntry.identity = this.logIdentity
          }
          this.scheduleActivity()
          return
        }
        // Defensive: a gap may have eaten the started frame. Buffering beats
        // dropping text; the gateway reconciles gaps separately.
        if (!this.turnOpen) await this.openTurn()
        if (this.currentIdentity === undefined && identity !== undefined) this.currentIdentity = identity
        this.buffer += event.data.delta
        const gap = this.drafting ? Math.min(this.throttleMs, DRAFT_THROTTLE_MS) : this.throttleMs
        // The answer's first paint stays immediate: only the thoughts bubble
        // is held (see scheduleActivity / scheduleProgress).
        if (Date.now() - this.lastFlushAt >= gap) await this.flush(false)
        return
      }

      case "permission.asked":
        if (this.logMode) {
          await this.maybeKeepLogInBetween()
          if (this.closed) return
        }
        await this.permissionAsked(event.data)
        if (this.closed) return
        return

      case "form.created":
        if (this.logMode) {
          await this.maybeKeepLogInBetween()
          if (this.closed) return
        }
        this.emitFormCreated(event.data)
        return

      case "form.replied":
        this.emitFormReplied(event.data)
        return

      case "form.cancelled":
        this.emitFormCancelled(event.data)
        return

      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        await this.finishTurn(event)
        return

      case "session.compaction.started":
      case "session.compaction.ended":
      case "session.compaction.failed":
        this.logInfo(`compaction ${event.type} for ${this.sid}`)
        return

      // Everything else (text.ended, tools, status, idle, retry, inbox) has no
      // chat rendering of its own in this milestone.
      default:
        return
    }
  }

  /** Fire the gap callback; a throwing callback is logged, never fatal. */
  private emitStreamGap(): void {
    if (this.onStreamGap === undefined) return
    try {
      this.onStreamGap()
    } catch (err) {
      this.logWarn(`onStreamGap callback failed: ${errorText(err)}`)
    }
  }

  // -- form forwarding (the gateway owns the reply path) ---------------------

  private emitFormCreated(form: FormCreatedData): void {
    if (this.onFormCreated === undefined) return
    try {
      this.onFormCreated(form)
    } catch (err) {
      this.logWarn(`onFormCreated callback failed: ${errorText(err)}`)
    }
  }

  private emitFormReplied(data: FormRepliedData): void {
    if (this.onFormReplied === undefined) return
    try {
      this.onFormReplied(data)
    } catch (err) {
      this.logWarn(`onFormReplied callback failed: ${errorText(err)}`)
    }
  }

  private emitFormCancelled(data: FormCancelledData): void {
    if (this.onFormCancelled === undefined) return
    try {
      this.onFormCancelled(data)
    } catch (err) {
      this.logWarn(`onFormCancelled callback failed: ${errorText(err)}`)
    }
  }

  // -------------------------------------------------------------------------
  // Turn lifecycle
  // -------------------------------------------------------------------------

  // -- one rolling activity message (verbose "thoughts") --------------------

  private activityLine(entry: ActivityEntry): string {
    if (entry.kind === "tool") return this.activityToolLine(entry.id ?? "")
    const raw = (entry.text ?? "").trim()
    if (raw === "") return ""
    if (entry.kind === "thought") return `💭 ${thoughtWindow(raw)}`
    const flat = raw
    return flat.length > 500 ? `${flat.slice(0, 499)}…` : flat
  }

  /** One short code line per call, so tools stand out from thoughts. */
  private activityToolLine(id: string): string {
    const state = this.tools.get(id)
    if (state === undefined) return ""
    const icon = state.status === "running" ? "⏳" : state.status === "failed" ? "✗" : "✓"
    const name = clipToolName(state.name, TOOL_NAME_CHARS)
    const ranFor = Math.floor((Date.now() - state.startedAt) / RUNNING_STEP_MS) * RUNNING_STEP_MS
    const running = `running${ranFor > 0 ? ` ${formatDuration(ranFor)}` : ""}`
    const duration =
      state.status === "running" || state.durationMs === undefined
        ? state.status === "running" ? running : ""
        : formatDuration(state.durationMs)
    const suffix = `${state.status === "failed" ? " failed" : ""}${duration === "" ? "" : ` · ${duration}`}`
    // Shell setup says nothing about what the command does.
    const gist = state.gist.replace(/^(?:(?:cd|export|set)\s[^;&|]*(?:&&|;)\s*)+(?=\S)/, "")
    const room = Math.max(12, ACTIVITY_TOOL_CHARS - icon.length - name.length - suffix.length - 4)
    const shown = gist === "" ? "" : ` · ${gist.length > room ? `${gist.slice(0, room - 1)}…` : gist}`
    return `${icon} ${name}${shown}${suffix}`.replace(/[`\n]/g, "'")
  }

  /** Keep a long call's running time moving. */
  private startRunningTimer(): void {
    if (this.runningTimer !== undefined) return
    const timer = setInterval(() => {
      if ([...this.tools.values()].some((tool) => tool.status === "running")) this.scheduleActivity()
    }, RUNNING_STEP_MS)
    timer.unref?.()
    this.runningTimer = timer
  }

  /**
   * The user's message was picked up: drop the progress above it and show the
   * next steps in a new message below.
   */
  private restartActivity(): void {
    if (!this.logMode || this.closed) return
    for (const entry of this.activityEntries) {
      const id = entry.kind === "tool" ? entry.id : entry.kind === "thought" ? entry.key : entry.identity
      if (id !== undefined) this.activityRetired.add(id)
    }
    this.activityEntries = []
    this.logLiveEntry = undefined
    this.activityEpoch += 1
    if (this.activityTimer !== undefined) {
      clearTimeout(this.activityTimer)
      this.activityTimer = undefined
    }
    const ref = this.progressRef
    this.progressRef = undefined
    this.progressShownText = undefined
    this.progressHasButton = false
    this.activityFirstAt = 0
    this.persistState()
    if (ref !== undefined) void this.dropActivity(ref)
  }

  private async dropActivity(ref: MsgRef): Promise<void> {
    try {
      await this.adapter.remove(this.room, ref)
    } catch (err) {
      this.logWarn(`activity delete failed: ${errorText(err)}`)
      await this.adapter.edit(this.room, ref, "✓", {}).catch(() => {})
    }
  }

  private activityText(): string {
    const max = 2500
    const preamble = this.activityPreamble ?? this.initialStatePreamble
    const reserve = preamble === undefined ? 0 : preamble.length + 1
    const lines: Array<{ line: string; index: number }> = []
    const isTool = (index: number): boolean => this.activityEntries[index]?.kind === "tool"
    // Every tool line is charged for its own fence, so grouping always fits.
    const costOf = (entry: { line: string; index: number }): number =>
      entry.line.length + 1 + (isTool(entry.index) ? 8 : 0)
    let used = 0
    let dropped = 0
    for (let index = this.activityEntries.length - 1; index >= 0; index -= 1) {
      const line = this.activityLine(this.activityEntries[index]!)
      if (line === "") continue
      const need = costOf({ line, index })
      if (lines.length > 0 && used + need + reserve > max) {
        dropped = index + 1
        break
      }
      lines.unshift({ line, index })
      used += need
    }
    if (lines.length === 0 && this.activityEntries.length > 0) {
      const last = this.activityEntries[this.activityEntries.length - 1]!
      const line = this.activityLine(last)
      if (line !== "") {
        const room = Math.max(32, max - reserve - 32)
        lines.push({ line: line.length > room ? `${line.slice(0, room - 1)}…` : line, index: this.activityEntries.length - 1 })
        used = costOf(lines[0]!)
      }
    }
    for (;;) {
      const header = dropped > 0 ? `… ${dropped} earlier steps` : ""
      const total = reserve + (header === "" ? 0 : header.length + 1) + used
      if (total <= max || lines.length <= 1) break
      const removed = lines.shift()!
      used -= costOf(removed)
      dropped = removed.index
    }
    if (lines.length > 1) {
      // Recompute the first dropped index exactly (empty entries do not count).
      dropped = lines[0]!.index
    }
    const header = dropped > 0 ? `… ${dropped} earlier steps` : ""
    const parts: string[] = []
    if (preamble !== undefined && preamble !== "") parts.push(preamble)
    if (header !== "") parts.push(header)
    // Calls in a row share one code block.
    lines.forEach((entry, at) => {
      const tool = isTool(entry.index)
      if (tool && !(at > 0 && isTool(lines[at - 1]!.index))) parts.push("```")
      parts.push(entry.line)
      if (tool && !(at < lines.length - 1 && isTool(lines[at + 1]!.index))) parts.push("```")
    })
    const text = parts.join("\n")
    if (text.length <= max) return text
    return `${text.slice(0, max - 1)}…`
  }

  private scheduleActivity(): void {
    if (!this.logMode || this.closed || this.activityTimer !== undefined) return
    if (this.progressRef === undefined) {
      if (this.activityPainting) return
      // Hold the bubble's first frame so it opens with a readable line instead
      // of the first token of the thought; reasoning accumulates meanwhile.
      if (this.activityFirstAt === 0) this.activityFirstAt = Date.now()
      const wait = this.firstPaintMs - (Date.now() - this.activityFirstAt)
      if (wait > 0) {
        const hold = setTimeout(() => {
          this.activityTimer = undefined
          void this.flushActivity()
        }, wait)
        if (typeof hold.unref === "function") hold.unref()
        this.activityTimer = hold
        return
      }
      void this.flushActivity()
      return
    }
    const timer = setTimeout(() => {
      this.activityTimer = undefined
      void this.flushActivity()
    }, PROGRESS_THROTTLE_MS)
    if (typeof timer.unref === "function") timer.unref()
    this.activityTimer = timer
  }

  private async flushActivity(): Promise<void> {
    if (!this.logMode || this.closed || this.activityHeld) return
    const text = this.activityText()
    if (text === "") return
    const withStop = this.stopButtonEnabled()
    const epoch = this.activityEpoch
    try {
      if (this.progressRef === undefined) {
        if (this.activityPainting) return
        this.activityPainting = true
        try {
          const out: OutMessage =
            withStop
              ? { text, buttonRows: this.stopButtonRows(), silent: true }
              : { text, silent: true }
          const ref = await this.deliver(out)
          if (epoch !== this.activityEpoch) {
            if (ref !== undefined) void this.dropActivity(ref)
          } else if (ref !== undefined) {
            this.progressRef = ref
            this.progressShownText = text
            this.progressHasButton = withStop
            this.activityFirstAt = 0
            this.persistState()
            if (
              this.activityText() !== text ||
              this.stopButtonEnabled() !== withStop
            ) {
              this.scheduleActivity()
            }
          }
        } finally {
          this.activityPainting = false
        }
        if (epoch !== this.activityEpoch) this.scheduleActivity()
        return
      }
      if (this.progressShownText === text && this.progressHasButton === withStop) return
      if (withStop) {
        await this.adapter.edit(this.room, this.progressRef, text, {
          buttonRows: this.stopButtonRows(),
        })
      } else {
        await this.adapter.edit(this.room, this.progressRef, text)
      }
      if (epoch !== this.activityEpoch) return
      this.progressShownText = text
      this.progressHasButton = withStop
      this.persistState()
      if (
        this.activityText() !== text ||
        this.stopButtonEnabled() !== withStop
      ) {
        this.scheduleActivity()
      }
    } catch (err) {
      this.logWarn(`activity update failed: ${errorText(err)}`)
    }
  }

  private addActivityTool(id: string): void {
    if (!this.logMode || this.activityRetired.has(id)) return
    if (!this.activityEntries.some((entry) => entry.kind === "tool" && entry.id === id)) {
      this.activityEntries.push({ kind: "tool", id })
    }
  }

  private touchActivityThought(messageID: string, ordinal: number): void {
    const key = reasoningKey(messageID, ordinal)
    if (!this.activityThoughts.has(key)) {
      this.activityThoughts.set(key, { messageID, ordinal, text: "", stored: false })
      this.activityEntries.push({ kind: "thought", key, text: "" })
    }
  }

  private appendActivityThought(messageID: string, ordinal: number, delta: string): void {
    const key = reasoningKey(messageID, ordinal)
    let record = this.activityThoughts.get(key)
    if (record === undefined) {
      this.touchActivityThought(messageID, ordinal)
      record = this.activityThoughts.get(key)!
    }
    record.text += delta
    if (record.text.length > 8_000) record.text = record.text.slice(0, 8_000)
    for (const entry of this.activityEntries) {
      if (entry.kind === "thought" && entry.key === key) entry.text = record.text
    }
    this.scheduleActivity()
  }

  private setActivityThought(messageID: string, ordinal: number, text: string): void {
    this.touchActivityThought(messageID, ordinal)
    const key = reasoningKey(messageID, ordinal)
    const record = this.activityThoughts.get(key)!
    record.text = text
    for (const entry of this.activityEntries) {
      if (entry.kind === "thought" && entry.key === key) entry.text = text
    }
    this.scheduleActivity()
  }

  private startActivityPartsPolling(): void {
    if (!this.logMode || this.reasoningParts === undefined || this.closed) return
    if (this.activityPartsTimer !== undefined) return
    const timer = setInterval(() => {
      void this.refreshActivityParts()
    }, 1800)
    if (typeof timer.unref === "function") timer.unref()
    this.activityPartsTimer = timer
  }

  private stopActivityPartsPolling(): void {
    clearInterval(this.runningTimer)
    this.runningTimer = undefined
    if (this.activityPartsTimer === undefined) return
    clearInterval(this.activityPartsTimer)
    this.activityPartsTimer = undefined
  }

  private async refreshActivityParts(): Promise<void> {
    if (!this.logMode || this.reasoningParts === undefined || this.closed) return
    if (this.activityPartsInFlight !== undefined) return
    const task = (async () => {
      try {
        const parts = await this.reasoningParts!()
        for (const part of Array.isArray(parts) ? parts : []) {
          part.texts.forEach((text, ordinal) => {
            if (typeof text !== "string" || text.trim() === "") return
            const key = reasoningKey(part.messageID, ordinal)
            if (this.logLiveReasoningSeen && this.activityThoughts.get(key)?.text !== "") return
            this.setActivityThought(part.messageID, ordinal, text)
          })
        }
      } catch {
        // Stored reasoning is cosmetic.
      }
    })()
    this.activityPartsInFlight = task
    try {
      await task
    } finally {
      if (this.activityPartsInFlight === task) this.activityPartsInFlight = undefined
    }
  }

  private async keepLogTextMessage(text: string, silent: boolean): Promise<void> {
    const chunks = splitForCaps(text, this.caps.maxLen)
    for (const chunk of chunks) {
      if (chunk.length === 0) continue
      const out: OutMessage = silent ? { text: chunk, silent: true } : { text: chunk }
      await this.deliver(out)
    }
  }

  private async maybeKeepLogInBetween(): Promise<void> {
    if (!this.logMode) return
    const text = this.logCurrentText
    const afterOwner = this.pendingOwnerReply
    this.logCurrentText = ""
    this.logLiveEntry = undefined
    this.logSegmentClosed = false
    if (text.trim() === "") return
    if (afterOwner) this.pendingOwnerReply = false
    const long = text.length > 500
    if (afterOwner) {
      // The reply sits under the user's message; progress continues below it.
      this.restartActivity()
      this.activityHeld = true
      try {
        await this.keepLogTextMessage(text, false)
      } finally {
        this.activityHeld = false
        if (this.activityEntries.length > 0) this.scheduleActivity()
      }
    } else if (long) {
      await this.keepLogTextMessage(text, true)
    }
  }

  private async cleanupActivity(finalDelivered: boolean): Promise<void> {
    if (!this.logMode) return
    if (this.activityTimer !== undefined) {
      clearTimeout(this.activityTimer)
      this.activityTimer = undefined
    }
    this.stopActivityPartsPolling()
    if (finalDelivered) {
      // A progress message still being sent removes itself when it arrives.
      this.activityEpoch += 1
    } else {
      for (let i = 0; i < 25 && this.activityPainting; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    const ref = this.progressRef
    if (ref === undefined) {
      this.activityEntries = []
      this.progressShownText = undefined
      this.progressHasButton = false
      return
    }
    if (finalDelivered) {
      let removed = false
      try {
        await this.adapter.remove(this.room, ref)
        removed = true
      } catch (err) {
        this.logWarn(`activity delete failed: ${errorText(err)}`)
      }
      if (!removed) {
        try {
          await this.adapter.edit(this.room, ref, "✓", {})
          this.progressShownText = "✓"
          this.progressHasButton = false
        } catch (err) {
          this.logWarn(`activity shrink failed: ${errorText(err)}`)
        }
      }
      this.progressRef = undefined
      this.progressShownText = undefined
      this.progressHasButton = false
      this.activityEntries = []
      this.logLiveEntry = undefined
      this.persistState()
      return
    }
    const text = this.activityText()
    if (text !== "" && (this.progressShownText !== text || this.progressHasButton)) {
      try {
        await this.adapter.edit(this.room, ref, text)
        this.progressShownText = text
        this.progressHasButton = false
        this.persistState()
      } catch (err) {
        this.logWarn(`activity stop-button strip failed: ${errorText(err)}`)
      }
    }
  }

  // -- verbose progress -----------------------------------------------------

  private progressEnabled(): boolean {
    return this.verbose !== "off"
  }

  private onToolCalled(id: string, input: Record<string, unknown> | undefined): void {
    if (!this.progressEnabled()) return
    if (this.logMode) void this.maybeKeepLogInBetween()
    // A new work phase re-enables progress painting on the same message.
    this.progressBlocked = false
    this.startThoughtPolling()
    this.startToolPolling()
    if (this.logMode) this.startActivityPartsPolling()
    const name = this.toolNames.get(id) ?? "tool"
    const gist = summarizeToolInput(input)
    const existing = this.tools.get(id)
    if (this.logMode && existing !== undefined && existing.status !== "running") {
      // Late/duplicate called frame for an already finished call: fill gaps,
      // never reset it to running.
      if (existing.gist === "" && gist !== "") existing.gist = gist
      if ((existing.name === "tool" || existing.name === "") && name !== "tool" && name !== "") {
        existing.name = name
      }
      this.addActivityTool(id)
      this.scheduleActivity()
      return
    }
    if (existing === undefined) {
      this.tools.set(id, {
        name,
        gist,
        startedAt: Date.now(),
        status: "running",
      })
      this.progressOrder.push(id)
    } else {
      existing.name = name
      existing.gist = gist
      existing.status = "running"
      existing.startedAt = Date.now()
    }
    if (this.logMode) {
      this.startRunningTimer()
      this.addActivityTool(id)
      this.scheduleActivity()
      this.persistState()
      return
    }
    if (this.progressOrder.length > PROGRESS_MAX_LINES) {
      this.progressOrder = this.progressOrder.slice(-PROGRESS_MAX_LINES)
    }
    this.scheduleProgress()
  }

  private onToolSuccess(
    id: string,
    content: ToolContent[] | undefined,
    metadata: Record<string, unknown> | undefined,
  ): void {
    if (!this.progressEnabled()) return
    const state = this.toolState(id)
    state.status = "done"
    state.durationMs = Math.max(0, Date.now() - state.startedAt)
    state.tail = summarizeToolOutput(toolOutputText(content, metadata))
    if (this.logMode) {
      this.scheduleActivity()
      this.persistState()
    } else this.paintToolUpdate()
  }

  private onToolFailed(id: string, error: StructuredError | undefined): void {
    if (!this.progressEnabled()) return
    const state = this.toolState(id)
    state.status = "failed"
    state.durationMs = Math.max(0, Date.now() - state.startedAt)
    state.tail = summarizeToolOutput(
      error === undefined ? "failed" : `${error.type}: ${error.message}`,
    )
    if (this.logMode) {
      this.scheduleActivity()
      this.persistState()
    } else this.paintToolUpdate()
  }

  private onToolProgress(data: ToolProgressData): void {
    if (!this.progressEnabled()) return
    if (typeof data.id !== "string" || data.id === "") return
    // Real engine shape (`/openapi.json`): {sessionID, assistantMessageID, id,
    // metadata}. Status/output are NOT at the root, so read metadata
    // defensively — a missing or unexpected field must never throw.
    const meta =
      typeof data.metadata === "object" && data.metadata !== null
        ? (data.metadata as Record<string, unknown>)
        : {}
    const state = this.toolState(data.id)
    if (typeof meta.name === "string" && meta.name !== "") state.name = meta.name
    const status = meta.status
    if (status === "done" || status === "failed") {
      state.status = status
      state.durationMs = Math.max(0, Date.now() - state.startedAt)
    }
    const tailText =
      typeof meta.output === "string"
        ? meta.output
        : typeof meta.message === "string"
          ? meta.message
          : undefined
    const tail = summarizeToolOutput(tailText)
    if (tail !== "") state.tail = tail
    if (this.logMode) {
      this.scheduleActivity()
      this.persistState()
    } else this.paintToolUpdate()
  }

  /** The state for `id`, created on demand for an out-of-order event. */
  private toolState(id: string): ToolState {
    let state = this.tools.get(id)
    if (state === undefined) {
      state = {
        name: this.toolNames.get(id) ?? "tool",
        gist: "",
        startedAt: Date.now(),
        status: "running",
      }
      this.tools.set(id, state)
      this.progressOrder.push(id)
      if (this.logMode) this.addActivityTool(id)
      if (this.progressOrder.length > PROGRESS_MAX_LINES) {
        this.progressOrder = this.progressOrder.slice(-PROGRESS_MAX_LINES)
      }
    }
    return state
  }

  /**
   * The head of a verbose line. Only the chronological log clips the tool name
   * to 40 units (surrogate-safe); every other path keeps the full name.
   */
  private toolHead(id: string): string | undefined {
    const state = this.tools.get(id)
    if (state === undefined) return undefined
    const name = this.logMode ? clipToolName(state.name, TOOL_NAME_CHARS) : state.name
    return state.gist === "" ? name : `${name} · ${state.gist}`
  }

  /** One verbose line: running ⚙︎, done ✓, failed ✗; duration + redacted tail. */
  private toolLine(id: string): string {
    const state = this.tools.get(id)
    const head = this.toolHead(id)
    if (state === undefined || head === undefined) return ""
    if (state.status === "running") return `⚙︎ ${head}`
    const rawDuration = state.durationMs === undefined ? "" : formatDuration(state.durationMs)
    const shownDuration =
      rawDuration.length > TOOL_DURATION_MAX_CHARS
        ? rawDuration.slice(0, TOOL_DURATION_MAX_CHARS)
        : rawDuration
    const duration = shownDuration === "" ? "" : ` · ${shownDuration}`
    const tail = state.tail === undefined || state.tail === "" ? "" : ` · ${state.tail}`
    if (state.status === "failed") return `✗ ${head} failed${duration}${tail}`
    return `✓ ${head}${duration}${tail}`
  }

  /**
   * Transcript fallback for a call whose success/failure frame was lost: the
   * engine's tool part carries `state.metadata.output`. Only running calls are
   * polled, only in verbose mode, and one read per call per interval.
   */
  private startToolPolling(): void {
    if (!this.progressEnabled() || this.toolTail === undefined) return
    if (this.toolTimer !== undefined || this.closed) return
    const timer = setInterval(() => {
      void this.refreshToolStates()
    }, TOOL_POLL_MS)
    if (typeof timer.unref === "function") timer.unref()
    this.toolTimer = timer
  }

  private stopToolPolling(): void {
    if (this.toolTimer === undefined) return
    clearInterval(this.toolTimer)
    this.toolTimer = undefined
  }

  private async refreshToolStates(): Promise<void> {
    if (this.toolTail === undefined || this.closed) return
    const running = [...this.tools.entries()].filter(
      ([, state]) => state.status === "running",
    )
    if (running.length === 0) {
      this.stopToolPolling()
      return
    }
    for (const [id, state] of running) {
      if (Date.now() - state.startedAt < TOOL_POLL_AFTER_MS) continue
      if (Date.now() - (this.toolFetchedAt.get(id) ?? 0) < TOOL_POLL_AFTER_MS) continue
      this.toolFetchedAt.set(id, Date.now())
      try {
        const result = await this.toolTail(id)
        if (result === null || result === undefined) continue
        let changed = false
        if (result.status === "done" || result.status === "failed") {
          state.status = result.status
          state.durationMs = Math.max(0, Date.now() - state.startedAt)
          changed = true
        }
        const tail = summarizeToolOutput(result.output)
        if (tail !== "" && tail !== state.tail) {
          state.tail = tail
          changed = true
        }
        if (changed) {
          if (this.logMode) {
            this.scheduleActivity()
            this.persistState()
          } else this.paintToolUpdate()
        }
      } catch {
        // Cosmetic: the event path remains authoritative.
      }
    }
  }

  private onReasoningDelta(delta: string): void {
    if (this.verbose !== "thoughts" || delta === "") return
    // A new work phase: reasoning continues on the progress message.
    this.progressBlocked = false
    this.thought += delta
    if (this.thought.length > THOUGHT_WINDOW_CHARS * 2) {
      this.thought = this.thought.slice(-(THOUGHT_WINDOW_CHARS * 2))
    }
    this.scheduleProgress()
  }

  private progressText(): string {
    // Tool calls live in **one fenced block** (Telegram renders it as a single
    // `<pre>` box), one call per line, untrimmed. Reasoning follows below the
    // block, where it grows downwards without pushing the calls around.
    const parts: string[] = []
    const lines = this.progressOrder.map((id) => this.toolLine(id)).filter((line) => line !== "")
    if (lines.length > 0) {
      parts.push(["```", ...lines, "```"].join("\n"))
    }
    if (this.thought !== "") {
      parts.push(`💭 ${thoughtWindow(this.thought)}`)
    }
    return parts.join("\n")
  }

  /**
   * Fallback only: the engine streams `session.reasoning.*`, so this timer
   * stops the moment a real reasoning event arrives. It exists for a provider
   * that stores reasoning without streaming it.
   */
  private startThoughtPolling(): void {
    if (this.logMode) return
    if (this.verbose !== "thoughts" || this.reasoningTail === undefined) return
    if (this.reasoningSeen) return
    if (this.thoughtTimer !== undefined || this.closed) return
    // Deliberately no immediate read: reasoning usually starts within a
    // second and cancels this timer, so the fallback costs nothing when the
    // engine streams.
    const timer = setInterval(() => {
      void this.refreshThought()
    }, 1800)
    if (typeof timer.unref === "function") timer.unref()
    this.thoughtTimer = timer
  }

  private stopThoughtPolling(): void {
    if (this.thoughtTimer === undefined) return
    clearInterval(this.thoughtTimer)
    this.thoughtTimer = undefined
  }

  private async refreshThought(): Promise<void> {
    if (this.logMode) return
    if (this.reasoningTail === undefined || this.progressBlocked || this.closed) return
    if (this.reasoningSeen) return
    // One read per interval at most, even if a tool event also asks.
    if (Date.now() - this.thoughtFetchedAt < 1500) return
    this.thoughtFetchedAt = Date.now()
    try {
      const text = await this.reasoningTail()
      if (typeof text !== "string" || text.trim() === "") return
      const shown = thoughtWindow(text)
      if (shown === this.lastThought) return
      this.lastThought = shown
      this.thought = text
      this.progressBlocked = false
      // The fallback only produces a value every 1.8 s: paint it now instead
      // of stacking another throttle interval on top.
      await this.flushProgress()
    } catch {
      // Reasoning display is cosmetic.
    }
  }

  /**
   * One pending flush at a time; edits are throttled, not queued. The FIRST
   * frame of a work phase paints immediately: a warm turn can finish a tool
   * phase inside one throttle window, and that frame would otherwise never be
   * seen. The throttle only limits EDITS from then on.
   */
  private scheduleProgress(): void {
    if (this.logMode) return
    if (this.closed || this.progressBlocked) return
    if (this.progressRef === undefined) {
      if (this.progressPainting) return
      // Hold the bubble's first frame so it opens with a readable line
      // instead of the first token of the thought.
      if (this.progressFirstAt === 0) this.progressFirstAt = Date.now()
      const wait = this.firstPaintMs - (Date.now() - this.progressFirstAt)
      if (wait > 0) {
        const hold = setTimeout(() => {
          this.progressTimer = undefined
          void this.flushProgress()
        }, wait)
        if (typeof hold.unref === "function") hold.unref()
        this.progressTimer = hold
        return
      }
      void this.flushProgress()
      return
    }
    if (this.progressTimer !== undefined) return
    const timer = setTimeout(() => {
      this.progressTimer = undefined
      void this.flushProgress()
    }, PROGRESS_THROTTLE_MS)
    if (typeof timer.unref === "function") timer.unref()
    this.progressTimer = timer
  }

  /**
   * A call's terminal state (done/failed, tail) is worth showing immediately:
   * it is the last line of that call's story while the turn is still working.
   * The first frame is still immediate; edits after it stay capped by the
   * queue/adapter.
   */
  private paintToolUpdate(): void {
    if (this.logMode) return
    if (this.closed || this.progressBlocked) return
    if (this.progressRef === undefined) {
      this.scheduleProgress()
      return
    }
    void this.flushProgress()
  }

  private stopButtonEnabled(): boolean {
    return this.caps.keyboards === true && typeof this.stopValue === "string" && this.stopValue !== ""
  }

  private stopButtonRows(): OutButton[][] {
    return [[{ label: "⏹ Stop", value: this.stopValue ?? "" }]]
  }

  private flushProgress(): Promise<void> {
    const run = this.doFlushProgress().catch(() => {})
    this.progressFlushes.add(run)
    void run.then(() => {
      this.progressFlushes.delete(run)
    })
    return run
  }

  private async doFlushProgress(): Promise<void> {
    if (this.logMode) return
    if (this.closed || this.progressBlocked) return
    const text = this.progressText()
    if (text === "" || text.length > 3500) return
    const withStop = this.stopButtonEnabled()
    try {
      if (this.progressRef === undefined) {
        if (this.progressPainting) return
        this.progressPainting = true
        const send = (async () => {
          let ref: MsgRef | undefined
          try {
            ref =
              withStop
                ? await this.deliver({ text, buttonRows: this.stopButtonRows() })
                : await this.deliver({ text })
          } finally {
            this.progressPainting = false
          }
          // Keep the message even if an answer started mid-paint: shown content
          // is never deleted.
          if (ref !== undefined) {
            this.progressRef = ref
            this.progressShownText = text
            this.progressHasButton = withStop
            this.progressFirstAt = 0
            this.persistState()
          }
        })()
        await send
      } else {
        if (withStop) {
          await this.adapter.edit(this.room, this.progressRef, text, {
            buttonRows: this.stopButtonRows(),
          })
        } else {
          await this.adapter.edit(this.room, this.progressRef, text)
        }
        this.progressShownText = text
        this.progressHasButton = withStop
        this.persistState()
      }
    } catch {
      // Progress is cosmetic: never let it fail a turn.
    }
  }

  /**
   * Remove the Stop button from the single progress message when the turn is
   * over. Waits for an in-flight first send, re-sends the last shown text with
   * no keyboard, and never fails the turn.
   */
  private async stripProgressButton(): Promise<void> {
    if (!this.stopButtonEnabled()) return
    const task = (async () => {
      // A slow first send must land before its button can be stripped.
      for (let i = 0; i < 20; i += 1) {
        const pending = [...this.progressFlushes]
        if (pending.length === 0) break
        await Promise.allSettled(pending)
      }
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const ref = this.progressRef
        if (ref === undefined || !this.progressHasButton) return
        const text = this.progressShownText ?? ""
        if (text === "") return
        try {
          await this.adapter.edit(this.room, ref, text)
          // Only clear our state after the platform accepted the strip.
          this.progressHasButton = false
          this.persistState()
          return
        } catch (err) {
          this.logWarn(
            `progress Stop-button strip failed (attempt ${attempt}/2): ${errorText(err)}`,
          )
        }
      }
    })().catch((err: unknown) => {
      this.logWarn(`progress Stop-button strip failed: ${errorText(err)}`)
    })
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => resolve(), 5000)
      if (typeof timer.unref === "function") timer.unref()
    })
    await Promise.race([task, timeout])
    if (timer !== undefined) clearTimeout(timer)
  }

  /**
   * Pause progress painting while an answer streams (and at turn end). The
   * progress message itself is never deleted: nothing shown is lost.
   */
  private pauseProgress(): void {
    if (this.logMode) return
    this.progressBlocked = true
    this.stopThoughtPolling()
    this.stopToolPolling()
    if (this.progressTimer !== undefined) {
      clearTimeout(this.progressTimer)
      this.progressTimer = undefined
    }
  }

  private async openTurn(): Promise<void> {
    if (this.turnOpen && !this.segmentClosed) {
      // A duplicate `started` for the segment already open: never reset, or
      // text that already streamed would be dropped.
      return
    }
    // One message per assistant step: every `text.started` opens a fresh
    // segment, persisted as its own message (the pre-minimization packaging
    // the owner asked to restore). No step is folded into another.
    if (this.currentStarted) {
      this.completed.push(this.segmentSnapshot(true))
    } else if (this.completed.length === 0 && this.lastFlushBuffer !== undefined && this.buffer !== "") {
      this.completed.push(this.segmentSnapshot(true))
    }
    this.buffer = ""
    this.segmentBase = 0
    this.refs = []
    this.texts = []
    this.deliveredLen = 0
    this.lastFlushBuffer = undefined
    // 0 makes the first delta eligible to flush straight away; the delta
    // handler holds that first paint by FIRST_PAINT_HOLD_MS so the preview
    // opens with something to read. Subsequent flushes obey the throttle.
    this.lastFlushAt = 0
    this.turnOpen = true
    this.segmentClosed = false
    this.currentStarted = true
    this.currentIdentity = undefined
    this.reasoningSeen = false
    this.drafting = this.caps.draft === true && typeof this.adapter.draft === "function"
    this.draftId = 1 + (Math.floor(Math.random() * 2_000_000_000) % 2_000_000_000)

    if (!this.caps.typing || this.typingOn || !this.typingEnabled) return
    const typing = this.adapter.typing
    if (typing === undefined) return
    try {
      await typing.call(this.adapter, this.room, true)
      if (this.closed) {
        // Aborted while typing(on) was in flight: turn it back off ourselves.
        try {
          await typing.call(this.adapter, this.room, false)
        } catch {
          // Typing is cosmetic.
        }
        return
      }
      this.typingOn = true
    } catch (err) {
      this.logWarn(`typing(on) failed: ${errorText(err)}`)
    }
  }

  private async finishLogTurn(terminal: TerminalEvent | undefined): Promise<void> {
    if (this.closed) return
    if (this.activityTimer !== undefined) {
      clearTimeout(this.activityTimer)
      this.activityTimer = undefined
    }
    this.stopActivityPartsPolling()
    this.stopThoughtPolling()
    this.stopToolPolling()
    await this.flushActivity()
    const succeeded = terminal === undefined || terminal.type === "session.execution.succeeded"
    const suppressed = succeeded && this.suppressFinalAnswer?.() === true
    const finalText = this.logCurrentText
    let delivered = false
    if (suppressed) {
      delivered = true
    } else if (succeeded && finalText.trim() !== "") {
      // The last assistant text is the turn's one notifying answer message.
      this.completed = []
      this.refs = []
      this.texts = []
      this.buffer = finalText
      this.segmentBase = 0
      this.deliveredLen = 0
      this.deliveredText = ""
      this.lastFlushBuffer = undefined
      this.lastFlushAt = 0
      this.lastFlushOk = true
      this.drafting = false
      this.turnOpen = true
      this.currentStarted = true
      this.segmentClosed = false
      this.logCurrentText = ""
      this.logLiveEntry = undefined
      this.logSegmentClosed = false
      this.currentIdentity = this.logIdentity
      await this.flush(true)
      delivered =
        this.lastFlushOk && (this.lastFlushBuffer === finalText || this.deliveredText === finalText)
      this.segmentClosed = true
      this.persistState()
    } else if (
      succeeded &&
      finalText.trim() === "" &&
      this.deliveredText.trim() !== "" &&
      this.lastFlushOk
    ) {
      delivered = true
    } else if (terminal?.type === "session.execution.failed") {
      await this.sendPlain(`⚠ turn failed: ${summarizeExecutionError(terminal.data.error)}`)
    }
    if (suppressed) {
      // The answer already arrived through channel_send: keep the activity,
      // stripped of its Stop button, instead of deleting it.
      await this.cleanupActivity(false)
    } else if (delivered && this.deferActivityCleanup) {
      await this.cleanupActivity(false)
      this.pendingActivityDelete = true
    } else {
      await this.cleanupActivity(delivered)
    }
    await this.typingOff()
    if (this.closed) return
    this.turnOpen = false
    this.closed = true
    this.settle()
    this.closeSource()
    this.logInfo(
      `turn finished for ${this.sid}${terminal === undefined ? " (stream ended)" : ""}`,
    )
  }

  private async finishTurn(terminal: TerminalEvent | undefined): Promise<void> {
    if (this.closed) return
    if (this.logMode) {
      await this.finishLogTurn(terminal)
      return
    }
    this.pauseProgress()
    await this.stripProgressButton()
    if (this.closed) return

    if (
      terminal !== undefined &&
      terminal.type === "session.execution.failed" &&
      this.buffer.length === 0
    ) {
      // Nothing was ever delivered, so a silent failure would look like a hang.
      await this.sendPlain(`⚠ turn failed: ${summarizeExecutionError(terminal.data.error)}`)
      if (this.closed) return
    } else if (this.buffer.length > 0 && !this.segmentClosed) {
      // `text.ended` already persisted the segment; anything still open here
      // (a stream that ended without its ended frame) is flushed now.
      await this.flush(true)
      if (this.closed) return
    }

    // Last resort: if the platform refused every push, the answer still has to
    // land somewhere. A final edit that ultimately failed is observable (the
    // adapter rejects), so re-send the current segment as a new message; no
    // answer bytes are silently lost. One plain attempt, then the turn settles.
    if (!this.lastFlushOk && this.buffer.length > this.segmentBase) {
      this.logWarn("final flush could not deliver; re-sending the segment as plain text")
      await this.sendPlain(this.buffer.slice(this.segmentBase))
      if (this.closed) return
    } else if (this.lastFlushOk && this.deliveredText === "" && this.buffer.length > 0) {
      this.logWarn("no push succeeded during the turn; sending the answer once more as plain text")
      await this.sendPlain(this.buffer)
      if (this.closed) return
    }

    this.stopThoughtPolling()
    this.stopToolPolling()
    await this.typingOff()
    if (this.closed) return
    this.turnOpen = false
    this.closed = true
    this.settle()
    this.closeSource()
    this.logInfo(`turn finished for ${this.sid}${terminal === undefined ? " (stream ended)" : ""}`)
  }

  // -------------------------------------------------------------------------
  // Flushing
  // -------------------------------------------------------------------------

  /**
   * One assistant message is complete. Its text is persisted immediately:
   * a tool call may follow, and the next step must not be folded into it.
   * The finished frame carries the whole text, so it also repairs a gap.
   */
  private async closeSegment(fullText: string | undefined): Promise<void> {
    if (!this.turnOpen) return
    if (typeof fullText === "string" && fullText !== this.buffer) {
      // The finished frame carries the authoritative full text: replace a
      // duplicated or gapped buffer rather than trusting the deltas.
      this.buffer = fullText
    }
    if (this.buffer.length > 0) await this.flush(true)
    this.segmentClosed = true
    this.persistState()
  }

  private async flush(final: boolean): Promise<void> {
    if (this.closed) return

    const text = this.buffer
    if (text.length === 0) {
      this.lastFlushBuffer = ""
      this.lastFlushAt = Date.now()
      this.lastFlushOk = true
      return
    }
    if (text === this.lastFlushBuffer && !(final && this.drafting)) {
      // Nothing new since the last push; a final call costs no adapter traffic
      // and would only edit messages to identical text. Drafts are the
      // exception: the preview is ephemeral, so the end of the segment must
      // always persist a real message.
      this.lastFlushAt = Date.now()
      this.lastFlushOk = true
      return
    }

    let ok: boolean
    if (this.drafting && !final) {
      ok = await this.flushDraft(text)
    } else if (this.caps.edit) {
      ok = await this.flushEditable(text)
    } else {
      ok = await this.flushAppend(text)
    }
    this.lastFlushOk = ok
    if (!ok) return

    this.lastFlushBuffer = text
    // `text()` is the newest assistant segment's delivered text (what the gap
    // verifier compares against the transcript).
    if (text.length > this.segmentBase) this.deliveredText = text.slice(this.segmentBase)
    this.lastFlushAt = Date.now()
    if (final) this.drafting = false
    this.persistState()

    if (final) this.logInfo(`final flush delivered ${text.length - this.segmentBase} chars`)
  }

  /**
   * One preview update (`sendMessageDraft`). Any failure disables drafting for
   * the rest of this segment and falls back to a normal send, so a platform
   * that rejects drafts still delivers the answer.
   */
  private async flushDraft(text: string): Promise<boolean> {
    const draft = this.adapter.draft
    if (draft === undefined) {
      this.drafting = false
      return await this.flushEditable(text)
    }
    const shown = text.length > 4000 ? text.slice(-4000) : text
    try {
      await draft.call(this.adapter, this.room, this.draftId, shown)
      return true
    } catch (err) {
      // Under pressure (a 429 cooldown, a rejected preview) the ephemeral path
      // is abandoned for the rest of this segment and the answer is persisted
      // with send+edit instead.
      this.logWarn(`draft failed, falling back to messages: ${errorText(err)}`)
      this.drafting = false
      return await this.flushEditable(text)
    }
  }

  /**
   * Edit a single message in place (splitting into extra messages only when
   * the text exceeds `maxLen`). Every extra message keeps its ref, so a later
   * flush updates it instead of duplicating the tail. A rejected edit is a
   * delivery problem, never a turn failure: the chunk is re-sent as a new
   * message instead. Returns false when a chunk could not be delivered.
   */
  private async flushEditable(text: string): Promise<boolean> {
    const plan = planOut({ text }, this.caps)
    const chunks = plan.chunks
    let ok = true

    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      if (chunk === undefined) continue

      const existing = this.refs[index]
      if (existing === undefined) {
        const result = await this.trySendChunk(chunk)
        if (result !== undefined) {
          this.texts[index] = chunk
          this.refs[index] = result
        } else {
          ok = false
          this.logWarn("adapter.send failed; that chunk will be retried on the next flush")
        }
        continue
      }

      if (this.texts[index] === chunk) continue
      try {
        await this.adapter.edit(this.room, existing, chunk)
        this.texts[index] = chunk
      } catch (err) {
        if (isNotModifiedError(err)) {
          this.logWarn(`edit ignored (not modified): ${errorText(err)}`)
          this.texts[index] = chunk
          continue
        }
        this.logWarn(`edit failed; re-sending the chunk as a new message: ${errorText(err)}`)
        delete this.refs[index]
        delete this.texts[index]
        const result = await this.trySendChunk(chunk)
        if (result !== undefined) {
          this.refs[index] = result
          this.texts[index] = chunk
        } else {
          ok = false
        }
      }
    }
    return ok
  }

  /**
   * No `caps.edit`: append only the bytes that have not been delivered yet, so
   * repeated throttled flushes never duplicate the earlier text.
   */
  private async flushAppend(text: string): Promise<boolean> {
    if (text.length <= this.deliveredLen) return true
    const pending = text.slice(this.deliveredLen)
    const chunks = splitForCaps(pending, this.caps.maxLen)
    let ok = true
    for (const chunk of chunks) {
      if (chunk.length === 0) continue
      const result = await this.trySendChunk(chunk)
      if (result === undefined && chunk.trim() !== "") ok = false
    }
    if (ok) this.deliveredLen = text.length
    return ok
  }

  /** Send one text chunk; `undefined` when every attempt failed (logged). */
  private async trySendChunk(text: string): Promise<MsgRef | undefined> {
    return await this.deliver({ text })
  }

  /**
   * Send a whole `OutMessage`. Outbound failure NEVER throws to the turn
   * (§3): every attempt is logged, the caller keeps the text for the next
   * flush, and the turn still settles.
   */
  private async deliver(out: OutMessage, outcome?: { ok: boolean }): Promise<MsgRef | undefined> {
    if (outcome !== undefined) outcome.ok = false
    let lastError: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const result = await this.adapter.send(this.room, out)
        if (!result.ok) {
          lastError = new Error(result.error ?? "adapter.send failed")
          this.logWarn(`send failed (attempt ${attempt}/3): ${errorText(lastError)}`)
        } else {
          if (outcome !== undefined) outcome.ok = true
          if (result.ref !== undefined && this.onSent !== undefined) {
            try {
              this.onSent(result.ref)
            } catch {
              // Bookkeeping must never fail a delivery.
            }
          }
          return result.ref
        }
      } catch (err) {
        lastError = err
        this.logWarn(`send threw (attempt ${attempt}/3): ${errorText(err)}`)
      }
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
    }
    this.logError(`outbound delivery failed after retries: ${errorText(lastError)}`)
    return undefined
  }

  /** Plain delivery with no editing (failure notice); failures are logged. */
  private async sendPlain(text: string): Promise<void> {
    const chunks = splitForCaps(text, this.caps.maxLen)
    for (const chunk of chunks) {
      if (chunk.length === 0) continue
      await this.trySendChunk(chunk)
    }
  }

  // -------------------------------------------------------------------------
  // Approvals
  // -------------------------------------------------------------------------

  private async permissionAsked(ask: PermissionAsk): Promise<void> {
    if (this.closed) return
    const messages = permissionCardMessages(ask, this.caps)
    let delivered = true
    for (const out of messages) {
      if (this.closed) return
      const outcome = { ok: false }
      await this.deliver(out, outcome)
      if (!outcome.ok) delivered = false
      if (this.closed) return
    }

    if (this.closed) return
    if (this.onPermissionAsk !== undefined) {
      try {
        this.onPermissionAsk(ask, `approve:${ask.id} | deny:${ask.id}`, delivered)
      } catch (err) {
        this.logWarn(`onPermissionAsk callback failed: ${errorText(err)}`)
      }
    }
  }

  // -------------------------------------------------------------------------
  // Typing / settlement
  // -------------------------------------------------------------------------

  private async typingOff(): Promise<void> {
    if (!this.typingOn) return
    this.typingOn = false
    const typing = this.adapter.typing
    if (typing === undefined) return
    try {
      await typing.call(this.adapter, this.room, false)
    } catch (err) {
      this.logWarn(`typing(off) failed: ${errorText(err)}`)
    }
  }

  private settle(): void {
    if (this.settled) return
    this.settled = true
    this.resolveDone()
  }

  private fail(err: unknown): void {
    if (this.settled) return
    this.settled = true
    this.closed = true
    this.turnOpen = false
    this.stopThoughtPolling()
    this.stopToolPolling()
    this.stopActivityPartsPolling()
    if (this.activityTimer !== undefined) {
      clearTimeout(this.activityTimer)
      this.activityTimer = undefined
    }
    this.pendingActivityDelete = false
    if (this.logMode) void this.stripActivityButton()
    else void this.stripProgressButton()
    void this.typingOff()
    this.logError(`render failed: ${errorText(err)}`)
    this.rejectDone(err)
    this.closeSource()
  }

  private closeSource(): void {
    const iterator = this.iterator
    this.iterator = null
    if (iterator === null || iterator.return === undefined) return
    try {
      void Promise.resolve(iterator.return()).catch(() => {})
    } catch {
      // A generator that refuses to close is not a delivery error.
    }
  }

  private logInfo(message: string): void {
    this.log?.info?.(message)
  }

  private logWarn(message: string): void {
    this.log?.warn?.(message)
  }

  private logError(message: string): void {
    this.log?.error?.(message)
  }
}
