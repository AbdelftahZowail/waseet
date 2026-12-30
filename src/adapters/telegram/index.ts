/**
 * Telegram adapter — protocol only.
 *
 * Source of truth: `docs/CONTRACTS.md` §2 (adapter kit + degradation map) and
 * §3 (room kinds). Pairing, allowlisting, dedupe and routing are the gateway's
 * job (M1); this file normalizes Telegram traffic into `Inbound`, sends plain
 * text out, and nothing else.
 *
 * Design notes:
 * - Long-poll `getUpdates` runs sequentially (one request in flight), offset
 *   advanced past every update we see, aborted by `stop()`.
 * - Outbound text is sent **plain** (no `parse_mode`) so engine markdown can
 *   never 400 the API. Buttons become a one-per-row inline keyboard.
 * - The adapter never crashes the process: every loop failure is logged and
 *   either retried after 5 s or, for a 409 conflict, skipped.
 */

import type {
  Adapter,
  AdapterCtx,
  Caps,
  CommandEntry,
  FileRef,
  Inbound,
  MsgRef,
  OutButton,
  OutFile,
  OutMessage,
  RoomRef,
  SendResult,
  EditOptions,
} from "../kit.js"
import {
  BOT_CALLBACK_PREFIX,
  BOT_KEYBOARD_MARK,
  classify,
  sanitizeResult,
  scrubText,
} from "./api-access.js"
import { blocksToTelegramHtml, toPlainText, toTelegramHtml } from "./format.js"
import {
  ObservationBuffer,
  type ObservationSink,
  dayOf,
  describeCall,
  describeError,
  describeUpdate,
  renderReport,
  summarize,
} from "./observe.js"

// ---------------------------------------------------------------------------
// Caps — must match waseet.module.json exactly
// ---------------------------------------------------------------------------

const CAPS: Caps = {
  edit: true,
  buttons: true,
  threads: true,
  files: true,
  fileOut: true,
  typing: true,
  draft: true,
  keyboards: true,
  progressLog: true,
  maxLen: 4096,
  markdown: "limited",
}

const DEFAULT_API_BASE = "https://api.telegram.org"
const LONG_POLL_SECONDS = 25
const ERROR_BACKOFF_MS = 5000
/** Gateway messages with buttons remembered so the bot cannot rewrite them. */
const CARD_MEMORY = 500
/** Observation totals are written in batches this far apart. */
const OBSERVE_FLUSH_MS = 60_000
/** A bot-made call waits at most this long on a 429 before returning the error. */
const BOT_RETRY_MAX_WAIT_MS = 2000
/** Telegram's hard limit for `callback_data`, in bytes (UTF-8). */
const CALLBACK_DATA_MAX_BYTES = 64
/** Telegram's hard limit for a media caption, in characters. */
const CAPTION_MAX_CHARS = 1024
/** Default reply-keyboard menu (labels are commands the router already knows). */
const DEFAULT_MENU: readonly (readonly string[])[] = [
  ["/new", "/sessions", "/models", "/stop"],
  ["/help", "/status", "/verbose", "⋯ More"],
]

// ---------------------------------------------------------------------------
// Telegram payload shapes (only the fields we read)
// ---------------------------------------------------------------------------

interface TgUser {
  id: number
  first_name?: string
  username?: string
}

interface TgChat {
  id: number
  type?: string
  is_forum?: boolean
}

/** Bot API 7.4+ private-chat topic marker (distinct from forum threads). */
interface TgDirectMessagesTopic {
  topic_id: number
}

interface TgPhotoSize {
  file_id: string
  file_size?: number
}

interface TgDocument {
  file_id: string
  mime_type?: string
  file_name?: string
  file_size?: number
}

interface TgEntity {
  type?: string
  offset: number
  length: number
  user?: TgUser
}

interface TgSticker {
  /** Optional in the API: custom/emoji-less stickers carry no emoji. */
  emoji?: string
}

interface TgDice {
  emoji?: string
  value?: number
}

interface TgMessage {
  message_id: number
  chat: TgChat
  from?: TgUser
  text?: string
  entities?: TgEntity[]
  /** Media caption (photo/document) is the turn's text when there is no `text`. */
  caption?: string
  /** Entities of `caption`, offset into the caption string. */
  caption_entities?: TgEntity[]
  reply_to_message?: TgMessage
  photo?: TgPhotoSize[]
  document?: TgDocument
  sticker?: TgSticker
  dice?: TgDice
  /** Forum/private-chat topic thread id. */
  message_thread_id?: number
  is_topic_message?: boolean
  /** Present on Bot-API private-chat topic messages. */
  direct_messages_topic?: TgDirectMessagesTopic
  /** Set when a bot, not the user's keyboard, composed the message. */
  via_bot?: TgUser
  sender_business_bot?: TgUser
}

interface TgCallbackQuery {
  id: string
  from: TgUser
  data?: string
  message?: TgMessage
}

/** Bot API 10.3: `update.stopped_message_generation`. */
interface TgMessageGenerationStopped {
  chat: TgChat
  message_thread_id?: number
  draft_id: number
}

interface TgUpdate {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
  callback_query?: TgCallbackQuery
  stopped_message_generation?: TgMessageGenerationStopped
}

interface TgSendMessageResult {
  message_id: number
}

interface TgGetFileResult {
  file_path?: string
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

class TelegramApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = "TelegramApiError"
    this.status = status
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, " ").trim()
}

/** Error detail safe for gateway logs: a fixed label, never raw Telegram text. */
function safeErrorLabel(error: unknown): string {
  return describeError(errorText(error))
}

const MAX_MESSAGE_ID = 2_147_483_647

/** A canonical integer Telegram can parse without wrapping or truncating. */
function canonicalInteger(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null
  if (typeof value !== "string" || !/^(0|-?[1-9]\d*)$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function canonicalMessageId(value: unknown): number | null {
  const id = canonicalInteger(value)
  return id !== null && id >= 1 && id <= MAX_MESSAGE_ID ? id : null
}

function canonicalChatId(value: unknown): string | null {
  const id = canonicalInteger(value)
  if (id !== null && id !== 0) return String(id)
  if (typeof value === "string" && /^@[A-Za-z0-9_]{1,32}$/.test(value)) return value
  return null
}

function canonicalMessageIds(value: unknown): number[] | null {
  let parsed: unknown = value
  if (typeof value === "string") {
    if (!/^\s*\[/.test(value)) return null
    try {
      parsed = JSON.parse(value) as unknown
    } catch {
      return null
    }
  }
  if (!Array.isArray(parsed)) return null
  const ids: number[] = []
  for (const item of parsed) {
    const id = canonicalMessageId(item)
    if (id === null) return null
    ids.push(id)
  }
  return ids
}

/** Truncate to Telegram's 64-**byte** callback_data limit without splitting a code point. */
function clampCallbackData(value: string): string {
  const bytes = Buffer.from(value, "utf8")
  if (bytes.length <= CALLBACK_DATA_MAX_BYTES) return value
  let end = CALLBACK_DATA_MAX_BYTES
  while (end > 0) {
    const byte = bytes[end]
    if (byte === undefined || (byte & 0xc0) !== 0x80) break
    end -= 1
  }
  return bytes.subarray(0, end).toString("utf8")
}

type InlineButton = { text: string; callback_data: string } | { text: string; url: string }

/** Non-empty inline keyboard rows in Telegram's wire shape, or undefined. */
function inlineKeyboard(
  rows: readonly (readonly OutButton[])[] | undefined,
): Array<Array<InlineButton>> | undefined {
  if (rows === undefined) return undefined
  const keyboard: Array<Array<InlineButton>> = []
  for (const row of rows) {
    const converted = row.map((button): InlineButton =>
      button.url !== undefined
        ? { text: button.label, url: button.url }
        : { text: button.label, callback_data: clampCallbackData(button.value) },
    )
    if (converted.length > 0) keyboard.push(converted)
  }
  return keyboard.length > 0 ? keyboard : undefined
}

/** Clip a caption to Telegram's 1024-character limit without splitting a UTF-16 surrogate pair. */
function clampCaption(value: string): string {
  if (value.length <= CAPTION_MAX_CHARS) return value
  let end = CAPTION_MAX_CHARS
  const code = value.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return value.slice(0, end)
}

/** Largest photo by `file_size` (falling back to the last entry). */
function largestPhoto(photos: TgPhotoSize[]): TgPhotoSize | undefined {
  let best: TgPhotoSize | undefined
  for (const photo of photos) {
    if (best === undefined) {
      best = photo
      continue
    }
    if ((photo.file_size ?? 0) >= (best.file_size ?? 0)) best = photo
  }
  return best
}

function senderOf(from: TgUser | undefined, chatId: string): Inbound["sender"] {
  return {
    externalId: String(from?.id ?? chatId),
    name: from?.first_name || from?.username || "user",
  }
}

/**
 * The topic lane a message belongs to, if any. Telegram keeps the "General"
 * topic at id 1; that is the chat's main lane, not a separate lane.
 *
 * `is_topic_message` is not authoritative: callback queries and some updates
 * omit it while still carrying the thread. The lane is derived from the
 * identifiers themselves (`message_thread_id`, then `direct_messages_topic`)
 * so a button press and the message it belongs to can never land on different
 * lanes.
 *
 * Preference follows Hermes (#87051): when `message_thread_id` exists, address
 * the lane forum-style (sending via `direct_messages_topic_id` would land in a
 * different chat lane); only a direct-message topic without a thread id uses
 * `direct_messages_topic_id`.
 */
function topicOf(message: TgMessage): { id: string; kind: "forum" | "dm" } | undefined {
  const raw = message.message_thread_id
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const id = String(raw)
    return id === "1" ? undefined : { id, kind: "forum" }
  }
  const dm = message.direct_messages_topic?.topic_id
  if (typeof dm === "number" && Number.isFinite(dm)) return { id: String(dm), kind: "dm" }
  return undefined
}

/** Outbound lane parameters for a room, or undefined for the main lane. */
function threadParams(room: RoomRef): Record<string, number> | undefined {
  const raw = room.threadId
  if (raw === undefined) return undefined
  const id = Number(raw)
  if (!Number.isFinite(id)) return undefined
  return room.threadKind === "dm"
    ? { direct_messages_topic_id: id }
    : { message_thread_id: id }
}

function roomOf(chat: TgChat, message?: TgMessage): RoomRef {
  const topic = message === undefined ? undefined : topicOf(message)
  const room: RoomRef = {
    adapter: "telegram",
    channelRef: String(chat.id),
    kind: chat.type === "private" ? "dm" : "group",
  }
  if (topic !== undefined) {
    room.threadId = topic.id
    room.threadKind = topic.kind
  }
  return room
}

/**
 * Room for an update that names only a chat and a raw thread id (no
 * `TgMessage`): private chats are DM topics, everything else forum topics.
 * Thread id 1 is the General topic, i.e. the chat's main lane.
 */
function roomForChat(chat: TgChat, threadId?: number): RoomRef {
  const room: RoomRef = {
    adapter: "telegram",
    channelRef: String(chat.id),
    kind: chat.type === "private" ? "dm" : "group",
  }
  if (typeof threadId === "number" && Number.isFinite(threadId) && threadId !== 1) {
    room.threadId = String(threadId)
    room.threadKind = chat.type === "private" ? "dm" : "forum"
  }
  return room
}

/** A copy of the built-in reply keyboard menu. */
function defaultMenu(): string[][] {
  return DEFAULT_MENU.map((row) => [...row])
}

/**
 * `channels.telegram.menu`: `false` or `[]` disables the reply keyboard;
 * absent/invalid uses the default rows. Any row that is empty or contains a
 * non-string/blank label invalidates the whole menu (default wins).
 */
function menuFromConfig(value: unknown): string[][] | null {
  if (value === false) return null
  if (value === undefined || value === null) return defaultMenu()
  if (!Array.isArray(value)) return defaultMenu()
  if (value.length === 0) return null
  const rows: string[][] = []
  for (const row of value) {
    if (!Array.isArray(row) || row.length === 0) return defaultMenu()
    const labels: string[] = []
    for (const label of row) {
      if (typeof label !== "string" || label.trim() === "") return defaultMenu()
      labels.push(label.trim())
    }
    rows.push(labels)
  }
  return rows
}

interface BotIdentity {
  id: number
  username: string
}

/** True when the message @-mentions the bot or replies to one of its messages. */
function mentionsBot(message: TgMessage, identity: BotIdentity | null): boolean {
  if (identity === null) return false
  if (message.reply_to_message?.from?.id === identity.id) return true
  const username = identity.username.toLowerCase()
  // A media message has no `text`; its caption is the message body, and its
  // entities live in `caption_entities`. Mention detection must read both or a
  // "hey @bot look at this" photo in a group is ignored.
  const hasText = typeof message.text === "string"
  const text = hasText ? message.text! : typeof message.caption === "string" ? message.caption : ""
  const entities = hasText ? message.entities : message.caption_entities
  for (const entity of entities ?? []) {
    if (entity.type === "text_mention" && entity.user?.id === identity.id) return true
    if (entity.type === "mention") {
      const slice = text.slice(entity.offset, entity.offset + entity.length).toLowerCase()
      if (slice === `@${username}`) return true
    }
  }
  // `/command@bot` is an explicit address too.
  if (/^\/[^\s@]+@\w+/i.test(text)) {
    const target = /^\/[^\s@]+@(\w+)/i.exec(text)?.[1]?.toLowerCase()
    if (target === username) return true
  }
  return false
}

/** Strip a leading `/command@botname` suffix so the router sees `/command`. */
function stripCommandMention(text: string): string {
  const match = /^(\/[^\s@]+)@\w+(?=\s|$)/.exec(text)
  return match === null ? text : `${match[1]}${text.slice(match[0].length)}`
}

/**
 * MIME from a `getFile` `file_path`. Telegram's file CDN commonly answers
 * `application/octet-stream` (or no type at all), so an attachment can arrive as
 * a typeless blob. The path's extension is the reliable signal: `.oga`/`.opus`/
 * `.ogg` are all Ogg/Opus audio.
 */
function mimeFromFilePath(filePath: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(filePath)?.[1]?.toLowerCase()
  switch (ext) {
    case "ogg":
    case "oga":
    case "opus":
      return "audio/ogg"
    case "mp3":
    case "mpeg":
      return "audio/mpeg"
    case "wav":
      return "audio/wav"
    case "m4a":
    case "mp4":
      return "audio/mp4"
    case "webm":
      return "audio/webm"
    case "aac":
      return "audio/aac"
    case "flac":
      return "audio/flac"
    case "jpg":
    case "jpeg":
      return "image/jpeg"
    case "png":
      return "image/png"
    case "webp":
      return "image/webp"
    case "gif":
      return "image/gif"
    case "heic":
      return "image/heic"
    case "pdf":
      return "application/pdf"
    case "txt":
      return "text/plain"
    default:
      return undefined
  }
}

/** A declared/downloaded MIME worth keeping (not the generic fallback). */
function usableMime(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed === "" || trimmed === "application/octet-stream") return undefined
  return trimmed
}

function mapMessage(
  update: TgUpdate,
  message: TgMessage,
  identity: BotIdentity | null,
  idPrefix = "",
): Inbound | null {
  const chatId = String(message.chat.id)
  const room = roomOf(message.chat, message)
  const msgRef: MsgRef = { id: `${idPrefix}${message.message_id}`, chat: chatId }

  let file: FileRef | undefined
  const photo = message.photo !== undefined ? largestPhoto(message.photo) : undefined
  if (photo !== undefined) {
    // Telegram photos are always JPEG and carry no file name; the router's
    // photo/document size policy keys off that absence. `mime` is explicit so
    // the prompt's data URI is right even before the download.
    file = { id: photo.file_id, mime: "image/jpeg", size: photo.file_size }
  } else if (message.document !== undefined) {
    file = {
      id: message.document.file_id,
      mime: message.document.mime_type,
      name: message.document.file_name,
      size: message.document.file_size,
    }
  }

  // Service messages (topic created/edited, pins, member changes, …) carry no
  // text or file. They are not user turns: turning them into an empty
  // prompt made the bot answer a blank message — and, in a new topic, created
  // a session titled "Empty Telegram message" before the real one arrived.
  // Stickers and dice are real user turns: surface them as text instead of
  // dropping them (they have no file to map and need no download).
  // A media message carries its words in `caption`: dropping it lost the
  // user's question on every photo/document (only the bytes arrived).
  let text =
    typeof message.text === "string"
      ? message.text
      : typeof message.caption === "string"
        ? message.caption
        : ""
  if (message.sticker !== undefined) {
    text = message.sticker.emoji ? `[sticker ${message.sticker.emoji}]` : "[sticker]"
  } else if (message.dice !== undefined) {
    const emoji = message.dice.emoji ?? ""
    const value = message.dice.value ?? 0
    text = emoji === "" ? `[dice ${value}]` : `[dice ${emoji} ${value}]`
  }
  // `/stop@mybot` is addressed to us; the command parser wants `/stop`.
  // Mention detection still runs against the untouched `message` below.
  text = stripCommandMention(text)
  if (text.trim() === "" && file === undefined) return null

  // Text a bot wrote is delivered as text only: never a command or an answer.
  let botAuthored = false
  if (message.text?.startsWith(BOT_KEYBOARD_MARK) === true) {
    botAuthored = true
    text = `[button press] ${message.text.slice(BOT_KEYBOARD_MARK.length)}`
  } else if (message.via_bot !== undefined || message.sender_business_bot !== undefined) {
    botAuthored = true
    if (text !== "") text = `[sent via a bot] ${text}`
  }
  if (!botAuthored && typeof message.text === "string" && message.text.trim() === "⋯ More") {
    text = "/more"
  }

  return {
    room,
    sender: senderOf(message.from, chatId),
    msgRef,
    text,
    file,
    raw: update,
    mentionsBot: botAuthored || mentionsBot(message, identity),
    ...(botAuthored ? { botAuthored } : {}),
  }
}

function mapCallback(update: TgUpdate, query: TgCallbackQuery): Inbound | null {
  const message = query.message
  if (message === undefined) return null
  const chatId = String(message.chat.id)
  if (query.data?.startsWith(BOT_CALLBACK_PREFIX) === true) {
    return {
      room: roomOf(message.chat, message),
      sender: senderOf(query.from, chatId),
      msgRef: { id: `press:${query.id}`, chat: chatId },
      text: `[button press] ${query.data.slice(BOT_CALLBACK_PREFIX.length)}`,
      raw: update,
      mentionsBot: true,
      botAuthored: true,
    }
  }
  return {
    room: roomOf(message.chat, message),
    sender: senderOf(query.from, chatId),
    msgRef: { id: `cbq:${query.id}`, chat: chatId },
    text: query.data ?? "",
    raw: update,
    callbackRef: { id: String(message.message_id), chat: chatId },
  }
}

/**
 * The user pressed the stop button on a streaming draft. Synthesize the same
 * inbound a typed `/stop` would produce, in the draft's chat/thread, so the
 * router's existing command kills the running turn.
 */
function mapStopped(update: TgUpdate, stopped: TgMessageGenerationStopped): Inbound {
  const chatId = String(stopped.chat.id)
  return {
    room: roomForChat(stopped.chat, stopped.message_thread_id),
    sender: senderOf(undefined, chatId),
    msgRef: { id: `stop:${chatId}:${stopped.draft_id}`, chat: chatId },
    text: "/stop",
    raw: update,
  }
}

/**
 * Normalize one update; `null` means "nothing the gateway needs".
 *
 * Exported for the lane-isolation regression test (`scripts/isolation-smoke.mjs`),
 * which feeds a callback update without `is_topic_message` and asserts it
 * resolves to the same lane as a normal message.
 */
export function mapUpdate(update: TgUpdate, identity: BotIdentity | null = null): Inbound | null {
  if (update.message !== undefined) return mapMessage(update, update.message, identity)
  if (update.edited_message !== undefined) {
    return mapMessage(update, update.edited_message, identity, "edit:")
  }
  if (update.callback_query !== undefined) return mapCallback(update, update.callback_query)
  if (update.stopped_message_generation !== undefined) {
    return mapStopped(update, update.stopped_message_generation)
  }
  return null
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/** Thrown by `draft()` under pressure: the renderer falls back to send+edit. */
class TelegramPressureError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TelegramPressureError"
  }
}

export type BotCallResult =
  | { ok: true; method: string; known: boolean; result: unknown }
  | { ok: false; method: string; error: string; errorCode?: number; blocked?: true }

/** Retry the server asked for, in whole seconds, or null when not a 429. */
function retryAfterSeconds(error: unknown): number | null {
  if (!(error instanceof TelegramApiError) || error.status !== 429) return null
  const stated = Number(/retry after (\d+(?:\.\d+)?)/i.exec(error.message)?.[1] ?? "")
  if (Number.isFinite(stated) && stated >= 0) return Math.max(0, Math.ceil(stated))
  return 1
}

/** One outbound queue per chat: rate caps, coalesced edits, 429 backoff. */
interface OutboundLimits {
  messagesPerSec: number
  editsPerSec: number
  filesPerSec: number
  maxSendRetries: number
  maxEditRetries: number
  maxFileRetries: number
  /** Total time a single send may spend waiting on 429s. */
  retryBudgetMs: number
}

const DEFAULT_OUTBOUND_LIMITS: OutboundLimits = {
  messagesPerSec: 5,
  editsPerSec: 1,
  filesPerSec: 2,
  maxSendRetries: 12,
  maxEditRetries: 1,
  maxFileRetries: 4,
  retryBudgetMs: 300_000,
}

type OutboundKind = "send" | "edit" | "file"

interface OutboundWaiter {
  resolve(value: unknown): void
  reject(error: unknown): void
}

interface OutboundTask {
  kind: OutboundKind
  key?: string
  label: string
  run: () => Promise<unknown>
  waiters: OutboundWaiter[]
  attempts: number
  firstAt: number
  /** Never repeat after a failure that may have executed it (429 did not). */
  once?: boolean
}

/**
 * Serial outbound pump for one Telegram chat.
 *
 * - A newer pending **edit** for the same message supersedes the older one
 *   (the old waiter resolves: its text is replaced by the newer one anyway).
 * - Sends and edits are spaced per second (the platform's per-chat budget).
 * - A 429 sets the chat's cooldown from its `retry_after` and the task is
 *   retried; every retry is logged. A final edit failure rejects to the
 *   renderer, which re-sends the text as a new message — never a silent loss,
 *   and never a failed turn.
 * - `send`/`sendFile` retry transient errors too; a final failure comes back
 *   as `ok:false` so the caller can report it, never as a thrown turn.
 */
class ChatOutbound {
  private readonly queue: OutboundTask[] = []
  private pumping = false
  private closed = false
  private cooldownUntil = 0
  private readonly lastAt: Record<OutboundKind, number> = { send: 0, edit: 0, file: 0 }

  constructor(
    private readonly chatId: string,
    private readonly limits: OutboundLimits,
    private readonly log: (message: string) => void,
  ) {}

  coolingDown(): boolean {
    return this.closed || Date.now() < this.cooldownUntil
  }

  noteRateLimit(seconds: number, label: string): void {
    const until = Date.now() + Math.max(0, seconds) * 1000
    if (until > this.cooldownUntil) this.cooldownUntil = until
    this.log(`telegram: 429 on ${label} (chat ${this.chatId}); cooling down ${seconds}s`)
  }

  schedule(
    kind: OutboundKind,
    label: string,
    run: () => Promise<unknown>,
    key?: string,
    once = false,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("telegram: adapter stopped"))
    if (key !== undefined) {
      const existing = this.queue.find((task) => task.key === key)
      if (existing !== undefined) {
        // A newer edit supersedes the older one: replace its payload and let
        // both callers settle when the newest text lands.
        existing.run = run
        existing.label = label
        return new Promise<unknown>((resolve, reject) => {
          existing.waiters.push({ resolve, reject })
        })
      }
    }
    const task: OutboundTask = {
      kind,
      ...(key === undefined ? {} : { key }),
      label,
      run,
      waiters: [],
      attempts: 0,
      firstAt: Date.now(),
      ...(once ? { once } : {}),
    }
    const promise = new Promise<unknown>((resolve, reject) => {
      task.waiters.push({ resolve, reject })
    })
    this.queue.push(task)
    void this.pump()
    return promise
  }

  /** Stop accepting work; settle everything still queued. */
  close(): void {
    this.closed = true
    for (const task of this.queue.splice(0)) {
      for (const waiter of task.waiters) {
        if (task.kind === "edit" && task.once !== true) waiter.resolve(undefined)
        else waiter.reject(new Error("telegram: adapter stopped"))
      }
    }
  }

  private rate(kind: OutboundKind): number {
    const value =
      kind === "edit"
        ? this.limits.editsPerSec
        : kind === "file"
          ? this.limits.filesPerSec
          : this.limits.messagesPerSec
    return Number.isFinite(value) && value > 0 ? value : 1
  }

  private maxFor(kind: OutboundKind): number {
    return kind === "edit"
      ? this.limits.maxEditRetries
      : kind === "file"
        ? this.limits.maxFileRetries
        : this.limits.maxSendRetries
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (!this.closed && this.queue.length > 0) {
        const task = this.queue[0]!
        const now = Date.now()
        const wait = Math.max(
          this.cooldownUntil,
          this.lastAt[task.kind] + 1000 / this.rate(task.kind),
        )
        if (wait > now) {
          await new Promise((resolve) => setTimeout(resolve, wait - now))
          continue
        }
        this.queue.shift()
        this.lastAt[task.kind] = Date.now()
        try {
          const value = await task.run()
          for (const waiter of task.waiters) waiter.resolve(value)
        } catch (error) {
          const retryAfter = retryAfterSeconds(error)
          if (retryAfter !== null) {
            if (task.once === true) {
              // A bot call is bounded: a long wait would hang the tool call and
              // leave it running after the model was told it failed.
              const waitMs = retryAfter * 1000
              if (task.attempts < 1 && waitMs <= BOT_RETRY_MAX_WAIT_MS && !this.closed) {
                task.attempts += 1
                this.noteRateLimit(retryAfter, task.label)
                this.log(
                  `telegram: retrying ${task.label} after 429 (attempt ${task.attempts}, ${retryAfter}s)`,
                )
                this.queue.unshift(task)
                continue
              }
              this.log(`telegram: ${task.label} failed after 429 (retry after ${retryAfter}s)`)
              for (const waiter of task.waiters) waiter.reject(error)
              continue
            }
            this.noteRateLimit(retryAfter, task.label)
            const retryable =
              task.attempts < this.maxFor(task.kind) &&
              Date.now() - task.firstAt < this.limits.retryBudgetMs
            if (retryable) {
              task.attempts += 1
              this.log(
                `telegram: retrying ${task.label} after 429 (attempt ${task.attempts}, ${retryAfter}s)`,
              )
              this.queue.unshift(task)
              continue
            }
            if (task.kind === "edit") {
              // The bounded retry budget is spent. Surface it: the renderer
              // re-sends the text as a new message, so a throttled final edit
              // never silently loses answer bytes.
              this.log(`telegram: edit ${task.label} failed after repeated 429s`)
              for (const waiter of task.waiters) waiter.reject(error)
              continue
            }
            for (const waiter of task.waiters) waiter.reject(error)
            continue
          }

          const transient = !(error instanceof TelegramApiError) || error.status >= 500
          if (transient && !task.once && task.attempts < 2 && !this.closed) {
            task.attempts += 1
            this.log(`telegram: retrying ${task.label} after a transient failure (attempt ${task.attempts})`)
            await new Promise((resolve) => setTimeout(resolve, 300 * task.attempts))
            this.queue.unshift(task)
            continue
          }
          if (task.kind === "edit") {
            this.log(`telegram: edit ${task.label} failed after bounds: ${safeErrorLabel(error)}`)
            for (const waiter of task.waiters) waiter.reject(error)
            continue
          }
          for (const waiter of task.waiters) waiter.reject(error)
        }
      }
    } finally {
      this.pumping = false
      // A task scheduled while the pump was finishing its last iteration.
      if (!this.closed && this.queue.length > 0) void this.pump()
    }
  }
}

/**
 * `channels.telegram.outbound` — per-chat caps and the 429 retry budget.
 * Anything missing or invalid keeps its default, so a hand-written config can
 * never disable delivery.
 */
function outboundLimitsFrom(value: unknown): OutboundLimits {
  if (!isRecord(value)) return DEFAULT_OUTBOUND_LIMITS
  const number = (key: keyof OutboundLimits): number => {
    const raw = value[key]
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
      ? raw
      : DEFAULT_OUTBOUND_LIMITS[key]
  }
  return {
    messagesPerSec: Math.max(0.2, number("messagesPerSec")),
    editsPerSec: Math.max(0.2, number("editsPerSec")),
    filesPerSec: Math.max(0.2, number("filesPerSec")),
    maxSendRetries: Math.round(number("maxSendRetries")),
    maxEditRetries: Math.round(number("maxEditRetries")),
    maxFileRetries: Math.round(number("maxFileRetries")),
    retryBudgetMs: Math.max(1_000, number("retryBudgetMs")),
  }
}

export default class TelegramAdapter implements Adapter {
  readonly id = "telegram"
  readonly caps: Caps = CAPS

  private ctx: AdapterCtx | null = null
  private token = ""
  private apiBase = DEFAULT_API_BASE
  private abort: AbortController | null = null
  /** Per-chat draft+typing budget (Telegram: 20/5s and 40/30s, shared). */
  private readonly aiActionCalls = new Map<string, number[]>()
  /** Per-chat outbound pumps: rate caps, edit coalescing, 429 backoff. */
  private readonly outboundQueues = new Map<string, ChatOutbound>()
  private outboundLimits: OutboundLimits = DEFAULT_OUTBOUND_LIMITS
  private poll: Promise<void> | null = null
  /** Who the bot is (@username + id), for group mention detection. */
  private identity: BotIdentity | null = null
  private offset = 0
  private intakeStopped = false
  /** Reply-keyboard rows for real sends, or null when disabled. */
  private menu: string[][] | null = defaultMenu()
  /** Chats that already got the menu keyboard since start(). */
  private readonly keyboardSent = new Set<string>()
  private readonly observed = new ObservationBuffer()
  private observationSink: ObservationSink | null = null
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private prunedDay = ""
  /** `chat message` of messages the gateway sent with its own buttons. */
  private readonly cards = new Set<string>()

  async start(ctx: AdapterCtx): Promise<void> {
    if (this.abort !== null) {
      throw new Error("telegram adapter: already started")
    }

    // The gateway hands modules the full Config instance; tests may pass a
    // plain slice. Accept both shapes for every setting.
    const cfgAny = ctx.cfg as {
      token?: unknown
      apiBase?: unknown
      menu?: unknown
      outbound?: unknown
      get?: (path: string) => unknown
      channels?: {
        telegram?: {
          token?: unknown
          apiBase?: unknown
          menu?: unknown
          outbound?: unknown
        }
      }
    }
    const pick = (direct: unknown, path: string, nested: unknown): string => {
      const value =
        typeof direct === "string" ? direct
        : typeof cfgAny.get === "function" ? cfgAny.get(path)
        : typeof nested === "string" ? nested
        : ""
      return typeof value === "string" ? value.trim() : ""
    }
    // Same precedence as `pick`, but a value (array/false) is data, not a
    // string: direct field → cfg.get(path) → nested channels.telegram.
    const pickValue = (direct: unknown, path: string, nested: unknown): unknown => {
      if (direct !== undefined) return direct
      if (typeof cfgAny.get === "function") {
        const viaGet = cfgAny.get(path)
        if (viaGet !== undefined) return viaGet
      }
      return nested
    }
    const token = pick(cfgAny.token, "channels.telegram.token", cfgAny.channels?.telegram?.token)
    if (token.length === 0) {
      throw new Error(
        'telegram adapter: a bot token from @BotFather is required — set it as ' +
          'config/waseet.json → channels.telegram.token (cfg: { "token": "123456:ABC-DEF..." })',
      )
    }

    const rawBase = pick(cfgAny.apiBase, "channels.telegram.apiBase", cfgAny.channels?.telegram?.apiBase)
    const apiBase = rawBase.length > 0 ? rawBase.replace(/\/+$/, "") : DEFAULT_API_BASE

    this.ctx = ctx
    this.token = token
    this.apiBase = apiBase
    this.offset = 0
    this.intakeStopped = false
    this.outboundLimits = outboundLimitsFrom(
      pickValue(cfgAny.outbound, "channels.telegram.outbound", cfgAny.channels?.telegram?.outbound),
    )
    for (const queue of this.outboundQueues.values()) queue.close()
    this.outboundQueues.clear()
    this.menu = menuFromConfig(
      pickValue(cfgAny.menu, "channels.telegram.menu", cfgAny.channels?.telegram?.menu),
    )
    this.keyboardSent.clear()
    this.observationSink = (ctx as { observations?: ObservationSink }).observations ?? null
    this.flushTimer = setInterval(() => this.flushObservations(), OBSERVE_FLUSH_MS)
    this.flushTimer.unref()
    this.flushObservations()
    void this.loadIdentity()
    this.abort = new AbortController()
    this.poll = this.pollLoop(ctx, this.abort.signal)
    void this.poll.catch((error: unknown) => {
      ctx.log.error(`telegram: poll loop crashed — ${safeErrorLabel(error)}`)
    })
  }

  /** `getMe` once at start; a failure only costs group mention detection. */
  private async loadIdentity(): Promise<void> {
    try {
      const me = await this.call<{ id?: number; username?: string }>("getMe", {})
      if (typeof me.id === "number" && typeof me.username === "string" && me.username !== "") {
        this.identity = { id: me.id, username: me.username }
      }
    } catch (error) {
      this.ctx?.log.warn(`telegram: getMe failed — ${safeErrorLabel(error)}`)
    }
  }

  /** Stop long-polling but keep outbound alive for shutdown flushing. */
  stopIntake(): void {
    this.intakeStopped = true
    this.abort?.abort()
  }

  async stop(): Promise<void> {
    this.intakeStopped = true
    const poll = this.poll
    const abort = this.abort
    this.poll = null
    this.abort = null
    if (abort !== null) abort.abort()
    if (poll !== null) {
      await poll.catch(() => {})
    }
    for (const queue of this.outboundQueues.values()) queue.close()
    this.outboundQueues.clear()
    this.keyboardSent.clear()
    if (this.flushTimer !== null) clearInterval(this.flushTimer)
    this.flushTimer = null
    this.flushObservations()
    this.observationSink = null
    this.ctx = null
  }

  /** Write pending totals, and prune once a day. Never throws. */
  private flushObservations(): void {
    const sink = this.observationSink
    if (sink === null) return
    try {
      const today = dayOf(Date.now())
      if (today !== this.prunedDay) {
        sink.tgObservationPrune()
        this.prunedDay = today
      }
      const rows = this.observed.drain()
      if (rows.length === 0) return
      try {
        sink.tgObservationAdd(rows)
      } catch (error) {
        for (const row of rows) this.observed.merge(row)
        throw error
      }
    } catch (error) {
      this.ctx?.log.warn(`telegram: observation write failed — ${safeErrorLabel(error)}`)
    }
  }

  /** Observation is best-effort: it must never change what the adapter does. */
  private observe(build: () => Parameters<ObservationBuffer["add"]>[0]): void {
    try {
      this.observed.add(build())
    } catch {
      // Dropped on purpose.
    }
  }

  private observeCall(
    method: string,
    source: "gateway" | "bot",
    startedAt: number,
    error?: unknown,
  ): void {
    this.observe(() =>
      describeCall(method, {
        ok: error === undefined,
        source,
        durationMs: Date.now() - startedAt,
        ...(error === undefined
          ? {}
          : {
              ...(error instanceof TelegramApiError ? { errorCode: error.status } : {}),
              description: errorText(error),
            }),
      }),
    )
  }

  /** The missing-feature report over the retained days. */
  observationReport(): { ok: true; report: string } | { ok: false; error: string } {
    if (this.observationSink === null) {
      return { ok: false, error: "observation storage is not connected" }
    }
    this.flushObservations()
    try {
      return { ok: true, report: renderReport(summarize(this.observationSink.tgObservationRows())) }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  /**
   * One Bot API call on the bot's behalf: policy, the shared per-chat queue,
   * and a sanitised result. Never throws.
   */
  async botCall(method: unknown, params: unknown, room?: RoomRef): Promise<BotCallResult> {
    const caller =
      room === undefined || room.adapter !== "telegram"
        ? undefined
        : { chatId: room.channelRef, threadId: room.threadId, threadKind: room.threadKind }
    const verdict = classify(method, params, caller)
    const name = verdict.method
    if (verdict.decision === "blocked") {
      return { ok: false, method: name, error: verdict.reason, blocked: true }
    }
    if (this.ctx === null) return { ok: false, method: name, error: "telegram is not running" }
    const conflict = this.cardConflict(name, verdict.params)
    if (conflict !== null) {
      return { ok: false, method: name, error: conflict, blocked: true }
    }

    const chat = verdict.params.chat_id
    const chatId = typeof chat === "string" || typeof chat === "number" ? String(chat) : null
    const run = async (): Promise<unknown> => await this.call<unknown>(name, verdict.params, "bot")
    const label = verdict.known ? name : "unknown"
    try {
      let result: unknown
      if (/^get/i.test(name)) {
        result = await run()
      } else {
        if (/^send(MessageDraft|RichMessageDraft|ChatAction)$/.test(name) && !this.claimAiAction(chatId ?? "")) {
          return { ok: false, method: name, error: "draft and chat-action budget spent; try later" }
        }
        const kind = /^(edit|stop)/.test(name)
          ? "edit"
          : /^send(Photo|LivePhoto|Audio|Document|Video|Animation|VideoNote|MediaGroup|PaidMedia)$/.test(name)
            ? "file"
            : "send"
        result = await this.botOutbound(chatId ?? "bot-api").schedule(kind, `bot ${label}`, run, undefined, true)
      }
      // A bot keyboard replaced the gateway's menu; the next plain send restores it.
      const markup = verdict.params.reply_markup
      if (isRecord(markup) && (markup.keyboard !== undefined || markup.remove_keyboard !== undefined)) {
        this.keyboardSent.delete(String(chatId))
      }
      this.ctx?.log.info(`telegram: bot api ${label} ok`)
      return {
        ok: true,
        method: name,
        known: verdict.known,
        result: sanitizeResult(name, result, this.token),
      }
    } catch (error) {
      this.ctx?.log.info(`telegram: bot api ${label} failed`)
      return {
        ok: false,
        method: name,
        error: scrubText(errorText(error), this.token),
        ...(error instanceof TelegramApiError ? { errorCode: error.status } : {}),
      }
    }
  }

  /** The serial outbound pump for one chat (created on first use). */
  private outbound(chatId: string): ChatOutbound {
    let queue = this.outboundQueues.get(chatId)
    if (queue === undefined) {
      const ctx = this.ctx
      queue = new ChatOutbound(chatId, this.outboundLimits, (message) => {
        ctx?.log.warn(message)
      })
      this.outboundQueues.set(chatId, queue)
    }
    return queue
  }

  /** Bot calls get their own queue: their limits never delay gateway replies. */
  private botOutbound(chatId: string): ChatOutbound {
    const key = `bot:${chatId}`
    let queue = this.outboundQueues.get(key)
    if (queue === undefined) {
      const ctx = this.ctx
      queue = new ChatOutbound(chatId, this.outboundLimits, (message) => {
        ctx?.log.warn(message)
      })
      this.outboundQueues.set(key, queue)
    }
    return queue
  }

  /**
   * Rename the topic a lane lives in (`editForumTopic`). Works for forum
   * supergroups and Bot-API private-chat topics; Telegram rejects it for the
   * General topic and for non-forum chats, so failures are the caller's to
   * swallow. The name is whitespace-collapsed and capped at Telegram's 128.
   */
  async renameTopic(room: RoomRef, name: string): Promise<void> {
    const thread = Number(room.threadId)
    if (!Number.isFinite(thread) || thread <= 1) {
      throw new Error("telegram: renameTopic needs a topic lane")
    }
    const clean = String(name ?? "").replace(/\s+/g, " ").trim()
    if (clean === "") throw new Error("telegram: renameTopic needs a name")
    const capped = clean.length > 128 ? `${clean.slice(0, 127)}…` : clean
    await this.call("editForumTopic", {
      chat_id: room.channelRef,
      message_thread_id: thread,
      name: capped,
    })
  }

  async createTopic(room: RoomRef, name: string): Promise<RoomRef> {
    const clean = String(name ?? "").replace(/\s+/g, " ").trim() || "Side question"
    const made = await this.call<{ message_thread_id: number }>("createForumTopic", {
      chat_id: room.channelRef,
      name: clean.length > 128 ? `${clean.slice(0, 127)}…` : clean,
    })
    return { ...room, threadId: String(made.message_thread_id), threadKind: "forum" }
  }

  /** `t.me/<bot>/<topic>` opens a private chat's topic, `t.me/<bot>` the chat. */
  laneLink(room: RoomRef): string | undefined {
    if (this.identity === null || room.kind !== "dm") return undefined
    const base = `https://t.me/${this.identity.username}`
    return room.threadId === undefined ? base : `${base}/${room.threadId}`
  }

  /**
   * Publish the "/" menu via `setMyCommands` (scope: default — private chats
   * and the Menu button). Telegram only accepts lowercase letters, digits and
   * underscore, 1–32 chars for a name, 3–256 for a description, at most 100
   * commands; anything else is dropped here rather than 400-ing the whole
   * batch. Never throws (§ kit: a menu failure is not an ingress failure).
   */
  async setCommands(commands: readonly CommandEntry[]): Promise<void> {
    const ctx = this.ctx
    if (ctx === null) return

    const NAME = /^[a-z0-9_]{1,32}$/
    const seen = new Set<string>()
    const list: Array<{ command: string; description: string }> = []
    for (const entry of commands) {
      const name = typeof entry.name === "string" ? entry.name.trim().toLowerCase() : ""
      if (!NAME.test(name) || seen.has(name)) continue
      const raw = typeof entry.description === "string" ? entry.description.replace(/\s+/g, " ").trim() : ""
      const description = raw.length < 3 ? name : raw.length > 256 ? `${raw.slice(0, 255)}…` : raw
      seen.add(name)
      list.push({ command: name, description })
      if (list.length >= 100) break
    }
    if (list.length === 0) return

    try {
      await this.call("setMyCommands", { commands: list, scope: { type: "default" } })
      ctx.log.info(`telegram: command menu published (${list.length} commands)`)
    } catch (error) {
      ctx.log.warn(`telegram: command menu publish failed — ${safeErrorLabel(error)}`)
    }
  }

  async send(room: RoomRef, out: OutMessage): Promise<SendResult> {
    // Models write Markdown; Telegram's MarkdownV2 rejects a message on one
    // stray character, so render to balanced HTML instead. Progress-log blocks
    // have their own literal renderer (never block Markdown).
    const rendered =
      CAPS.markdown === "none"
        ? out.text
        : out.blocks !== undefined
          ? blocksToTelegramHtml(out.blocks)
          : toTelegramHtml(out.text)
    const payload: Record<string, unknown> = {
      chat_id: room.channelRef,
      text: rendered,
    }
    if (CAPS.markdown !== "none" && rendered !== "") payload.parse_mode = "HTML"
    if (out.silent === true) payload.disable_notification = true

    // Lane routing: messages must land in the topic they belong to. Telegram
    // rejects `message_thread_id` on edits, and rejects thread id 1 (the
    // General topic) for chat actions — hence the asymmetry further down.
    const thread = threadParams(room)
    if (thread !== undefined) Object.assign(payload, thread)

    if (out.replyTo !== undefined) {
      const replyId = Number(out.replyTo.id)
      if (Number.isFinite(replyId)) payload.reply_to_message_id = replyId
    }

    const buttonRows: readonly (readonly OutButton[])[] | undefined =
      out.buttonRows !== undefined
        ? out.buttonRows
        : out.buttons !== undefined
          ? out.buttons.map((button) => [button])
          : undefined
    const keyboard = inlineKeyboard(buttonRows)
    let attachedMenu = false
    if (keyboard !== undefined) {
      payload.reply_markup = { inline_keyboard: keyboard }
    } else if (this.menu !== null && !this.keyboardSent.has(room.channelRef)) {
      // `reply_markup` is a union: a message carries inline *or* reply buttons.
      // The menu only needs establishing once per chat — after that clients
      // keep it visible (is_persistent) — so attach it to the first plain send.
      this.keyboardSent.add(room.channelRef)
      attachedMenu = true
      payload.reply_markup = {
        keyboard: this.menu.map((row) => row.map((label) => ({ text: label }))),
        is_persistent: true,
        resize_keyboard: true,
      }
    }

    const plainText = out.blocks !== undefined ? out.text : toPlainText(out.text)
    try {
      // The queue owns rate caps and 429 retry_after, so one throttled send
      // waits and lands instead of failing the turn (§3).
      const result = await this.outbound(room.channelRef).schedule(
        "send",
        `sendMessage ${room.channelRef}`,
        async () => await this.sendWithFallback(payload, plainText),
      )
      const id = String((result as TgSendMessageResult).message_id)
      if (keyboard !== undefined) this.rememberCard(room.channelRef, id)
      return { ok: true, ref: { id, chat: room.channelRef } }
    } catch (error) {
      if (attachedMenu) this.keyboardSent.delete(room.channelRef)
      return { ok: false, error: safeErrorLabel(error) }
    }
  }

  private rememberCard(chatId: string, messageId: string): void {
    this.cards.add(`${chatId} ${messageId}`)
    if (this.cards.size <= CARD_MEMORY) return
    const oldest = this.cards.values().next().value
    if (oldest !== undefined) this.cards.delete(oldest)
  }

  /**
   * A change, deletion, copy or forward must not touch a gateway card. Ids
   * Telegram parses leniently ("101x", 2^32+101, 2^64+7) are refused outright.
   */
  private cardConflict(method: string, params: Record<string, unknown>): string | null {
    if (!/^(edit|delete|copy|forward|stop)/i.test(method)) return null
    const copied = /^(copy|forward)/i.test(method)
    const entries = Object.entries(params)
    const sources: string[] = []
    const ids: number[] = []
    for (const [key, value] of entries) {
      const name = key.toLowerCase()
      if (name === "chat_id" || name === "from_chat_id") {
        const chat = canonicalChatId(value)
        if (chat === null) return "chat id is not a canonical integer or @username"
        if (name === (copied ? "from_chat_id" : "chat_id")) sources.push(chat)
      } else if (name === "message_ids") {
        const list = canonicalMessageIds(value)
        if (list === null) return "message_ids is not a list of canonical integers"
        ids.push(...list)
      } else if (name === "message_id" || name === "ephemeral_message_id") {
        const id = canonicalMessageId(value)
        if (id === null) return `${name} is not a canonical integer`
        ids.push(id)
      } else if (
        // User ids, and topics named after them, exceed 32 bits.
        name === "message_thread_id" ||
        name === "direct_messages_topic_id" ||
        name === "user_id" ||
        name === "story_id"
      ) {
        if (canonicalInteger(value) === null) return `${name} is not a canonical integer`
      }
    }
    if (sources.length === 0 || ids.length === 0) return null
    const hit = [...this.cards].some((card) => {
      const [cardChat, cardId] = card.split(" ")
      if (!ids.includes(Number(cardId))) return false
      return sources.some((source) => {
        const exact = /^-?[1-9]\d*$/.test(source)
        return !exact || cardChat === source
      })
    })
    return hit ? "that message is one of the gateway's own cards" : null
  }

  /**
   * One `sendMessage` plus the plain-text safety net: a parser rejection must
   * cost formatting, not the message. A 429 is NOT retried here — the outbound
   * queue owns that, so its cooldown is shared by every lane in the chat.
   */
  private async sendWithFallback(
    payload: Record<string, unknown>,
    plainText: string,
  ): Promise<TgSendMessageResult> {
    try {
      return await this.call<TgSendMessageResult>("sendMessage", payload)
    } catch (error) {
      if (error instanceof TelegramApiError && /entit|parse/i.test(error.message)) {
        this.ctx?.log.warn(`telegram: HTML rejected, resending as plain text: ${safeErrorLabel(error)}`)
        // Strip the Markdown too: raw `**`/backticks are worse than plain prose.
        // Blocks already pass their joined literal text as `plainText`.
        const plain: Record<string, unknown> = { ...payload, text: plainText }
        delete plain.parse_mode
        return await this.call<TgSendMessageResult>("sendMessage", plain)
      }
      throw error
    }
  }

  /**
   * Edit one message. Coalescing (same chat + message) and 429 backoff live in
   * the per-chat queue. A final failure is rethrown so the renderer can re-send
   * the text as a new message; it is still never a failed turn.
   */
  async edit(room: RoomRef, ref: MsgRef, text: string, opts?: EditOptions): Promise<void> {
    const rendered =
      CAPS.markdown === "none"
        ? text
        : opts?.blocks !== undefined
          ? blocksToTelegramHtml(opts.blocks)
          : toTelegramHtml(text)
    const payload: Record<string, unknown> = {
      chat_id: room.channelRef,
      message_id: Number(ref.id),
      text: rendered,
    }
    if (CAPS.markdown !== "none" && rendered !== "") payload.parse_mode = "HTML"
    const keyboard = inlineKeyboard(opts?.buttonRows)
    if (keyboard !== undefined) payload.reply_markup = { inline_keyboard: keyboard }
    const plainText = opts?.blocks !== undefined ? text : toPlainText(text)
    const key = `edit:${room.channelRef}:${ref.id}`
    try {
      await this.outbound(room.channelRef).schedule(
        "edit",
        `editMessageText ${ref.id}`,
        async () => {
          try {
            await this.call("editMessageText", payload)
          } catch (error) {
            // Re-editing identical content is a no-op, not a failure.
            if (error instanceof TelegramApiError && /message is not modified/i.test(error.message)) {
              return
            }
            if (error instanceof TelegramApiError && /entit|parse/i.test(error.message)) {
              this.ctx?.log.warn(`telegram: HTML edit rejected, retrying as plain text: ${safeErrorLabel(error)}`)
              const plain: Record<string, unknown> = { ...payload, text: plainText }
              delete plain.parse_mode
              await this.call("editMessageText", plain)
              return
            }
            throw error
          }
        },
        key,
      )
    } catch (error) {
      // Observable failure: the renderer catches this and sends the text as a
      // new message. Log once here, then rethrow.
      const label = safeErrorLabel(error)
      this.ctx?.log.warn(`telegram: edit failed — ${label}`)
      throw error instanceof TelegramApiError ? new TelegramApiError(error.status, label) : new Error(label)
    }
  }

  /** One reaction on a message; an empty emoji clears it. */
  async react(room: RoomRef, ref: MsgRef, emoji: string): Promise<void> {
    if (!/^\d+$/.test(ref.id)) return
    await this.call("setMessageReaction", {
      chat_id: room.channelRef,
      message_id: Number(ref.id),
      reaction: emoji === "" ? [] : [{ type: "emoji", emoji }],
    })
  }

  async remove(room: RoomRef, ref: MsgRef): Promise<void> {
    try {
      await this.call("deleteMessage", {
        chat_id: room.channelRef,
        message_id: Number(ref.id),
      })
    } catch (error) {
      // Only "already gone" counts as a successful delete. Any other refusal
      // (permissions, uneditable/too old message, chat restrictions) must
      // reach the renderer so it can shrink the activity instead of leaking it.
      if (
        error instanceof TelegramApiError &&
        error.status === 400 &&
        /message to delete not found/i.test(error.message)
      ) {
        return
      }
      throw error
    }
  }

  typing(room: RoomRef, on: boolean): Promise<void> {
    if (!on) return Promise.resolve()
    const ctx = this.ctx
    if (ctx === null) return Promise.resolve()
    // Typing and drafts share one budget; a skipped tick is invisible.
    if (!this.claimAiAction(room.channelRef)) return Promise.resolve()
    const payload: Record<string, unknown> = {
      chat_id: room.channelRef,
      action: "typing",
    }
    // sendChatAction accepts the lane for forum threads (but rejects the
    // General topic's id 1) and for Bot-API direct-message topics.
    const thread = threadParams(room)
    if (thread !== undefined && (thread.message_thread_id ?? 0) !== 1) Object.assign(payload, thread)
    // Fire-and-forget: typing is cosmetic and must never block a reply.
    void this.call("sendChatAction", payload).catch((error: unknown) => {
      ctx.log.warn(`telegram: sendChatAction failed — ${safeErrorLabel(error)}`)
    })
    return Promise.resolve()
  }

  async fetchFile(ref: FileRef): Promise<Blob> {
    const result = await this.call<TgGetFileResult>("getFile", { file_id: ref.id })
    const filePath = typeof result.file_path === "string" ? result.file_path : ""
    if (filePath === "") {
      throw new Error(`telegram: getFile returned no file_path for ${ref.id}`)
    }

    let response: Response
    try {
      response = await this.http()(
        `${this.apiBase}/file/bot${this.token}/${filePath}`,
        { method: "GET" },
      )
    } catch (error) {
      throw this.scrubTokenError(error)
    }
    if (!response.ok) {
      throw new TelegramApiError(
        response.status,
        `telegram: file download failed with HTTP ${response.status}`,
      )
    }
    // The bytes are the truth; the type is resolved from the declared ref,
    // then the path extension, then the response header. An attachment is never
    // handed back as a typeless blob even when the CDN says octet-stream.
    const bytes = await response.arrayBuffer()
    const type =
      usableMime(ref.mime) ??
      mimeFromFilePath(filePath) ??
      usableMime(response.headers.get("content-type")) ??
      "application/octet-stream"
    return new Blob([bytes], { type })
  }

  /**
   * Upload one file or inline media (`sendPhoto` / `sendAudio` / `sendVideo` /
   * `sendDocument`).
   *
   * `kind` picks the inline method (photo/audio/video) and an absent kind posts
   * a document. Multipart so the bytes go up as-is. The caption is sent
   * **plain** (no `parse_mode`) so no entity can 400 the upload, and is clipped
   * to Telegram's 1024-character limit. Lane routing mirrors `send`, reusing
   * `threadParams` so a file lands in its topic. Never throws: failures come
   * back as `{ok:false, error}` so a turn can report them.
   */
  async sendFile(room: RoomRef, file: OutFile): Promise<SendResult> {
    const method =
      file.kind === "photo"
        ? "sendPhoto"
        : file.kind === "audio"
          ? "sendAudio"
          : file.kind === "video"
            ? "sendVideo"
            : "sendDocument"
    const field =
      file.kind === "photo"
        ? "photo"
        : file.kind === "audio"
          ? "audio"
          : file.kind === "video"
            ? "video"
            : "document"

    // Rebuilt per attempt: a request body is consumed once, so a retry needs
    // a fresh FormData (and a fresh Blob over the same bytes).
    const build = (): FormData => {
      const form = new FormData()
      form.set("chat_id", room.channelRef)
      const thread = threadParams(room)
      if (thread !== undefined) {
        for (const [key, value] of Object.entries(thread)) form.set(key, String(value))
      }
      const caption = typeof file.caption === "string" ? file.caption : ""
      if (caption !== "") form.set("caption", clampCaption(caption))
      // Copy into an ArrayBuffer-backed view: BlobPart rejects a
      // SharedArrayBuffer-backed Uint8Array (TS 5.7 generic buffers). The copy
      // is one allocation per upload and keeps the caller's bytes untouched.
      const bytes = new Uint8Array(file.data)
      form.set(field, new Blob([bytes], { type: file.mime }), file.filename)
      return form
    }

    try {
      const result = await this.outbound(room.channelRef).schedule(
        "file",
        `${method} ${room.channelRef}`,
        async () => await this.callMultipart<TgSendMessageResult>(method, build()),
      )
      return {
        ok: true,
        ref: { id: String((result as TgSendMessageResult).message_id), chat: room.channelRef },
      }
    } catch (error) {
      return { ok: false, error: safeErrorLabel(error) }
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Telegram meters `sendMessageDraft` and `sendChatAction` **together**, per
   * chat: 20 calls in 5 s and 40 in 30 s. A frame that would exceed either
   * window is skipped locally — the next frame or the final send supersedes
   * it — instead of provoking a FLOOD_WAIT (Hermes' model, #133842).
   */
  private claimAiAction(chatId: string): boolean {
    const now = Date.now()
    const recent = (this.aiActionCalls.get(chatId) ?? []).filter((at) => now - at < 30_000)
    const last5s = recent.filter((at) => now - at < 5_000).length
    if (last5s >= 20 || recent.length >= 40) {
      this.aiActionCalls.set(chatId, recent)
      return false
    }
    recent.push(now)
    this.aiActionCalls.set(chatId, recent)
    return true
  }

  /** Stream a preview (`sendMessageDraft`); budget-gated, never throws. */
  async draft(room: RoomRef, draftId: number, text: string): Promise<void> {
    // Under pressure (a 429 cooldown on this chat) the ephemeral path is the
    // first thing to go: the renderer falls back to send+edit for the segment.
    const queue = this.outbound(room.channelRef)
    if (queue.coolingDown()) {
      throw new TelegramPressureError(`draft skipped: chat ${room.channelRef} is cooling down`)
    }
    const rendered = text === "" ? "" : toTelegramHtml(text)
    // A preview is cosmetic: skipping one beats a rejected draft (HTML
    // expansion can push a 4000-char window past the 4096 limit).
    if (rendered.length > 4096) return
    // Claim after the local skips, so a skipped frame spends no budget slot.
    if (!this.claimAiAction(room.channelRef)) return
    const payload: Record<string, unknown> = {
      chat_id: room.channelRef,
      draft_id: draftId,
      text: rendered,
      // Bot API 10.3: show the user a stop button on the draft; pressing it
      // sends a `stopped_message_generation` update (mapped to `/stop`).
      can_stop: true,
    }
    if (rendered !== "") payload.parse_mode = "HTML"
    // DM topics accept the thread on drafts (verified against the live API),
    // so the preview lands in the same lane as the final message.
    const thread = Number(room.threadId)
    if (Number.isFinite(thread) && thread > 1) payload.message_thread_id = thread
    try {
      await this.call("sendMessageDraft", payload)
    } catch (error) {
      const retryAfter = retryAfterSeconds(error)
      if (retryAfter !== null) {
        queue.noteRateLimit(retryAfter, "sendMessageDraft")
        throw new TelegramPressureError(`draft rate-limited for ${retryAfter}s`)
      }
      throw error
    }
  }

  private http(): typeof fetch {
    if (this.ctx === null) throw new Error("telegram adapter: not started")
    return this.ctx.fetch
  }

  private async call<T>(
    method: string,
    payload: unknown,
    source: "gateway" | "bot" = "gateway",
  ): Promise<T> {
    return await this.request<T>(method, source, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
  }

  /** Multipart variant of `call`: no content-type header, fetch sets the boundary. */
  private async callMultipart<T>(method: string, form: FormData): Promise<T> {
    return await this.request<T>(method, "gateway", { method: "POST", body: form })
  }

  private async request<T>(method: string, source: "gateway" | "bot", init: RequestInit): Promise<T> {
    const startedAt = Date.now()
    try {
      const response = await this.http()(`${this.apiBase}/bot${this.token}/${method}`, init)
      const result = await this.parse<T>(response)
      this.observeCall(method, source, startedAt)
      return result
    } catch (error) {
      this.observeCall(method, source, startedAt, error)
      throw this.scrubTokenError(error)
    }
  }

  /** A fetch exception may quote the request URL, token included. */
  private scrubTokenError(error: unknown): unknown {
    if (this.token === "") return error
    const text = errorText(error)
    if (!text.includes(this.token)) return error
    const scrubbed = scrubText(text, this.token)
    if (error instanceof TelegramApiError) return new TelegramApiError(error.status, scrubbed)
    const safe = new Error(scrubbed)
    safe.name = error instanceof Error ? error.name : "Error"
    return safe
  }

  private async parse<T>(response: Response): Promise<T> {
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      body = null
    }

    const record = isRecord(body) ? body : null
    if (!response.ok || record === null || record.ok !== true) {
      const description =
        record !== null && typeof record.description === "string"
          ? record.description
          : `telegram: HTTP ${response.status}`
      throw new TelegramApiError(response.status, description)
    }
    return record.result as T
  }

  private async pollLoop(ctx: AdapterCtx, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let updates: TgUpdate[]
      try {
        updates = await this.getUpdates(signal)
      } catch (error) {
        if (signal.aborted || isAbortError(error)) return
        // Successful polls are not recorded: they would only be noise.
        this.observeCall("getUpdates", "gateway", Date.now(), error)

        const status = error instanceof TelegramApiError ? error.status : 0
        if (status === 409) {
          // Another poller holds the webhook/getUpdates slot. Not fatal.
          ctx.log.warn("telegram: getUpdates returned 409 conflict — continuing")
          continue
        }

        ctx.log.warn(`telegram: getUpdates failed (${safeErrorLabel(error)}) — retrying in 5s`)
        await this.sleep(ERROR_BACKOFF_MS, signal)
        continue
      }

      if (signal.aborted) return

      for (const update of updates) {
        if (typeof update.update_id === "number" && update.update_id >= this.offset) {
          this.offset = update.update_id + 1
        }
        if (signal.aborted) return
        // Wait for durable acceptance before the next getUpdates confirms
        // this offset at Telegram. An update accepted just before SIGTERM is
        // therefore left unconfirmed and redelivered on the next boot.
        await this.dispatch(ctx, update, signal)
        if (signal.aborted) return
      }
    }
  }

  private async getUpdates(signal: AbortSignal): Promise<TgUpdate[]> {
    const url =
      `${this.apiBase}/bot${this.token}/getUpdates` +
      `?offset=${this.offset}&timeout=${LONG_POLL_SECONDS}`
    const response = await this.http()(url, { method: "GET", signal })
    const result = await this.parse<unknown>(response)
    if (!Array.isArray(result)) return []
    return result.filter(isUpdate)
  }

  private async dispatch(ctx: AdapterCtx, update: TgUpdate, signal: AbortSignal): Promise<void> {
    let inbound: Inbound | null
    try {
      inbound = mapUpdate(update, this.identity)
    } catch (error) {
      ctx.log.error(`telegram: could not map update ${update.update_id} — ${safeErrorLabel(error)}`)
      this.observe(() => ({ ...describeUpdate(update, false), failed: true }))
      return
    }
    const handled = inbound !== null
    this.observe(() => describeUpdate(update, handled))
    if (inbound === null) return
    // Buttons spin until acknowledged; acknowledge before the router sees the
    // callback so a slow turn never leaves a dead spinner in the chat.
    const query = update.callback_query
    if (query !== undefined) {
      // The toast is best-effort: a failed ack must never lose the inbound.
      void this.call("answerCallbackQuery", { callback_query_id: query.id, text: "✓" }).catch(
        (error: unknown) => {
          ctx.log.warn(`telegram: answerCallbackQuery failed — ${safeErrorLabel(error)}`)
        },
      )
    }
    try {
      const result = ctx.onInbound(inbound) as unknown
      if (result !== null && typeof result === "object" && "then" in result) {
        const accepted = Promise.resolve(result as PromiseLike<unknown>).catch((error: unknown) => {
          ctx.log.error(`telegram: onInbound failed — ${safeErrorLabel(error)}`)
        })
        let timer: ReturnType<typeof setTimeout> | undefined
        const aborted = new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          const onAbort = (): void => {
            timer = setTimeout(resolve, 0)
          }
          signal.addEventListener("abort", onAbort, { once: true })
          void accepted.finally(() => {
            signal.removeEventListener("abort", onAbort)
            if (timer !== undefined) clearTimeout(timer)
          })
        })
        await Promise.race([accepted, aborted])
        if (timer !== undefined) clearTimeout(timer)
      }
    } catch (error) {
      ctx.log.error(`telegram: onInbound threw — ${safeErrorLabel(error)}`)
    }
  }

  /** Abortable sleep, so `stop()` is not stuck behind a 5 s retry pause. */
  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve()
        return
      }
      let timer: ReturnType<typeof setTimeout> | null = null
      const done = (): void => {
        if (timer !== null) clearTimeout(timer)
        signal.removeEventListener("abort", done)
        resolve()
      }
      timer = setTimeout(done, ms)
      signal.addEventListener("abort", done, { once: true })
    })
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

function isUpdate(value: unknown): value is TgUpdate {
  return isRecord(value) && typeof value.update_id === "number"
}
