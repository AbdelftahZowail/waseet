/**
 * Claude subscription usage — the 5-hour session and weekly limit windows.
 *
 * Same upstream the webui's `claude-usage` extension reads (Claude Code's own
 * OAuth usage endpoint), but this is the gateway's own thin client so the
 * `usage` tool works with no webui in the loop. The OAuth token lives in
 * ~/.claude/.credentials.json (CLAUDE_CONFIG_DIR overrides the directory) and
 * never leaves this module. A token near expiry is refreshed through the
 * public Claude Code OAuth flow and written back, so Claude Code and the
 * gateway keep sharing one login. Nothing here is logged.
 *
 * Every failure is a value, not a throw: the tool must always answer.
 */

import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { windowLine } from "./account-usage.js"
import { recordUsage } from "./usage-log.js"

export interface ClaudeWindow {
  id: string
  label: string
  kind: "session" | "weekly"
  windowDurationMins: number
  /** 0-100, rounded to 0.1. */
  usedPercent: number
  resetsAt: string | null
}

export type ClaudeUsage =
  | { ok: true; plan: string; windows: ClaudeWindow[]; fetchedAt: number }
  | { ok: false; error: string; fetchedAt: number }

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1"
const OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
const CLAUDE_VERSION = "2.1.358"
const TIMEOUT_MS = 15_000
const OK_TTL_MS = 60_000
const FAILURE_TTL_MS = 15_000

let cache: { at: number; body: ClaudeUsage } | null = null
let inflight: Promise<ClaudeUsage> | null = null

function configDir(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR?.trim()
  return dir || join(homedir(), ".claude")
}

function credentialsPath(): string {
  return join(configDir(), ".credentials.json")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readJsonRecord(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function oauthBlock(creds: Record<string, unknown>): Record<string, unknown> | null {
  const block = creds.claudeAiOauth
  return isRecord(block) ? block : null
}

function claudeHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "user-agent": `claude-cli/${CLAUDE_VERSION} (external, cli)`,
  }
}

function expiresAtMs(oauth: Record<string, unknown>): number | null {
  const raw = oauth.expiresAt
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null
  return raw > 1e12 ? raw : raw * 1000
}

async function refreshAccessToken(creds: Record<string, unknown>): Promise<Record<string, unknown>> {
  const oauth = oauthBlock(creds)
  const refreshToken = oauth?.refreshToken
  if (typeof refreshToken !== "string" || refreshToken.trim() === "") {
    throw new Error("Claude login has no refresh token")
  }
  const res = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": `claude-cli/${CLAUDE_VERSION} (external, cli)`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLAUDE_CLIENT_ID,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    body = null
  }
  if (!res.ok || !isRecord(body) || typeof body.access_token !== "string") {
    throw new Error(`token refresh failed (HTTP ${res.status})`)
  }
  const next: Record<string, unknown> = {
    ...creds,
    claudeAiOauth: {
      ...(oauth ?? {}),
      accessToken: body.access_token,
      ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
      ...(typeof body.expires_in === "number" && Number.isFinite(body.expires_in)
        ? { expiresAt: Date.now() + body.expires_in * 1000 - 60_000 }
        : {}),
    },
  }
  // Persist so Claude Code and the gateway share the fresh token.
  try {
    const path = credentialsPath()
    const tmp = `${path}.waseet-usage.tmp`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  } catch {
    // Keep using the refreshed token in memory even if the write failed.
  }
  return next
}

async function tokenFromCredentials(): Promise<{ token: string; creds: Record<string, unknown> }> {
  let creds = readJsonRecord(credentialsPath())
  if (creds === null) throw new Error("Claude login not found (~/.claude/.credentials.json)")
  const oauth = oauthBlock(creds)
  const access = oauth?.accessToken
  if (typeof access !== "string" || access.trim() === "") {
    throw new Error("Claude login has no access token (sign in with Claude Code once)")
  }
  const exp = expiresAtMs(oauth ?? {})
  if (exp !== null && exp <= Date.now() + 120_000) {
    try {
      creds = await refreshAccessToken(creds)
    } catch {
      // Fall through: the current token may still work until actually rejected.
    }
  }
  const token = oauthBlock(creds)?.accessToken
  if (typeof token !== "string" || token.trim() === "") {
    throw new Error("Claude login has no access token after refresh")
  }
  return { token: token.trim(), creds }
}

function toNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
  return Number.isFinite(number) ? number : null
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10))
}

function windowFrom(
  raw: unknown,
  id: string,
  label: string,
  kind: "session" | "weekly",
  windowDurationMins: number,
): ClaudeWindow | null {
  if (!isRecord(raw)) return null
  const precise = toNumber(raw.utilization_precise)
  const percent = precise !== null ? precise : toNumber(raw.utilization)
  if (percent === null) return null
  const resets = raw.resets_at
  return {
    id,
    label,
    kind,
    windowDurationMins,
    usedPercent: clampPercent(percent),
    resetsAt: typeof resets === "string" && resets !== "" ? resets : null,
  }
}

function scopedLabel(key: string): string {
  const token = key.replace(/^seven_day_/, "")
  const known: Record<string, string> = {
    opus: "Opus",
    sonnet: "Sonnet",
    haiku: "Haiku",
    fable: "Fable",
    cowork: "Cowork",
    oauth_apps: "OAuth apps",
  }
  const name = known[token] ?? token.replaceAll("_", " ").replace(/^\w/, (c) => c.toUpperCase())
  return `Weekly · ${name}`
}

function normalizeWindows(body: Record<string, unknown>): ClaudeWindow[] {
  const windows: ClaudeWindow[] = []
  const five = windowFrom(body.five_hour, "five_hour", "Session", "session", 300)
  if (five) windows.push(five)
  const week = windowFrom(body.seven_day, "seven_day", "Weekly", "weekly", 10080)
  if (week) windows.push(week)
  // Optional model-scoped weekly windows (usually null on Pro).
  for (const key of Object.keys(body)) {
    if (!key.startsWith("seven_day_") || key === "seven_day" || key === "seven_day_breakdown") continue
    if (key === "seven_day_oauth_apps" || key === "seven_day_cowork") continue
    const win = windowFrom(body[key], key, scopedLabel(key), "weekly", 10080)
    if (win) windows.push(win)
  }
  return windows
}

function planLabel(creds: Record<string, unknown>, body: Record<string, unknown>): string {
  const cedar = isRecord(body.cedar_ember) ? body.cedar_ember : null
  const props = cedar !== null && isRecord(cedar.event_props) ? cedar.event_props : null
  const tier = typeof props?.tier === "string" ? props.tier : undefined
  const sub = oauthBlock(creds)?.subscriptionType
  const raw = tier ?? (typeof sub === "string" ? sub : "")
  const token = raw.toLowerCase().replace(/^claude_/, "")
  if (token === "pro" || token === "max" || token === "team" || token === "enterprise") {
    return `Claude ${token.charAt(0).toUpperCase()}${token.slice(1)}`
  }
  return "Claude"
}

async function fetchClaudeUsage(): Promise<ClaudeUsage> {
  let creds: Record<string, unknown>
  let token: string
  try {
    const got = await tokenFromCredentials()
    creds = got.creds
    token = got.token
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      fetchedAt: Date.now(),
    }
  }

  let res: Response
  try {
    res = await fetch(USAGE_URL, {
      headers: { ...claudeHeaders(token), accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.status === 401) {
      try {
        creds = await refreshAccessToken(creds)
        const fresh = oauthBlock(creds)?.accessToken
        if (typeof fresh === "string" && fresh.trim() !== "") {
          token = fresh.trim()
          res = await fetch(USAGE_URL, {
            headers: { ...claudeHeaders(token), accept: "application/json" },
            signal: AbortSignal.timeout(TIMEOUT_MS),
          })
        }
      } catch {
        // Fall through with the original 401 response.
      }
    }
  } catch (error) {
    return {
      ok: false,
      error: `unreachable (${error instanceof Error ? error.message : String(error)})`,
      fetchedAt: Date.now(),
    }
  }

  const text = await res.text()
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    body = null
  }
  if (!res.ok) {
    return {
      ok: false,
      error: res.status === 429 ? "rate limited" : `HTTP ${res.status}`,
      fetchedAt: Date.now(),
    }
  }
  if (!isRecord(body)) {
    return { ok: false, error: "unreadable response", fetchedAt: Date.now() }
  }
  const windows = normalizeWindows(body)
  if (windows.length === 0) {
    return { ok: false, error: "no usage windows in response", fetchedAt: Date.now() }
  }
  return { ok: true, plan: planLabel(creds, body), windows, fetchedAt: Date.now() }
}

/** Cached read: one upstream call per minute at most, 15 s after a failure. */
export async function loadClaudeUsage(force = false): Promise<ClaudeUsage> {
  const now = Date.now()
  if (cache !== null) {
    const ttl = cache.body.ok ? OK_TTL_MS : FAILURE_TTL_MS
    if (!force && now - cache.at < ttl) return cache.body
  }
  if (inflight !== null) return await inflight
  const pending = fetchClaudeUsage()
    .catch(
      (error): ClaudeUsage => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        fetchedAt: Date.now(),
      }),
    )
    .then((body) => {
      cache = { at: Date.now(), body }
      if (body.ok) {
        recordUsage(
          "claude",
          Object.fromEntries(body.windows.map((w) => [w.id, { percent: w.usedPercent, resetsAt: w.resetsAt }])),
        )
      }
      return body
    })
    .finally(() => {
      inflight = null
    })
  inflight = pending
  return await pending
}

/** One line per window, or the failure reason. */
export function claudeUsageLines(usage: ClaudeUsage, now = Date.now()): string[] {
  if (!usage.ok) return [`unavailable (${usage.error})`]
  return usage.windows.map((window) =>
    windowLine(window.label, window.usedPercent, window.resetsAt, now),
  )
}
