/**
 * WhatsApp adapter — protocol only, Baileys in-process.
 *
 * Source of truth: `docs/WHATSAPP.md` (Baileys v7 linked device, dedicated
 * number) and `docs/CONTRACTS.md` §2 (adapter kit). The adapter owns one
 * Baileys socket: auth state from `data/whatsapp-auth`, inbound normalization
 * into `Inbound`, outbound text/edit/typing/files, read receipts. Pairing,
 * allowlisting, dedupe, lanes and everything after `onInbound` stay the
 * gateway's job.
 *
 * Dedicated-number mode: the bot is its own WhatsApp account, so every DM from
 * a paired sender and every addressed group message is fair game. Messages
 * from `fromMe` (our own echoes and owner-typed messages on the linked device)
 * are always dropped, as are status broadcasts and channels.
 */

import {
  DisconnectReason,
  downloadMediaMessage,
  makeWASocket as defaultMakeWASocket,
  useMultiFileAuthState as defaultUseMultiFileAuthState,
} from "baileys"
import type { AuthenticationState, WAMessage, WASocket, WAVersion } from "baileys"

import type {
  Adapter,
  AdapterCtx,
  Caps,
  FileRef,
  MsgRef,
  OutFile,
  OutMessage,
  RoomRef,
  SendResult,
} from "../kit.js"
import { formatWhatsAppMarkdown } from "./format.js"
import { SILENT_LOGGER, type WhatsAppLogger } from "./logger.js"
import {
  mapInboundMessage,
  normalizeWhatsAppId,
  ownMessageKey,
  planOutboundFile,
} from "./mapping.js"
import {
  acquireSessionLock,
  hasRegisteredCreds,
  resolveBaileysVersion,
  resolveSessionDir,
  wipeSessionDir,
  type SessionLock,
} from "./session.js"

// ---------------------------------------------------------------------------
// Caps — must match waseet.module.json exactly
// ---------------------------------------------------------------------------

const CAPS: Caps = {
  edit: true,
  buttons: false,
  threads: false,
  files: true,
  fileOut: true,
  typing: true,
  draft: false,
  maxLen: 4096,
  markdown: "limited",
}

const MAX_STORED_MESSAGES = 256
const MAX_LAST_TEXT = 512
const RECONNECT_BASE_MS = 3_000
const RECONNECT_MAX_MS = 60_000

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, " ").trim()
}

function disconnectStatus(error: unknown): number | undefined {
  if (error === undefined || error === null) return undefined
  if (typeof error === "object") {
    const record = error as {
      output?: { statusCode?: unknown }
      statusCode?: unknown
      data?: { statusCode?: unknown }
    }
    if (typeof record.output?.statusCode === "number") return record.output.statusCode
    if (typeof record.statusCode === "number") return record.statusCode
    if (typeof record.data?.statusCode === "number") return record.data.statusCode
  }
  return undefined
}

function rememberBoundedMap<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** Injectable seams (tests / smokes); production uses the module defaults. */
export interface WhatsAppDeps {
  makeSocket?: typeof defaultMakeWASocket
  loadAuthState?: (
    dir: string,
  ) => Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>
  resolveVersion?: (sessionDir: string) => Promise<WAVersion | null>
  downloadMedia?: (msg: WAMessage) => Promise<Uint8Array | string>
  logger?: WhatsAppLogger
}

interface WhatsAppConfigView {
  enabled?: unknown
  mode?: unknown
  sessionDir?: unknown
  replyPrefix?: unknown
  get?: (path: string) => unknown
  channels?: {
    whatsapp?: {
      enabled?: unknown
      mode?: unknown
      sessionDir?: unknown
      replyPrefix?: unknown
    }
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export default class WhatsAppAdapter implements Adapter {
  readonly id = "whatsapp"
  readonly caps: Caps = CAPS

  private readonly deps: WhatsAppDeps
  private ctx: AdapterCtx | null = null
  private sock: WASocket | null = null
  private sessionDir = ""
  private lock: SessionLock | null = null
  private active = false
  private stopped = false
  private intakeStopped = false
  private connected = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private replyPrefix = ""
  /** Recent inbound/outbound WAMessages by id: media download + quoted replies. */
  private readonly messageStore = new Map<string, WAMessage>()
  /** Last text written per message id, so re-editing identical text is a no-op. */
  private readonly lastText = new Map<string, string>()

  constructor(deps: WhatsAppDeps = {}) {
    this.deps = deps
  }

  async start(ctx: AdapterCtx): Promise<void> {
    if (this.active) throw new Error("whatsapp adapter: already started")

    const cfg = ctx.cfg as unknown as WhatsAppConfigView
    const pick = (direct: unknown, path: string, nested: unknown): unknown => {
      if (direct !== undefined) return direct
      if (typeof cfg.get === "function") {
        const viaGet = cfg.get(path)
        if (viaGet !== undefined) return viaGet
      }
      return nested
    }

    const enabled = pick(cfg.enabled, "channels.whatsapp.enabled", cfg.channels?.whatsapp?.enabled)
    if (enabled !== true) {
      ctx.log.info("whatsapp: channel disabled (set channels.whatsapp.enabled=true to start)")
      return
    }

    const mode = String(
      pick(cfg.mode, "channels.whatsapp.mode", cfg.channels?.whatsapp?.mode) ?? "dedicated",
    )
    if (mode !== "dedicated") {
      throw new Error(
        `whatsapp adapter: mode ${JSON.stringify(mode)} is not supported — use "dedicated"`,
      )
    }

    const prefix = pick(
      cfg.replyPrefix,
      "channels.whatsapp.replyPrefix",
      cfg.channels?.whatsapp?.replyPrefix,
    )
    this.replyPrefix = typeof prefix === "string" ? prefix.replace(/\\n/g, "\n") : ""

    const configuredDir = pick(
      cfg.sessionDir,
      "channels.whatsapp.sessionDir",
      cfg.channels?.whatsapp?.sessionDir,
    )
    this.sessionDir = resolveSessionDir(configuredDir)
    this.ctx = ctx
    this.stopped = false
    this.intakeStopped = false
    this.connected = false
    this.reconnectAttempts = 0

    this.lock = acquireSessionLock(this.sessionDir)
    try {
      if (!hasRegisteredCreds(this.sessionDir)) {
        throw new Error(
          `whatsapp adapter: not paired — run \`node dist/core/cli.js whatsapp login\` ` +
            `(session ${this.sessionDir})`,
        )
      }
      this.active = true
      await this.connect()
    } catch (error) {
      this.active = false
      this.connected = false
      this.releaseLock()
      this.ctx = null
      throw error
    }
  }

  /** Stop accepting new messages during shutdown; socket stays for flushing. */
  stopIntake(): void {
    this.intakeStopped = true
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.intakeStopped = true
    this.active = false
    this.connected = false
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const sock = this.sock
    this.sock = null
    if (sock !== null) {
      try {
        await sock.end(undefined)
      } catch {
        // Closing a dead socket is fine.
      }
    }
    this.messageStore.clear()
    this.lastText.clear()
    this.releaseLock()
    this.ctx = null
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  private releaseLock(): void {
    const lock = this.lock
    this.lock = null
    lock?.release()
  }

  private botIds(): string[] {
    const user = this.sock?.user as
      | { id?: unknown; lid?: unknown; name?: unknown }
      | undefined
    return [normalizeWhatsAppId(user?.id), normalizeWhatsAppId(user?.lid)].filter(
      (id) => id !== "",
    )
  }

  private effectiveLogger(): WhatsAppLogger {
    if (this.deps.logger !== undefined) return this.deps.logger
    const ctx = this.ctx
    if (ctx === null) return SILENT_LOGGER
    const describe = (obj: unknown, msg?: string): string => {
      const text =
        typeof msg === "string" && msg !== ""
          ? msg
          : typeof obj === "string"
            ? obj
            : typeof obj === "object" && obj !== null && "msg" in obj
              ? String((obj as { msg?: unknown }).msg ?? "")
              : errorText(obj)
      if (typeof obj === "object" && obj !== null) {
        const record = obj as Record<string, unknown>
        const err = record.err instanceof Error ? record.err.message : undefined
        const extra = err === undefined ? "" : ` (${err})`
        return `${text}${extra}`
      }
      return text
    }
    const logger: WhatsAppLogger = {
      level: "warn",
      child: () => logger,
      trace: () => {},
      debug: () => {},
      info: () => {},
      warn: (obj: unknown, msg?: string) => ctx.log.warn(`whatsapp[baileys]: ${describe(obj, msg)}`),
      error: (obj: unknown, msg?: string) =>
        ctx.log.error(`whatsapp[baileys]: ${describe(obj, msg)}`),
    }
    return logger
  }

  private async connect(): Promise<void> {
    const ctx = this.ctx
    if (ctx === null || this.stopped || !this.active) return
    const dir = this.sessionDir
    const loadAuth = this.deps.loadAuthState ?? defaultUseMultiFileAuthState
    const { state, saveCreds } = await loadAuth(dir)
    const version = this.deps.resolveVersion
      ? await this.deps.resolveVersion(dir)
      : await resolveBaileysVersion(dir, (message) => ctx.log.warn(message))
    if (ctx !== this.ctx || this.stopped || !this.active) return

    const makeSocket = this.deps.makeSocket ?? defaultMakeWASocket
    const sock = makeSocket({
      ...(version === null ? {} : { version }),
      auth: state,
      logger: this.effectiveLogger(),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async (key) => {
        const id = key?.id
        if (typeof id !== "string" || id === "") return undefined
        return this.messageStore.get(id)?.message ?? undefined
      },
    }) as WASocket

    this.sock = sock
    sock.ev.on("creds.update", () => {
      void saveCreds().catch((error: unknown) => {
        this.ctx?.log.warn(`whatsapp: saving credentials failed — ${errorText(error)}`)
      })
    })
    sock.ev.on("connection.update", (update) => {
      this.onConnectionUpdate(update)
    })
    sock.ev.on("messages.upsert", (event) => {
      this.onMessagesUpsert(event)
    })
  }

  private onConnectionUpdate(update: {
    connection?: string
    lastDisconnect?: { error?: unknown } | null
    qr?: string
  }): void {
    const ctx = this.ctx
    if (ctx === null || this.stopped) return

    if (update.connection === "open") {
      this.connected = true
      this.reconnectAttempts = 0
      const ids = this.botIds()
      ctx.log.info(`whatsapp: connected${ids.length > 0 ? ` as ${ids.join(" / ")}` : ""}`)
      return
    }

    if (update.connection === "close") {
      const wasConnected = this.connected
      this.connected = false
      this.sock = null
      if (this.stopped) return
      const status = disconnectStatus(update.lastDisconnect?.error)

      if (status === DisconnectReason.loggedOut) {
        const removed = wipeSessionDir(this.sessionDir)
        this.active = false
        this.releaseLock()
        ctx.log.error(
          `whatsapp: logged out — session wiped (${removed} files). ` +
            "Re-pair with `node dist/core/cli.js whatsapp login`, then reload the gateway.",
        )
        return
      }

      if (
        status === DisconnectReason.forbidden ||
        status === DisconnectReason.connectionReplaced
      ) {
        if (this.reconnectTimer !== null) {
          clearTimeout(this.reconnectTimer)
          this.reconnectTimer = null
        }
        this.active = false
        this.releaseLock()
        if (status === DisconnectReason.forbidden) {
          ctx.log.error(
            "whatsapp: forbidden (403) — WhatsApp restricted this number; " +
              "check the number on its phone, then reload the gateway.",
          )
        } else {
          ctx.log.error(
            "whatsapp: connection replaced (440) — another linked client took over this session; " +
              "check the other linked client, then reload the gateway.",
          )
        }
        return
      }

      const delay =
        status === 515
          ? 1_000
          : Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(this.reconnectAttempts, 5))
      this.reconnectAttempts += 1
      ctx.log.warn(
        `whatsapp: connection closed (reason ${status ?? "unknown"}${wasConnected ? "" : ", never opened"}) — reconnecting in ${Math.round(delay / 1000)}s`,
      )
      this.scheduleReconnect(delay)
      return
    }

    if (typeof update.qr === "string" && update.qr !== "") {
      ctx.log.warn(
        "whatsapp: pairing needed — the saved session is not linked; " +
          "run `node dist/core/cli.js whatsapp login`",
      )
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopped || !this.active) return
      void this.connect().catch((error: unknown) => {
        this.ctx?.log.error(`whatsapp: reconnect failed — ${errorText(error)}`)
        const delay = Math.min(
          RECONNECT_MAX_MS,
          RECONNECT_BASE_MS * 2 ** Math.min(this.reconnectAttempts, 5),
        )
        this.reconnectAttempts += 1
        this.scheduleReconnect(delay)
      })
    }, delayMs)
  }

  // -------------------------------------------------------------------------
  // Inbound
  // -------------------------------------------------------------------------

  private onMessagesUpsert(event: { messages?: WAMessage[]; type?: string }): void {
    const ctx = this.ctx
    if (ctx === null || this.stopped || this.intakeStopped) return
    const messages = Array.isArray(event.messages) ? event.messages : []
    ctx.log.info(`whatsapp: upsert type=${event.type ?? "?"} count=${messages.length}`)
    if (event.type !== "notify" && event.type !== "append") return
    const botIds = this.botIds()

    for (const msg of messages) {
      let inbound
      try {
        inbound = mapInboundMessage(msg, { botIds })
      } catch (error) {
        ctx.log.error(`whatsapp: could not map message — ${errorText(error)}`)
        continue
      }
      if (inbound === null) {
        const key = msg.key as
          | {
              id?: string
              remoteJid?: string
              fromMe?: boolean
              participant?: string
            }
          | undefined
        ctx.log.info(
          `whatsapp: ignored message id=${key?.id ?? "?"} chat=${key?.remoteJid ?? "?"} ` +
            `fromMe=${String(key?.fromMe)} participant=${key?.participant ?? "-"} ` +
            `keys=${Object.keys((msg.message as object | null | undefined) ?? {}).join(",")}`,
        )
        continue
      }
      const id = inbound.msgRef.id
      if (id !== "") rememberBoundedMap(this.messageStore, id, msg, MAX_STORED_MESSAGES)
      ctx.log.info(
        `whatsapp: inbound id=${id} room=${inbound.room.channelRef} kind=${inbound.room.kind} ` +
          `sender=${inbound.sender.externalId} chars=${inbound.text.length} ` +
          `file=${inbound.file !== undefined}`,
      )
      try {
        const result = ctx.onInbound(inbound) as unknown
        if (result !== null && typeof result === "object" && "then" in result) {
          const accepted = Promise.resolve(result as PromiseLike<unknown>)
          void accepted
            .then(() => {
              if (!this.stopped && !this.intakeStopped) this.markRead(msg)
            })
            .catch((error: unknown) => {
              ctx.log.error(`whatsapp: onInbound failed — ${errorText(error)}`)
            })
          continue
        }
      } catch (error) {
        ctx.log.error(`whatsapp: onInbound threw — ${errorText(error)}`)
        continue
      }
      this.markRead(msg)
    }
  }

  /** Read receipt for an accepted inbound: own the "seen" state like the phone would. */
  private markRead(msg: WAMessage): void {
    const sock = this.sock
    const key = msg.key
    const remoteJid = normalizeWhatsAppId(key?.remoteJid)
    const id = typeof key?.id === "string" ? key.id : ""
    if (sock === null || remoteJid === "" || id === "") return
    const keyForRead = {
      remoteJid,
      id,
      ...(typeof key?.participant === "string" && key.participant !== ""
        ? { participant: key.participant }
        : {}),
      fromMe: false,
    }
    void sock.readMessages([keyForRead]).catch((error: unknown) => {
      this.ctx?.log.warn(`whatsapp: read receipt failed — ${errorText(error)}`)
    })
  }

  // -------------------------------------------------------------------------
  // Outbound
  // -------------------------------------------------------------------------

  private rememberSent(sent: WAMessage | undefined, text?: string): string {
    const id = typeof sent?.key?.id === "string" ? sent.key.id : ""
    if (id === "") return ""
    rememberBoundedMap(this.messageStore, id, sent as WAMessage, MAX_STORED_MESSAGES)
    if (text !== undefined) rememberBoundedMap(this.lastText, id, text, MAX_LAST_TEXT)
    return id
  }

  private quoteOptions(ref: MsgRef | undefined): { quoted?: WAMessage } {
    if (ref === undefined) return {}
    const stored = this.messageStore.get(ref.id)
    return stored === undefined ? {} : { quoted: stored }
  }

  async send(room: RoomRef, out: OutMessage): Promise<SendResult> {
    const sock = this.sock
    if (sock === null || !this.connected) {
      return { ok: false, error: "whatsapp: not connected" }
    }
    const body = formatWhatsAppMarkdown(out.text ?? "")
    const text = `${this.replyPrefix}${body}`
    try {
      const sent = await sock.sendMessage(
        room.channelRef,
        { text },
        this.quoteOptions(out.replyTo),
      )
      const id = this.rememberSent(sent, text)
      return { ok: true, ref: { id, chat: room.channelRef } }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  async edit(room: RoomRef, ref: MsgRef, text: string): Promise<void> {
    const sock = this.sock
    if (sock === null || !this.connected) {
      throw new Error("whatsapp: not connected")
    }
    const formatted = formatWhatsAppMarkdown(text)
    const keyed = `${this.replyPrefix}${formatted}`
    if (this.lastText.get(ref.id) === keyed) return
    const key = ownMessageKey(room, ref.id)
    try {
      await sock.sendMessage(room.channelRef, { text: keyed, edit: key })
      rememberBoundedMap(this.lastText, ref.id, keyed, MAX_LAST_TEXT)
    } catch (error) {
      throw error
    }
  }

  async remove(room: RoomRef, ref: MsgRef): Promise<void> {
    const sock = this.sock
    if (sock === null || !this.connected) return
    try {
      await sock.sendMessage(room.channelRef, { delete: ownMessageKey(room, ref.id) })
    } catch (error) {
      // Already gone / not deletable: removal is best-effort and never fatal.
      this.ctx?.log.warn(`whatsapp: remove failed — ${errorText(error)}`)
    }
  }

  typing(room: RoomRef, on: boolean): Promise<void> {
    const sock = this.sock
    if (sock === null || !this.connected) return Promise.resolve()
    void sock.sendPresenceUpdate(on ? "composing" : "paused", room.channelRef).catch(
      (error: unknown) => {
        if (on) this.ctx?.log.warn(`whatsapp: presence failed — ${errorText(error)}`)
      },
    )
    return Promise.resolve()
  }

  async sendFile(room: RoomRef, file: OutFile): Promise<SendResult> {
    const sock = this.sock
    if (sock === null || !this.connected) {
      return { ok: false, error: "whatsapp: not connected" }
    }
    const caption = formatWhatsAppMarkdown(file.caption ?? "")
    const content = planOutboundFile(file, caption) as Parameters<WASocket["sendMessage"]>[1]
    try {
      const sent = await sock.sendMessage(room.channelRef, content)
      const id = this.rememberSent(sent)
      return { ok: true, ref: { id, chat: room.channelRef } }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }

  async fetchFile(ref: FileRef): Promise<Blob> {
    const stored = this.messageStore.get(ref.id)
    if (stored === undefined) {
      throw new Error(`whatsapp: message ${ref.id} is no longer available for download`)
    }
    const download =
      this.deps.downloadMedia ??
      (async (msg: WAMessage): Promise<Uint8Array> => {
        const data = await downloadMediaMessage(
          msg,
          "buffer",
          {},
          {
            logger: this.effectiveLogger(),
            reuploadRequest: this.sock?.updateMediaMessage ?? (async (m) => m),
          },
        )
        return data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer)
      })
    let data: Uint8Array | string
    try {
      data = await download(stored)
    } catch (error) {
      throw new Error(`whatsapp: media download failed — ${errorText(error)}`)
    }
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data)
    return new Blob([bytes], { type: ref.mime ?? "application/octet-stream" })
  }
}
