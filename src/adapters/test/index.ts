/**
 * Test channel adapter — a rehearsal platform for the adapter kit.
 *
 * Source of truth: `docs/CONTRACTS.md` §2 (adapter kit + degradation map).
 *
 * This is a *real* adapter (id `test`) that implements the full kit surface and
 * simulates a messaging platform with tunable fault knobs, so the team can tell
 * "Telegram's fault" from "ours": latency, jitter, drops, duplicates, send and
 * edit rate limits, 429 retry-after, edit-mode degradation and scripted
 * failures. Every knob is data (`knobs.ts`); nothing is hardcoded here.
 *
 * Safety:
 * - `start()` refuses unless `channels.test.enabled === true`. The live gateway
 *   runs the main checkout's `dist/`, which never contains this worktree module;
 *   even if it did, the adapter would stay down without that config.
 * - The optional web console binds 127.0.0.1 only and is off by default.
 * - Dedupe stays the gateway's job; the adapter only offers `injectInbound()`,
 *   which feeds `AdapterCtx.onInbound` exactly like a real poller would.
 */

import type {
  Adapter,
  AdapterCtx,
  Caps,
  CommandEntry,
  FileRef,
  Inbound,
  MsgRef,
  OutFile,
  OutMessage,
  RoomRef,
  SendResult,
} from "../kit.js"
import { splitForCaps } from "../kit.js"
import { toTelegramHtml } from "../telegram/format.js"
import { startConsole, type ConsoleHandle } from "./console.js"
import {
  cloneKnobs,
  defaultSettings,
  isRecord,
  mergeSettings,
  type FailureInjection,
  type Knobs,
  type Settings,
} from "./knobs.js"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_EVENTS = 500
const MAX_MESSAGES = 200
/** Retry-after is honoured, but a runaway value cannot wedge a test forever. */
const MAX_RETRY_AFTER_MS = 30_000
const DEFAULT_OWNER = "test-owner"
const DEFAULT_CHANNEL = "console-room"

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Deliberately ref'd: an awaited delay must keep the process alive.
    setTimeout(resolve, ms)
  })
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function roomLabel(room: RoomRef): string {
  const thread = room.threadId === undefined ? "" : `:t${room.threadId}`
  return `${room.channelRef}${thread}`
}

function fileRefOf(value: unknown): FileRef | undefined {
  if (!isRecord(value)) return undefined
  const id = asString(value.id) ?? `test-file-${Math.random().toString(16).slice(2, 10)}`
  const ref: FileRef = { id }
  if (asString(value.mime) !== undefined) ref.mime = asString(value.mime)
  if (typeof value.size === "number" && Number.isFinite(value.size) && value.size >= 0) {
    ref.size = value.size
  }
  if (asString(value.name) !== undefined) ref.name = asString(value.name)
  return ref
}

class PlatformError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "PlatformError"
    this.status = status
  }
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

interface AdapterEvent {
  seq: number
  at: number
  dir: "in" | "out"
  type: string
  text?: string
  room?: string
  ref?: string
  draftId?: number
  file?: FileRef
  mentionsBot?: boolean
  detail?: string
}

interface DeliveredMessage {
  ref: MsgRef
  room: RoomRef
  text: string
  at: number
  editedAt?: number
  edits: number
  buttons?: OutMessage["buttons"]
  kind: "text" | "file"
  file?: string
  /** Telegram-rendered preview, computed for the console only. */
  html?: string
  /** How many messages the text would occupy at the current maxLen. */
  chunks?: number
}

export interface AdapterStats {
  calls: number
  sends: number
  editsRequested: number
  editsApplied: number
  editsIgnored: number
  drafts: number
  removes: number
  files: number
  retries: number
  rateLimited: number
  droppedInbound: number
  duplicatedInbound: number
  droppedOutbound: number
  duplicatedOutbound: number
  failuresFired: number
  failed: number
}

export interface InboundResult {
  inbound: Inbound
  /** False when a drop knob swallowed it (or the adapter was not started). */
  delivered: boolean
  /** True when a duplicate knob fed the same Inbound twice. */
  duplicated: boolean
}

interface PendingEdit {
  room: RoomRef
  ref: MsgRef
  text: string
  waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>
  timer?: ReturnType<typeof setTimeout>
}

// ---------------------------------------------------------------------------
// Config section
// ---------------------------------------------------------------------------

/**
 * Accept both shapes the gateway/tests use: a `Config` instance exposing
 * `get("channels.test")`, or a plain object (`{channels:{test:{…}}}` or the
 * section itself). Missing/None means disabled — never enabled by accident.
 */
function sectionFromConfig(cfg: unknown): Record<string, unknown> {
  if (isRecord(cfg) && typeof cfg.get === "function") {
    const value = (cfg.get as (path: string) => unknown)("channels.test")
    return isRecord(value) ? value : {}
  }
  if (isRecord(cfg)) {
    const channels = isRecord(cfg.channels) ? cfg.channels : undefined
    if (channels !== undefined && isRecord(channels.test)) return channels.test
    return cfg
  }
  return {}
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class TestAdapter implements Adapter {
  readonly id = "test"

  private capsValue: Caps
  private knobs: Knobs
  private ctx: AdapterCtx | null = null
  private started = false
  private startedAt: number | null = null
  private console: ConsoleHandle | null = null

  private readonly events: AdapterEvent[] = []
  private readonly messages = new Map<string, DeliveredMessage>()
  /** Real bytes uploaded from the console, keyed by the FileRef id. */
  private readonly uploads = new Map<string, { bytes: Uint8Array; mime: string; name: string }>()
  private uploadSeq = 0
  private readonly pendingEdits = new Map<string, PendingEdit>()
  private readonly draftBuffers = new Map<number, string>()

  private eventSeq = 0
  private outSeq = 0
  private inboundSeq = 0
  private calls = 0
  private lastOutRef: MsgRef | null = null
  private failureByCall = new Map<number, FailureInjection>()

  private readonly sendWindow: number[] = []
  private readonly editWindow: number[] = []

  private readonly counters: AdapterStats = {
    calls: 0,
    sends: 0,
    editsRequested: 0,
    editsApplied: 0,
    editsIgnored: 0,
    drafts: 0,
    removes: 0,
    files: 0,
    retries: 0,
    rateLimited: 0,
    droppedInbound: 0,
    duplicatedInbound: 0,
    droppedOutbound: 0,
    duplicatedOutbound: 0,
    failuresFired: 0,
    failed: 0,
  }

  // Optional methods are installed only when their cap is on, so
  // `contractTest` stays honest for every caps combination.
  react?: Adapter["react"]
  fetchFile?: Adapter["fetchFile"]
  sendFile?: Adapter["sendFile"]
  typing?: Adapter["typing"]
  draft?: Adapter["draft"]

  constructor(settings?: unknown) {
    const base = defaultSettings()
    const merged = settings === undefined ? base : mergeSettings(base, settings)
    this.capsValue = merged.caps
    this.knobs = merged.knobs
    this.rebuildFailureMap()
    this.syncOptionalMethods()
  }

  get caps(): Caps {
    return this.capsValue
  }

  // -- lifecycle ------------------------------------------------------------

  async start(ctx: AdapterCtx): Promise<void> {
    if (this.started) throw new Error("test adapter: already started")
    const section = sectionFromConfig(ctx.cfg)
    if (section.enabled !== true) {
      throw new Error(
        "test adapter: disabled — set channels.test.enabled=true in a throwaway config " +
          "(this adapter must never run as a live channel)",
      )
    }

    this.applySettings(section)
    this.ctx = ctx
    this.started = true
    this.startedAt = Date.now()
    this.log("info", `test adapter started (edit=${String(this.capsValue.edit)}, console=${String(this.knobs.console.enabled)})`)

    if (this.knobs.console.enabled) {
      try {
        this.console = await startConsole(
          {
            snapshot: () => this.snapshot(),
            update: (partial) => this.configure(partial),
            inbound: (input) => this.injectInbound(input),
            logs: (limit) => this.logs(limit),
            trace: () => this.trace(),
            upload: (input) => this.injectUpload(input),
            callback: (value) => this.injectCallback(value),
          },
          {
            port: this.knobs.console.port,
            log: {
              info: (msg) => this.log("info", msg),
              warn: (msg) => this.log("warn", msg),
            },
          },
        )
      } catch (error) {
        this.started = false
        this.ctx = null
        throw new Error(`test adapter: console failed to bind: ${messageOf(error)}`)
      }
      this.log("info", `test console: ${this.console.url}`)
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return
    this.started = false
    try {
      await this.settle()
    } finally {
      const consoleHandle = this.console
      this.console = null
      if (consoleHandle !== null) {
        try {
          await consoleHandle.close()
        } catch (error) {
          this.log("warn", `console close failed: ${messageOf(error)}`)
        }
      }
      this.ctx = null
    }
  }

  // -- live configuration ---------------------------------------------------

  /** Merge a partial settings object (console/tests); returns the new view. */
  configure(partial: unknown): ReturnType<TestAdapter["snapshot"]> {
    this.applySettings(partial)
    this.log("info", "test adapter knobs updated")
    return this.snapshot()
  }

  snapshot(): {
    id: string
    enabled: boolean
    startedAt: number | null
    caps: Caps
    knobs: Knobs
    stats: AdapterStats
    messages: DeliveredMessage[]
    events: AdapterEvent[]
  } {
    return {
      id: this.id,
      enabled: this.started,
      startedAt: this.startedAt,
      caps: { ...this.capsValue },
      knobs: cloneKnobs(this.knobs),
      stats: { ...this.counters, calls: this.calls },
      messages: [...this.messages.values()]
        .map((message) => ({
          ...message,
          room: { ...message.room },
          ref: { ...message.ref },
          html: toTelegramHtml(message.text),
          chunks: splitForCaps(message.text, this.capsValue.maxLen).length,
        }))
        .sort((a, b) => a.at - b.at)
        .slice(-MAX_MESSAGES),
      events: this.events.slice(-MAX_EVENTS),
    }
  }

  stats(): AdapterStats {
    return { ...this.counters, calls: this.calls }
  }

  /** Latest delivered message ref, for a composer/scenario that wants to edit. */
  lastRef(): MsgRef | null {
    return this.lastOutRef === null ? null : { ...this.lastOutRef }
  }

  /** URL of the localhost console, or null when it is not running. */
  consoleUrl(): string | null {
    return this.console?.url ?? null
  }

  /** All delivered messages, oldest first, with edits already applied. */
  deliveredMessages(): DeliveredMessage[] {
    return [...this.messages.values()].sort((a, b) => a.at - b.at)
  }

  /** The user-visible channel transcript (final text per message). */
  transcript(): string {
    return this.deliveredMessages()
      .map((message) => message.text)
      .join("\n---\n")
  }

  // -- inbound synthesis ----------------------------------------------------

  /**
   * Build a normalized `Inbound` and feed it through `AdapterCtx.onInbound`
   * exactly like a real poller would. Used by the web console and scenarios.
   */
  injectInbound(input: Record<string, unknown>): InboundResult {
    if (this.ctx === null) throw new Error("test adapter: injectInbound before start()")

    const id = asString(input.id) ?? `test-in-${++this.inboundSeq}`
    const channel = asString(input.channel) ?? DEFAULT_CHANNEL
    const text = typeof input.text === "string" ? input.text : ""
    const file = fileRefOf(input.file)

    const room = this.roomOf(input)

    const inbound: Inbound = {
      room,
      sender: {
        externalId: asString(input.senderId) ?? DEFAULT_OWNER,
        name: asString(input.senderName) ?? "Test Operator",
        isOwner: true,
      },
      msgRef: { id, chat: channel },
      text,
      raw: { testAdapter: true },
      mentionsBot: input.mentionsBot === true,
    }
    if (file !== undefined) inbound.file = file

    return this.deliverInbound(inbound)
  }

  private roomOf(input: Record<string, unknown>): RoomRef {
    const channel = asString(input.channel) ?? DEFAULT_CHANNEL
    const kind = input.kind === "group" || input.kind === "botroom" ? input.kind : "dm"
    const threadId = asString(input.threadId)
    const threadKind = input.threadKind === "forum" || input.threadKind === "dm" ? input.threadKind : undefined
    const room: RoomRef = { adapter: this.id, channelRef: channel, kind }
    if (threadId !== undefined) {
      room.threadId = threadId
      room.threadKind = threadKind ?? "forum"
    }
    return room
  }

  /** Store real bytes uploaded from the console and return the FileRef to send. */
  injectUpload(input: Record<string, unknown>): FileRef {
    const name = asString(input.name) ?? "upload.bin"
    const mime = asString(input.mime) ?? "application/octet-stream"
    const data = asString(input.data) ?? ""
    if (data === "") throw new Error("upload: empty data")
    const bytes = Buffer.from(data, "base64")
    if (bytes.length === 0) throw new Error("upload: empty data")
    if (bytes.length > 20 * 1024 * 1024) throw new Error("upload: too large (max 20 MB)")
    const id = `test-upload-${++this.uploadSeq}`
    this.uploads.set(id, { bytes: new Uint8Array(bytes), mime, name })
    this.record({ dir: "in", type: "upload", text: name, detail: `${bytes.length} bytes` })
    return { id, name, mime, size: bytes.length }
  }

  /** Synthesize a Telegram-style callback tap (button press) through onInbound. */
  injectCallback(value: string, input: Record<string, unknown> = {}): InboundResult {
    if (this.ctx === null) throw new Error("test adapter: injectCallback before start()")
    const room = this.roomOf({
      channel: DEFAULT_CHANNEL,
      threadId: "console",
      threadKind: "forum",
      ...input,
    })
    const inbound: Inbound = {
      room,
      sender: { externalId: DEFAULT_OWNER, name: "Test Operator", isOwner: true },
      msgRef: { id: `cbq:test-${++this.inboundSeq}`, chat: room.channelRef },
      text: value,
      raw: { testAdapter: true },
      mentionsBot: false,
    }
    this.record({ dir: "in", type: "callback", text: value, room: roomLabel(room) })
    return this.deliverInbound(inbound)
  }

  /** Gateway log lines for the console (empty when the context has no log view). */
  logs(limit = 200): unknown {
    return this.ctx?.logs?.recent(limit) ?? []
  }

  /** The live session trace for the console's test room. */
  async trace(room?: RoomRef): Promise<unknown> {
    if (this.ctx?.trace === undefined) return null
    const target = room ?? this.roomOf({ channel: DEFAULT_CHANNEL, threadId: "console", threadKind: "forum" })
    try {
      return await this.ctx.trace(target)
    } catch (error) {
      this.record({ dir: "out", type: "trace.failed", detail: messageOf(error) })
      return null
    }
  }

  private deliverInbound(inbound: Inbound): InboundResult {
    this.record({
      dir: "in",
      type: "inbound",
      text: inbound.text,
      room: roomLabel(inbound.room),
      file: inbound.file,
      mentionsBot: inbound.mentionsBot,
    })

    if (this.roll(this.knobs.dropRate, "inbound")) {
      this.counters.droppedInbound += 1
      this.record({
        dir: "in",
        type: "inbound.dropped",
        text: inbound.text,
        room: roomLabel(inbound.room),
        detail: "dropRate (injected)",
      })
      return { inbound, delivered: false, duplicated: false }
    }

    const ctx = this.ctx
    if (ctx === null) return { inbound, delivered: false, duplicated: false }
    ctx.onInbound(inbound)

    let duplicated = false
    if (this.roll(this.knobs.duplicateRate, "inbound")) {
      duplicated = true
      this.counters.duplicatedInbound += 1
      this.record({
        dir: "in",
        type: "inbound.duplicate",
        text: inbound.text,
        room: roomLabel(inbound.room),
        detail: "duplicateRate (injected)",
      })
      ctx.onInbound(inbound)
    }

    return { inbound, delivered: true, duplicated }
  }

  // -- required outbound surface -------------------------------------------

  async send(room: RoomRef, out: OutMessage): Promise<SendResult> {
    try {
      const result = await this.platformCall("send", () => this.rawSend(room, out))
      this.counters.sends += 1
      this.lastOutRef = result.ref ?? null

      if (this.roll(this.knobs.duplicateRate, "outbound")) {
        this.counters.duplicatedOutbound += 1
        this.rawSend(room, out, true)
        this.counters.sends += 1
      }
      return result
    } catch (error) {
      this.counters.failed += 1
      this.record({
        dir: "out",
        type: "send.failed",
        text: out.text,
        room: roomLabel(room),
        detail: messageOf(error),
      })
      return { ok: false, error: messageOf(error) }
    }
  }

  async edit(room: RoomRef, ref: MsgRef, text: string): Promise<void> {
    this.counters.editsRequested += 1
    this.record({
      dir: "out",
      type: "edit.requested",
      text,
      ref: ref.id,
      room: roomLabel(room),
    })
    return await this.enqueueEdit(room, ref, text)
  }

  async remove(room: RoomRef, ref: MsgRef): Promise<void> {
    await this.platformCall("send", () => {
      this.messages.delete(ref.id)
      this.record({ dir: "out", type: "remove", ref: ref.id, room: roomLabel(room) })
    })
    this.counters.removes += 1
  }

  // -- optional surfaces ----------------------------------------------------

  /** Wait until every coalesced edit has reached the simulated platform. */
  async settle(): Promise<void> {
    while (this.pendingEdits.size > 0) {
      await Promise.all([...this.pendingEdits.keys()].map((key) => this.flushEdit(key)))
    }
  }

  async renameTopic(room: RoomRef, name: string): Promise<void> {
    this.record({ dir: "out", type: "rename-topic", text: name, room: roomLabel(room) })
  }

  async setCommands(commands: readonly CommandEntry[]): Promise<void> {
    this.record({ dir: "out", type: "set-commands", detail: `${commands.length} command(s)` })
  }

  /** Permission buttons: recorded, never routed anywhere. */
  private recordReact(room: RoomRef, ref: MsgRef, emoji: string): void {
    this.record({ dir: "out", type: "react", text: emoji, ref: ref.id, room: roomLabel(room) })
  }

  private async rawFileSend(room: RoomRef, file: OutFile): Promise<SendResult> {
    this.outSeq += 1
    const ref: MsgRef = { id: `test-out-${this.outSeq}`, chat: room.channelRef }
    const text = file.caption ?? ""
    this.messages.set(ref.id, {
      ref,
      room: { ...room },
      text,
      at: Date.now(),
      edits: 0,
      kind: "file",
      file: file.filename,
    })
    this.record({
      dir: "out",
      type: "file",
      text,
      ref: ref.id,
      room: roomLabel(room),
      detail: file.filename,
    })
    return { ok: true, ref }
  }

  // -- platform simulation --------------------------------------------------

  private rawSend(room: RoomRef, out: OutMessage, duplicated = false): SendResult {
    this.outSeq += 1
    const ref: MsgRef = { id: `test-out-${this.outSeq}`, chat: room.channelRef }
    const message: DeliveredMessage = {
      ref,
      room: { ...room },
      text: out.text,
      at: Date.now(),
      edits: 0,
      kind: "text",
    }
    if (out.buttons !== undefined && out.buttons.length > 0) message.buttons = out.buttons
    if (out.file !== undefined) {
      message.kind = "file"
      message.file = out.file.name ?? "upload"
    }
    this.messages.set(ref.id, message)
    if (this.messages.size > MAX_MESSAGES) {
      const oldest = this.messages.keys().next()
      if (!oldest.done) this.messages.delete(oldest.value)
    }
    this.record({
      dir: "out",
      type: "send",
      text: out.text,
      ref: ref.id,
      room: roomLabel(room),
      detail: duplicated ? "duplicate (injected)" : undefined,
    })
    return { ok: true, ref }
  }

  /**
   * One simulated platform call: scripted failure → drop → rate limit → latency
   * → the real mutation. 429s and rate-limit rejections are retried (bounded by
   * `maxRetries`) so a resilient turn still delivers; hard errors surface.
   */
  private async platformCall<T>(
    kind: "send" | "edit" | "draft" | "file",
    run: () => T | Promise<T>,
  ): Promise<T> {
    let attempt = 0
    for (;;) {
      this.calls += 1
      const injected = this.failureByCall.get(this.calls)
      if (injected !== undefined) {
        this.counters.failuresFired += 1
        if (injected.kind === "429") {
          this.counters.rateLimited += 1
          this.record({
            dir: "out",
            type: "platform.429",
            room: undefined,
            detail: `call ${this.calls}: retry_after=${injected.retryAfterSec}s (injected)`,
          })
          if (attempt < this.knobs.maxRetries) {
            attempt += 1
            this.counters.retries += 1
            await sleep(this.retryAfterMs(injected.retryAfterSec))
            continue
          }
          throw new PlatformError(
            429,
            `${injected.message ?? "429 Too Many Requests"} (retry_after=${injected.retryAfterSec}s)`,
          )
        }
        throw new PlatformError(500, injected.message ?? "injected failure")
      }

      if (this.roll(this.knobs.dropRate, "outbound")) {
        this.counters.droppedOutbound += 1
        this.record({
          dir: "out",
          type: "dropped",
          room: undefined,
          detail: `dropRate (injected, ${kind})`,
        })
        throw new PlatformError(0, "dropped (injected)")
      }

      const wait = this.limitWait(kind)
      if (wait !== null) {
        this.counters.rateLimited += 1
        this.record({
          dir: "out",
          type: "rate_limited",
          room: undefined,
          detail: `retry_after=${wait}ms (${this.knobs.rateLimitMode}, ${kind})`,
        })
        if (this.knobs.rateLimitMode === "error" && attempt >= this.knobs.maxRetries) {
          throw new PlatformError(
            429,
            `429 Too Many Requests (retry_after=${(wait / 1000).toFixed(3)}s)`,
          )
        }
        attempt += 1
        this.counters.retries += 1
        await sleep(wait)
        continue
      }

      this.noteLimit(kind)
      await this.applyLatency()
      return await run()
    }
  }

  private async applyLatency(): Promise<void> {
    const total = this.knobs.latencyMs + Math.random() * this.knobs.jitterMs
    if (total > 0) await sleep(total)
  }

  private retryAfterMs(seconds: number): number {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(seconds * 1000)))
  }

  private limitWait(kind: "send" | "edit" | "draft" | "file"): number | null {
    const isEdit = kind === "edit"
    const limit = isEdit ? this.knobs.maxEditsPerSec : this.knobs.maxSendsPerSec
    if (limit <= 0) return null
    const window = isEdit ? this.editWindow : this.sendWindow
    const now = Date.now()
    while (window.length > 0 && (window[0] ?? now) <= now - 1000) window.shift()
    if (window.length < limit) return null
    const oldest = window[0] ?? now
    return Math.max(1, oldest + 1000 - now)
  }

  private noteLimit(kind: "send" | "edit" | "draft" | "file"): void {
    const window = kind === "edit" ? this.editWindow : this.sendWindow
    window.push(Date.now())
    if (window.length > 2_000) window.splice(0, window.length - 2_000)
  }

  private roll(rate: number, direction: "inbound" | "outbound"): boolean {
    if (rate <= 0) return false
    if (this.knobs.direction !== "both" && this.knobs.direction !== direction) return false
    return Math.random() < rate
  }

  // -- edit coalescing ------------------------------------------------------

  /**
   * Edits are queued per message. Requests that arrive inside `coalesceMs`
   * replace the pending text; one platform edit carries the latest text. A
   * `settle()` (or `stop()`) flushes the tail so nothing is lost at the end.
   */
  private enqueueEdit(room: RoomRef, ref: MsgRef, text: string): Promise<void> {
    const key = `${room.adapter}:${room.channelRef}:${room.threadId ?? ""}:${ref.id}`
    let entry = this.pendingEdits.get(key)
    const created = entry === undefined
    if (entry === undefined) {
      entry = { room: { ...room }, ref: { ...ref }, text, waiters: [] }
      this.pendingEdits.set(key, entry)
    } else {
      entry.text = text
    }

    const promise = new Promise<void>((resolve, reject) => {
      entry?.waiters.push({ resolve, reject })
    })
    // A caller that never awaits an intentionally failing edit must not crash
    // the process with an unhandled rejection; awaiters still see it.
    promise.catch(() => {})

    if (created) {
      const delay = this.knobs.coalesceMs
      const timer = setTimeout(() => {
        void this.flushEdit(key)
      }, delay)
      entry.timer = timer
    }

    return promise
  }

  private async flushEdit(key: string): Promise<void> {
    const entry = this.pendingEdits.get(key)
    if (entry === undefined) return
    this.pendingEdits.delete(key)
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }

    try {
      await this.applyEditPlatform(entry.room, entry.ref, entry.text)
    } catch (error) {
      this.counters.failed += 1
      this.record({
        dir: "out",
        type: "edit.failed",
        text: entry.text,
        ref: entry.ref.id,
        room: roomLabel(entry.room),
        detail: messageOf(error),
      })
      for (const waiter of entry.waiters) waiter.reject(error)
      return
    }
    for (const waiter of entry.waiters) waiter.resolve()
  }

  private async applyEditPlatform(room: RoomRef, ref: MsgRef, text: string): Promise<void> {
    const mode = this.knobs.editMode

    if (mode === "none") {
      this.counters.editsIgnored += 1
      this.record({
        dir: "out",
        type: "edit.ignored",
        text,
        ref: ref.id,
        room: roomLabel(room),
      })
      return
    }

    if (mode === "append") {
      // Simulates a platform that silently turns an edit into a new message.
      await this.platformCall("send", () => this.rawSend(room, { text }))
      this.counters.sends += 1
      return
    }

    await this.platformCall(mode === "draft" ? "draft" : "edit", () => {
      const message = this.messages.get(ref.id)
      if (message !== undefined) {
        message.text = text
        message.editedAt = Date.now()
        message.edits += 1
      }
      this.record({
        dir: "out",
        type: mode === "draft" ? "draft.edit" : "edit",
        text,
        ref: ref.id,
        room: roomLabel(room),
      })
    })

    if (mode === "draft") this.counters.drafts += 1
    else this.counters.editsApplied += 1
  }

  // -- config ---------------------------------------------------------------

  private applySettings(raw: unknown): void {
    const settings: Settings = mergeSettings(
      { caps: this.capsValue, knobs: this.knobs },
      raw,
    )
    this.capsValue = settings.caps
    this.knobs = settings.knobs
    this.rebuildFailureMap()
    this.syncOptionalMethods()
  }

  private rebuildFailureMap(): void {
    this.failureByCall = new Map(this.knobs.failures.map((failure) => [failure.at, failure]))
  }

  private syncOptionalMethods(): void {
    const caps = this.capsValue

    if (caps.buttons) {
      this.react = async (room, ref, emoji) => {
        this.recordReact(room, ref, emoji)
      }
    } else {
      delete this.react
    }

    if (caps.files) {
      this.fetchFile = async (ref: FileRef) => {
        const upload = this.uploads.get(ref.id)
        if (upload !== undefined) {
          return new Blob([new Uint8Array(upload.bytes).buffer as ArrayBuffer], { type: upload.mime })
        }
        const body = `test-file:${ref.id}`
        return new Blob([new TextEncoder().encode(body)], {
          type: ref.mime ?? "application/octet-stream",
        })
      }
    } else {
      delete this.fetchFile
    }

    if (caps.fileOut === true) {
      this.sendFile = async (room, file) => {
        try {
          const result = await this.platformCall("file", () => this.rawFileSend(room, file))
          this.counters.files += 1
          this.lastOutRef = result.ref ?? null
          return result
        } catch (error) {
          this.counters.failed += 1
          return { ok: false, error: messageOf(error) }
        }
      }
    } else {
      delete this.sendFile
    }

    if (caps.typing) {
      this.typing = async (room, on) => {
        this.record({ dir: "out", type: "typing", text: on ? "on" : "off", room: roomLabel(room) })
      }
    } else {
      delete this.typing
    }

    if (caps.draft === true) {
      this.draft = async (room, draftId, text) => {
        await this.platformCall("draft", () => {
          this.draftBuffers.set(draftId, text)
          this.record({
            dir: "out",
            type: "draft",
            draftId,
            text,
            room: roomLabel(room),
          })
        })
        this.counters.drafts += 1
      }
    } else {
      delete this.draft
    }
  }

  // -- bookkeeping ----------------------------------------------------------

  private record(event: Omit<AdapterEvent, "seq" | "at">): void {
    this.eventSeq += 1
    this.events.push({ seq: this.eventSeq, at: Date.now(), ...event })
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS)
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.ctx?.log[level](`test: ${message}`)
  }
}

export default TestAdapter
