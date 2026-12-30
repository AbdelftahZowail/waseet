/**
 * Gateway boot — the process entry point (`node dist/core/gateway.js`).
 *
 * Boot order is fixed by `docs/CONTRACTS.md` §12 and the M0 brief:
 *   1. single-instance lock (`<dataDir>/waseet.lock`)   — stale reclaim only
 *   2. Config load
 *   3. Store open (`<dataDir>/waseet.db`)
 *   4. module scan → loadAll → startAll
 *   5. obligation sweep (`store.obligationClaim`)
 *   6. plugin token (`<dataDir>/plugin-token`, 0600)
 *   7. HealthServer + engine probe/watch
 *   8. log `ready`
 *
 * Signals: SIGINT/SIGTERM dispose modules, close health and the store, release
 * the lock, exit 0. SIGHUP re-scans and restarts modules, then sweeps
 * obligations again. A config-file change is logged only (§7: `waseet reload`
 * owns restarts, the watcher owns visibility).
 *
 * The engine is never spawned or restarted here — discovery is read-only and
 * a missing engine degrades `/health`, never boot.
 */

import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Dirent,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type {
  Adapter,
  Inbound,
  InboundOutcome,
  LogView,
  RoomRef,
  TraceSnapshot,
} from "../adapters/kit.js"
import { reconcileAutomations } from "./automations.js"
import { Config } from "./config.js"
import { EngineClient } from "./engine.js"
import { HealthServer, type HealthEngineBlock, type HealthMcpBotEntry } from "./health.js"
import { LogBuffer } from "./logbus.js"
import { McpServer, toolsWithSendFile } from "./mcp.js"
import { syncMcpConfig } from "./mcp-config.js"
import { usageLogTo } from "./usage-log.js"
import { ModuleRegistry } from "./modules.js"
import { Router } from "./router.js"
import { Store } from "./store.js"
import { buildTrace } from "./trace.js"

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Repository root, derived from the compiled file (`dist/core/gateway.js` →
 * `../..`). Module roots are resolved against this, never against the shell's
 * cwd, so `node /path/to/waseet/dist/core/gateway.js` finds its adapters anywhere.
 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

/** Env-overridable paths (brief: WASEET_CONFIG / WASEET_DATA_DIR). */
function configPathFromEnv(): string {
  return resolve(process.env.WASEET_CONFIG ?? join(REPO_ROOT, "config", "waseet.json"))
}

function dataDirFromEnv(): string {
  return resolve(process.env.WASEET_DATA_DIR ?? join(REPO_ROOT, "data"))
}

const DEFAULT_MODULE_ROOTS = ["dist/adapters", "dist/packs"]

/** How far a lock's `startedAt` may differ from the live process start. */
const LOCK_START_TOLERANCE_MS = 5_000

// ---------------------------------------------------------------------------
// Structured logging
// ---------------------------------------------------------------------------

export type LogLevel = "info" | "warn" | "error"

/** JSON-lines logger. `extra` fields are merged into the line. */
export type Logger = (level: LogLevel, msg: string, extra?: Record<string, unknown>) => void

export function createLogger(
  tap?: (level: LogLevel, msg: string, extra?: Record<string, unknown>) => void,
): Logger {
  return (level, msg, extra = {}) => {
    const line = { ts: new Date().toISOString(), level, msg, pid: process.pid, ...extra }
    process.stderr.write(`${JSON.stringify(line)}\n`)
    if (tap !== undefined) {
      try {
        tap(level, msg, extra)
      } catch {
        // Observability must never break the logger.
      }
    }
  }
}

/** Logger shape modules receive (§2 adapter ctx): an object, not the core function. */
export interface ModuleLog {
  info(msg: string): void
  warn(msg: string): void
  error(msg: string): void
}

/** Context handed to every module's `start(ctx)` (§2 adapter ctx shape). */
export interface GatewayContext {
  cfg: Config
  log: ModuleLog
  fetch: typeof globalThis.fetch
  /** Inbound traffic lands here; the router owns everything after this seam. */
  onInbound: (inbound: Inbound) => void
  /** Awaitable inbound pipeline for request/response channels. */
  runInbound: (inbound: Inbound) => Promise<InboundOutcome>
  /** Which session an inbound would land in, relative to the room's live turn. */
  inboundSession: (room: RoomRef, text: string, target?: string) => "idle" | "same" | "other"
  /** Bounded in-process gateway log, for test-only adapters. */
  logs: LogView
  /** Where the Telegram adapter keeps its content-free traffic totals. */
  observations: Store
  /** Test-only: resolve a room to its live session trace. */
  trace?: (room: { adapter: string; channelRef: string; threadId?: string }) => Promise<TraceSnapshot | null>
}

// ---------------------------------------------------------------------------
// Adapter instances
// ---------------------------------------------------------------------------

/**
 * Live adapter instances by id, via `ModuleRegistry.instances()`. Every
 * consumer gets the *current* map on each call, so a SIGHUP reload swaps
 * instances under the router without a stale reference.
 */

function adapterInstances(registry: ModuleRegistry): Map<string, Adapter> {
  const adapters = new Map<string, Adapter>()
  for (const { id, kind, instance } of registry.instances()) {
    if (kind !== "adapter") continue
    const candidate = instance as Partial<Adapter>
    if (typeof candidate.send !== "function") continue
    const adapterId = typeof candidate.id === "string" && candidate.id !== "" ? candidate.id : id
    adapters.set(adapterId, candidate as Adapter)
  }
  return adapters
}

// ---------------------------------------------------------------------------
// Plugin descriptor (§11)
// ---------------------------------------------------------------------------

function descriptorPathFromEnv(): string {
  const override = process.env.WASEET_GATEWAY_DESCRIPTOR
  if (typeof override === "string" && override.trim() !== "") return resolve(override.trim())
  return join(homedir(), ".config", "opencode", "waseet-gateway.json")
}

/**
 * Publish `{url, token}` (mode 0600) so the engine plugin can reach us. The
 * file is rewritten on every boot: the port may change, and a stale descriptor
 * would point the plugin at a dead gateway.
 */
function writeGatewayDescriptor(host: string, port: number, token: string, log: Logger): string {
  const path = descriptorPathFromEnv()
  const reachable = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host
  const url = `http://${reachable}:${port}`
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ url, token })}\n`, { encoding: "utf8", mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch (error) {
    log("warn", "gateway descriptor chmod failed", { path, error: messageOf(error) })
  }
  log("info", "gateway descriptor written", { path, url })
  return path
}

function readTokenFile(path: string): string {
  try {
    return readFileSync(path, "utf8").trim()
  } catch {
    return ""
  }
}

// ---------------------------------------------------------------------------
// Single-instance lock
// ---------------------------------------------------------------------------

interface LockRecord {
  pid: number
  startedAt: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readLockRecord(path: string): LockRecord | null {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null) return null
  const fields = parsed as Record<string, unknown>
  const pid = fields.pid
  const startedAt = fields.startedAt
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null
  if (typeof startedAt !== "string" || startedAt.length === 0) return null
  return { pid, startedAt }
}

/** EPERM means the pid exists but belongs to another user — treat as alive. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * Approximate wall-clock start time of a Linux process, from `/proc/<pid>/stat`
 * (starttime, field 22) plus `btime` from `/proc/stat`. HZ is 100 on every
 * Linux platform Node ships for; a null answer (non-Linux, procfs hidden)
 * means "cannot verify" and the caller stays conservative.
 */
function processStartMs(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const commEnd = stat.lastIndexOf(")")
    if (commEnd < 0) return null
    const fields = stat.slice(commEnd + 2).trim().split(/\s+/)
    // fields[0] is field 3 (state); field 22 → fields[19].
    const startTicks = Number(fields[19])
    if (!Number.isFinite(startTicks)) return null
    const btime = /^btime\s+(\d+)/m.exec(readFileSync("/proc/stat", "utf8"))
    if (btime === null) return null
    return Number(btime[1]) * 1_000 + startTicks * 10
  } catch {
    return null
  }
}

/**
 * A lock is live when its pid is alive *and* the recorded `startedAt` plausibly
 * belongs to that process (recycled pids write a much later process start).
 * A malformed/missing `startedAt` counts as "changed" → stale, per the brief.
 */
function lockIsLive(record: LockRecord): boolean {
  if (!pidAlive(record.pid)) return false
  const startedMs = Date.parse(record.startedAt)
  if (!Number.isFinite(startedMs)) return false
  const processStart = processStartMs(record.pid)
  if (processStart === null) return true // cannot verify → assume live
  return processStart - startedMs <= LOCK_START_TOLERANCE_MS
}

/**
 * Atomically take the lock. `wx` gives real mutual exclusion; when the file
 * exists we either refuse (live owner) or unlink a stale one and retry.
 */
function acquireLock(
  path: string,
  startedAt: string,
): { ok: true } | { ok: false; pid: number } {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o644)
      try {
        writeSync(fd, `${JSON.stringify({ pid: process.pid, startedAt })}\n`)
      } finally {
        closeSync(fd)
      }
      return { ok: true }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }

    const existing = readLockRecord(path)
    if (existing === null) {
      // Unreadable/partial failover file: it cannot name a live owner.
      try {
        unlinkSync(path)
      } catch {
        // Someone else reclaimed it; retry.
      }
      continue
    }
    if (lockIsLive(existing)) return { ok: false, pid: existing.pid }

    try {
      unlinkSync(path)
    } catch {
      // Lost the race to another reclaimer; the next attempt re-reads.
    }
  }

  const existing = readLockRecord(path)
  return { ok: false, pid: existing?.pid ?? 0 }
}

/** Unlink only our own lock — never a successor's. */
function releaseLock(path: string, pid: number, startedAt: string): void {
  const record = readLockRecord(path)
  if (record === null) return
  if (record.pid !== pid || record.startedAt !== startedAt) return
  try {
    unlinkSync(path)
  } catch {
    // Already gone.
  }
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function readString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback
}

function readPort(value: unknown, fallback: number): number {
  const numeric = typeof value === "string" ? Number(value) : value
  if (typeof numeric === "number" && Number.isInteger(numeric) && numeric > 0 && numeric < 65_536) {
    return numeric
  }
  return fallback
}

/** `gateway.moduleRoots` when present (even empty), else the M0 defaults. */
function moduleRoots(cfg: Config): string[] {
  const configured = cfg.get("gateway.moduleRoots")
  const names = Array.isArray(configured)
    ? configured.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : DEFAULT_MODULE_ROOTS
  return names.map((name) => (isAbsolute(name) ? name : resolve(REPO_ROOT, name)))
}

// ---------------------------------------------------------------------------
// Plugin token
// ---------------------------------------------------------------------------

/**
 * Create `<dataDir>/plugin-token` (24 random bytes, hex, 0600) when absent.
 * An existing token is never rotated here — plugin and gateway must agree.
 */
function ensurePluginToken(dataDir: string, log: Logger): string {
  const path = join(dataDir, "plugin-token")
  if (!existsSync(path)) {
    writeFileSync(path, randomBytes(24).toString("hex"), { encoding: "utf8", mode: 0o600 })
    try {
      chmodSync(path, 0o600)
    } catch (error) {
      log("warn", "plugin token chmod failed after create", { path, error: messageOf(error) })
    }
    log("info", "plugin token created", { path })
    return path
  }
  try {
    chmodSync(path, 0o600)
  } catch (error) {
    log("warn", "plugin token chmod failed", { path, error: messageOf(error) })
  }
  log("info", "plugin token present", { path })
  return path
}

// ---------------------------------------------------------------------------
// Engine probe
// ---------------------------------------------------------------------------

/**
 * The `/health` engine block: `discover` + `info`, rendered as a status. Never
 * throws; the HealthServer also applies its own 1 s budget.
 */
async function probeEngine(engine: EngineClient): Promise<HealthEngineBlock> {
  try {
    const descriptor = engine.discover()
    const info = await engine.info()
    return {
      ok: true,
      version: typeof info.version === "string" ? info.version : undefined,
      url: descriptor.url,
    }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
    timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  const logBuffer = new LogBuffer()
  const log = createLogger((level, msg, extra) => logBuffer.push(level, msg, extra))
  const startedAt = new Date().toISOString()
  const configPath = configPathFromEnv()
  const dataDir = dataDirFromEnv()
  const lockPath = join(dataDir, "waseet.lock")

  mkdirSync(dataDir, { recursive: true })

  // 1. Single-instance lock -------------------------------------------------
  const lock = acquireLock(lockPath, startedAt)
  if (!lock.ok) {
    process.stderr.write(`waseet gateway already running (pid ${lock.pid})\n`)
    process.exitCode = 1
    return
  }
  log("info", "lock acquired", { path: lockPath, startedAt })

  let cfg: Config | null = null
  let store: Store | null = null
  let health: HealthServer | null = null
  let unwatchEngine: (() => void) | null = null
  const modules = new ModuleRegistry()
  let context: GatewayContext | null = null
  let router: Router | null = null
  let ready = false
  let shuttingDown = false
  let reloadChain: Promise<void> = Promise.resolve()
  /** Ensure the MCP server entry at every bot home; set once the port is bound. */
  let ensureMcpRegistrations: (() => Promise<void>) | null = null
  /** Last config-file declaration result per bot, for /health (no engine calls). */
  const mcpStates = new Map<string, HealthMcpBotEntry>()
  let lastMcpToken: string | null = null
  /** Declarative job reconciliation; replaced once the engine client exists. */
  let reconcileJobs: (reason: string) => Promise<void> = async () => {}

  const withDeadline = async <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), Math.max(0, ms))
    })
    try {
      return await Promise.race([promise, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const shutdown = async (reason: string, code: number): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    const hardExit = setTimeout(() => {
      try {
        releaseLock(lockPath, process.pid, startedAt)
      } catch {
        // Best effort at the hard deadline.
      }
      process.exit(code)
    }, 7_500)
    log("info", "shutting down", { reason })
    if (unwatchEngine !== null) {
      unwatchEngine()
      unwatchEngine = null
    }
    // Stop taking new platform updates first; adapters keep outbound alive so
    // the router can flush text already received for open replies.
    for (const adapter of adapterInstances(modules).values()) {
      try {
        const stopIntake = (adapter as unknown as { stopIntake?: () => void }).stopIntake
        if (typeof stopIntake === "function") stopIntake.call(adapter)
      } catch (error) {
        log("warn", "adapter stopIntake failed", { adapter: adapter.id, error: messageOf(error) })
      }
    }
    try {
      await withDeadline(router?.stop() ?? Promise.resolve(), 5_800, undefined)
    } catch (error) {
      log("warn", "router stop failed", { error: messageOf(error) })
    }
    cfg?.unwatch()
    try {
      await withDeadline(modules.disposeAll(), 1_500, undefined)
    } catch (error) {
      log("warn", "modules dispose failed", { error: messageOf(error) })
    }
    if (health !== null) {
      try {
        await withDeadline(health.close(), 600, undefined)
      } catch (error) {
        log("warn", "health close failed", { error: messageOf(error) })
      }
      health = null
    }
    if (store !== null) {
      try {
        store.close()
      } catch (error) {
        log("warn", "store close failed", { error: messageOf(error) })
      }
      store = null
    }
    releaseLock(lockPath, process.pid, startedAt)
    clearTimeout(hardExit)
    log("info", "stopped", { reason })
    process.exit(code)
  }

  /**
   * Publish each channel's native slash-command menu (§3 chat commands): the
   * gateway's commands plus the engine's own for that channel's default bot.
   * Best-effort — a channel with no menu surface or a dead engine degrades to
   * fewer entries, never to a failed boot or reload.
   */
  const publishCommandMenus = async (): Promise<void> => {
    const activeCfg = cfg
    const activeRouter = router
    if (activeCfg === null || activeRouter === null) return
    for (const [channelId, adapter] of adapterInstances(modules)) {
      if (adapter.setCommands === undefined) continue
      const bot = readString(activeCfg.get(`channels.${channelId}.defaultBot`), "")
      if (bot === "") continue
      try {
        await adapter.setCommands(await activeRouter.commandMenu(bot, adapter))
      } catch (error) {
        log("warn", "command menu publish failed", {
          channel: channelId,
          bot,
          error: messageOf(error),
        })
      }
    }
  }

  const requestReload = (reason: string): void => {
    reloadChain = reloadChain
      .then(async () => {
        if (!ready || shuttingDown || cfg === null || store === null || context === null) return
        log("info", "reload started", { reason })
        await modules.disposeAll()
        modules.scan(moduleRoots(cfg))
        await modules.loadAll()
        await modules.startAll(context)
        // Bot-home job files may have changed with the adapters.
        await reconcileJobs("reload")
        // Reconnected adapters may have new traffic to reconcile (§4).
        if (router !== null) void router.reconcile()
        // A reload can add bot homes; register the MCP surface again (§11).
        if (ensureMcpRegistrations !== null) await ensureMcpRegistrations()
        // Reconnected adapters lost their menu state with the old instance.
        await publishCommandMenus()
        log("info", "reload complete", {
          reason,
          modules: modules.list(),
        })
      })
      .catch((error: unknown) => {
        log("error", "reload failed", { reason, error: messageOf(error) })
      })
  }

  process.once("SIGINT", () => {
    void shutdown("SIGINT", 0)
  })
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM", 0)
  })
  process.on("SIGHUP", () => requestReload("SIGHUP"))

  try {
    // 2. Config -------------------------------------------------------------
    cfg = new Config(configPath)
    log("info", "config loaded", { path: cfg.path })

    // 3. Store --------------------------------------------------------------
    store = Store.open(join(dataDir, "waseet.db"))
    log("info", "store opened", { path: store.path })

    // 3b. Engine — discovery is lazy; the engine is never spawned here.
    const engine = new EngineClient()

    // 3c. Router — the one place inbound traffic becomes engine turns.
    router = new Router({
      engine,
      store,
      config: cfg,
      adapters: () => adapterInstances(modules),
      log,
      startedAt,
    })
    // The nightly curator is in-process: no engine automation to keep in sync.
    router.start()
    // Reserve dead-owner sessions synchronously before adapters can receive
    // a message for them; the actual recovery runs in the background.
    router.prepareRecovery()

    /**
     * Declarative bot-home jobs → engine automations (`core/automations.ts`).
     * Best-effort by design: a dead engine or a bad job file logs one line and
     * never blocks boot or reload. Called after the adapters start so the scan
     * sees the current bot homes, and again on every SIGHUP.
     */
    reconcileJobs = async (reason: string): Promise<void> => {
      const activeCfg = cfg
      const activeStore = store
      if (activeCfg === null || activeStore === null) return
      try {
        // A registered-but-hung engine must not hold boot indefinitely: the
        // engine client's fetch has no built-in timeout.
        const result = await withTimeout(
          reconcileAutomations({
            engine,
            store: activeStore,
            config: activeCfg,
            log,
          }),
          5_000,
          {
            scanned: 0,
            outcomes: [],
            error: "automation reconciliation timed out after 5000 ms",
          },
        )
        log("info", "automation jobs reconciled", {
          reason,
          scanned: result.scanned,
          jobs: result.outcomes.length,
          error: result.error ?? null,
        })
      } catch (error) {
        log("warn", "automation reconciliation failed", { reason, error: messageOf(error) })
      }
    }

    // 4. Modules ------------------------------------------------------------
    const moduleLog: ModuleLog = {
      info: (msg) => log("info", msg),
      warn: (msg) => log("warn", msg),
      error: (msg) => log("error", msg),
    }
    const runInbound = async (inbound: Inbound): Promise<InboundOutcome> => {
      const target = router
      if (target === null) {
        log("warn", "inbound arrived before the router was ready", {
          adapter: inbound.room.adapter,
        })
        return { ok: false, error: "router is not ready" }
      }
      try {
        return await target.inboundResult(inbound)
      } catch (error: unknown) {
        log("error", "inbound failed", {
          adapter: inbound.room.adapter,
          msgId: inbound.msgRef.id,
          error: messageOf(error),
        })
        return { ok: false, error: messageOf(error) }
      }
    }
    context = {
      cfg,
      log: moduleLog,
      fetch: globalThis.fetch,
      onInbound: (inbound) => {
        let resolveAccepted: () => void = () => {}
        const accepted = new Promise<void>((resolve) => {
          resolveAccepted = resolve
        })
        const target = router
        if (target === null) {
          resolveAccepted()
          return accepted as unknown as void
        }
        void target.inboundResult(inbound, resolveAccepted).catch((error: unknown) => {
          log("error", "inbound failed", {
            adapter: inbound.room.adapter,
            msgId: inbound.msgRef.id,
            error: messageOf(error),
          })
          resolveAccepted()
        })
        return accepted as unknown as void
      },
      runInbound,
      inboundSession: (room, text, target) => router?.inboundSession(room, text, target) ?? "idle",
      logs: logBuffer,
      observations: store,
      trace: async (room) => {
        const activeCfg = cfg
        const activeStore = store
        if (activeCfg === null || activeStore === null) return null
        if (activeCfg.get("channels.test.enabled") !== true) return null
        const roomID = `${room.adapter}:${room.channelRef}${
          room.threadId === undefined ? "" : `:t${room.threadId}`
        }`
        const row = activeStore.roomGet(roomID)
        const sessionID = row?.active_session_id
        if (sessionID === null || sessionID === undefined || sessionID === "") return null
        try {
          const messages = await engine.messagesAll(sessionID)
          return buildTrace(sessionID, messages)
        } catch (error) {
          log("warn", "test trace failed", { session: sessionID, error: messageOf(error) })
          return null
        }
      },
    }
    const roots = moduleRoots(cfg)
    modules.scan(roots)
    await modules.loadAll()
    await modules.startAll(context)
    log("info", "modules started", { roots, modules: modules.list() })

    // 6. Plugin token -------------------------------------------------------
    const tokenPath = ensurePluginToken(dataDir, log)
    const token = readTokenFile(tokenPath)
    if (token === "") {
      log("warn", "plugin token is empty; tool routes will reject every call", { path: tokenPath })
    }

    // 7. Health + engine watch ---------------------------------------------
    const host = readString(cfg.get("gateway.host"), "127.0.0.1")
    const port = readPort(cfg.get("gateway.port"), 4_780)

    const mcp = new McpServer({
      toolCall: async (name, input) => {
        if (router === null) return { ok: false, error: "router is not ready" }
        return await router.toolCall(name, input)
      },
      listTools: async (sessionID) => {
        if (router === null) return toolsWithSendFile(false)
        return await router.listToolsForSession(sessionID)
      },
      token: () => {
        const value = readTokenFile(tokenPath)
        return value === "" ? null : value
      },
      log,
    })

    usageLogTo(join(dirname(store.path), "usage-history.jsonl"))

    const server = new HealthServer(host, port, {
      startedAt,
      engine: () => probeEngine(engine),
      modules: () => modules.list().map((m) => ({ id: m.id, kind: m.kind, status: m.status })),
      store: { ok: true, path: store.path },
      config: { path: cfg.path },
      mcp: () => ({ bots: Array.from(mcpStates.values(), (entry) => ({ ...entry })) }),
      routes: [
        ...router.toolRoutes(),
        { method: "POST", path: "/mcp", handler: (req, res) => mcp.handle(req, res) },
        { method: "GET", path: "/mcp", handler: (req, res) => mcp.handle(req, res) },
      ],
    })

    unwatchEngine = engine.watch((next, previous) => {
      log("info", "engine registration changed", {
        url: next.url,
        pid: next.pid,
        previousUrl: previous?.url ?? null,
      })
      void withTimeout(probeEngine(engine), 1_000, {
        ok: false,
        error: "engine probe timed out after 1000 ms",
      } satisfies HealthEngineBlock).then((status) => {
        log(status.ok ? "info" : "warn", "engine refresh", {
          ok: status.ok,
          version: status.version ?? null,
          url: status.url ?? null,
          error: status.error ?? null,
        })
      })
    })

    const bound = await server.start()
    health = server
    log("info", "health listening", { host: bound.host, port: bound.port })
    writeGatewayDescriptor(bound.host, bound.port, token, log)

    const registerMcp = async (): Promise<void> => {
      const activeCfg = cfg
      if (activeCfg === null) return
      const enabled = activeCfg.get("mcp.enabled") !== false
      const tokenNow = enabled ? readTokenFile(tokenPath) : ""
      if (enabled && tokenNow === "") {
        log("warn", "mcp config skipped: plugin token is empty", { path: tokenPath })
        return
      }
      const tokenRotated = enabled && lastMcpToken !== null && tokenNow !== lastMcpToken
      const botsRoot = resolve(dirname(activeCfg.path), "..", "bots")
      let entries: Dirent[]
      try {
        entries = readdirSync(botsRoot, { withFileTypes: true })
      } catch {
        log("info", "mcp config: no bots directory yet", { path: botsRoot })
        return
      }

      const url = `http://127.0.0.1:${bound.port}/mcp`
      mcpStates.clear()
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const home = join(botsRoot, entry.name)
        if (!existsSync(join(home, "bot.json"))) continue
        const configFile = join(home, ".opencode", "opencode.json")
        let forceWrite = tokenRotated
        if (enabled && !forceWrite && existsSync(configFile)) {
          try {
            forceWrite = statSync(tokenPath).mtimeMs > statSync(configFile).mtimeMs
          } catch {
            forceWrite = false
          }
        }
        const result = syncMcpConfig({ home, enabled, url, tokenPath, forceWrite })
        mcpStates.set(entry.name, { bot: entry.name, declared: result.declared, error: result.error })
        if (result.error !== null) {
          log("warn", "mcp config update failed", {
            bot: entry.name,
            home,
            ok: false,
            error: result.error,
          })
          continue
        }
        log("info", enabled ? "mcp config ensured" : "mcp config disabled", {
          bot: entry.name,
          home,
          ...(enabled ? { url } : {}),
          changed: result.changed,
          ok: true,
        })
      }
      if (enabled) lastMcpToken = tokenNow
    }
    ensureMcpRegistrations = registerMcp
    await registerMcp()

    const watchedConfig = cfg
    watchedConfig.watch((document) => {
      log("info", "config changed", {
        path: watchedConfig.path,
        keys: Object.keys(document),
      })
    })

    // 8. Ready — health, tools and MCP are live before any background work.
    ready = true
    log("info", "ready", {
      startedAt,
      host: bound.host,
      port: bound.port,
      db: store.path,
      modules: modules.list().length,
      lock: lockPath,
    })

    // Background work never blocks boot or /health.
    router.startRuns()
    void router.startRecovery()
    router.startMirroring()
    router.startWatch()
    void reconcileJobs("boot")
    void publishCommandMenus()
    void withTimeout(probeEngine(engine), 1_000, {
      ok: false,
      error: "engine probe timed out after 1000 ms",
    } satisfies HealthEngineBlock).then((engineStatus) => {
      log(engineStatus.ok ? "info" : "warn", "engine probe", {
        ok: engineStatus.ok,
        version: engineStatus.version ?? null,
        url: engineStatus.url ?? null,
        error: engineStatus.error ?? null,
      })
    })
  } catch (error) {
    log("error", "boot failed", { error: messageOf(error) })
    await shutdown("boot failed", 1)
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const thisFile = fileURLToPath(import.meta.url)
const invoked = process.argv[1] === undefined ? null : resolve(process.argv[1])
if (invoked === thisFile) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${messageOf(error)}\n`)
    process.exitCode = 1
  })
}
