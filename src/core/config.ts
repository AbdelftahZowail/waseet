/**
 * Config store — one JSON document, two scopes.
 *
 * Source of truth: `docs/CONTRACTS.md` §7 and `docs/BUILD-PLAN.md` §4.3/§4.6.
 *
 * Global defaults live in `config/waseet.json`; per-bot overrides live in
 * `bots/<name>/bot.json` and are written only when the caller explicitly asks
 * for a bot scope. Reads are answered from the cached document; `watch()` uses
 * polling (fs.watch is unreliable across the platforms/editors we run under),
 * comparing a content hash every 750 ms so same-size rewrites are still seen.
 *
 * JSON only — no comments, no JSONC. Unknown top-level keys written by hand
 * are preserved on every write; the store never "normalises" a user's file.
 */

import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export type ConfigDocument = Record<string, unknown>

/** Receives the freshly parsed document after an on-disk change. */
export type ConfigWatcher = (config: ConfigDocument) => void

export interface ConfigSetOptions {
  /** When set, write to `bots/<bot>/bot.json` instead of the global file. */
  bot?: string
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const DEFAULT_CONFIG_PATH = join(REPO_ROOT, "config", "waseet.json")
const POLL_INTERVAL_MS = 750

/** Written verbatim when the config file does not exist yet. */
const DEFAULTS: ConfigDocument = {
  gateway: {
    host: "127.0.0.1",
    port: 4780,
    tokenFile: "data/plugin-token",
  },
  channels: {},
  packs: {},
  bots: {},
  prompt: {
    blocks: [
      "identity",
      "user",
      "memory",
      "threads",
      "journal-digest",
      "channel-card",
      "room-policy",
      "behavior",
    ],
    budgets: { memory: 1500, journal: 800, threads: 500 },
    answerLength: null,
  },
  behavior: { proactive: true },
  groups: { mentionOnly: true },
  learning: {
    enabled: true,
    reviewEvery: 10,
    transcriptChars: 20000,
    timeoutSec: 180,
    autoApply: true,
    mode: "fork",
    forkMaxTokens: 250000,
    curator: { enabled: true, hour: 3 },
  },
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** Deep copy of the defaults so every store instance owns its own tree. */
function cloneDefaults(): ConfigDocument {
  return JSON.parse(JSON.stringify(DEFAULTS)) as ConfigDocument
}

/**
 * A config document must be an object; `channels`, `packs` and `bots` — when
 * present — must be objects too (minimal validation, §7). Per-bot files are
 * exempt: `channels` there is an array, per §6.
 */
function assertConfigDocument(value: unknown, path: string): ConfigDocument {
  if (!isPlainObject(value)) {
    throw new Error(`config: ${path} must contain a JSON object`)
  }
  for (const key of ["channels", "packs", "bots"] as const) {
    const section = value[key]
    if (section !== undefined && !isPlainObject(section)) {
      throw new Error(`config: ${path}: "${key}" must be an object`)
    }
  }
  return value
}

function assertBotDocument(value: unknown, path: string): JsonObject {
  if (!isPlainObject(value)) {
    throw new Error(`config: ${path} must contain a JSON object`)
  }
  return value
}

/** Read one JSON object file; a missing file yields `{}`. */
function readJsonObjectFile(path: string): JsonObject {
  if (!existsSync(path)) return {}
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    throw new Error(`config: cannot read ${path}: ${messageOf(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`config: ${path} is not valid JSON: ${messageOf(error)}`)
  }
  return assertBotDocument(parsed, path)
}

/**
 * Follow a symlinked config to the file it names so an atomic rename replaces
 * the target, not the link. A dangling link is refused rather than replaced.
 */
function resolveWriteTarget(path: string): string {
  let stats
  try {
    stats = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return path
    throw new Error(`config: cannot inspect ${path}: ${messageOf(error)}`)
  }
  if (!stats.isSymbolicLink()) return path
  try {
    return realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      let target = "unknown target"
      try {
        target = readlinkSync(path)
      } catch {
        // Keep the generic target wording.
      }
      throw new Error(`config: ${path} is a symlink to ${target}, which does not exist`)
    }
    throw new Error(`config: cannot resolve symlink ${path}: ${messageOf(error)}`)
  }
}

/**
 * Atomic write: serialize first, write a sibling temp file, then rename over
 * the target. A crash never leaves a half-written config behind.
 */
function writeJsonAtomic(path: string, value: unknown): void {
  const target = resolveWriteTarget(path)
  const text = `${JSON.stringify(value, null, 2)}\n`
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 })
  renameSync(temp, target)
}

/** `a.b.c` → the value at that path, or `undefined` when any hop is absent. */
function getPath(document: unknown, path: string): unknown {
  if (path.length === 0) return document
  let current: unknown = document
  for (const part of path.split(".")) {
    if (Array.isArray(current)) {
      const index = Number(part)
      if (!Number.isInteger(index)) return undefined
      current = current[index]
      continue
    }
    if (!isPlainObject(current)) return undefined
    if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined
    current = current[part]
  }
  return current
}

/** `a.b.c = value`, creating intermediate objects as needed. */
function setPath(document: JsonObject, path: string, value: unknown): void {
  const parts = path.split(".").filter((part) => part.length > 0)
  if (parts.length === 0) throw new Error("config: set() needs a dotted path")

  let current: JsonObject = document
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index] as string
    const next = current[key]
    if (isPlainObject(next)) {
      current = next
    } else {
      const created: JsonObject = {}
      current[key] = created
      current = created
    }
  }
  current[parts[parts.length - 1] as string] = value
}

const BOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export class Config {
  /** Absolute path to the global config file. */
  readonly path: string

  private document: ConfigDocument
  private timer: ReturnType<typeof setInterval> | null = null
  private watcher: ConfigWatcher | null = null
  private readonly botDocuments = new Map<string, { stamp: number; document: ConfigDocument }>()
  private lastHash: string | null = null

  constructor(path: string = DEFAULT_CONFIG_PATH) {
    this.path = resolve(path)
    if (existsSync(this.path)) {
      this.document = this.read()
    } else {
      const defaults = cloneDefaults()
      writeJsonAtomic(this.path, defaults)
      this.document = defaults
    }
  }

  /**
   * Per-bot override file for `bot`, resolved as a sibling of the config
   * directory: `config/waseet.json` → `bots/<name>/bot.json` (§6/§7).
   */
  botConfigPath(bot: string): string {
    if (!BOT_NAME.test(bot)) {
      throw new Error(`config: invalid bot name ${JSON.stringify(bot)}`)
    }
    return join(dirname(this.path), "..", "bots", bot, "bot.json")
  }

  /** Deep value by dotted path (`"prompt.budgets.memory"`), else `undefined`. */
  get(path: string): unknown {
    return getPath(this.document, path)
  }

  /**
   * Deep value for one bot: `bots/<bot>/bot.json` first, then the global
   * document. Per-bot overrides are written by `set(..., {bot})`; this is the
   * read side of that contract.
   */
  getForBot(path: string, bot: string): unknown {
    const local = this.botDocument(bot)
    if (local !== null) {
      const value = getPath(local, path)
      if (value !== undefined) return value
    }
    return this.get(path)
  }

  /** The bot's own value only (no global fallback); `undefined` when unset. */
  getOwn(path: string, bot: string): unknown {
    const local = this.botDocument(bot)
    return local === null ? undefined : getPath(local, path)
  }

  /** Cached bot.json, re-read only when the file's mtime changes. */
  private botDocument(bot: string): ConfigDocument | null {
    let file: string
    let stamp: number
    try {
      file = this.botConfigPath(bot)
      stamp = statSync(file).mtimeMs
    } catch {
      this.botDocuments.delete(bot)
      return null
    }
    const cached = this.botDocuments.get(bot)
    if (cached !== undefined && cached.stamp === stamp) return cached.document
    try {
      const document = readJsonObjectFile(file)
      this.botDocuments.set(bot, { stamp, document })
      return document
    } catch {
      // A malformed bot.json falls back to global rather than failing a turn.
      return null
    }
  }

  /**
   * Write a deep value. Global scope by default; `opts.bot` scopes the write
   * to that bot's `bot.json` and touches nothing else.
   *
   * Both forms read the current file first, so keys this class does not know
   * about survive untouched.
   */
  set(path: string, value: unknown, opts: ConfigSetOptions = {}): void {
    if (opts.bot !== undefined) {
      const file = this.botConfigPath(opts.bot)
      const botDocument = readJsonObjectFile(file)
      setPath(botDocument, path, value)
      writeJsonAtomic(file, botDocument)
      return
    }

    const document = existsSync(this.path) ? this.read() : cloneDefaults()
    setPath(document, path, value)
    writeJsonAtomic(this.path, document)
    this.document = document
  }

  /**
   * Start polling the global file. Fires `cb` with the re-read document when
   * the on-disk content changes (750 ms cadence, hash compared — polling is
   * deliberate, fs.watch is unreliable with editors and container mounts).
   * A partial/invalid JSON write is retried on the next tick, never delivered.
   */
  watch(cb: ConfigWatcher): void {
    this.unwatch()
    this.watcher = cb
    this.lastHash = this.fileHash()
    this.timer = setInterval(() => this.poll(), POLL_INTERVAL_MS)
    this.timer.unref()
  }

  /** Stop polling. Safe to call when no watcher is active. */
  unwatch(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.watcher = null
    this.lastHash = null
  }

  // -- internals ------------------------------------------------------------

  private read(): ConfigDocument {
    let text: string
    try {
      text = readFileSync(this.path, "utf8")
    } catch (error) {
      throw new Error(`config: cannot read ${this.path}: ${messageOf(error)}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`config: ${this.path} is not valid JSON: ${messageOf(error)}`)
    }
    return assertConfigDocument(parsed, this.path)
  }

  private fileHash(): string | null {
    try {
      // stat is cheap; the read below is the authoritative content check.
      statSync(this.path)
      return sha256(readFileSync(this.path, "utf8"))
    } catch {
      return null
    }
  }

  private poll(): void {
    const cb = this.watcher
    if (cb === null) return

    let text: string
    try {
      text = readFileSync(this.path, "utf8")
    } catch {
      return // removed or unreadable; keep polling
    }

    const hash = sha256(text)
    if (hash === this.lastHash) return

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return // mid-write / not JSON yet: retry on the next tick
    }

    let document: ConfigDocument
    try {
      document = assertConfigDocument(parsed, this.path)
    } catch {
      this.lastHash = hash // structurally invalid on purpose: don't re-fire
      return
    }

    this.lastHash = hash
    this.document = document
    cb(document)
  }
}
