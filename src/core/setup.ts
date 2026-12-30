/**
 * `waseet setup` — take an install from a fresh clone to a bot that answers.
 *
 * Every step reads what is already there and only fills gaps: an existing
 * config value, bot home or systemd unit is never replaced. `--check` runs the
 * same inspection and writes nothing at all.
 *
 * A channel token arrives from a hidden prompt, an environment variable or
 * stdin — never argv, which other users of the host can read — and is never
 * printed or logged.
 */

import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir, userInfo } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { Config } from "./config.js"
import { EngineClient } from "./engine.js"
import { ensureBotAgent } from "./prompt.js"

export interface SetupDeps {
  repoRoot: string
  configPath: string
  dataDir: string
  botsRoot: string
  /** `waseet bot add`; non-zero also when only its live probe failed. */
  botAdd(args: string[]): Promise<number>
}

const CHANNELS = ["telegram", "whatsapp"] as const
type Channel = (typeof CHANNELS)[number]

const TOKEN_ENV: Partial<Record<Channel, string>> = {
  telegram: "WASEET_TELEGRAM_TOKEN",
}

const BOT_NAME = /^[a-z0-9-]{1,32}$/
const TELEGRAM_TOKEN = /^\d+:[A-Za-z0-9_-]+$/
const TELEGRAM_API = "https://api.telegram.org"

const USAGE = `usage: waseet setup [--check] [--non-interactive]
  [--channel telegram|whatsapp] [--token-stdin] [--validate-token]
  [--bot <name>] [--model provider/model] [--description "..."]
  [--owner <sender id>] [--install-service] [--start]

The channel token is asked for without echo, or read from WASEET_TELEGRAM_TOKEN,
or from stdin with --token-stdin. It is never accepted as an argument.`

interface Options {
  check: boolean
  interactive: boolean
  channel: Channel | null
  tokenStdin: boolean
  validateToken: boolean
  bot: string | null
  model: string | null
  description: string | null
  owner: string | null
  installService: boolean
  start: boolean
}

function parse(args: string[]): Options | string {
  const options: Options = {
    check: false,
    interactive: process.stdin.isTTY === true,
    channel: null,
    tokenStdin: false,
    validateToken: false,
    bot: null,
    model: null,
    description: null,
    owner: null,
    installService: false,
    start: false,
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    const value = (): string | null => {
      const next = args[index + 1]
      if (next === undefined || next === "" || next.startsWith("--")) return null
      index += 1
      return next
    }
    if (arg === "--check") options.check = true
    else if (arg === "--non-interactive") options.interactive = false
    else if (arg === "--token-stdin") options.tokenStdin = true
    else if (arg === "--validate-token") options.validateToken = true
    else if (arg === "--install-service") options.installService = true
    else if (arg === "--start") options.start = true
    else if (arg === "--channel" || arg === "--bot" || arg === "--model" || arg === "--description" || arg === "--owner") {
      const next = value()
      if (next === null) return `${arg} needs a value`
      if (arg === "--channel") {
        if (!(CHANNELS as readonly string[]).includes(next)) return `--channel must be one of ${CHANNELS.join(", ")}`
        options.channel = next as Channel
      } else if (arg === "--bot") {
        if (!BOT_NAME.test(next)) return "invalid bot name — expected /^[a-z0-9-]{1,32}$/"
        options.bot = next
      } else if (arg === "--model") options.model = next
      else if (arg === "--description") options.description = next
      else options.owner = next
    } else if (arg === "--token" || arg.startsWith("--token=")) {
      // Echoing the argument back would repeat the secret.
      return "a token is never accepted on the command line — use the prompt, the environment or --token-stdin"
    } else {
      return "unknown argument"
    }
  }
  // Stdin carries the token, so it cannot also carry answers.
  if (options.tokenStdin) options.interactive = false
  return options
}

// ---------------------------------------------------------------------------
// Terminal input
// ---------------------------------------------------------------------------

let pending = ""

/** One line from the TTY in raw mode; `hidden` echoes nothing. */
function readLine(prompt: string, hidden = false): Promise<string> {
  process.stdout.write(prompt)
  return new Promise((done) => {
    const input = process.stdin
    let line = ""
    const feed = (chunk: string): void => {
      for (let index = 0; index < chunk.length; index += 1) {
        const char = chunk[index] as string
        if (char === "\r" || char === "\n") {
          pending = chunk.slice(index + 1).replace(/^\n/, "")
          input.off("data", feed)
          input.setRawMode(false)
          input.pause()
          process.stdout.write("\n")
          done(line.trim())
          return
        }
        if (char === "\u0003" || char === "\u0004") {
          input.setRawMode(false)
          process.stdout.write("\nsetup: cancelled — run it again to continue\n")
          process.exit(130)
        }
        if (char === "\u007f" || char === "\b") {
          if (line === "") continue
          line = line.slice(0, -1)
          if (!hidden) process.stdout.write("\b \b")
        } else if (char >= " ") {
          line += char
          if (!hidden) process.stdout.write(char)
        }
      }
      pending = ""
    }
    input.setRawMode(true)
    input.setEncoding("utf8")
    input.on("data", feed)
    input.resume()
    if (pending !== "") feed(pending)
  })
}

async function confirm(question: string): Promise<boolean> {
  return /^y(es)?$/i.test(await readLine(`${question} [y/N] `))
}

// ---------------------------------------------------------------------------
// Inspection (read-only)
// ---------------------------------------------------------------------------

type Level = "ok" | "todo" | "warn"

interface Item {
  level: Level
  label: string
  detail: string
  /** What the owner should do, for the closing list. */
  next?: string
}

interface State {
  items: Item[]
  config: Config | null
  configBroken: boolean
  channels: Channel[]
  bots: string[]
  gatewayPid: number | null
  unit: string
  unitElsewhere: boolean
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function channelSection(config: Config | null, channel: Channel): Record<string, unknown> {
  return record(config?.get(`channels.${channel}`))
}

/** Telegram has no switch: a token is what turns it on. */
function channelConfigured(config: Config | null, channel: Channel): boolean {
  const section = channelSection(config, channel)
  if (channel === "telegram") return text(section.token) !== ""
  return section.enabled === true
}

function listBots(botsRoot: string): string[] {
  try {
    return readdirSync(botsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(botsRoot, entry.name, "bot.json")))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * Read `pairings` from a scratch copy so WAL mode never creates `-shm`/`-wal`
 * next to the live database; `Store` creates and prunes, which `--check` must not.
 */
function pairedCount(dataDir: string, adapter: string): number {
  const source = join(dataDir, "waseet.db")
  if (!existsSync(source)) return 0
  const scratch = mkdtempSync(join(tmpdir(), "waseet-setup-db-"))
  try {
    copyFileSync(source, join(scratch, "waseet.db"))
    const wal = `${source}-wal`
    if (existsSync(wal)) copyFileSync(wal, join(scratch, "waseet.db-wal"))
    const db = new DatabaseSync(join(scratch, "waseet.db"), { readOnly: true })
    try {
      const row = db.prepare("SELECT COUNT(*) AS n FROM pairings WHERE adapter = ?").get(adapter)
      return Number(row?.n ?? 0)
    } finally {
      db.close()
    }
  } catch {
    return 0
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function gatewayHost(config: Config | null): { host: string; port: number } {
  const rawHost = text(config?.get("gateway.host")) || "127.0.0.1"
  const host = rawHost === "0.0.0.0" || rawHost === "::" ? "127.0.0.1" : rawHost
  const rawPort = config?.get("gateway.port")
  const port =
    typeof rawPort === "number" && Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65_536
      ? rawPort
      : 4_780
  return { host: host.includes(":") && !host.startsWith("[") ? `[${host}]` : host, port }
}

/** A live pid in the lock is only "running" when `/health` reports that same pid. */
async function gatewayStatus(
  dataDir: string,
  config: Config | null,
): Promise<{ pid: number | null; detail: string }> {
  let pid: number
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, "waseet.lock"), "utf8")) as { pid?: unknown }
    if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) {
      return { pid: null, detail: "not running" }
    }
    pid = raw.pid
  } catch {
    return { pid: null, detail: "not running" }
  }
  if (!pidAlive(pid)) return { pid: null, detail: "not running" }
  const { host, port } = gatewayHost(config)
  try {
    const response = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(2_000),
    })
    if (!response.ok) {
      return { pid: null, detail: `lock pid ${pid} is alive, but /health returned HTTP ${response.status}` }
    }
    const body = (await response.json()) as { pid?: unknown }
    if (body.pid !== pid) {
      return { pid: null, detail: `lock pid ${pid} is alive, but /health reports another process` }
    }
    return { pid, detail: `running (pid ${pid}, /health ok)` }
  } catch {
    return { pid: null, detail: `lock pid ${pid} is alive, but /health did not answer` }
  }
}

function lingerItem(): Item {
  const user = userInfo().username
  try {
    const value = execFileSync("loginctl", ["show-user", user, "-p", "Linger", "--value"], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .toLowerCase()
    if (value === "yes") {
      return { level: "ok", label: "linger", detail: `user ${user} lingering enabled` }
    }
    if (value === "no") {
      return {
        level: "warn",
        label: "linger",
        detail: `user ${user} lingering is off — the service stops at logout (run: loginctl enable-linger ${user})`,
        next: `loginctl enable-linger ${user}`,
      }
    }
    return { level: "warn", label: "linger", detail: `could not read lingering for ${user}` }
  } catch {
    return { level: "warn", label: "linger", detail: "could not read user lingering (loginctl unavailable)" }
  }
}

function unitPath(): string {
  const base = text(process.env.XDG_CONFIG_HOME) || join(homedir(), ".config")
  return join(base, "systemd", "user", "waseet.service")
}

/** True when an installed unit runs some other checkout. */
function unitPointsElsewhere(path: string, repoRoot: string): boolean {
  try {
    const directory = /^WorkingDirectory=(.+)$/m.exec(readFileSync(path, "utf8"))?.[1]
    return directory !== undefined && resolve(directory.trim().replaceAll("%h", homedir())) !== repoRoot
  } catch {
    return false
  }
}

function mode(path: string): number {
  return statSync(path).mode & 0o777
}

function cliCommand(deps: SetupDeps): string {
  return `node ${join(deps.repoRoot, "dist", "core", "cli.js")}`
}

async function engineItem(): Promise<Item> {
  try {
    const engine = new EngineClient()
    engine.discover()
    let timer: ReturnType<typeof setTimeout> | undefined
    const info = await Promise.race([
      engine.info(),
      new Promise<never>((_done, reject) => {
        timer = setTimeout(() => reject(new Error("no answer in 5 s")), 5_000)
      }),
    ]).finally(() => clearTimeout(timer))
    return { level: "ok", label: "engine", detail: `reachable (version ${info.version})` }
  } catch (error) {
    return {
      level: "todo",
      label: "engine",
      detail: error instanceof Error ? error.message : String(error),
      next: "start the OpenCode engine (`opencode serve --service`), then rerun setup",
    }
  }
}

async function inspect(deps: SetupDeps): Promise<State> {
  const items: Item[] = []
  const cli = cliCommand(deps)

  const major = Number(process.versions.node.split(".")[0])
  items.push(
    major >= 22
      ? { level: "ok", label: "node", detail: process.versions.node }
      : { level: "todo", label: "node", detail: `${process.versions.node} — 22 or newer is required`, next: "install Node 22 or newer" },
  )
  items.push(
    existsSync(join(deps.repoRoot, "dist", "core", "gateway.js"))
      ? { level: "ok", label: "build", detail: join(deps.repoRoot, "dist") }
      : { level: "todo", label: "build", detail: "dist/ is missing", next: `cd ${deps.repoRoot} && npm install && npm run build` },
  )
  items.push(await engineItem())

  let config: Config | null = null
  let configBroken = false
  if (!existsSync(deps.configPath)) {
    items.push({ level: "todo", label: "config", detail: `${deps.configPath} does not exist`, next: `${cli} setup` })
  } else {
    try {
      config = new Config(deps.configPath)
      const bits = mode(deps.configPath)
      items.push(
        (bits & 0o077) === 0
          ? { level: "ok", label: "config", detail: `${deps.configPath} (mode ${bits.toString(8)})` }
          : {
              level: "warn",
              label: "config",
              detail: `${deps.configPath} is readable by others (mode ${bits.toString(8)})`,
              next: `chmod 600 ${deps.configPath}`,
            },
      )
    } catch (error) {
      configBroken = true
      // A JSON parse message quotes the text around the fault, which may be a token.
      const message = error instanceof Error ? error.message : ""
      items.push({
        level: "todo",
        label: "config",
        detail: message.includes("not valid JSON") ? `${deps.configPath} is not valid JSON` : `${deps.configPath} is unusable`,
        next: `repair ${deps.configPath} by hand (setup will not overwrite it)`,
      })
    }
  }

  const bots = listBots(deps.botsRoot)
  const channels = CHANNELS.filter((channel) => channelConfigured(config, channel))
  if (channels.length === 0) {
    items.push({ level: "todo", label: "channel", detail: "none configured", next: `${cli} setup --channel telegram` })
  }
  for (const channel of channels) {
    const bot = text(channelSection(config, channel).defaultBot)
    items.push({ level: "ok", label: "channel", detail: `${channel} configured` })
    if (bot === "") {
      items.push({ level: "todo", label: "default bot", detail: `${channel} has none`, next: `${cli} setup --bot <name>` })
    } else if (!bots.includes(bot)) {
      items.push({
        level: "todo",
        label: "default bot",
        detail: `${channel} → ${bot}, but ${join(deps.botsRoot, bot)} is not a bot home`,
        next: `${cli} setup --bot ${bot}`,
      })
    } else {
      items.push({ level: "ok", label: "default bot", detail: `${channel} → ${bot}` })
    }

    if (channel === "whatsapp") {
      try {
        const session = await import("../adapters/whatsapp/session.js")
        if (!session.hasRegisteredCreds(session.resolveSessionDir(channelSection(config, channel).sessionDir))) {
          items.push({ level: "todo", label: "whatsapp link", detail: "no linked number", next: `${cli} whatsapp login` })
        }
      } catch {
        items.push({ level: "warn", label: "whatsapp link", detail: "could not be checked", next: `${cli} whatsapp status` })
      }
    }

    const allow = channelSection(config, channel).allow
    if (!(Array.isArray(allow) && allow.length > 0)) {
      const count = pairedCount(deps.dataDir, channel)
      items.push(
        count > 0
          ? { level: "ok", label: "owner", detail: `${channel}: ${count} paired` }
          : {
              level: "todo",
              label: "owner",
              detail: `${channel}: nobody paired`,
              next: `pair yourself first (the first paired person is treated as the owner): send your bot a private message, it replies with your ID, then run: ${cli} pair ${channel} <id>`,
            },
      )
    }
  }

  const gateway = await gatewayStatus(deps.dataDir, config)
  const gatewayPid = gateway.pid
  const unit = unitPath()
  const unitElsewhere = unitPointsElsewhere(unit, deps.repoRoot)
  if (!existsSync(unit)) {
    items.push({ level: gatewayPid === null ? "todo" : "warn", label: "service", detail: "not installed", next: `${cli} setup --install-service` })
  } else if (unitElsewhere) {
    items.push({ level: "warn", label: "service", detail: `${unit} runs a different checkout; left as it is` })
  } else {
    items.push({ level: "ok", label: "service", detail: unit })
  }
  items.push(lingerItem())
  items.push(
    gatewayPid !== null
      ? { level: "ok", label: "gateway", detail: gateway.detail }
      : { level: "todo", label: "gateway", detail: gateway.detail, next: "systemctl --user start waseet" },
  )

  if (deps.botsRoot !== join(deps.repoRoot, "bots")) {
    items.push({
      level: "todo",
      label: "bot homes",
      detail: `the CLI uses ${deps.botsRoot}; the gateway reads ${join(deps.repoRoot, "bots")}`,
      next: `unset WASEET_BOTS_DIR (or keep the config under ${join(deps.repoRoot, "config")}) so both use ${join(deps.repoRoot, "bots")}`,
    })
  }

  return { items, config, configBroken, channels, bots, gatewayPid, unit, unitElsewhere }
}

function printItems(items: Item[]): void {
  for (const item of items) {
    console.log(`${item.level.toUpperCase().padEnd(5)} ${item.label.padEnd(13)} ${item.detail}`)
  }
}

// ---------------------------------------------------------------------------
// Steps that write
// ---------------------------------------------------------------------------

/** Confirmed or flag-requested only; the URL carries the token, so no error text is repeated. */
async function validateTelegram(token: string, apiBase: string): Promise<string | null> {
  try {
    const response = await fetch(`${apiBase.replace(/\/+$/, "")}/bot${token}/getMe`, {
      signal: AbortSignal.timeout(10_000),
    })
    const body = (await response.json()) as { ok?: unknown; result?: { username?: unknown } }
    if (body.ok !== true) return `Telegram rejected the token (HTTP ${response.status})`
    const username = body.result?.username
    console.log(`token accepted${typeof username === "string" ? ` — bot @${username}` : ""}`)
    return null
  } catch {
    return "could not reach Telegram to check the token"
  }
}

async function suppliedToken(channel: Channel, options: Options): Promise<string> {
  const variable = TOKEN_ENV[channel]
  if (options.tokenStdin) {
    let input = ""
    for await (const chunk of process.stdin) input += String(chunk)
    return (input.split("\n")[0] ?? "").trim()
  }
  return variable === undefined ? "" : (process.env[variable] ?? "").trim()
}

/** Returns false when a requested channel could not be configured. */
async function configureChannel(config: Config, channel: Channel, options: Options): Promise<boolean> {
  let token = await suppliedToken(channel, options)

  if (channel === "whatsapp") {
    config.set("channels.whatsapp.enabled", true)
    console.log("whatsapp enabled. It needs a dedicated number, linked with `waseet whatsapp login`.")
    return true
  }

  if (token === "" && options.interactive) {
    console.log("Create a bot with @BotFather in Telegram (/newbot) and copy its token.")
    token = await readLine("Telegram bot token (hidden, Enter to skip): ", true)
  }
  if (token === "") {
    console.error(`setup: no Telegram token — set ${TOKEN_ENV.telegram} or pass --token-stdin`)
    return false
  }
  if (!TELEGRAM_TOKEN.test(token)) {
    console.error("setup: that does not look like a BotFather token; nothing saved")
    return false
  }
  const check =
    options.validateToken ||
    (options.interactive && (await confirm("Check the token with Telegram now (one getMe request)?")))
  if (check) {
    const apiBase = text(channelSection(config, "telegram").apiBase) || TELEGRAM_API
    const failure = await validateTelegram(token, apiBase)
    if (failure !== null) {
      console.error(`setup: ${failure}; nothing saved`)
      return false
    }
  }
  config.set("channels.telegram.token", token)
  console.log("telegram token saved")
  return true
}

/** The name to use as default bot, creating it when it does not exist. */
async function chooseBot(deps: SetupDeps, state: State, options: Options): Promise<string | null> {
  let name = options.bot
  if (name === null) {
    if (!options.interactive) return null
    if (state.bots.length > 0) console.log(`existing bots: ${state.bots.join(", ")}`)
    const fallback = state.bots.length === 1 ? (state.bots[0] as string) : state.bots.length === 0 ? "assistant" : ""
    const answer = await readLine(
      `Which bot should answer? An existing name, or a new one${fallback === "" ? " (Enter to skip)" : ` [${fallback}]`}: `,
    )
    name = answer === "" ? fallback : answer
    if (name === "") return null
    if (!BOT_NAME.test(name)) {
      console.error("setup: bot names are lower-case letters, digits and hyphens")
      return null
    }
  }
  const home = join(deps.botsRoot, name)
  if (state.bots.includes(name)) {
    // A cloned home may lack its generated agent file; create only what is missing.
    if (!existsSync(join(home, ".opencode", "agents", `waseet-${name}.md`))) ensureBotAgent(home, name)
    return name
  }
  if (existsSync(home)) {
    console.error(`setup: ${home} exists but has no bot.json; left untouched`)
    return null
  }
  const args = [name]
  if (options.model !== null) args.push("--model", options.model)
  if (options.description !== null) args.push("--description", options.description)
  const code = await deps.botAdd(args)
  if (!existsSync(join(home, "bot.json"))) {
    const trash = join(resolve(deps.botsRoot, ".."), "trash", name)
    console.error(`setup: bot ${JSON.stringify(name)} has no home at ${home}`)
    console.error(`setup: restore a missing home from trash/: mv ${trash} ${home} && ${cliCommand(deps)} bot restore ${name}`)
    return null
  }
  if (code !== 0) console.log("the bot exists, but its live check failed: rerun `waseet doctor` once the engine answers")
  return name
}

function installService(deps: SetupDeps, path: string): boolean {
  const template = readFileSync(join(deps.repoRoot, "deploy", "waseet.service"), "utf8")
  const unit = template
    .replace(/^WorkingDirectory=.*$/m, `WorkingDirectory=${deps.repoRoot}`)
    .replace(/^ExecStart=.*$/m, `ExecStart="${process.execPath}" dist/core/gateway.js`)
    .replace(/^Environment=WASEET_CONFIG=.*$/m, `Environment="WASEET_CONFIG=${deps.configPath}"`)
    .replace(/^Environment=WASEET_DATA_DIR=.*$/m, `Environment="WASEET_DATA_DIR=${deps.dataDir}"`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, unit, { encoding: "utf8", flag: "wx" })
  console.log(`service unit written to ${path}`)
  return systemctl(["daemon-reload"]) && systemctl(["enable", "waseet"])
}

function systemctl(args: string[]): boolean {
  try {
    execFileSync("systemctl", ["--user", ...args], { stdio: ["ignore", "ignore", "inherit"] })
    return true
  } catch {
    console.error(`setup: \`systemctl --user ${args.join(" ")}\` failed`)
    return false
  }
}

async function apply(deps: SetupDeps, options: Options, before: State): Promise<boolean> {
  let ok = true
  const fresh = !existsSync(deps.configPath)
  const configDir = dirname(deps.configPath)
  const createdDir = !existsSync(configDir)
  const config = before.config ?? new Config(deps.configPath)
  if (createdDir) chmodSync(configDir, 0o700)
  if (fresh) console.log(`config created: ${deps.configPath}`)
  else if ((mode(deps.configPath) & 0o077) !== 0 && options.interactive) {
    if (await confirm("The config file is readable by other users. Restrict it to you (chmod 600)?")) {
      chmodSync(deps.configPath, 0o600)
    }
  }
  mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 })

  let channels = before.channels
  let wanted = options.channel
  if (wanted === null && channels.length === 0 && options.interactive) {
    const answer = (await readLine(`Channel — ${CHANNELS.join(" / ")} [telegram], or "skip": `)) || "telegram"
    if ((CHANNELS as readonly string[]).includes(answer)) wanted = answer as Channel
    else if (answer !== "skip") console.error("setup: unknown channel, skipped")
  }
  if (wanted !== null) {
    if (channels.includes(wanted)) console.log(`${wanted} is already configured; left unchanged`)
    else if (await configureChannel(config, wanted, options)) channels = [...channels, wanted]
    else ok = false
  }
  if (channels.length === 0 && !options.interactive) {
    console.error(`setup: no channel configured — pass --channel ${CHANNELS.join("|")}`)
    ok = false
  }

  const missing = channels.filter((channel) => text(channelSection(config, channel).defaultBot) === "")
  const dangling = channels
    .map((channel) => text(channelSection(config, channel).defaultBot))
    .filter((name) => BOT_NAME.test(name) && !before.bots.includes(name))
  let bot: string | null = null
  const botNeeded = options.bot !== null || missing.length > 0 || before.bots.length === 0 || dangling.length > 0
  if (botNeeded) {
    // A channel that already names a bot with no home needs that one, not a choice.
    bot = await chooseBot(deps, before, options.bot === null && dangling[0] !== undefined ? { ...options, bot: dangling[0] } : options)
    if (bot === null) {
      ok = false
      if (!options.interactive && (missing.length > 0 || before.bots.length === 0)) {
        console.error("setup: no bot chosen — pass --bot <name>")
      }
      if (!options.interactive && dangling.length > 0) {
        console.error(`setup: default bot ${JSON.stringify(dangling[0])} has no home — restore it from trash/ or pass --bot <name>`)
      }
    }
  }
  if (bot !== null) {
    if (options.bot !== null && channels.length > 0 && missing.length === 0 && !dangling.includes(bot)) {
      console.log("every channel already has a default bot; left unchanged")
    }
    for (const channel of missing) {
      config.set(`channels.${channel}.defaultBot`, bot)
      console.log(`${channel}: default bot is ${bot}`)
    }
  }

  let owner = options.owner
  let ownerChannel = options.channel ?? (channels.length === 1 ? (channels[0] as Channel) : null)
  const unpaired = channels.find((channel) => {
    const allow = channelSection(config, channel).allow
    return !(Array.isArray(allow) && allow.length > 0) && pairedCount(deps.dataDir, channel) === 0
  })
  if (owner === null && options.interactive && unpaired !== undefined) {
    console.log(`Only paired people can talk to your bot, and the first paired person is treated as the owner.`)
    console.log(`Pair yourself first. If you know your ${unpaired} sender ID, enter it;`)
    owner = (await readLine("otherwise press Enter, message the bot, and pair the ID it replies with: ")) || null
    ownerChannel = unpaired
  }
  if (owner !== null) {
    if (ownerChannel === null) {
      console.error("setup: --owner needs --channel to say which channel the ID belongs to")
      ok = false
    } else {
      const { Store } = await import("./store.js")
      const store = Store.open(join(deps.dataDir, "waseet.db"))
      try {
        store.pairingAdd(ownerChannel, owner)
      } finally {
        store.close()
      }
      console.log(`${ownerChannel}: owner paired`)
    }
  }

  const unit = unitPath()
  let installed = existsSync(unit)
  if (!installed) {
    const yes = options.installService || options.start ||
      (options.interactive && (await confirm("Install the systemd user service so the gateway runs on its own?")))
    if (yes) {
      installed = installService(deps, unit)
      if (!installed) ok = false
      else if (before.gatewayPid !== null) {
        console.log("gateway is already running; service installed and enabled without starting it")
      }
    }
  }

  if (before.gatewayPid === null && installed && !unitPointsElsewhere(unit, deps.repoRoot) && channels.length > 0) {
    const yes = options.start || (options.interactive && (await confirm("Start the gateway now?")))
    if (yes) {
      if (systemctl(["start", "waseet"])) console.log("gateway started; logs: journalctl --user -u waseet")
      else ok = false
    }
  } else if (options.start && before.gatewayPid !== null) {
    console.log("gateway is already running; not starting it again")
  } else if (options.start && before.gatewayPid === null) {
    console.error("setup: not starting — it needs a configured channel and a service unit for this checkout")
    ok = false
  }
  return ok
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

function closing(deps: SetupDeps, state: State, changed: boolean): void {
  // Pairing needs a running gateway to reply with the ID, so it is listed last.
  const open = state.items.filter((item) => item.level !== "ok")
  open.sort((a, b) => Number(a.label === "owner") - Number(b.label === "owner"))
  const steps = [...new Set(open.flatMap((item) => (item.next === undefined ? [] : [item.next])))]
  if (changed && state.gatewayPid !== null) {
    steps.push(`the gateway is running: apply the config with \`${cliCommand(deps)} reload\``)
  }
  console.log("\nWhat to do now:")
  steps.forEach((step, index) => console.log(`  ${index + 1}. ${step}`))
  console.log(
    `  ${steps.length + 1}. send your bot a private message from the account you want as owner — the first paired person is treated as the owner; a new bot introduces itself and sets you up in the chat`,
  )
}

export async function runSetup(args: string[], deps: SetupDeps): Promise<number> {
  const options = parse(args)
  if (typeof options === "string") {
    console.error(`setup: ${options}\n\n${USAGE}`)
    return 2
  }

  const before = await inspect(deps)
  console.log("Waseet setup\n")
  printItems(before.items)
  if (options.check) {
    const ready = before.items.every((item) => item.level !== "todo")
    console.log(ready ? "\nready" : "\nnot ready")
    return ready ? 0 : 1
  }
  if (before.configBroken || before.items.some((item) => item.label === "node" && item.level === "todo")) {
    closing(deps, before, false)
    return 1
  }

  console.log("")
  const stamp = (): string => (existsSync(deps.configPath) ? readFileSync(deps.configPath, "utf8") : "")
  const original = stamp()
  let ok: boolean
  try {
    ok = await apply(deps, options, before)
  } catch (error) {
    console.error(`setup: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }

  const after = await inspect(deps)
  console.log("\nNow:\n")
  printItems(after.items)
  closing(deps, after, stamp() !== original)
  return ok ? 0 : 1
}
