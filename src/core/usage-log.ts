/**
 * A history of the Claude and OpenCode Go limits, one JSON line per change in
 * `data/usage-history.jsonl`. It records the reads the gateway already makes;
 * while sessions work, one extra read per interval fills the gaps.
 */

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

export type UsageSample = Record<string, { percent: number; resetsAt: string | null }>

let file: string | null = null
const last = new Map<string, string>()

export function usageLogTo(path: string | null): void {
  file = path
  last.clear()
}

/** Never throws: history is a side effect of a read the user is waiting for. */
export function recordUsage(account: "claude" | "opencode-go", windows: UsageSample): void {
  if (file === null) return
  const key = JSON.stringify(Object.entries(windows).map(([id, window]) => [id, window.percent]))
  if (last.get(account) === key) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), account, windows })}\n`, { mode: 0o600 })
    last.set(account, key)
  } catch {
    // Disk trouble must not break /usage.
  }
}
