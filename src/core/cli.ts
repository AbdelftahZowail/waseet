/**
 * `waseet` CLI — the operator surface for M0.
 *
 * Commands (no dependencies, no engine spawning):
 *   setup [--check] [flags]                 guided, idempotent first run
 *   doctor                                  PASS/FAIL health of the wiring
 *   reload                                  SIGHUP the running gateway
  restart [--build] [--timeout <s>]       rebuild (optional), restart the user unit,
                                          wait for healthy; roll back on failure
 *   backup                                  tar data/ bots/ config/ → backups/
 *   config get <path>                       read the config store
 *   config set <path> <value> [--bot <n>]   write (JSON when it parses)
 *   bot add <name> [--model p/m] [--description "..."]
 *                                           create a bot home + agent file,
 *                                           prove instruction discovery live
 *   bot rm <name>                           archive the home, drop the agent
 *   skills [bot]                            skills a bot can load, by tier
 *   pair <adapter> <id>                     allowlist a channel sender
 *   whatsapp login|logout|status            pair/inspect the WhatsApp channel session
 *
 * Paths match the gateway when its unit sets both variables: `WASEET_CONFIG` or
 * `<repo>/config/waseet.json`, `WASEET_DATA_DIR` or `<repo>/data`. Bot homes are
 * siblings of the config directory (`config/…` → `bots/…`), matching `Config`;
 * the agent files live in `WASEET_AGENTS_DIR` or `~/.config/opencode/agents`.
 */

import { execFileSync, spawnSync } from "node:child_process"
import { randomInt } from "node:crypto"
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { Config } from "./config.js"
import { EngineClient } from "./engine.js"
import { ModuleRegistry } from "./modules.js"
import { botPromptBody } from "./prompt.js"
import { runSetup } from "./setup.js"
import type { Store as StoreHandle } from "./store.js"
import type { SessionInfo } from "./types.js"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const DEFAULT_MODULE_ROOTS = ["dist/adapters", "dist/packs"]

function configPathFromEnv(): string {
  return resolve(process.env.WASEET_CONFIG ?? join(REPO_ROOT, "config", "waseet.json"))
}

function dataDirFromEnv(): string {
  return resolve(process.env.WASEET_DATA_DIR ?? join(REPO_ROOT, "data"))
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

interface LockRecord {
  pid: number
  startedAt: string
}

function readLockRecord(path: string): LockRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    if (typeof parsed !== "object" || parsed === null) return null
    const fields = parsed as Record<string, unknown>
    const pid = fields.pid
    const startedAt = fields.startedAt
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null
    if (typeof startedAt !== "string" || startedAt.length === 0) return null
    return { pid, startedAt }
  } catch {
    return null
  }
}

/** `gateway.moduleRoots` when present (even empty), else the M0 defaults. */
function moduleRoots(cfg: Config | null): string[] {
  const configured = cfg?.get("gateway.moduleRoots")
  const names = Array.isArray(configured)
    ? configured.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : DEFAULT_MODULE_ROOTS
  return names.map((name) => (isAbsolute(name) ? name : resolve(REPO_ROOT, name)))
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms)
    timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

const USAGE = `usage: waseet <command> [args]

  setup [--check]                         first run: config, channel, bot, pairing,
                                          service; reruns only fill the gaps
  doctor                                  check service.json, engine auth, config,
                                          db, modules, plugin token, lock
  reload                                  SIGHUP the running gateway
  backup                                  tar data/ bots/ config/ into backups/
  config get <path>                       read a global config value
  config set <path> <value> [--bot <n>]   write (value parsed as JSON if it parses)
  bot add <name> [--model provider/model] [--description "..."]
                                          create a bot home + agent file and
                                          prove instruction discovery live
  bot rm <name>                           archive the home to trash/, drop the
                                          agent file
  pair <adapter> <id>                     allowlist a channel sender
  whatsapp login [--phone <digits>] [--qr-png <file>] [--session <dir>]
                                          pair the WhatsApp bot number (pairing
                                          code with --phone; QR otherwise, or a
                                          scannable PNG at --qr-png)
  whatsapp logout                         delete the linked WhatsApp session
  whatsapp status                         show session dir, pairing and lock
  skills [bot]                            which skills a bot can load, by tier
                                          (shared / ancestor / bot-only)
  send [--bot <name>] [--session <id>] [--stay] <text | ->
                                          send a message through the gateway
  run --bot <name> [--title t] [--model m] [--key k] [--no-deliver] [--wait] <prompt | ->
                                          start a background session run
  runs [--bot <name>]                     list a bot's recent runs as JSON
`

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

async function doctor(): Promise<number> {
  let failures = 0
  const report = (ok: boolean, label: string, detail?: string): void => {
    const suffix = detail === undefined || detail === "" ? "" : `  [${detail}]`
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}${suffix}`)
    if (!ok) failures += 1
  }

  // service.json + engine auth
  const engine = new EngineClient()
  try {
    const descriptor = engine.discover()
    report(true, "service.json readable", `${engine.serviceFile} (url ${descriptor.url}, pid ${descriptor.pid})`)
  } catch (error) {
    report(false, "service.json readable", messageOf(error))
  }
  try {
    const info = await withTimeout(engine.info(), 5_000, "engine auth")
    report(true, "engine auth", `GET /api/info 200 (version ${info.version}, pid ${info.pid})`)
  } catch (error) {
    report(false, "engine auth", messageOf(error))
  }

  // config
  const configPath = configPathFromEnv()
  const existed = existsSync(configPath)
  let cfg: Config | null = null
  try {
    cfg = new Config(configPath)
    report(true, "config valid", existed ? configPath : `${configPath} (created defaults)`)
  } catch (error) {
    report(false, "config valid", messageOf(error))
  }

  // db
  const dataDir = dataDirFromEnv()
  const dbPath = join(dataDir, "waseet.db")
  try {
    // Loaded here (not at module scope) so config/reload/backup stay quiet.
    const { Store } = await import("./store.js")
    const store = Store.open(dbPath)
    const obligations = store.obligationList().length
    store.close()
    report(true, "db opens", `${dbPath} (${obligations} obligations)`)
  } catch (error) {
    report(false, "db opens", `${dbPath}: ${messageOf(error)}`)
  }

  // modules
  try {
    const registry = new ModuleRegistry()
    const roots = moduleRoots(cfg)
    registry.scan(roots)
    const loaded = await registry.loadAll()
    const bad = loaded.filter((module) => module.status !== "ok")
    const summary =
      loaded.length === 0
        ? `no modules (roots: ${roots.join(", ")})`
        : loaded.map((module) => `${module.id}:${module.status}`).join(", ")
    report(
      bad.length === 0,
      "modules load",
      bad.length === 0
        ? summary
        : bad
            .map(
              (module) =>
                `${module.id}:${module.status}${module.reason === undefined ? "" : ` (${module.reason})`}`,
            )
            .join("; "),
    )
  } catch (error) {
    report(false, "modules load", messageOf(error))
  }

  // whatsapp (only when the channel is enabled in config)
  const waSection = cfg?.get("channels.whatsapp")
  if (typeof waSection === "object" && waSection !== null && !Array.isArray(waSection)) {
    const wa = waSection as Record<string, unknown>
    if (wa.enabled === true) {
      try {
        const session = await import("../adapters/whatsapp/session.js")
        const sessionDir = session.resolveSessionDir(wa.sessionDir)
        const paired = session.hasRegisteredCreds(sessionDir)
        const owner = session.sessionLockOwner(sessionDir)
        report(
          paired,
          "whatsapp paired",
          paired
            ? `${sessionDir}${owner === null ? "" : ` (in use by pid ${owner})`}`
            : `${sessionDir} — run \`waseet whatsapp login\``,
        )
      } catch (error) {
        report(false, "whatsapp paired", messageOf(error))
      }
    }
  }

  // plugin token
  const tokenPath = join(dataDir, "plugin-token")
  try {
    if (!existsSync(tokenPath)) {
      accessSync(dataDir, constants.W_OK)
      report(
        true,
        "plugin token",
        `${tokenPath} not created yet — the first gateway boot writes it (mode 600)`,
      )
    } else {
      const info = statSync(tokenPath)
      const mode = info.mode & 0o777
      const content = readFileSync(tokenPath, "utf8").trim()
      const hex = /^[0-9a-f]{48}$/i.test(content)
      report(
        mode === 0o600 && content.length > 0,
        "plugin token",
        `${tokenPath} mode ${mode.toString(8).padStart(3, "0")}${hex ? ", 24-byte hex" : ", unexpected content"}`,
      )
    }
  } catch (error) {
    report(false, "plugin token", messageOf(error))
  }

  // lock
  const lockPath = join(dataDir, "waseet.lock")
  try {
    if (!existsSync(lockPath)) {
      report(true, "lock", `free (${lockPath})`)
    } else {
      const record = readLockRecord(lockPath)
      if (record === null) {
        report(true, "lock", "unreadable/invalid — reclaimed at next boot")
      } else if (pidAlive(record.pid)) {
        report(true, "lock", `held by running gateway pid ${record.pid}`)
      } else {
        report(true, "lock", `stale (pid ${record.pid}) — reclaimed at next boot`)
      }
    }
  } catch (error) {
    report(false, "lock", messageOf(error))
  }

  return failures === 0 ? 0 : 1
}

// ---------------------------------------------------------------------------
// reload
// ---------------------------------------------------------------------------

function reload(): number {
  const lockPath = join(dataDirFromEnv(), "waseet.lock")
  if (!existsSync(lockPath)) {
    console.error(`waseet gateway is not running (no lock at ${lockPath})`)
    return 1
  }
  const record = readLockRecord(lockPath)
  if (record === null) {
    console.error(`waseet gateway lock at ${lockPath} is unreadable`)
    return 1
  }
  try {
    process.kill(record.pid, "SIGHUP")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ESRCH") {
      console.error(`waseet gateway pid ${record.pid} is not running (stale lock)`)
      return 1
    }
    console.error(`cannot signal waseet gateway pid ${record.pid}: ${messageOf(error)}`)
    return 1
  }
  console.log(`reloaded waseet gateway (pid ${record.pid})`)
  return 0
}

// ---------------------------------------------------------------------------
// restart
// ---------------------------------------------------------------------------

export interface RestartHealthSnapshot {
  ok: boolean
  pid: number
  engineOk: boolean
  modules: Array<{ id: string; status: string }>
}

export interface RestartDeps {
  repoRoot?: string
  gatewayUrl?: string
  build?: (repoRoot: string, tmpDir: string) => boolean | Promise<boolean>
  systemctl?: (env: NodeJS.ProcessEnv) => void
  probeHealth?: (url: string) => Promise<RestartHealthSnapshot | null>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

function defaultGatewayUrl(): string {
  const explicit = process.env.WASEET_GATEWAY_URL
  if (typeof explicit === "string" && explicit.trim() !== "") return explicit.trim().replace(/\/+$/, "")
  const descriptor = process.env.WASEET_GATEWAY_DESCRIPTOR
    ? resolve(process.env.WASEET_GATEWAY_DESCRIPTOR)
    : join(homedir(), ".config", "opencode", "waseet-gateway.json")
  try {
    const parsed = JSON.parse(readFileSync(descriptor, "utf8")) as { url?: unknown }
    if (typeof parsed.url === "string" && parsed.url !== "") return parsed.url.replace(/\/+$/, "")
  } catch {
    // Fall back to the default gateway port.
  }
  return "http://127.0.0.1:4780"
}

async function defaultProbeHealth(url: string): Promise<RestartHealthSnapshot | null> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1_500) })
    if (!response.ok) return null
    const body = (await response.json()) as {
      ok?: unknown
      pid?: unknown
      engine?: { ok?: unknown }
      modules?: Array<{ id?: unknown; status?: unknown }>
    }
    if (typeof body.pid !== "number") return null
    const modules = Array.isArray(body.modules)
      ? body.modules
          .filter((m) => typeof m?.id === "string")
          .map((m) => ({ id: String(m.id), status: String(m.status ?? "") }))
      : []
    return {
      ok: body.ok === true,
      pid: body.pid,
      engineOk: body.engine?.ok === true,
      modules,
    }
  } catch {
    return null
  }
}

function defaultRestartBuild(repoRoot: string, tmpDir: string): boolean {
  try {
    rmSync(tmpDir, { recursive: true, force: true })
    mkdirSync(tmpDir, { recursive: true })
    const tscBin = join(repoRoot, "node_modules", "typescript", "bin", "tsc")
    const result = spawnSync(
      process.execPath,
      [tscBin, "-p", join(repoRoot, "tsconfig.json"), "--outDir", tmpDir],
      { cwd: repoRoot, encoding: "utf8" },
    )
    if (result.status !== 0) {
      const detail = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
      console.error(`restart: build failed${detail === "" ? "" : `\n${detail}`}`)
      return false
    }
    for (const kind of ["adapters", "packs"]) {
      const base = join(repoRoot, "src", kind)
      if (!existsSync(base)) continue
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const from = join(base, entry.name, "waseet.module.json")
        if (!existsSync(from)) continue
        const toDir = join(tmpDir, kind, entry.name)
        mkdirSync(toDir, { recursive: true })
        copyFileSync(from, join(toDir, "waseet.module.json"))
      }
    }
    return true
  } catch (error) {
    console.error(`restart: build failed: ${messageOf(error)}`)
    return false
  }
}

function defaultJournalRestart(env: NodeJS.ProcessEnv): void {
  const merged = { ...env }
  if (merged.XDG_RUNTIME_DIR === undefined || merged.XDG_RUNTIME_DIR === "") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000
    merged.XDG_RUNTIME_DIR = `/run/user/${uid}`
  }
  execFileSync("systemctl", ["--user", "restart", "waseet"], { env: merged, stdio: "ignore" })
}

export async function restartCommand(
  args: string[],
  deps: RestartDeps = {},
): Promise<number> {
  let build = false
  let timeoutSec = 60
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (arg === "--build") build = true
    else if (arg === "--timeout") {
      const value = args[index + 1]
      const parsed = Number(value)
      if (value === undefined || !Number.isFinite(parsed) || parsed <= 0) {
        console.error("restart: --timeout needs a positive number of seconds")
        return 2
      }
      timeoutSec = parsed
      index += 1
    } else if (arg.startsWith("--timeout=")) {
      const parsed = Number(arg.slice("--timeout=".length))
      if (!Number.isFinite(parsed) || parsed <= 0) {
        console.error("restart: --timeout needs a positive number of seconds")
        return 2
      }
      timeoutSec = parsed
    } else {
      console.error(`restart: unknown argument ${JSON.stringify(arg)}`)
      return 2
    }
  }

  const repoRoot = resolve(deps.repoRoot ?? REPO_ROOT)
  const distDir = join(repoRoot, "dist")
  const prevDir = join(repoRoot, "dist.prev")
  const tmpDir = join(repoRoot, "dist.tmp")
  const url = deps.gatewayUrl ?? defaultGatewayUrl()
  const now = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? ((ms: number) => delay(ms))
  const probe = deps.probeHealth ?? defaultProbeHealth
  const runBuild = deps.build ?? defaultRestartBuild
  const restartUnit = deps.systemctl ?? defaultJournalRestart
  const startedAt = now()

  const before = await probe(url)
  const oldPid = before?.pid ?? null
  const requiredModules = (before?.modules ?? [])
    .filter((module) => module.status === "ok")
    .map((module) => module.id)

  let buildMs = 0
  let hasPrevFromRun = false
  if (build) {
    const buildStart = now()
    rmSync(tmpDir, { recursive: true, force: true })
    const ok = await runBuild(repoRoot, tmpDir)
    buildMs = now() - buildStart
    if (!ok) {
      rmSync(tmpDir, { recursive: true, force: true })
      console.log(`restart: build failed in ${buildMs}ms; nothing changed, no restart`)
      return 1
    }
    try {
      if (existsSync(distDir)) {
        rmSync(prevDir, { recursive: true, force: true })
        renameSync(distDir, prevDir)
        hasPrevFromRun = true
      }
      renameSync(tmpDir, distDir)
    } catch (error) {
      try {
        if (hasPrevFromRun && !existsSync(distDir)) renameSync(prevDir, distDir)
      } catch {
        // Best effort restore.
      }
      rmSync(tmpDir, { recursive: true, force: true })
      console.log(`restart: swap failed: ${messageOf(error)}`)
      return 1
    }
  }

  const waitHealthy = async (
    limitMs: number,
  ): Promise<{ ok: boolean; snapshot: RestartHealthSnapshot | null; reason: string }> => {
    const deadline = now() + limitMs
    let last: RestartHealthSnapshot | null = null
    let reason = "no /health response"
    for (;;) {
      const snapshot = await probe(url)
      if (snapshot !== null) {
        last = snapshot
        if (oldPid !== null && snapshot.pid === oldPid) {
          reason = `old pid ${oldPid} still serving`
        } else if (!snapshot.ok) {
          reason = "health not ok"
        } else if (!snapshot.engineOk) {
          reason = "engine unreachable"
        } else {
          const byId = new Map(snapshot.modules.map((module) => [module.id, module.status]))
          const missing = requiredModules.filter((id) => byId.get(id) !== "ok")
          if (missing.length === 0) return { ok: true, snapshot, reason: "" }
          reason = `modules not ok: ${missing.join(", ")}`
        }
      }
      if (now() >= deadline) return { ok: false, snapshot: last, reason }
      await sleep(Math.min(250, Math.max(1, deadline - now())))
    }
  }

  const restartStart = now()
  let restartError: string | null = null
  try {
    restartUnit(process.env)
  } catch (error) {
    restartError = messageOf(error)
  }
  let healthy = { ok: false, snapshot: null as RestartHealthSnapshot | null, reason: "systemctl failed" }
  if (restartError === null) {
    healthy = await waitHealthy(timeoutSec * 1_000)
  } else {
    healthy.reason = `systemctl failed: ${restartError}`
  }
  const restartMs = now() - restartStart

  if (healthy.ok) {
    console.log(
      `restart: ok pid ${oldPid ?? "?"} → ${healthy.snapshot?.pid} in ${now() - startedAt}ms` +
        ` (restart ${restartMs}ms${build ? `, build ${buildMs}ms` : ""})`,
    )
    return 0
  }

  if (!hasPrevFromRun) {
    console.log(
      `restart: failed after ${restartMs}ms: ${healthy.reason}` +
        ` (total ${now() - startedAt}ms${build ? `, build ${buildMs}ms` : ""})`,
    )
    return 1
  }

  // Roll back the build that was swapped in by this run.
  try {
    rmSync(distDir, { recursive: true, force: true })
    renameSync(prevDir, distDir)
  } catch (error) {
    console.log(`restart: new build unhealthy (${healthy.reason}) and rollback failed: ${messageOf(error)}`)
    return 1
  }
  const rollbackStart = now()
  let rollbackError: string | null = null
  try {
    restartUnit(process.env)
  } catch (error) {
    rollbackError = messageOf(error)
  }
  const rollback =
    rollbackError === null
      ? await waitHealthy(timeoutSec * 1_000)
      : { ok: false, snapshot: null, reason: `systemctl failed: ${rollbackError}` }
  console.log(
    `restart: new build unhealthy after ${restartMs}ms (${healthy.reason}); ` +
      `rolled back to previous dist and restarted — ${rollback.ok ? `healthy pid ${rollback.snapshot?.pid}` : `still unhealthy (${rollback.reason})`}` +
      ` in ${now() - rollbackStart}ms (total ${now() - startedAt}ms)`,
  )
  return 1
}

// ---------------------------------------------------------------------------
// backup
// ---------------------------------------------------------------------------

function stamp(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0")
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

function backup(): number {
  const backups = join(REPO_ROOT, "backups")
  // The archive holds tokens: owner-only.
  mkdirSync(backups, { recursive: true, mode: 0o700 })
  process.umask(0o077)
  const out = join(backups, `waseet-${stamp()}.tar.gz`)

  const names = ["data", "bots", "config"].filter((name) => existsSync(join(REPO_ROOT, name)))
  if (names.length === 0) {
    console.error("backup: nothing to archive (data/, bots/, config/ all missing)")
    return 1
  }

  const args = ["-czf", out, "-C", REPO_ROOT, ...names]
  const externalData = dataDirFromEnv()
  if (externalData !== join(REPO_ROOT, "data") && existsSync(externalData)) {
    args.push(externalData)
  }

  try {
    execFileSync("tar", args, { stdio: ["ignore", "ignore", "inherit"] })
  } catch (error) {
    console.error(`backup: tar failed: ${messageOf(error)}`)
    return 1
  }

  const size = statSync(out).size
  console.log(`${out} (${size} bytes)`)
  return 0
}

// ---------------------------------------------------------------------------
// config get / set
// ---------------------------------------------------------------------------

/** JSON when the text parses, the raw string otherwise. */
function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function configCommand(args: string[]): number {
  const sub = args[0]

  if (sub === "get") {
    const path = args[1]
    if (path === undefined) {
      console.error("usage: waseet config get <path>")
      return 2
    }
    let cfg: Config
    try {
      cfg = new Config(configPathFromEnv())
    } catch (error) {
      console.error(`config: ${messageOf(error)}`)
      return 1
    }
    const value = cfg.get(path)
    if (value === undefined) {
      console.error(`config: ${path} is not set`)
      return 1
    }
    console.log(typeof value === "string" ? value : JSON.stringify(value))
    return 0
  }

  if (sub === "set") {
    const rest = args.slice(1)
    let bot: string | undefined
    const positional: string[] = []
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index] as string
      if (arg === "--bot") {
        bot = rest[index + 1]
        index += 1
        if (bot === undefined) {
          console.error("usage: waseet config set <path> <value> [--bot <name>]")
          return 2
        }
      } else {
        positional.push(arg)
      }
    }
    const path = positional[0]
    const raw = positional[1]
    if (path === undefined || raw === undefined) {
      console.error("usage: waseet config set <path> <value> [--bot <name>]")
      return 2
    }
    const value = parseValue(raw)
    try {
      const cfg = new Config(configPathFromEnv())
      cfg.set(path, value, bot === undefined ? {} : { bot })
      const scope = bot === undefined ? "global" : `bot:${bot}`
      console.log(`set ${scope} ${path} = ${JSON.stringify(value)}`)
      return 0
    } catch (error) {
      console.error(`config: ${messageOf(error)}`)
      return 1
    }
  }

  console.error("usage: waseet config get <path> | waseet config set <path> <value> [--bot <name>]")
  return 2
}

// ---------------------------------------------------------------------------
// bots
// ---------------------------------------------------------------------------

/** Home directory names double as agent ids, so the accepted alphabet is narrow. */
const BOT_NAME = /^[a-z0-9-]{1,32}$/

/** The probe's reply budget: a cold model can take a while, a hung one is caught here. */
const PROBE_TIMEOUT_MS = 120_000

const PROBE_PROMPT =
  "Reply with the unique marker word from your USER.md instructions. Only the marker."

/** Bot homes are siblings of the config directory (`config/…` → `bots/…`), like `Config`. */
function botsRoot(): string {
  const explicit = process.env.WASEET_BOTS_DIR
  if (explicit !== undefined && explicit.trim() !== "") return resolve(explicit)
  return resolve(dirname(configPathFromEnv()), "..", "bots")
}

/** Where the engine discovers agent files. `WASEET_AGENTS_DIR` exists for tests. */
function agentsDir(): string {
  const explicit = process.env.WASEET_AGENTS_DIR
  if (explicit !== undefined && explicit.trim() !== "") return resolve(explicit)
  return join(homedir(), ".config", "opencode", "agents")
}

function botHome(name: string): string {
  return join(botsRoot(), name)
}

function botAgentFile(name: string): string {
  // The engine discovers PROJECT agents at <location>/.opencode/agents/<id>.md
  // (live-verified in M1) — keeping the agent inside the home makes a bot a
  // fully self-contained folder: nothing global to clean up on rm/restore.
  return join(botHome(name), ".opencode", "agents", `waseet-${name}.md`)
}

function removeFile(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms)
  })
}

/**
 * Copy the bot seed tree into `target`: every file except the template's own
 * README, with `<name>` substituted in SOUL.md. Recursive so a future seed
 * (e.g. a nested `.opencode/opencode.json`) needs no code change here.
 */
function copySeedTree(source: string, target: string, name: string): void {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name === "README.md") continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) {
      copySeedTree(from, to, name)
    } else if (entry.name === "SOUL.md") {
      writeFileSync(to, readFileSync(from, "utf8").replaceAll("<name>", name), "utf8")
    } else {
      copyFileSync(from, to)
    }
  }
}

/**
 * The agent file: YAML frontmatter with only `description` (and `model` when
 * chosen), body = the composed system prompt from `prompt.ts`. Persona is never
 * written here — it is the home's instruction files (§5/§6) — and the prompt
 * body is refreshed on every boot by `Router.syncAgentPrompts`, so this writer
 * only seeds it.
 */
function writeAgentFile(path: string, name: string, description: string, model: string | null): void {
  // JSON string quoting is valid YAML and survives quotes/em dashes/colons.
  const frontmatter = [`description: ${JSON.stringify(description)}`]
  if (model !== null) frontmatter.push(`model: ${JSON.stringify(model)}`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `---\n${frontmatter.join("\n")}\n---\n${botPromptBody(name)}\n`, "utf8")
}

function writeInstructionConfig(file: string, instructions: string[]): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ instructions }, null, 2)}\n`, "utf8")
}

type InstructionShape = "relative" | "dot-relative" | "nested" | "absolute"

/** Make `root` declare persona files the way `shape` says (root or project config). */
function applyInstructionShape(root: string, shape: InstructionShape): void {
  const rootFile = join(root, "opencode.json")
  const nestedFile = join(root, ".opencode", "opencode.json")
  if (shape === "nested") {
    writeInstructionConfig(nestedFile, ["SOUL.md", "USER.md", "THREADS.md", "MEMORY.md"])
    return
  }
  const files =
    shape === "dot-relative"
      ? ["./SOUL.md", "./USER.md", "./THREADS.md", "./MEMORY.md"]
      : shape === "absolute"
        ? [
            join(root, "SOUL.md"),
            join(root, "USER.md"),
            join(root, "THREADS.md"),
            join(root, "MEMORY.md"),
          ]
        : ["SOUL.md", "USER.md", "THREADS.md", "MEMORY.md"]
  writeInstructionConfig(rootFile, files)
  // A nested config overrides the root one; leaving it behind would mask the
  // shape we just proved.
  removeFile(nestedFile)
}

/** The seed config as currently shipped in templates/bot. */
function seedInstructionConfig(): { file: string; nested: boolean } | null {
  const template = join(REPO_ROOT, "templates", "bot")
  const nested = join(template, ".opencode", "opencode.json")
  if (existsSync(nested)) return { file: nested, nested: true }
  const root = join(template, "opencode.json")
  return existsSync(root) ? { file: root, nested: false } : null
}

/** Which shape the seed config declares today (so the probe's label stays honest). */
function seedInstructionShape(): InstructionShape {
  const seed = seedInstructionConfig()
  if (seed === null) return "relative"
  try {
    const parsed = JSON.parse(readFileSync(seed.file, "utf8")) as { instructions?: unknown }
    const first = Array.isArray(parsed.instructions) ? parsed.instructions[0] : undefined
    if (typeof first === "string") {
      if (isAbsolute(first)) return "absolute"
      if (first.startsWith("./")) return "dot-relative"
    }
  } catch {
    // A broken template falls through to the default; bot add reports it later.
  }
  return "relative"
}

/**
 * Persist the instruction shape that was proven live into the bot template, so
 * every future `waseet bot add` starts from a shape the engine accepts.
 */
function fixTemplate(shape: InstructionShape): void {
  applyInstructionShape(join(REPO_ROOT, "templates", "bot"), shape)
}

/** 5 random upper-case alphanumerics behind a fixed prefix. */
function probeMarker(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
  let suffix = ""
  for (let index = 0; index < 5; index += 1) suffix += alphabet[randomInt(0, alphabet.length)] as string
  return `MARKER-${suffix}`
}

/** Strip probe marker lines a killed earlier run may have left in USER.md. */
function stripProbeMarkers(text: string): string {
  return text.replace(/^MARKER-[A-Z0-9]{5}\r?\n?/gm, "")
}

interface ProbeReply {
  text: string
  error: string | null
}

/**
 * One probe session. The event stream has **no replay**, so it is opened and
 * confirmed (`server.connected`) *before* the session exists — a prompt that
 * races subscription setup would lose its own deltas and turn a working
 * instruction shape into a false negative. Text is collected per session and
 * sliced for ours afterwards. The session is archived either way.
 */
async function askProbe(engine: EngineClient, home: string, agent: string): Promise<ProbeReply> {
  const controller = new AbortController()
  const deltas = new Map<string, string>()
  const ended = new Map<string, { ordinal: number; text: string }>()
  let signalConnected: () => void = () => {}
  const connected = new Promise<void>((resolveConnected) => {
    signalConnected = resolveConnected
  })

  const stream = (async () => {
    try {
      for await (const event of engine.events(["session.text.delta", "session.text.ended"], {
        signal: controller.signal,
      })) {
        if (event.type === "server.connected") {
          signalConnected()
        } else if (event.type === "session.text.delta") {
          const { sessionID, delta } = event.data
          deltas.set(sessionID, (deltas.get(sessionID) ?? "") + delta)
        } else if (event.type === "session.text.ended") {
          const { sessionID, ordinal, text } = event.data
          const seen = ended.get(sessionID)
          if (seen === undefined || ordinal >= seen.ordinal) ended.set(sessionID, { ordinal, text })
        }
      }
    } catch {
      // Aborted on purpose (or the stream dropped): collected text still counts.
    }
  })()

  let sessionID: string | null = null
  let error: string | null = null
  try {
    // `server.connected` is always the first frame; a 3 s cap keeps a quiet
    // stream from blocking the command.
    await Promise.race([connected, delay(3_000)])
    const session: SessionInfo = await engine.sessionCreate({
      title: "waseet-m1-botadd-probe",
      agent,
      location: { directory: home },
    })
    sessionID = session.id
    await engine.prompt(sessionID, PROBE_PROMPT, "steer")
    await engine.waitForIdle(sessionID, PROBE_TIMEOUT_MS)
    // Let the final text frame land before cutting the stream.
    await delay(1_000)
  } catch (caught) {
    error =
      sessionID === null
        ? `session create rejected agent ${JSON.stringify(agent)}: ${messageOf(caught)}`
        : messageOf(caught)
  } finally {
    controller.abort()
    await stream
    if (sessionID !== null) {
      try {
        await engine.sessionArchive(sessionID)
      } catch {
        // Housekeeping only — never mask the probe result.
      }
    }
  }

  if (sessionID === null) return { text: "", error: error ?? "no probe session was created" }
  const text = ended.get(sessionID)?.text ?? deltas.get(sessionID) ?? ""
  return { text, error }
}

interface ProbeOutcome {
  ok: boolean
  shape: string
  detail: string
}

/**
 * Prove instruction discovery at birth: append a unique marker to USER.md, ask
 * the fresh bot for it, and only accept a shape whose reply actually carries it.
 *
 * The shape the seed ships today is tried first; if it does not work, the
 * alternates from the brief are tried in order. Whatever works is written back
 * into templates/bot, and the marker is removed from USER.md.
 */
async function probeInstructions(engine: EngineClient, home: string, agent: string): Promise<ProbeOutcome> {
  const userFile = join(home, "USER.md")
  const rawOriginal = existsSync(userFile) ? readFileSync(userFile, "utf8") : ""
  const original = stripProbeMarkers(rawOriginal)
  if (original !== rawOriginal) writeFileSync(userFile, original, "utf8")
  const spacer = original === "" || original.endsWith("\n") ? "" : "\n"
  const marker = probeMarker()
  writeFileSync(userFile, `${original}${spacer}${marker}\n`, "utf8")
  let markerPresent = true
  const restore = (): void => {
    if (!markerPresent) return
    markerPresent = false
    writeFileSync(userFile, original, "utf8")
  }
  const removeSignalHandlers = (): void => {
    process.off("SIGINT", onInterrupt)
    process.off("SIGTERM", onTerminate)
  }
  const onSignal = (signal: NodeJS.Signals): void => {
    try {
      restore()
    } finally {
      removeSignalHandlers()
      process.kill(process.pid, signal)
    }
  }
  const onInterrupt = (): void => onSignal("SIGINT")
  const onTerminate = (): void => onSignal("SIGTERM")
  process.on("SIGINT", onInterrupt)
  process.on("SIGTERM", onTerminate)

  const seedShape = seedInstructionShape()
  const attempts: { shape: InstructionShape; label: string; write: (() => void) | null }[] = [
    { shape: seedShape, label: "seed opencode.json instructions", write: null },
    {
      shape: "dot-relative",
      label: "opencode.json instructions (./ paths)",
      write: () => applyInstructionShape(home, "dot-relative"),
    },
    {
      shape: "nested",
      label: ".opencode/opencode.json instructions",
      write: () => applyInstructionShape(home, "nested"),
    },
    {
      shape: "absolute",
      label: "absolute instruction paths",
      write: () => applyInstructionShape(home, "absolute"),
    },
  ]
  // The seed's own shape is first; drop a later duplicate of it.
  const scheduled = attempts.filter(
    (attempt, index) => attempts.findIndex((candidate) => candidate.shape === attempt.shape) === index,
  )

  let working: InstructionShape | null = null
  let detail = "no probe attempt ran"
  try {
    for (const attempt of scheduled) {
      attempt.write?.()
      const reply = await askProbe(engine, home, agent)
      if (reply.error !== null) {
        detail = reply.error
        continue
      }
      if (reply.text.includes(marker)) {
        working = attempt.shape
        detail = attempt.label
        break
      }
      detail = `${attempt.label}: reply did not contain the marker (${JSON.stringify(reply.text.slice(0, 120))})`
    }
  } finally {
    // Never leave test noise in a bot's USER.md.
    restore()
    removeSignalHandlers()
  }

  if (working === null) {
    // None of the shapes worked: put the seed shape back so the home is coherent.
    const seed = seedInstructionConfig()
    if (seed !== null) {
      const target = seed.nested ? join(home, ".opencode", "opencode.json") : join(home, "opencode.json")
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(seed.file, target)
    }
    return { ok: false, shape: "none", detail }
  }

  if (working !== seedShape) {
    applyInstructionShape(home, working)
    if (working === "absolute") {
      // Absolute paths are host-specific — never write them into the template.
      console.error("bot add: absolute instruction paths work, but are host-specific — template unchanged")
    } else {
      fixTemplate(working)
    }
  }
  return { ok: true, shape: working, detail }
}

// ---------------------------------------------------------------------------
// bot add
// ---------------------------------------------------------------------------

async function botAdd(args: string[]): Promise<number> {
  const usage = 'usage: waseet bot add <name> [--model provider/model] [--description "..."]'
  const positional: string[] = []
  let model: string | null = null
  let description: string | undefined

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (arg === "--model") {
      model = args[index + 1] ?? null
      index += 1
      if (model === null || model === "") {
        console.error(usage)
        return 2
      }
    } else if (arg === "--description") {
      description = args[index + 1]
      index += 1
      if (description === undefined) {
        console.error(usage)
        return 2
      }
    } else {
      positional.push(arg)
    }
  }

  const name = positional[0]
  if (name === undefined || positional.length > 1 || !BOT_NAME.test(name)) {
    console.error(
      name === undefined
        ? usage
        : `invalid bot name ${JSON.stringify(name)} — expected /^[a-z0-9-]{1,32}$/`,
    )
    return 2
  }

  const { Store } = await import("./store.js")
  let store: StoreHandle
  try {
    store = Store.open(join(dataDirFromEnv(), "waseet.db"))
  } catch (error) {
    console.error(`bot add: cannot open the store: ${messageOf(error)}`)
    return 1
  }

  const home = botHome(name)
  const seedUserFile = join(home, "USER.md")
  if (existsSync(seedUserFile)) {
    const raw = readFileSync(seedUserFile, "utf8")
    const cleaned = stripProbeMarkers(raw)
    if (cleaned !== raw) writeFileSync(seedUserFile, cleaned, "utf8")
  }
  const created = new Date().toISOString()
  try {
    if (store.botGet(name) !== null) {
      console.error(`bot ${JSON.stringify(name)} already exists`)
      return 1
    }
    // A cloned repo has bot homes with no store row yet; seeding would replace their files.
    if (existsSync(home)) {
      console.error(`bot add: ${home} already exists; not overwriting it`)
      return 1
    }
    copySeedTree(join(REPO_ROOT, "templates", "bot"), home, name)
    // Bot-only skills live in the home, so the engine's project discovery gives
    // them to this bot and nobody else (docs/SKILLS.md).
    mkdirSync(join(home, ".opencode", "skills"), { recursive: true })
    writeFileSync(
      join(home, "bot.json"),
      `${JSON.stringify({ model, channels: [], created }, null, 2)}\n`,
      "utf8",
    )
    const cfg = new Config(configPathFromEnv())
    cfg.set(`bots.${name}`, { created })
    writeAgentFile(botAgentFile(name), name, description ?? `${name} — personal agent`, model)
    // The row lands last: a failed file copy leaves no phantom bot behind.
    store.botAdd(name)
  } catch (error) {
    console.error(`bot add: ${messageOf(error)}`)
    return 1
  } finally {
    store.close()
  }

  const agent = `waseet-${name}`
  let outcome: ProbeOutcome
  const engine = new EngineClient()
  try {
    engine.discover()
    outcome = await probeInstructions(engine, home, agent)
  } catch (error) {
    outcome = { ok: false, shape: "none", detail: messageOf(error) }
  }

  console.log(`bot ${name} created`)
  console.log(`  home   ${home}`)
  console.log(`  agent  ${botAgentFile(name)}`)
  console.log(`  model  ${model ?? "(engine default)"}`)
  console.log(
    outcome.ok
      ? `PROBE PASS  instruction discovery verified (${outcome.shape})`
      : `PROBE FAIL  ${outcome.detail}`,
  )
  console.log("its anchor wakes on your first message")
  return outcome.ok ? 0 : 1
}

// ---------------------------------------------------------------------------
// bot rm
// ---------------------------------------------------------------------------

async function botRemove(args: string[]): Promise<number> {
  const name = args[0]
  if (name === undefined || args.length > 1 || !BOT_NAME.test(name)) {
    console.error("usage: waseet bot rm <name>")
    return 2
  }

  const home = botHome(name)
  const { Store } = await import("./store.js")
  let store: StoreHandle
  try {
    store = Store.open(join(dataDirFromEnv(), "waseet.db"))
  } catch (error) {
    console.error(`bot rm: cannot open the store: ${messageOf(error)}`)
    return 1
  }
  try {
    if (store.botGet(name) === null && !existsSync(home)) {
      console.error(`no bot ${JSON.stringify(name)}`)
      return 1
    }
    if (existsSync(home)) {
      const trashRoot = resolve(botsRoot(), "..", "trash")
      mkdirSync(trashRoot, { recursive: true })
      let destination = join(trashRoot, name)
      if (existsSync(destination)) destination = join(trashRoot, `${name}-${stamp()}`)
      renameSync(home, destination)
    }
    store.botArchive(name)
  } catch (error) {
    console.error(`bot rm: ${messageOf(error)}`)
    return 1
  } finally {
    store.close()
  }

  console.log(`bot ${name} archived — restore: mv trash/${name} bots/${name} && waseet bot restore ${name}`)
  return 0
}

async function botRestore(args: string[]): Promise<number> {
  const name = args[0]
  if (name === undefined || name === "") {
    console.error("usage: waseet bot restore <name>")
    return 2
  }
  const { Store } = await import("./store.js")
  let store: StoreHandle
  try {
    store = Store.open(join(dataDirFromEnv(), "waseet.db"))
  } catch (error) {
    console.error(`bot restore: cannot open the store: ${messageOf(error)}`)
    return 1
  }
  try {
    const archived = store.botList(true).find((b) => b.name === name)
    if (archived === undefined || archived.archived_at === null) {
      console.error(`no archived bot ${JSON.stringify(name)}`)
      return 1
    }
    if (!existsSync(botHome(name))) {
      console.error(`bots/${name} is missing — move it back first: mv trash/${name} bots/${name}`)
      return 1
    }
    store.botRestore(name)
  } catch (error) {
    console.error(`bot restore: ${messageOf(error)}`)
    return 1
  } finally {
    store.close()
  }
  console.log(`bot ${name} restored — live again`)
  return 0
}

async function botCommand(args: string[]): Promise<number> {
  const sub = args[0]
  if (sub === "add") return await botAdd(args.slice(1))
  if (sub === "rm") return await botRemove(args.slice(1))
  if (sub === "restore") return botRestore(args.slice(1))
  console.error("usage: waseet bot add <name> [--model provider/model] | waseet bot rm <name> | waseet bot restore <name>")
  return 2
}

// ---------------------------------------------------------------------------
// skills
// ---------------------------------------------------------------------------

/**
 * Skill sources the engine reads, lowest precedence first, mirroring
 * `docs/SKILLS.md`: the shared store is global; every ancestor of the bot home
 * may carry a project source (`~/.opencode/skills`, `~/waseet/.opencode/skills`);
 * the bot's own home wins over all of them. Built-in engine skills live in the
 * binary and are not listed here.
 */
function skillSources(home: string): Array<{ tier: string; root: string }> {
  const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  const botsDir = dirname(home)
  const sources: Array<{ tier: string; root: string }> = [
    { tier: "global", root: join(xdg, "opencode", "skills") },
  ]
  // Ancestors from the filesystem root down to the home (the engine walks the
  // same way, and the nearest source wins). The bots directory itself is its
  // own tier: `bots/.opencode/skills` is every bot's common ancestor, and it is
  // not an ancestor of anything else, so it never reaches coding sessions.
  const ancestors: string[] = []
  let cursor = dirname(home)
  while (cursor !== dirname(cursor)) {
    ancestors.push(cursor)
    cursor = dirname(cursor)
  }
  for (const dir of ancestors.reverse()) {
    sources.push({
      tier: dir === botsDir ? "all-bots" : "ancestor",
      root: join(dir, ".opencode", "skills"),
    })
  }
  sources.push({ tier: "bot", root: join(home, ".opencode", "skills") })
  return sources
}

/**
 * One source root → skill id → file. Mirrors the engine's discovery: flat
 * `<id>.md` files and `<id>/SKILL.md` nested up to six levels; hidden entries
 * and `node_modules` are skipped, and a directory holding `SKILL.md` is one
 * skill (never descended into).
 */
function scanSkillRoot(root: string, depth = 0): Map<string, string> {
  const found = new Map<string, string>()
  if (depth > 6) return found
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return found
  }
  for (const name of names) {
    if (name.startsWith(".") || name === "node_modules") continue
    const path = join(root, name)
    let kind: "file" | "dir" | null = null
    try {
      const stats = statSync(path)
      kind = stats.isFile() ? "file" : stats.isDirectory() ? "dir" : null
    } catch {
      continue
    }
    if (kind === "file" && name.endsWith(".md")) {
      found.set(name.slice(0, -3), path)
      continue
    }
    if (kind !== "dir") continue
    const manifest = join(path, "SKILL.md")
    if (existsSync(manifest)) {
      found.set(name, manifest)
      continue
    }
    for (const [id, file] of scanSkillRoot(path, depth + 1)) {
      if (!found.has(id)) found.set(id, file)
    }
  }
  return found
}

function shortPath(path: string): string {
  const home = homedir()
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

function skillsCommand(args: string[]): number {
  // Bot homes are the truth here: a directory with a bot.json is a bot, even
  // when the store is unreadable or the gateway is down.
  const known = (() => {
    try {
      return readdirSync(botsRoot(), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(botsRoot(), entry.name, "bot.json")))
        .map((entry) => entry.name)
        .sort()
    } catch {
      return []
    }
  })()

  const name = args[0]
  const bots = name === undefined ? known : [name]
  if (bots.length === 0) {
    console.error("skills: no bots — `waseet bot add <name>` first")
    return 1
  }
  if (name !== undefined && !known.includes(name)) {
    console.error(`skills: unknown bot ${JSON.stringify(name)}`)
    return 1
  }

  let failures = 0
  for (const bot of bots) {
    const home = botHome(bot)
    if (!existsSync(home)) {
      console.log(`bot ${bot}\n  MISSING HOME ${shortPath(home)}`)
      failures += 1
      continue
    }
    // Resolve lowest → highest: the last writer of an id is the one the engine
    // loads; earlier ones are shadowed.
    const effective = new Map<string, { tier: string; file: string }>()
    const shadowed: Array<{ id: string; tier: string; by: string }> = []
    const counts = new Map<string, number>()
    for (const source of skillSources(home)) {
      const found = scanSkillRoot(source.root)
      if (found.size === 0) continue
      counts.set(source.tier, (counts.get(source.tier) ?? 0) + found.size)
      for (const [id, file] of found) {
        const previous = effective.get(id)
        if (previous !== undefined) shadowed.push({ id, tier: previous.tier, by: source.tier })
        effective.set(id, { tier: source.tier, file })
      }
    }

    const tierLine = ["global", "all-bots", "ancestor", "bot"]
      .filter((tier) => (counts.get(tier) ?? 0) > 0)
      .map((tier) => `${tier} ${counts.get(tier)}`)
      .join(" · ")
    console.log(`bot ${bot}  (${shortPath(home)})`)
    console.log(`  ${tierLine === "" ? "no file-based skills" : tierLine}  + built-in engine skills`)

    const order = ["bot", "all-bots", "ancestor", "global"]
    const rows = [...effective.entries()]
      .map(([id, info]) => ({ id, ...info }))
      .sort((a, b) => order.indexOf(a.tier) - order.indexOf(b.tier) || a.id.localeCompare(b.id))
    for (const row of rows) {
      console.log(`  ${row.tier.padEnd(8)} ${row.id.padEnd(28)} ${shortPath(row.file)}`)
    }
    for (const entry of shadowed) {
      console.log(`  SHADOWED ${entry.id} — ${entry.tier} copy hidden by ${entry.by}`)
    }
    if (bots.length > 1) console.log("")
  }
  return failures === 0 ? 0 : 1
}

// ---------------------------------------------------------------------------
// pair
// ---------------------------------------------------------------------------

async function pair(args: string[]): Promise<number> {
  const adapter = args[0]
  const externalId = args[1]
  if (adapter === undefined || externalId === undefined || args.length > 2) {
    console.error("usage: waseet pair <adapter> <id>")
    return 2
  }
  const { Store } = await import("./store.js")
  let store: StoreHandle
  try {
    store = Store.open(join(dataDirFromEnv(), "waseet.db"))
  } catch (error) {
    console.error(`pair: cannot open the store: ${messageOf(error)}`)
    return 1
  }
  try {
    store.pairingAdd(adapter, externalId)
  } finally {
    store.close()
  }
  console.log(`paired ${adapter} ${externalId} (runtime check, no reload needed)`)
  return 0
}

// ---------------------------------------------------------------------------
// whatsapp
// ---------------------------------------------------------------------------

async function whatsappCommand(args: string[]): Promise<number> {
  const sub = args[0]
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(`--${name}`)
    if (index === -1) return undefined
    const value = args[index + 1]
    return value === undefined || value.startsWith("--") ? undefined : value
  }

  const session = await import("../adapters/whatsapp/session.js")
  let configured: unknown
  try {
    const configPath = configPathFromEnv()
    if (existsSync(configPath)) {
      const cfg = new Config(configPath)
      const section = cfg.get("channels.whatsapp")
      if (typeof section === "object" && section !== null && !Array.isArray(section)) {
        configured = (section as Record<string, unknown>).sessionDir
      }
    }
  } catch {
    // A broken config falls back to the default session dir.
  }
  const sessionDir = session.resolveSessionDir(flag("session") ?? configured)

  switch (sub) {
    case "login": {
      const rawTimeout = flag("timeout")
      const seconds = rawTimeout === undefined ? Number.NaN : Number(rawTimeout)
      const { runWhatsAppLogin } = await import("../adapters/whatsapp/login.js")
      return await runWhatsAppLogin({
        sessionDir,
        phone: flag("phone"),
        qrPng: flag("qr-png"),
        timeoutMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined,
      })
    }
    case "logout": {
      let lock
      try {
        lock = session.acquireSessionLock(sessionDir)
      } catch (error) {
        console.error(messageOf(error))
        return 1
      }
      try {
        const removed = session.wipeSessionDir(sessionDir)
        console.log(`whatsapp session wiped (${removed} files) in ${sessionDir}`)
        console.log("pair again with: waseet whatsapp login [--phone <digits>]")
      } finally {
        lock.release()
      }
      return 0
    }
    case "status": {
      const paired = session.hasRegisteredCreds(sessionDir)
      const owner = session.sessionLockOwner(sessionDir)
      console.log(`session: ${sessionDir}`)
      console.log(`paired:  ${paired ? "yes" : "no"}`)
      console.log(`lock:    ${owner === null ? "free" : `held by pid ${owner}`}`)
      return 0
    }
    default:
      console.error(
        "usage: waseet whatsapp login [--phone <digits>] [--qr-png <file>] [--session <dir>] [--timeout <sec>]",
      )
      console.error("       waseet whatsapp logout")
      console.error("       waseet whatsapp status")
      return 2
  }
}

// ---------------------------------------------------------------------------
// gateway client commands: send / run / runs
// ---------------------------------------------------------------------------

interface GatewayDescriptor {
  url: string
  token: string
}

function gatewayDescriptorPath(): string {
  const override = process.env.WASEET_GATEWAY_DESCRIPTOR
  if (override !== undefined && override.trim() !== "") return resolve(override.trim())
  return join(homedir(), ".config", "opencode", "waseet-gateway.json")
}

function readGatewayDescriptor(): GatewayDescriptor {
  const path = gatewayDescriptorPath()
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch (error) {
    throw new Error(`gateway descriptor not readable at ${path}: ${messageOf(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`gateway descriptor at ${path} is not valid JSON`)
  }
  if (!isRecord(parsed)) throw new Error(`gateway descriptor at ${path} is invalid`)
  const url = parsed.url
  const token = parsed.token
  if (typeof url !== "string" || url.trim() === "") {
    throw new Error(`gateway descriptor at ${path} has no url`)
  }
  if (typeof token !== "string" || token.trim() === "") {
    throw new Error(`gateway descriptor at ${path} has no token`)
  }
  return { url: url.replace(/\/+$/, ""), token }
}

async function gatewayRequest(
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  timeoutMs = 120_000,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const gateway = readGatewayDescriptor()
  const headers: Record<string, string> = {
    "x-waseet-token": gateway.token,
    accept: "application/json",
  }
  let payload: string | undefined
  if (body !== undefined) {
    headers["content-type"] = "application/json"
    payload = JSON.stringify(body)
  }
  let response: Response
  try {
    response = await fetch(`${gateway.url}${path}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`gateway unreachable at ${gateway.url}: ${messageOf(error)}`)
  }
  const text = await response.text()
  let parsed: unknown = null
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (!isRecord(parsed)) {
    return {
      status: response.status,
      body: { ok: false, error: `gateway returned HTTP ${response.status} without JSON` },
    }
  }
  return { status: response.status, body: parsed }
}

function cliKnownBots(): string[] {
  try {
    return readdirSync(botsRoot(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(botsRoot(), entry.name, "bot.json")))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

function soleBotOrError(): { ok: true; bot: string } | { ok: false; error: string } {
  const names = cliKnownBots()
  if (names.length === 1) return { ok: true, bot: names[0] as string }
  if (names.length === 0) {
    return { ok: false, error: "no bots found — create one with `waseet bot add <name>`" }
  }
  return { ok: false, error: `--bot is required (bots: ${names.join(", ")})` }
}

function readStdinText(): string {
  const raw = readFileSync(0, "utf8")
  return raw.endsWith("\r\n") ? raw.slice(0, -2) : raw.endsWith("\n") ? raw.slice(0, -1) : raw
}

async function sendCommand(args: string[]): Promise<number> {
  const usage = "usage: waseet send [--bot <name>] [--session <id>] [--stay] <text | ->"
  let bot: string | undefined
  let session: string | undefined
  let stay = false
  const positional: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (arg === "--bot") {
      const value = args[index + 1]
      if (value === undefined) {
        console.error(usage)
        return 2
      }
      bot = value
      index += 1
    } else if (arg === "--session") {
      const value = args[index + 1]
      if (value === undefined) {
        console.error(usage)
        return 2
      }
      session = value
      index += 1
    } else if (arg === "--stay") {
      stay = true
    } else if (arg === "--") {
      positional.push(...args.slice(index + 1))
      break
    } else {
      positional.push(arg)
    }
  }
  if (positional.length === 0) {
    console.error(usage)
    return 2
  }
  let text: string
  if (positional.length === 1 && positional[0] === "-") {
    text = readStdinText()
  } else {
    text = positional.join(" ")
  }
  if (text === "") {
    console.error("send: message text is empty")
    return 2
  }
  if (bot === undefined && session === undefined) {
    const picked = soleBotOrError()
    if (!picked.ok) {
      console.log(JSON.stringify({ ok: false, error: picked.error }))
      return 1
    }
    bot = picked.bot
  }
  const payload: Record<string, unknown> = { text }
  if (bot !== undefined) payload.bot = bot
  if (session !== undefined) payload.sessionID = session
  if (stay) payload.stay = true
  try {
    const response = await gatewayRequest("POST", "/tool/send", payload)
    console.log(JSON.stringify(response.body))
    return response.status >= 200 && response.status < 300 && response.body.ok === true ? 0 : 1
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: messageOf(error) }))
    return 1
  }
}

async function runCommand(args: string[]): Promise<number> {
  const usage =
    "usage: waseet run --bot <name> [--title t] [--model m] [--key k] [--no-deliver] [--wait] <prompt | ->"
  let bot: string | undefined
  let title: string | undefined
  let model: string | undefined
  let key: string | undefined
  let noDeliver = false
  let wait = false
  const positional: string[] = []
  const values: Record<string, "title" | "model" | "key"> = {
    "--title": "title",
    "--model": "model",
    "--key": "key",
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (arg === "--bot") {
      const value = args[index + 1]
      if (value === undefined) {
        console.error(usage)
        return 2
      }
      bot = value
      index += 1
    } else if (arg in values) {
      const value = args[index + 1]
      if (value === undefined) {
        console.error(usage)
        return 2
      }
      const field = values[arg]
      if (field === "title") title = value
      else if (field === "model") model = value
      else key = value
      index += 1
    } else if (arg === "--no-deliver") {
      noDeliver = true
    } else if (arg === "--wait") {
      wait = true
    } else if (arg === "--") {
      positional.push(...args.slice(index + 1))
      break
    } else {
      positional.push(arg)
    }
  }
  if (bot === undefined || bot === "" || positional.length === 0) {
    console.error(usage)
    return 2
  }
  const prompt =
    positional.length === 1 && positional[0] === "-"
      ? readStdinText()
      : positional.join(" ")
  if (prompt === "") {
    console.error("run: prompt is empty")
    return 2
  }
  const payload: Record<string, unknown> = {
    bot,
    prompt,
    deliver: noDeliver ? "none" : "chat",
  }
  if (title !== undefined) payload.title = title
  if (model !== undefined) payload.model = model
  if (key !== undefined) payload.key = key
  let response: { status: number; body: Record<string, unknown> }
  try {
    response = await gatewayRequest("POST", "/tool/run", payload)
  } catch (error) {
    console.error(`run: ${messageOf(error)}`)
    return 1
  }
  if (!wait) {
    console.log(JSON.stringify(response.body))
    return response.status >= 200 && response.status < 300 && response.body.ok === true ? 0 : 1
  }
  if (response.body.ok !== true || typeof response.body.runId !== "string") {
    console.error(JSON.stringify(response.body))
    return 1
  }
  const runId = response.body.runId
  for (;;) {
    await sleep(500)
    let listed: { status: number; body: Record<string, unknown> }
    try {
      listed = await gatewayRequest(
        "GET",
        `/tool/runs?bot=${encodeURIComponent(bot)}&limit=100`,
        undefined,
        30_000,
      )
    } catch (error) {
      console.error(`run: ${messageOf(error)}`)
      return 1
    }
    const runs = listed.body.runs
    if (listed.body.ok !== true || !Array.isArray(runs)) {
      console.error(JSON.stringify(listed.body))
      return 1
    }
    const row = runs.find(
      (entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === runId,
    )
    if (row === undefined) continue
    const status = typeof row.status === "string" ? row.status : ""
    if (status === "delivered" || status === "done") {
      if (typeof row.text === "string" && row.text !== "") console.log(row.text)
      return typeof row.error === "string" && row.error !== "" ? 1 : 0
    }
    if (status === "failed") {
      console.error(typeof row.error === "string" && row.error !== "" ? row.error : "run failed")
      return 1
    }
  }
}

async function runsCommand(args: string[]): Promise<number> {
  const usage = "usage: waseet runs [--bot <name>]"
  let bot: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (arg === "--bot") {
      const value = args[index + 1]
      if (value === undefined) {
        console.error(usage)
        return 2
      }
      bot = value
      index += 1
    } else {
      console.error(usage)
      return 2
    }
  }
  if (bot === undefined) {
    const picked = soleBotOrError()
    if (!picked.ok) {
      console.log(JSON.stringify({ ok: false, error: picked.error }))
      return 1
    }
    bot = picked.bot
  }
  try {
    const response = await gatewayRequest(
      "GET",
      `/tool/runs?bot=${encodeURIComponent(bot)}`,
      undefined,
      30_000,
    )
    console.log(JSON.stringify(response.body))
    return response.status >= 200 && response.status < 300 && response.body.ok === true ? 0 : 1
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: messageOf(error) }))
    return 1
  }
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const command = argv[0]

  switch (command) {
    case "setup":
      return await runSetup(argv.slice(1), {
        repoRoot: REPO_ROOT,
        configPath: configPathFromEnv(),
        dataDir: dataDirFromEnv(),
        botsRoot: botsRoot(),
        botAdd,
      })
    case "doctor":
      return await doctor()
    case "reload":
      return reload()
    case "restart":
      return await restartCommand(argv.slice(1))
    case "backup":
      if (argv.length > 1) {
        console.error("usage: waseet backup")
        return argv.includes("--help") || argv.includes("-h") ? 0 : 1
      }
      return backup()
    case "config":
      return configCommand(argv.slice(1))
    case "bot":
      return await botCommand(argv.slice(1))
    case "pair":
      return await pair(argv.slice(1))
    case "whatsapp":
      return await whatsappCommand(argv.slice(1))
    case "send":
      return await sendCommand(argv.slice(1))
    case "run":
      return await runCommand(argv.slice(1))
    case "runs":
      return await runsCommand(argv.slice(1))
    case "skills":
      return skillsCommand(argv.slice(1))
    case undefined:
    case "-h":
    case "--help":
    case "help":
      console.log(USAGE)
      return command === undefined ? 2 : 0
    default:
      console.error(`waseet: unknown command ${JSON.stringify(command)}\n`)
      console.error(USAGE)
      return 2
  }
}

const thisFile = fileURLToPath(import.meta.url)
const invoked = process.argv[1] === undefined ? null : resolve(process.argv[1])
if (invoked === thisFile) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      console.error(messageOf(error))
      process.exitCode = 1
    })
}
