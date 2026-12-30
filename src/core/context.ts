/**
 * Context helpers — bot home files and sender-name sanitizing.
 *
 * Source of truth: `docs/CONTRACTS.md` §0 and §5. Persona and memory (`SOUL`,
 * `USER`, `THREADS`, `MEMORY`, `SKILLS`) ride native instruction files loaded
 * and watched by the engine; inbound prompts are bare (the message text, plus
 * a `[Name]:` prefix in a group room). This module therefore owns no per-turn
 * block: it reads and atomically writes the bot home files the gateway
 * consumes, and sanitizes a sender name for the one group prefix.
 *
 * `composeTurnBlock` is retired. Nothing in `src/` calls it; it is kept only
 * because `scripts/bus-smoke.mjs` still imports it, and must not be used for
 * prompts again.
 */

import { randomUUID } from "node:crypto"
import { readFile, mkdir, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The bot home files, read verbatim. A missing file is `""`, never an error. */
export interface HomeFiles {
  soul: string
  user: string
  memory: string
  threads: string
  journal: string
}

/** Prompt audience. Groups never see private context (§5 audience rules). */
export type Audience = "private" | "group"

export interface TurnBudgets {
  memory: number
  journal: number
}

export interface ComposeTurnBlockArgs {
  audience: Audience
  /** Compact channel description, e.g. "telegram · private chat". */
  channelCard: string
  /** Room policy facts, e.g. "mention-only". */
  roomPolicy: string
  /** The moment the turn is composed, in local time. */
  now: Date
  memory: string
  journal: string
  /** One-shot notes queued by other bots (context-only bus mode). */
  notes?: string[]
  budgets: TurnBudgets
  /** Sparse anchoring (§5): omit time/room/policy inside a rapid same-room
   *  burst — the router re-anchors on a burst start, a room change, or after
   *  `prompt.anchorResendMin` of silence. Default: include both. */
  anchor?: { time?: boolean; room?: boolean }
  /** One-shot notice when the identity files changed since the session's
   *  last turn (hash-gated by the router). Empty = no notice. */
  identityNote?: string
}

// ---------------------------------------------------------------------------
// Home files
// ---------------------------------------------------------------------------

const HOME_FILE_NAMES: ReadonlyArray<readonly [keyof HomeFiles, string]> = [
  ["soul", "SOUL.md"],
  ["user", "USER.md"],
  ["memory", "MEMORY.md"],
  ["threads", "THREADS.md"],
  ["journal", "JOURNAL.md"],
]

async function readHomeFile(homeDir: string, name: string): Promise<string> {
  try {
    return await readFile(join(homeDir, name), "utf8")
  } catch {
    // Missing (or unreadable) is the normal state of a fresh home: empty text.
    return ""
  }
}

/** Read the five bot home files. Missing files are `""`; this never throws. */
export async function readHome(homeDir: string): Promise<HomeFiles> {
  const contents = await Promise.all(
    HOME_FILE_NAMES.map(([, name]) => readHomeFile(homeDir, name)),
  )
  const home: HomeFiles = { soul: "", user: "", memory: "", threads: "", journal: "" }
  HOME_FILE_NAMES.forEach(([key], index) => {
    home[key] = contents[index] ?? ""
  })
  return home
}

/**
 * Write one home file atomically: the whole payload lands in a temp file in
 * the same directory, then a rename swaps it in. A reader sees the old
 * contents or the new ones, never a half-written file.
 */
export async function writeHomeFile(
  homeDir: string,
  name: string,
  content: string,
): Promise<void> {
  if (name === "" || name.includes("/") || name.includes("\\")) {
    throw new Error(`writeHomeFile: name must be a bare file name, got ${JSON.stringify(name)}`)
  }
  await mkdir(homeDir, { recursive: true })
  const target = join(homeDir, name)
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o644 })
    await rename(tmp, target)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

/** Marker line prepended when a budget trims a digest. */
const TRIM_MARKER = "…(trimmed)"

/**
 * Cap `text` at `maxChars`, keeping the **tail** — the latest content lives at
 * the end of memory and journal files. Returns `""` for a non-positive budget.
 */
export function budget(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ""
  const limit = Math.floor(maxChars)
  if (text.length <= limit) return text
  return `${TRIM_MARKER}\n${text.slice(text.length - limit)}`
}

// ---------------------------------------------------------------------------
// Retired turn block (kept only for scripts/bus-smoke.mjs)
// ---------------------------------------------------------------------------

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

/** `Sat 05 Dec 2026, 21:04` — local weekday, date and time; nothing else. */
function formatTurnTime(now: Date): string {
  const weekday = WEEKDAYS[now.getDay()] ?? ""
  const month = MONTHS[now.getMonth()] ?? ""
  return `${weekday} ${pad2(now.getDate())} ${month} ${now.getFullYear()}, ${pad2(now.getHours())}:${pad2(now.getMinutes())}`
}

/**
 * A labeled line. Empty values keep the label (the fact is "unknown"), but
 * never a trailing space.
 */
function labeled(label: string, value: string): string {
  return value === "" ? `${label}:` : `${label}: ${value}`
}

/**
 * Data files carry data only. The [turn] label already names each section, so
 * a leading markdown H1 ("# MEMORY") is dead weight in every prompt — strip
 * it. Preambles are the templates' bug, fixed there; this is the safety net.
 */
function stripFileHeader(text: string): string {
  return text.replace(/^#[^\n]*\n?/, "").trim()
}

/**
 * Retired: compose the old `[turn]` block. No `src/` call site remains (the
 * bare-prompt contract forbids per-turn context); only `scripts/bus-smoke.mjs`
 * still imports it, so the helper is kept intact rather than deleted.
 */
export function composeTurnBlock(args: ComposeTurnBlockArgs): string {
  const anchorTime = args.anchor?.time ?? true
  const anchorRoom = args.anchor?.room ?? true
  const lines: string[] = ["[turn]"]
  if (anchorTime) lines.push(`time: ${formatTurnTime(args.now)}`)
  if (anchorRoom) {
    lines.push(labeled("room", args.channelCard))
    // policy only ships when it carries real rules (empty for DMs).
    if (args.roomPolicy !== "") lines.push(labeled("policy", args.roomPolicy))
  }
  if (args.identityNote !== undefined && args.identityNote !== "") {
    lines.push(labeled("identity-changed", args.identityNote))
  }

  if (args.audience === "private") {
    if (args.notes !== undefined && args.notes.length > 0) {
      const notes = budget(args.notes.join("\n"), 600)
      if (notes !== "") lines.push("notes:", notes)
    }
    const memory = budget(stripFileHeader(args.memory), args.budgets.memory)
    if (memory !== "") lines.push("memory:", memory)
    const journal = budget(stripFileHeader(args.journal), args.budgets.journal)
    if (journal !== "") lines.push("journal (latest):", journal)
  }

  lines.push("[/turn]")
  // A burst turn with nothing new carries pure conversation — no empty fence.
  if (lines.length === 2) return ""
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Prompt text
// ---------------------------------------------------------------------------

const MAX_SENDER_CHARS = 64
/** C0/C1 control characters, newlines included. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g
const WHITESPACE_RUN = /\s+/g

/**
 * Make a sender name safe for a single `[name]:` line: no control characters
 * or newlines, whitespace collapsed, at most 64 characters, never empty.
 */
export function sanitizeName(name: string): string {
  const flat = name.replace(CONTROL_CHARS, " ").replace(WHITESPACE_RUN, " ").trim()
  const capped = Array.from(flat).slice(0, MAX_SENDER_CHARS).join("").trimEnd()
  return capped === "" ? "user" : capped
}
