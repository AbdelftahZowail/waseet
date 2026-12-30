/**
 * WhatsApp session plumbing shared by the adapter and `waseet whatsapp login`.
 *
 * Owns the auth-state directory, the single-process lock, the session wipe on
 * logout and the Baileys Web version resolver (fresh fetch → cached → library
 * default, with a bounded timeout so a stalled network never wedges boot).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from "baileys"
import type { WAVersion } from "baileys"

const VERSION_CACHE_FILE = "waseet-version.json"
const LOCK_FILE = "adapter.lock"
const VERSION_TIMEOUT_MS = 15_000

export interface SessionLock {
  path: string
  release(): void
}

/** `channels.whatsapp.sessionDir` → absolute path (default `<dataDir>/whatsapp-auth`). */
export function resolveSessionDir(configured: unknown): string {
  let value = typeof configured === "string" ? configured.trim() : ""
  if (value === "") {
    value = join(process.env.WASEET_DATA_DIR ?? "data", "whatsapp-auth")
  } else if (value === "~") {
    value = homedir()
  } else if (value.startsWith("~/")) {
    value = join(homedir(), value.slice(2))
  }
  return resolve(value)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * One process per credentials. Writes `<sessionDir>/adapter.lock`; a live lock
 * held by another pid refuses start/login instead of provoking conflict loops.
 */
export function acquireSessionLock(sessionDir: string): SessionLock {
  mkdirSync(sessionDir, { recursive: true })
  const path = join(sessionDir, LOCK_FILE)
  if (existsSync(path)) {
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown }
      if (
        typeof record.pid === "number" &&
        Number.isInteger(record.pid) &&
        record.pid !== process.pid &&
        pidAlive(record.pid)
      ) {
        throw new Error(`whatsapp: session ${sessionDir} is in use by pid ${record.pid}`)
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("whatsapp:")) throw error
      // Unreadable or dead-pid lock: reclaim it below.
    }
  }
  writeFileSync(path, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), {
    mode: 0o600,
  })
  let released = false
  return {
    path,
    release(): void {
      if (released) return
      released = true
      try {
        unlinkSync(path)
      } catch {
        // Already gone; releasing is idempotent.
      }
    },
  }
}

/** pid of the live process holding this session's lock, or null when free/stale. */
export function sessionLockOwner(sessionDir: string): number | null {
  const path = join(sessionDir, LOCK_FILE)
  if (!existsSync(path)) return null
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown }
    if (typeof record.pid === "number" && Number.isInteger(record.pid) && pidAlive(record.pid)) {
      return record.pid
    }
  } catch {
    // unreadable lock
  }
  return null
}

/**
 * True when `creds.json` holds a linked account. QR pairing leaves
 * `registered: false` (only the pairing-code finish sets it true), so `me.id`
 * is the reliable signal; a failed or half-finished pairing leaves no `me`.
 */
export function hasRegisteredCreds(sessionDir: string): boolean {
  const path = join(sessionDir, "creds.json")
  if (!existsSync(path)) return false
  try {
    const creds = JSON.parse(readFileSync(path, "utf8")) as {
      me?: { id?: unknown } | null
    }
    return typeof creds.me?.id === "string" && creds.me.id !== ""
  } catch {
    return false
  }
}

/** Delete every auth file in the session dir (keeps the directory itself). */
export function wipeSessionDir(sessionDir: string): number {
  let removed = 0
  try {
    for (const name of readdirSync(sessionDir)) {
      if (name === LOCK_FILE) continue
      try {
        unlinkSync(join(sessionDir, name))
        removed += 1
      } catch {
        // Best effort; one stuck file must not abort the wipe.
      }
    }
  } catch {
    // Missing dir: nothing to wipe.
  }
  return removed
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(null), ms)
        timer.unref?.()
      }),
    ])
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function validVersion(value: unknown): value is WAVersion {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((part) => typeof part === "number" && Number.isFinite(part))
  )
}

function readCachedVersion(sessionDir: string): WAVersion | null {
  try {
    const parsed = JSON.parse(readFileSync(join(sessionDir, VERSION_CACHE_FILE), "utf8")) as {
      version?: unknown
    }
    return validVersion(parsed.version) ? parsed.version : null
  } catch {
    return null
  }
}

function writeCachedVersion(sessionDir: string, version: WAVersion): void {
  try {
    writeFileSync(
      join(sessionDir, VERSION_CACHE_FILE),
      JSON.stringify({ version, at: new Date().toISOString() }),
      "utf8",
    )
  } catch {
    // Caching is an optimization only.
  }
}

/**
 * Current WhatsApp Web version for the socket: Baileys' GitHub copy first
 * (the version Hermes' working pairing script uses — the `sw.js` revision has
 * been rejected with `bad-request` by `link_code_companion_reg`), then
 * `web.whatsapp.com/sw.js`, the last cached value, library default last
 * (caller omits `version` when null).
 */
export async function resolveBaileysVersion(
  sessionDir: string,
  log: (message: string) => void,
): Promise<WAVersion | null> {
  const fresh = await withTimeout(
    (async () => {
      const github = await fetchLatestBaileysVersion({})
      if (github.isLatest && validVersion(github.version)) return github.version
      const waWeb = await fetchLatestWaWebVersion({})
      if (waWeb.isLatest !== false && validVersion(waWeb.version)) return waWeb.version
      return null
    })(),
    VERSION_TIMEOUT_MS,
  )
  if (validVersion(fresh)) {
    writeCachedVersion(sessionDir, fresh)
    return fresh
  }

  const cached = readCachedVersion(sessionDir)
  if (cached !== null) {
    log(`whatsapp: version fetch failed — using cached WhatsApp Web version ${cached.join(".")}`)
    return cached
  }
  log("whatsapp: version fetch failed — using the library's bundled WhatsApp Web version")
  return null
}
