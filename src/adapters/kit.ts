/**
 * Adapter kit — the channel-agnostic surface every platform adapter implements.
 *
 * Source of truth: `docs/CONTRACTS.md` §2 (adapter kit + degradation map) and
 * §3 (room kinds). One file on purpose: the types, the pure render helpers and
 * the structural contract test ship together so an adapter author has a single
 * import to satisfy.
 *
 * Nothing here performs I/O or knows about a platform. `splitForCaps`,
 * `planOut` and `fallbackPrompt` are pure; `contractTest` inspects shape only
 * and never calls `send`/`edit`/`remove`.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Text-rendering capability. `none` forces the plain-text fallback. */
export type MarkdownCap = "none" | "limited" | "full"

/** What a platform can do. The renderer consults this, never assumes. */
export interface Caps {
  edit: boolean
  buttons: boolean
  threads: boolean
  files: boolean
  /**
   * Outbound file upload. Separate from inbound `files` on purpose: a
   * platform can hand us blobs without accepting them back.
   */
  fileOut?: boolean
  typing: boolean
  /**
   * Native streaming preview (`sendMessageDraft` on Telegram). Optional: when
   * true the renderer streams into an ephemeral draft and persists the final
   * answer with one send, instead of sending then editing.
   */
  draft?: boolean
  /** Inline keyboards: `buttonRows` layouts are honoured and `edit` can set or remove buttons. */
  keyboards?: boolean
  /** "thoughts" renders as a chronological log over several messages instead of one capped message. */
  progressLog?: boolean
  /** Hard per-message character limit enforced by the platform. */
  maxLen: number
  markdown: MarkdownCap
}

/** Which kind of room a message belongs to (CONTRACTS §3). */
export interface RoomRef {
  /** Adapter id — "telegram", "discord", … */
  adapter: string
  /** Platform-native room/chat handle. */
  channelRef: string
  kind: "dm" | "group" | "botroom"
  /**
   * Topic/thread lane inside the chat (Telegram forum and private-chat topics).
   * `undefined` is the chat's main lane. Lanes are independent sessions, but a
   * session is never bound to two lanes at once — `/resume` moves it.
   */
  threadId?: string
  /**
   * Which platform mechanism addresses the lane: forum-style
   * `message_thread_id` or Bot-API direct-message `direct_messages_topic_id`.
   * Only meaningful when `threadId` is set.
   */
  threadKind?: "forum" | "dm"
}

/** A message reference. `chat` when the platform addresses messages globally. */
export interface MsgRef {
  id: string
  chat?: string
}

/** A file blob the platform handed us. */
export interface FileRef {
  id: string
  mime?: string
  size?: number
  name?: string
}

/** One normalized inbound message, post-adapter. */
export interface Inbound {
  room: RoomRef
  sender: { externalId: string; name: string; isOwner?: boolean }
  msgRef: MsgRef
  text: string
  file?: FileRef
  /** Untouched platform payload, for debugging and adapter-specific extras. */
  raw: unknown
  /**
   * The message addresses the bot by name (@bot) or replies to one of its
   * messages. Groups use it for mentioning; one-to-one chats set nothing.
   */
  mentionsBot?: boolean
  /**
   * The text was composed by a bot (its button, its inline result), not typed
   * by the sender. It is a turn for the model and nothing else: never a gateway
   * command, approval, form answer or callback.
   */
  botAuthored?: boolean
  /**
   * Optional explicit target for this inbound: `"anchor"` asks the router for
   * the bot's anchor session (creating it on first use), any other value is a
   * session id that must belong to the room's bot workspace. Omitted means the
   * lane's current session.
   */
  targetSession?: string
  /** The message carrying the inline button that was pressed. */
  callbackRef?: MsgRef
}

/**
 * One outbound file. `kind` asks the platform to render it inline when it can
 * (photo/audio/video); absent means a document.
 */
export interface OutFile {
  data: Uint8Array
  filename: string
  mime: string
  caption?: string
  kind?: "photo" | "audio" | "video"
}

/** One inline button; `value` is what comes back as the command token. */
export interface OutButton {
  label: string
  value: string
  /** Opens this link instead of sending `value` back. */
  url?: string
}

/** One literal run of a progress log; shown verbatim, never parsed as Markdown blocks. */
export interface OutBlock {
  kind: "thought" | "tool"
  text: string
}

/** One outbound message. */
export interface OutMessage {
  text: string
  replyTo?: MsgRef
  buttons?: OutButton[]
  /** Explicit keyboard rows (`caps.keyboards`); wins over `buttons`. */
  buttonRows?: OutButton[][]
  /** Progress-log content; `text` must equal the blocks' texts joined by "\n". */
  blocks?: OutBlock[]
  /** Deliver without a notification sound. */
  silent?: boolean
  editOf?: MsgRef
  file?: { blob: Blob; name?: string }
}

export interface EditOptions {
  buttonRows?: OutButton[][]
  blocks?: OutBlock[]
}

export interface SendResult {
  ok: boolean
  ref?: MsgRef
  error?: string
}

/** One gateway log line, as the virtual test console sees it. */
export interface LogEntry {
  at: number
  level: "info" | "warn" | "error"
  msg: string
  fields?: Record<string, unknown>
}

/** A live, bounded view of the gateway log (used by test-only adapters). */
export interface LogView {
  recent(limit?: number): LogEntry[]
  subscribe(fn: (entry: LogEntry) => void): () => void
}

/** One tool call in an engine session trace. */
export interface TraceToolCall {
  id?: string
  name: string
  status: string
  durationMs?: number
  inputGist?: string
  error?: string
}

/** What the bot did behind the messages the user received. */
export interface TraceSnapshot {
  sessionID: string
  title?: string
  messageCount: number
  toolCalls: TraceToolCall[]
  finalText?: string
}

/** Outcome of one inbound handled by the router (used by awaitable channels). */
export interface InboundOutcome {
  ok: boolean
  error?: string
  /** Delivered into a running turn whose reply is rendered somewhere else. */
  steered?: boolean
}

/** Everything an adapter gets from the gateway on start. */
export interface AdapterCtx {
  onInbound(msg: Inbound): void
  cfg: Record<string, unknown>
  log: { info(msg: string): void; warn(msg: string): void; error(msg: string): void }
  fetch: typeof fetch
  /** Optional: a test-only adapter may show gateway logs. Never required. */
  logs?: LogView
  /** Optional: a test-only adapter may resolve a room to its live session trace. */
  trace?: (room: RoomRef) => Promise<TraceSnapshot | null>
  /**
   * Optional: run the full inbound pipeline and resolve when it has finished
   * (same pipeline as `onInbound`, but awaitable so a request/response channel
   * can tell success from failure). Wired by the gateway to the router.
   */
  runInbound?: (msg: Inbound) => Promise<InboundOutcome>
  /**
   * Optional: whether an inbound would run in the session already streaming into
   * its room. `"idle"` when no turn is registered for the room.
   */
  inboundSession?: (room: RoomRef, text: string, target?: string) => "idle" | "same" | "other"
}

/**
 * The interface. Optional members are caps-gated: implement `react` only if
 * `caps.buttons`, `fetchFile` only if `caps.files`, `sendFile` only if
 * `caps.fileOut`, `typing` only if `caps.typing`. `contractTest` enforces that
 * pairing.
 */
export interface Adapter {
  readonly id: string
  readonly caps: Caps
  start(ctx: AdapterCtx): Promise<void>
  stop(): Promise<void>
  send(room: RoomRef, out: OutMessage): Promise<SendResult>
  /**
   * Edit one message. An edit without `buttonRows`, or with an empty one,
   * leaves the message with no buttons (Telegram's own behaviour for
   * editMessageText).
   */
  edit(room: RoomRef, ref: MsgRef, text: string, opts?: EditOptions): Promise<void>
  remove(room: RoomRef, ref: MsgRef): Promise<void>
  react?(room: RoomRef, ref: MsgRef, emoji: string): Promise<void>
  fetchFile?(ref: FileRef): Promise<Blob>
  /**
   * Upload one file into the room. Never throws: a failed
   * upload comes back as `{ok:false, error}` so a turn can report it.
   */
  sendFile?(room: RoomRef, file: OutFile): Promise<SendResult>
  typing?(room: RoomRef, on: boolean): Promise<void>
  /**
   * Stream an ephemeral preview (no message id). `draftId` is stable for one
   * answer segment so the platform animates updates. Implementations must
   * reject on failure — the renderer falls back to normal sending.
   */
  draft?(room: RoomRef, draftId: number, text: string): Promise<void>
  /**
   * Rename the lane's topic on the platform (Telegram `editForumTopic`). Only
   * meaningful for threaded rooms; implementations may reject private-chat
   * topics, so callers treat failure as cosmetic, never fatal.
   */
  renameTopic?(room: RoomRef, name: string): Promise<void>
  /** Create a topic in this chat; returns its lane. */
  createTopic?(room: RoomRef, name: string): Promise<RoomRef>
  /** A link that opens this lane in the user's client, when there is one. */
  laneLink?(room: RoomRef): string | undefined
  /**
   * Publish the chat's native slash-command menu (Telegram's "/" popup, a
   * Slack app-command list, …). Not caps-gated: adapters without a menu
   * surface simply do not implement it. Implementations must never throw —
   * a failed publish degrades the menu, never ingress.
   */
  setCommands?(commands: readonly CommandEntry[]): Promise<void>
}

/** One entry of the platform's slash-command menu. */
export interface CommandEntry {
  name: string
  description: string
}

/** What `planOut` hands the renderer. */
export interface OutPlan {
  chunks: string[]
  canEdit: boolean
  buttons: OutButton[] | null
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** A sentence-ish unit: text up to and including its trailing whitespace/newline. */
function sentencePieces(text: string): string[] {
  const pieces: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 10) {
      pieces.push(text.slice(start, i + 1))
      start = i + 1
      continue
    }
    // ". " / "! " / "? " — consume the following run of spaces/tabs.
    if (code === 46 || code === 33 || code === 63) {
      let j = i + 1
      while (j < text.length) {
        const c = text.charCodeAt(j)
        if (c !== 32 && c !== 9) break
        j += 1
      }
      if (j > i + 1) {
        pieces.push(text.slice(start, j))
        start = j
        i = j - 1
      }
    }
  }
  if (start < text.length) pieces.push(text.slice(start))
  return pieces
}

/** Words with their trailing whitespace, so concatenation stays lossless. */
function wordPieces(segment: string): string[] {
  const pieces: string[] = []
  const re = /\S+\s*|\s+/g
  let match: RegExpExecArray | null
  while ((match = re.exec(segment)) !== null) pieces.push(match[0])
  return pieces
}

/** Sentence split, then word split, then a hard cut — never exceeds `limit`. */
function toPieces(text: string, limit: number): string[] {
  const pieces: string[] = []
  for (const sentence of sentencePieces(text)) {
    if (sentence.length <= limit) {
      pieces.push(sentence)
      continue
    }
    for (const word of wordPieces(sentence)) {
      if (word.length <= limit) {
        pieces.push(word)
        continue
      }
      for (let i = 0; i < word.length; i += limit) pieces.push(word.slice(i, i + limit))
    }
  }
  return pieces
}

/**
 * Split `text` into chunks no longer than `maxLen`.
 *
 * Order of preference: sentence boundaries (". ", "! ", "? ", newline), then
 * word boundaries, then a hard cut. Empty input yields `[""]`. Chunks cover
 * the input in order; only the whitespace a boundary consumed is dropped.
 */
export function splitForCaps(text: string, maxLen: number): string[] {
  if (text.length === 0) return [""]
  const limit =
    Number.isFinite(maxLen) && maxLen >= 1 ? Math.floor(maxLen) : Math.max(1, Math.floor(maxLen) || 512)

  const chunks: string[] = []
  let current = ""
  for (const piece of toPieces(text, limit)) {
    if (current.length === 0) {
      current = piece
    } else if (current.length + piece.length <= limit) {
      current += piece
    } else {
      chunks.push(current)
      current = piece
    }
  }
  if (current.length > 0) chunks.push(current)
  return chunks.length === 0 ? [""] : chunks
}

/**
 * Apply the degradation map to one outbound message.
 *
 * - `caps.edit === false` → `canEdit` false (renderer appends instead).
 * - buttons declared but `caps.buttons === false` → `buttons: null`.
 * - text is split to `caps.maxLen` via `splitForCaps`.
 *
 * What this does *not* decide: the numbered-text fallback when buttons are
 * dropped is `fallbackPrompt(out.buttons)` at the call site, and markdown
 * downgrade is the platform renderer's job.
 */
export function planOut(out: OutMessage, caps: Caps): OutPlan {
  const canEdit = caps.edit === true
  const buttons =
    caps.buttons === true && out.buttons !== undefined && out.buttons.length > 0
      ? out.buttons
      : null
  return { chunks: splitForCaps(out.text, caps.maxLen), canEdit, buttons }
}

/**
 * Render buttons as a numbered text prompt for platforms without `caps.buttons`.
 * Empty input yields an empty string.
 */
export function fallbackPrompt(buttons: OutButton[]): string {
  return buttons.map((button, index) => `Reply with ${index + 1} to ${button.label}`).join("\n")
}

// ---------------------------------------------------------------------------
// Contract test
// ---------------------------------------------------------------------------

const BOOLEAN_CAPS = [
  "edit",
  "buttons",
  "threads",
  "files",
  "typing",
] as const

const REQUIRED_METHODS = ["start", "stop", "send", "edit", "remove"] as const

/** Optional member → the `caps` flag that must be true when it is present. */
const GATED_METHODS = [
  ["react", "buttons"],
  ["fetchFile", "files"],
  ["sendFile", "fileOut"],
  ["typing", "typing"],
  ["draft", "draft"],
] as const

const MARKDOWN_CAPS: readonly MarkdownCap[] = ["none", "limited", "full"]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Structural acceptance check for an adapter. No platform calls, no I/O —
 * required methods are only checked with `typeof`, never invoked.
 *
 * Rules: caps sanity (`maxLen >= 512`, markdown in the enum, every boolean
 * flag an actual boolean), required methods are functions, optional methods
 * are functions when present, `id` is a non-empty lowercase string, and a
 * declared optional method implies its caps flag.
 */
export function contractTest(adapter: Adapter): { pass: boolean; failures: string[] } {
  const failures: string[] = []
  const target: Record<string, unknown> = isPlainObject(adapter)
    ? adapter
    : (adapter as unknown as Record<string, unknown>)

  const id = target.id
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id !== id.toLowerCase() ||
    /\s/.test(id)
  ) {
    failures.push("id must be a non-empty lowercase string")
  }

  let caps: Record<string, unknown> | undefined
  if (!isPlainObject(target.caps)) {
    failures.push("caps must be an object")
  } else {
    caps = target.caps
    for (const key of BOOLEAN_CAPS) {
      if (typeof caps[key] !== "boolean") failures.push(`caps.${key} must be a boolean`)
    }
    const maxLen = caps.maxLen
    if (typeof maxLen !== "number" || !Number.isFinite(maxLen) || maxLen < 512) {
      failures.push("caps.maxLen must be a number >= 512")
    }
    if (!MARKDOWN_CAPS.includes(caps.markdown as MarkdownCap)) {
      failures.push('caps.markdown must be one of "none", "limited", "full"')
    }
  }

  for (const method of REQUIRED_METHODS) {
    if (typeof target[method] !== "function") {
      failures.push(`missing required method: ${method}`)
    }
  }

  for (const [method, cap] of GATED_METHODS) {
    const member = target[method]
    if (member === undefined) continue
    if (typeof member !== "function") {
      failures.push(`optional method ${method} must be a function when present`)
      continue
    }
    if (caps !== undefined && caps[cap] !== true) {
      failures.push(`caps.${cap} must be true when ${method} is implemented`)
    }
  }

  return { pass: failures.length === 0, failures }
}
