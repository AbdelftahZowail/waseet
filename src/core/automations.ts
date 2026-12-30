/**
 * Declarative automation jobs — `bots/<bot>/jobs/*.json` → engine automations.
 *
 * A bot home may park job definitions next to its persona files. Each
 * definition names a schedule (`cron` / `every` / `at`), a prompt (inline or a
 * file under the repo root) and an `enabled` flag; the prompt targets the
 * bot's anchor session. This module scans those files and reconciles the
 * running engine's automations to match:
 *
 *   enabled + absent            → create
 *   enabled + definition changed → delete + recreate (the engine has no update)
 *   enabled + identical          → leave alone (booting twice adds no duplicate)
 *   disabled                     → delete anything registered under that name
 *
 * Identity is `name` scoped to the bot home (`directory`), so two bots may
 * reuse a label without touching each other's jobs. The engine's automation
 * list is the source of truth, never a local cache — a gateway restart, a
 * manual dashboard delete, or a previous test run all reconcile correctly.
 *
 * Failure posture: one log line per job, then carry on. A missing anchor
 * session, an unreadable prompt file, a malformed schedule or a dead engine
 * never aborts boot. This module runs inside the gateway and inside throwaway
 * test processes; it never spawns, restarts or signals the engine.
 *
 * Imports are restricted to `core/engine.ts`, `core/store.ts` and
 * `core/config.ts` on purpose: the declarative surface must not depend on the
 * router or on any in-process scheduler state.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"

import type { Config } from "./config.js"
import type { EngineClient } from "./engine.js"
import type { Store } from "./store.js"

export type AutomationLogLevel = "info" | "warn" | "error"

/** Same JSON-lines logger shape as the gateway's `Logger`. */
export type AutomationLog = (
  level: AutomationLogLevel,
  msg: string,
  extra?: Record<string, unknown>,
) => void

/** The create payload's shape, borrowed from the one engine wrapper. */
type CreateInput = Parameters<EngineClient["automationCreate"]>[0]
type Trigger = CreateInput["trigger"]
/** One row of the engine's automation list. */
type AutomationRow = Awaited<ReturnType<EngineClient["automationList"]>>[number]

/** A job file, as far as this module cares about its fields. */
export interface JobDefinition {
  id?: string
  name: string
  enabled?: boolean
  schedule?: {
    kind?: string
    type?: string
    expr?: string
    cron?: string
    every?: string
    at?: string
    timezone?: string
    tz?: string
    display?: string
    [key: string]: unknown
  }
  prompt?: string
  prompt_file?: string
  /**
   * A shell action instead of a prompt action: the command runs on the
   * schedule with no session and no model — the watcher pattern, where the
   * script decides (usually against local state) whether anything deserves an
   * agent turn, and prompts one itself when it does.
   */
  command?: string
  [key: string]: unknown
}

/** The result of reading one job file (never throws). */
export interface ParsedJob {
  /** Absolute path of the definition file. */
  file: string
  /** Bot home id — the `bots/<name>` directory. */
  bot: string
  /** Absolute bot home directory. */
  botHome: string
  definition: JobDefinition | null
  /** Engine trigger when the schedule parsed; `null` on a parse error. */
  trigger: Trigger | null
  /** The prompt text read from the file (or the inline prompt). */
  prompt: string | null
  /** The engine action to register: prompt (with the text) or shell. */
  action: CreateInput["action"] | null
  /** Why the file could not be used; `null` when it parsed cleanly. */
  error: string | null
}

/** What reconciliation did for one job. */
export type JobAction =
  | "created"
  | "replaced"
  | "unchanged"
  | "disabled"
  | "deleted"
  | "skipped"
  | "failed"

export interface JobOutcome {
  bot: string
  job: string
  file: string
  action: JobAction
  automationID?: string
  /** How many registrations were removed (disabled/replaced jobs). */
  removed?: number
  error?: string
}

export interface ReconcileResult {
  /** Job files seen under the bots root. */
  scanned: number
  outcomes: JobOutcome[]
  /** Set when the scan/list failed before any job could be reconciled. */
  error?: string
}

export interface ReconcileOptions {
  engine: EngineClient
  store: Store
  config: Config
  log: AutomationLog
  /** Test override; defaults to `<repo>/bots` next to `config/waseet.json`. */
  botsRoot?: string
}

/** Where bot homes live, derived from the config path exactly like the router. */
export function botsRootFor(config: Config): string {
  return resolve(dirname(config.path), "..", "bots")
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null
}

/**
 * Map a definition's `schedule` onto an engine trigger. Accepts both the
 * declarative `{kind, expr, timezone}` form used by staged job files and the
 * engine's own `{type, cron|every|at, tz}` form, so a hand-written file does
 * not need a translation layer.
 */
function parseSchedule(schedule: unknown): { trigger: Trigger } | { error: string } {
  if (!isPlainObject(schedule)) return { error: "schedule is missing or not an object" }
  const kind = nonEmptyString(schedule.kind) ?? nonEmptyString(schedule.type)
  if (kind === null) return { error: "schedule.kind is missing" }

  const tz = nonEmptyString(schedule.timezone) ?? nonEmptyString(schedule.tz)
  const withTz = <T extends Trigger>(trigger: T): T => {
    if (tz !== null) (trigger as { tz?: string }).tz = tz
    return trigger
  }

  if (kind === "cron") {
    const expr = nonEmptyString(schedule.expr) ?? nonEmptyString(schedule.cron)
    if (expr === null) return { error: "cron schedule has no expr" }
    return { trigger: withTz({ type: "cron", cron: expr }) }
  }
  if (kind === "every") {
    const every = nonEmptyString(schedule.every) ?? nonEmptyString(schedule.expr)
    if (every === null) return { error: "every schedule has no interval" }
    return { trigger: withTz({ type: "every", every }) }
  }
  if (kind === "at") {
    const at = nonEmptyString(schedule.at) ?? nonEmptyString(schedule.expr)
    if (at === null) return { error: "at schedule has no instant" }
    return { trigger: withTz({ type: "at", at }) }
  }
  return { error: `unsupported schedule.kind ${JSON.stringify(kind)}` }
}

/** Resolve a job's prompt: inline text wins, then `prompt_file`. */
function readPrompt(
  definition: JobDefinition,
  file: string,
  repoRoot: string,
): { prompt: string | null; error: string | null } {
  const inline = nonEmptyString(definition.prompt)
  if (inline !== null) return { prompt: inline, error: null }

  const promptFile = nonEmptyString(definition.prompt_file)
  if (promptFile === null) return { prompt: null, error: "no prompt and no prompt_file" }

  const path = isAbsolute(promptFile) ? promptFile : join(repoRoot, promptFile)
  if (!existsSync(path)) return { prompt: null, error: `prompt file not found: ${path}` }
  try {
    const text = readFileSync(path, "utf8")
    if (text.trim() === "") return { prompt: null, error: `prompt file is empty: ${path}` }
    return { prompt: text, error: null }
  } catch (error) {
    return { prompt: null, error: `cannot read prompt file ${path}: ${messageOf(error)}` }
  }
}

/**
 * Read one job definition file. Never throws: a malformed file comes back with
 * `definition: null` and an `error`, so the caller can still log it per job.
 */
export function readJobFile(file: string, bot: string, botsRoot: string): ParsedJob {
  const botHome = join(botsRoot, bot)
  const repoRoot = dirname(botsRoot)
  const base: ParsedJob = {
    file,
    bot,
    botHome,
    definition: null,
    trigger: null,
    prompt: null,
    action: null,
    error: null,
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    return { ...base, error: `cannot read job JSON: ${messageOf(error)}` }
  }
  if (!isPlainObject(raw)) return { ...base, error: "job file is not a JSON object" }

  const name = nonEmptyString(raw.name)
  if (name === null) return { ...base, error: "job has no name" }

  const definition = raw as unknown as JobDefinition
  const schedule = parseSchedule(raw.schedule)
  if ("error" in schedule) return { ...base, definition, error: schedule.error }

  // A `command` job runs shell, not a prompt: no model call on its schedule.
  // The watcher pattern — the script decides whether anything deserves an
  // agent turn, and prompts one itself when it does.
  const command = nonEmptyString(definition.command)
  if (command !== null) {
    return {
      ...base,
      definition,
      trigger: schedule.trigger,
      prompt: null,
      action: { type: "shell", command },
      error: null,
    }
  }

  const prompt = readPrompt(definition, file, repoRoot)
  const error = prompt.error
  return {
    ...base,
    definition,
    trigger: schedule.trigger,
    prompt: prompt.prompt,
    action: prompt.prompt === null ? null : { type: "prompt", prompt: prompt.prompt },
    error,
  }
}

/** Every job JSON under `bots/<bot>/jobs`, sorted for stable order. */
function jobFiles(botsRoot: string): Array<{ bot: string; file: string }> {
  const out: Array<{ bot: string; file: string }> = []
  let bots: Array<{ name: string; isDirectory(): boolean }>
  try {
    bots = readdirSync(botsRoot, { withFileTypes: true })
  } catch {
    return out
  }
  for (const bot of [...bots].sort((left, right) => left.name.localeCompare(right.name))) {
    if (!bot.isDirectory() || bot.name.startsWith(".")) continue
    const jobsDir = join(botsRoot, bot.name, "jobs")
    let files: Array<{ name: string; isFile(): boolean }>
    try {
      files = readdirSync(jobsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of [...files].sort((left, right) => left.name.localeCompare(right.name))) {
      if (file.isFile() && file.name.endsWith(".json")) {
        out.push({ bot: bot.name, file: join(jobsDir, file.name) })
      }
    }
  }
  return out
}

/** The same directory, tolerant of a trailing slash or a `file://` prefix. */
function sameDirectory(left: string, right: string): boolean {
  const normalize = (value: string): string =>
    resolve(value.startsWith("file://") ? value.slice("file://".length) : value)
  return normalize(left) === normalize(right)
}

/** Does an engine row belong to this job's bot home? */
function belongsTo(row: AutomationRow, name: string, botHome: string, anchor: string | null): boolean {
  if (row.name !== name) return false
  if (sameDirectory(row.directory, botHome)) return true
  return anchor !== null && row.sessionID === anchor
}

/**
 * The engine resolves a relative `at` ("in 2 seconds", "2026-10-27T09:00")
 * to an absolute ISO instant when it stores the trigger, so the stored value
 * is not string-comparable with the definition. Compare absolute instants when
 * both parse; a relative definition is matched by type alone (a changed
 * relative instant is only worth acting on if the prompt changed too).
 */
function sameAt(current: string, desired: string): boolean {
  if (current === desired) return true
  const currentMs = Date.parse(current)
  const desiredMs = Date.parse(desired)
  if (!Number.isFinite(currentMs) || !Number.isFinite(desiredMs)) return true
  return Math.abs(currentMs - desiredMs) < 1_000
}

/**
 * Is the registered row exactly what this definition asks for? The engine may
 * echo or normalise `tz` (sometimes onto the row rather than the trigger), and
 * a definition without one accepts whatever is stored. Treat a missing side as
 * agreement so a normalised job never churns delete/recreate every boot.
 */
function sameDefinition(
  row: AutomationRow,
  trigger: Trigger,
  action: CreateInput["action"],
  session: string,
): boolean {
  const current = row.trigger
  if (current.type !== trigger.type) return false
  const agreesTz = (want: string | undefined, got: string | undefined): boolean =>
    want === undefined || got === undefined || want === got
  const storedTz = (current as { tz?: string }).tz ?? (row as { tz?: string }).tz
  if (current.type === "cron" && trigger.type === "cron") {
    if (current.cron !== trigger.cron) return false
    if (!agreesTz(trigger.tz, storedTz)) return false
  } else if (current.type === "every" && trigger.type === "every") {
    if (current.every !== trigger.every) return false
    if (!agreesTz(trigger.tz, storedTz)) return false
  } else if (current.type === "at" && trigger.type === "at") {
    if (!sameAt(current.at, trigger.at)) return false
    if (!agreesTz(trigger.tz, storedTz)) return false
  } else {
    return false
  }

  const stored = row.action
  if (action.type === "shell") {
    return stored.type === "shell" && stored.command === action.command
  }
  if (action.type !== "prompt") return false
  if (stored.type !== "prompt") return false
  if (stored.prompt !== action.prompt) return false
  return "session" in stored.to && stored.to.session === session
}

/**
 * Reconcile every declarative job into the engine. Resolves with a summary and
 * never throws; per-job failures are logged and collected.
 */
export async function reconcileAutomations(options: ReconcileOptions): Promise<ReconcileResult> {
  const { engine, store, config, log } = options
  const botsRoot = options.botsRoot ?? botsRootFor(config)
  const files = jobFiles(botsRoot).map(({ bot, file }) => readJobFile(file, bot, botsRoot))
  const outcomes: JobOutcome[] = []

  const record = (outcome: JobOutcome): void => {
    outcomes.push(outcome)
    const extra: Record<string, unknown> = {
      job: outcome.job,
      bot: outcome.bot,
      file: outcome.file,
      action: outcome.action,
    }
    if (outcome.automationID !== undefined) extra.automationId = outcome.automationID
    if (outcome.removed !== undefined) extra.removed = outcome.removed
    if (outcome.error !== undefined) extra.error = outcome.error
    log(outcome.action === "failed" ? "error" : "info", "automation job reconciled", extra)
  }

  let rows: AutomationRow[]
  try {
    rows = await engine.automationList()
  } catch (error) {
    const message = messageOf(error)
    log("warn", "automation job scan skipped: engine automation list failed", {
      botsRoot,
      error: message,
    })
    return { scanned: files.length, outcomes, error: message }
  }

  for (const job of files) {
    const name = job.definition?.name ?? job.file
    if (job.definition === null) {
      record({
        bot: job.bot,
        job: name,
        file: job.file,
        action: "skipped",
        error: job.error ?? "unusable job definition",
      })
      continue
    }

    const definition = job.definition
    const enabled = definition.enabled === true
    const existsForJob = (anchor: string | null): AutomationRow[] =>
      rows.filter((row) => belongsTo(row, name, job.botHome, anchor))

    try {
      // Disabled: nothing may remain registered. A missing anchor is fine here;
      // the name + home still identify anything a previous boot created.
      if (!enabled) {
        const anchor = store.anchorGet(job.bot)?.session_id ?? null
        const existing = existsForJob(anchor)
        for (const row of existing) {
          await engine.automationDelete(row.id)
          rows = rows.filter((candidate) => candidate.id !== row.id)
        }
        record({
          bot: job.bot,
          job: name,
          file: job.file,
          action: existing.length > 0 ? "deleted" : "disabled",
          ...(existing.length > 0 ? { removed: existing.length } : {}),
          ...(existing.length > 0 ? { automationID: existing[0]?.id } : {}),
        })
        continue
      }

      if (job.trigger === null || job.action === null) {
        record({
          bot: job.bot,
          job: name,
          file: job.file,
          action: "skipped",
          error: job.error ?? "enabled job has no usable schedule/action",
        })
        continue
      }

      const trigger = job.trigger
      const jobAction = job.action

      // Target: the bot's persistent anchor session (§3). Without one there is
      // nowhere to deliver, and inventing a session is not this module's job.
      // A shell job has no session of its own — the anchor is still required,
      // because a shell watcher is expected to prompt it by name.
      const anchor = store.anchorGet(job.bot)?.session_id ?? null
      if (anchor === null) {
        record({
          bot: job.bot,
          job: name,
          file: job.file,
          action: "skipped",
          error: "bot has no anchor session yet",
        })
        continue
      }

      const existing = existsForJob(anchor)
      const matching = existing.filter((row) => sameDefinition(row, trigger, jobAction, anchor))
      if (existing.length === 1 && matching.length === 1) {
        record({
          bot: job.bot,
          job: name,
          file: job.file,
          action: "unchanged",
          automationID: existing[0]?.id,
        })
        continue
      }

      // changed definition (or a duplicate from an earlier run): delete + create
      for (const row of existing) {
        await engine.automationDelete(row.id)
        rows = rows.filter((candidate) => candidate.id !== row.id)
      }

      // A prompt is delivered to the anchor; a shell command runs where the
      // automation does, with no session target.
      const action: CreateInput["action"] =
        jobAction.type === "prompt"
          ? { type: "prompt", prompt: jobAction.prompt, to: { session: anchor } }
          : jobAction.type === "shell"
            ? { type: "shell", command: jobAction.command }
            : jobAction

      const created = await engine.automationCreate({
        name,
        trigger,
        action,
        sessionID: anchor,
        directory: job.botHome,
      })
      rows.push(created)
      record({
        bot: job.bot,
        job: name,
        file: job.file,
        action: existing.length > 0 ? "replaced" : "created",
        automationID: created.id,
        ...(existing.length > 0 ? { removed: existing.length } : {}),
      })
    } catch (error) {
      record({
        bot: job.bot,
        job: name,
        file: job.file,
        action: "failed",
        error: messageOf(error),
      })
    }
  }

  return { scanned: files.length, outcomes }
}
