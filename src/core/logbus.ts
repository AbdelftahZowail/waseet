/**
 * In-process log buffer for the virtual test channel.
 *
 * The gateway logger writes JSON lines to stderr; the test console needs to
 * show the same lines live without shelling out to journalctl. `LogBuffer`
 * keeps a bounded ring in memory and lets one or more subscribers stream it.
 *
 * Secrets are redacted here, once, so no consumer has to remember to do it.
 */

export type LogLevel = "info" | "warn" | "error"

export interface LogEntry {
  /** Epoch milliseconds. */
  at: number
  level: LogLevel
  msg: string
  fields?: Record<string, unknown>
}

export interface LogView {
  recent(limit?: number): LogEntry[]
  subscribe(fn: (entry: LogEntry) => void): () => void
}

const SENSITIVE_KEY = /(token|secret|password|authorization|api[-_]?key|bearer|cookie)/i
const TOKEN_LIKE =
  /\b(?:bot)?\d{6,}:[A-Za-z0-9_-]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi
const MAX_STRING = 2_000
const MAX_DEPTH = 4
const MAX_KEYS = 40

function cleanString(value: string): string {
  const clipped = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value
  return clipped.replace(TOKEN_LIKE, "***")
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "…"
  if (typeof value === "string") return cleanString(value)
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value
  if (Array.isArray(value)) return value.slice(0, MAX_KEYS).map((item) => redact(item, depth + 1))
  if (typeof value === "object") {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_KEYS) break
      count += 1
      out[key] = SENSITIVE_KEY.test(key) ? "***" : redact(item, depth + 1)
    }
    return out
  }
  return String(value)
}

export class LogBuffer implements LogView {
  private readonly entries: LogEntry[] = []
  private readonly subscribers = new Set<(entry: LogEntry) => void>()

  constructor(private readonly limit = 1_000) {}

  push(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    const entry: LogEntry = {
      at: Date.now(),
      level,
      msg: cleanString(msg),
    }
    if (fields !== undefined && Object.keys(fields).length > 0) {
      entry.fields = redact(fields) as Record<string, unknown>
    }
    this.entries.push(entry)
    if (this.entries.length > this.limit) {
      this.entries.splice(0, this.entries.length - this.limit)
    }
    for (const subscriber of this.subscribers) {
      try {
        subscriber(entry)
      } catch {
        // A broken console must never make the gateway logger throw.
      }
    }
  }

  recent(limit = 200): LogEntry[] {
    const count = Math.max(0, Math.min(this.limit, Math.floor(limit)))
    return count === 0 ? [] : this.entries.slice(-count)
  }

  subscribe(fn: (entry: LogEntry) => void): () => void {
    this.subscribers.add(fn)
    return () => {
      this.subscribers.delete(fn)
    }
  }
}
