/**
 * OpenCode account usage — the three quota windows behind `/status`.
 *
 * Same upstream the webui's `account-usage` extension reads
 * (`https://opencode.ai/zen/go/v1/usage`), but this is the gateway's own thin
 * client: percentages, status and reset timestamps, cached for a minute so a
 * `/status` never stacks requests on the upstream. Nothing here is logged and
 * the key never leaves this module.
 *
 * Key resolution, first hit wins:
 *   1. `OPENCODE_GO_API_KEY` / `OPENCODE_ZEN_API_KEY` in the environment
 *   2. opencode's credential store (`~/.local/share/opencode/auth.json`,
 *      provider `opencode-go` then `opencode`)
 *   3. the webui extension's `config.json`, which is where a key pasted in the
 *      UI ends up — read-only fallback, no coupling beyond the path
 *
 * Every failure is a value, not a throw: `/status` must always answer.
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { recordUsage } from "./usage-log.js"

export type UsageWindowKey = "rolling" | "weekly" | "monthly"

export interface UsageWindow {
  /** Upstream health word: `ok`, `limited`, … */
  status: string
  /** 0–100, clamped. */
  percent: number
  resetsAt: string | null
}

export type AccountUsage =
  | { ok: true; usage: Record<UsageWindowKey, UsageWindow>; fetchedAt: number; source: string }
  | { ok: false; error: string; fetchedAt: number }

const USAGE_URL = "https://opencode.ai/zen/go/v1/usage"
const USER_AGENT = "waseet-gateway/1.0"
const OK_TTL_MS = 60_000
const FAILURE_TTL_MS = 15_000
const TIMEOUT_MS = 8_000
const WINDOW_KEYS: readonly UsageWindowKey[] = ["rolling", "weekly", "monthly"]

let cache: { at: number; body: AccountUsage } | null = null
let inflight: Promise<AccountUsage> | null = null

function xdg(env: string, fallback: string[]): string {
  const value = process.env[env]
  if (typeof value === "string" && value !== "") return value
  return join(homedir(), ...fallback)
}

function keyFromAuthStore(): string | null {
  const candidates = [
    join(xdg("XDG_DATA_HOME", [".local", "share"]), "opencode", "auth.json"),
    join(xdg("XDG_CONFIG_HOME", [".config"]), "opencode", "auth.json"),
  ]
  for (const path of candidates) {
    let store: unknown
    try {
      store = JSON.parse(readFileSync(path, "utf8"))
    } catch {
      continue
    }
    if (typeof store !== "object" || store === null) continue
    for (const id of ["opencode-go", "opencode"]) {
      const entry = (store as Record<string, { key?: unknown } | undefined>)[id]
      const key = entry?.key
      if (typeof key === "string" && key.trim() !== "") return key.trim()
    }
  }
  return null
}

/** A key pasted into the webui extension's config — the last resort. */
function keyFromWebuiExtension(): string | null {
  const path = join(
    xdg("XDG_CONFIG_HOME", [".config"]),
    "opencode",
    "webui-extensions",
    "account-usage",
    "config.json",
  )
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { apiKey?: unknown }
    return typeof parsed.apiKey === "string" && parsed.apiKey.trim() !== ""
      ? parsed.apiKey.trim()
      : null
  } catch {
    return null
  }
}

/** Every key source we know, in precedence order. */
function candidateKeys(): { key: string; source: string }[] {
  const out: { key: string; source: string }[] = []
  const env = process.env.OPENCODE_GO_API_KEY ?? process.env.OPENCODE_ZEN_API_KEY
  if (typeof env === "string" && env.trim() !== "") out.push({ key: env.trim(), source: "env" })
  const stored = keyFromAuthStore()
  if (stored !== null) out.push({ key: stored, source: "auth" })
  const pasted = keyFromWebuiExtension()
  if (pasted !== null && pasted !== stored) out.push({ key: pasted, source: "webui" })
  return out
}

function toNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(number) ? number : null
}

/** Tolerant to field drift, strict about types; a gauge never reads past full. */
function normalizeWindow(raw: unknown): UsageWindow {
  const source = (raw ?? {}) as Record<string, unknown>
  const percent = toNumber(source.percent ?? source.utilization ?? source.usedPercent ?? source.used_percent)
  const resets = source.resetsAt ?? source.resets_at ?? source.resetAt ?? source.reset_at
  return {
    status: typeof source.status === "string" ? source.status : "unknown",
    percent: percent === null ? 0 : Math.max(0, Math.min(100, Math.round(percent))),
    resetsAt: typeof resets === "string" ? resets : null,
  }
}

function normalizeUsage(body: unknown): Record<UsageWindowKey, UsageWindow> {
  const root = (body ?? {}) as Record<string, unknown>
  const usage = (root.usage ?? root) as Record<string, unknown>
  const out = {} as Record<UsageWindowKey, UsageWindow>
  for (const key of WINDOW_KEYS) out[key] = normalizeWindow(usage[key])
  return out
}

/** One upstream attempt. `retriable` = the credential was rejected, try the next. */
async function requestUsage(creds: { key: string; source: string }): Promise<AccountUsage & { retriable?: boolean }> {
  let res: Response
  try {
    res = await fetch(USAGE_URL, {
      headers: {
        authorization: `Bearer ${creds.key}`,
        accept: "application/json",
        "user-agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `unreachable (${message})`, fetchedAt: Date.now() }
  }
  const text = await res.text()
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    body = null
  }
  if (!res.ok) {
    const upstream = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error
    const code = typeof upstream?.code === "string" ? upstream.code : `HTTP ${res.status}`
    const retriable = res.status === 401 || res.status === 403 || /expired|invalid/i.test(code)
    return { ok: false, error: `${code} (key via ${creds.source})`, fetchedAt: Date.now(), retriable }
  }
  return { ok: true, usage: normalizeUsage(body), fetchedAt: Date.now(), source: creds.source }
}

/**
 * The key that last worked, so a stale credential in the auth store does not
 * cost one rejected request every refresh. `auth` holds an expired key on most
 * boxes while the webui copy is current — hence the fall-through.
 */
let workingSource: string | null = null

async function fetchUsage(): Promise<AccountUsage> {
  const candidates = candidateKeys()
  if (candidates.length === 0) {
    return { ok: false, error: "no OpenCode Go API key", fetchedAt: Date.now() }
  }
  const ordered = [
    ...candidates.filter((candidate) => candidate.source === workingSource),
    ...candidates.filter((candidate) => candidate.source !== workingSource),
  ]
  let last: AccountUsage = { ok: false, error: "no OpenCode Go API key", fetchedAt: Date.now() }
  for (const creds of ordered) {
    const attempt = await requestUsage(creds)
    if (attempt.ok) {
      workingSource = creds.source
      return attempt
    }
    last = attempt
    if (attempt.retriable !== true) break
  }
  return last
}

/** Cached read: one upstream call per minute at most, 15 s after a failure. */
export async function loadAccountUsage(force = false): Promise<AccountUsage> {
  const now = Date.now()
  if (cache !== null) {
    const ttl = cache.body.ok ? OK_TTL_MS : FAILURE_TTL_MS
    if (!force && now - cache.at < ttl) return cache.body
  }
  if (inflight !== null) return await inflight
  const pending = fetchUsage()
    .catch(
      (error): AccountUsage => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        fetchedAt: Date.now(),
      }),
    )
    .then((body) => {
      cache = { at: Date.now(), body }
      if (body.ok) recordUsage("opencode-go", body.usage)
      return body
    })
    .finally(() => {
      inflight = null
    })
  inflight = pending
  return await pending
}

/** One line per window: `5h 1% · week 88% · month 91%`, or the failure reason. */
export function usageLine(usage: AccountUsage, now = Date.now()): string {
  if (!usage.ok) return `unavailable (${usage.error})`
  const labels: Record<UsageWindowKey, string> = { rolling: "5h", weekly: "week", monthly: "month" }
  return WINDOW_KEYS.map((key) => {
    const window = usage.usage[key]
    const reset = resetIn(window.resetsAt, now)
    return `${labels[key]} ${window.percent}%${reset === "" ? "" : ` (${reset})`}`
  }).join(" · ")
}

/** The same windows as `usageLine`, one per line for `/usage`. */
export function usageLines(usage: AccountUsage, now = Date.now()): string[] {
  if (!usage.ok) return [`unavailable (${usage.error})`]
  const labels: Record<UsageWindowKey, string> = { rolling: "5h", weekly: "Week", monthly: "Month" }
  return WINDOW_KEYS.map((key) =>
    windowLine(labels[key], usage.usage[key].percent, usage.usage[key].resetsAt, now),
  )
}

/** `Week: 41% used · resets in 3d` */
export function windowLine(
  label: string,
  percent: number,
  resetsAt: string | null,
  now = Date.now(),
): string {
  const reset = resetIn(resetsAt, now)
  const tail = reset === "" ? "" : reset === "resets now" ? " · resets now" : ` · resets in ${reset}`
  return `${label}: ${percent}% used${tail}`
}

/** `3h 20m`, `4d`, `soon` — the time left before a window resets. */
export function resetIn(resetsAt: string | null, now = Date.now()): string {
  if (resetsAt === null) return ""
  const at = Date.parse(resetsAt)
  if (Number.isNaN(at)) return ""
  const left = at - now
  if (left <= 0) return "resets now"
  const minutes = Math.round(left / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d`
}

/** Drop the module cache — tests and `/status refresh`. */
export function resetAccountUsageCache(): void {
  cache = null
  inflight = null
  workingSource = null
}
