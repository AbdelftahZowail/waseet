/**
 * Test adapter — knob schema, defaults and defensive config parsing.
 *
 * Source of truth: `docs/CONTRACTS.md` §2 (adapter kit + degradation map).
 *
 * Everything the adapter simulates is a knob here: nothing is hardcoded in the
 * adapter body. Config arrives either from the gateway (`ctx.cfg` exposing
 * `get("channels.test")`) or as a plain object; both shapes are normalised by
 * `sectionFromConfig` in `index.ts`.
 *
 * The one rule that is not a knob: `enabled` must be exactly `true` for the
 * adapter to start. The module is a test tool, never a live channel.
 */

import type { Caps, MarkdownCap } from "../kit.js"

export type EditMode = "edit" | "draft" | "append" | "none"
export type RateLimitMode = "queue" | "error"
export type FaultDirection = "both" | "inbound" | "outbound"

/** One scripted outbound failure, keyed by 1-based outbound call index. */
export interface FailureInjection {
  /** 1-based index of the outbound call that fails (send/edit/draft/file). */
  at: number
  /** `429` carries retry-after and is retried; `error` is a hard failure. */
  kind: "error" | "429"
  /** Seconds the simulated platform asks us to wait (429 only). */
  retryAfterSec: number
  /** Human message carried by the simulated failure. */
  message?: string
}

export interface ConsoleKnobs {
  /** Off by default; the console never autostarts without this. */
  enabled: boolean
  /** 0 picks an ephemeral port. Binding is always 127.0.0.1. */
  port: number
}

export interface Knobs {
  /** Artificial delay per outbound platform call. */
  latencyMs: number
  /** Uniform extra delay in [0, jitterMs]. */
  jitterMs: number
  /** Probability a message is dropped in `direction`. */
  dropRate: number
  /** Probability a message is delivered twice in `direction`. */
  duplicateRate: number
  direction: FaultDirection
  /** Outbound text-message ceiling per second; 0 disables the cap. */
  maxSendsPerSec: number
  /** Outbound edit ceiling per second; 0 disables the cap. */
  maxEditsPerSec: number
  /** `queue` slows down; `error` surfaces a 429 with retry_after (then retries). */
  rateLimitMode: RateLimitMode
  /** How `edit()` behaves on the simulated platform. */
  editMode: EditMode
  /** Edits requested inside this window collapse into one platform call. */
  coalesceMs: number
  /** 429 retries before the call is reported as failed. */
  maxRetries: number
  failures: FailureInjection[]
  console: ConsoleKnobs
}

export interface Settings {
  caps: Caps
  knobs: Knobs
}

export const DEFAULT_CAPS: Caps = {
  edit: true,
  buttons: true,
  threads: true,
  files: true,
  fileOut: true,
  typing: true,
  draft: false,
  maxLen: 4096,
  markdown: "limited",
}

export const DEFAULT_KNOBS: Knobs = {
  latencyMs: 0,
  jitterMs: 0,
  dropRate: 0,
  duplicateRate: 0,
  direction: "both",
  maxSendsPerSec: 0,
  maxEditsPerSec: 0,
  rateLimitMode: "queue",
  editMode: "edit",
  coalesceMs: 0,
  maxRetries: 3,
  failures: [],
  console: { enabled: false, port: 0 },
}

export function defaultSettings(): Settings {
  return { caps: { ...DEFAULT_CAPS }, knobs: cloneKnobs(DEFAULT_KNOBS) }
}

export function cloneKnobs(knobs: Knobs): Knobs {
  return {
    ...knobs,
    failures: knobs.failures.map((failure) => ({ ...failure })),
    console: { ...knobs.console },
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const EDIT_MODES: readonly EditMode[] = ["edit", "draft", "append", "none"]
const RATE_MODES: readonly RateLimitMode[] = ["queue", "error"]
const DIRECTIONS: readonly FaultDirection[] = ["both", "inbound", "outbound"]
const MARKDOWN: readonly MarkdownCap[] = ["none", "limited", "full"]

function numberIn(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function intIn(value: unknown, fallback: number, min: number, max: number): number {
  return Math.floor(numberIn(value, fallback, min, max))
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

/** Parse a `caps` override on top of `base`. */
export function mergeCaps(base: Caps, raw: unknown): Caps {
  const source: Record<string, unknown> = isRecord(raw) ? raw : {}
  const numberField = (key: keyof Caps, fallback: number): number =>
    typeof source[key] === "number" ? (source[key] as number) : fallback
  const boolField = (key: keyof Caps, fallback: boolean): boolean =>
    typeof source[key] === "boolean" ? (source[key] as boolean) : fallback

  const maxLenRaw = numberField("maxLen", base.maxLen)
  return {
    edit: boolField("edit", base.edit),
    buttons: boolField("buttons", base.buttons),
    threads: boolField("threads", base.threads),
    files: boolField("files", base.files),
    fileOut: boolField("fileOut", base.fileOut ?? true),
    typing: boolField("typing", base.typing),
    draft: boolField("draft", base.draft ?? false),
    maxLen: Number.isFinite(maxLenRaw) ? Math.floor(Math.min(100_000, Math.max(512, maxLenRaw))) : 4096,
    markdown: oneOf(source.markdown, MARKDOWN, base.markdown),
  }
}

function mergeFailures(raw: unknown, fallback: FailureInjection[]): FailureInjection[] {
  if (!Array.isArray(raw)) return fallback.map((failure) => ({ ...failure }))
  const out: FailureInjection[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const at = typeof entry.at === "number" && Number.isInteger(entry.at) && entry.at >= 1 ? entry.at : null
    if (at === null) continue
    const kind = entry.kind === "429" || entry.kind === "error" ? entry.kind : "error"
    const retryAfterSec =
      typeof entry.retryAfterSec === "number" && Number.isFinite(entry.retryAfterSec)
        ? Math.min(60, Math.max(0, entry.retryAfterSec))
        : 0.05
    const failure: FailureInjection = { at, kind, retryAfterSec }
    if (typeof entry.message === "string" && entry.message.trim() !== "") {
      failure.message = entry.message.trim()
    }
    out.push(failure)
  }
  return out
}

/**
 * Merge a config section (or an update payload) onto `base`.
 *
 * `section.knobs` is the documented home, but a flat section is accepted too so
 * a scenario/config can stay terse. `section.console` is read from either
 * place. Unknown keys are ignored, never fatal.
 */
export function mergeSettings(base: Settings, raw: unknown): Settings {
  const section: Record<string, unknown> = isRecord(raw) ? raw : {}
  const knobsSource: Record<string, unknown> = isRecord(section.knobs) ? section.knobs : section
  const caps = mergeCaps(base.caps, section.caps)
  const current = base.knobs
  const consoleSource = isRecord(section.console)
    ? section.console
    : isRecord(knobsSource.console)
      ? knobsSource.console
      : {}

  const knobs: Knobs = {
    latencyMs: numberIn(knobsSource.latencyMs, current.latencyMs, 0, 60_000),
    jitterMs: numberIn(knobsSource.jitterMs, current.jitterMs, 0, 60_000),
    dropRate: numberIn(knobsSource.dropRate, current.dropRate, 0, 1),
    duplicateRate: numberIn(knobsSource.duplicateRate, current.duplicateRate, 0, 1),
    direction: oneOf(knobsSource.direction, DIRECTIONS, current.direction),
    maxSendsPerSec: intIn(knobsSource.maxSendsPerSec, current.maxSendsPerSec, 0, 1_000_000),
    maxEditsPerSec: intIn(knobsSource.maxEditsPerSec, current.maxEditsPerSec, 0, 1_000_000),
    rateLimitMode: oneOf(knobsSource.rateLimitMode, RATE_MODES, current.rateLimitMode),
    editMode: oneOf(knobsSource.editMode, EDIT_MODES, current.editMode),
    coalesceMs: intIn(knobsSource.coalesceMs, current.coalesceMs, 0, 60_000),
    maxRetries: intIn(knobsSource.maxRetries, current.maxRetries, 0, 20),
    failures:
      knobsSource.failures !== undefined
        ? mergeFailures(knobsSource.failures, current.failures)
        : current.failures.map((failure) => ({ ...failure })),
    console: {
      enabled: boolOr(consoleSource.enabled, current.console.enabled),
      port: intIn(consoleSource.port, current.console.port, 0, 65_535),
    },
  }

  return { caps, knobs }
}
