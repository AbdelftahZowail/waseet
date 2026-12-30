/**
 * Acceptance smoke for `waseet setup`.
 *
 *   node scripts/setup-smoke.mjs      (after a build; run from a throwaway copy)
 *
 * Drives the real CLI against throwaway fake repo roots (each with its own
 * dist/, templates/, deploy/), fake engine, fake `/health` and Bot API on
 * 127.0.0.1, plus `systemctl` and `loginctl` shims on PATH. No live engine,
 * gateway, Telegram or systemd is touched.
 */

import { spawn } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"

const SOURCE_REPO = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "")
const TOKEN = "123456:SMOKE-secret_token-value"

let failures = 0
function check(ok, label, detail = "") {
  if (ok) console.log(`PASS ${label}`)
  else {
    failures += 1
    console.log(`FAIL ${label}${detail === "" ? "" : ` — ${detail}`}`)
  }
}

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

// -- fake engine + Bot API --------------------------------------------------

const sessions = new Map()
const streams = new Set()
const botApiCalls = []
let slowPromptStarted = false
const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(body === undefined ? "" : JSON.stringify(body))
}
const emit = (type, data) => {
  for (const res of streams) res.write(`data: ${JSON.stringify({ id: `e${Math.random()}`, type, data })}\n\n`)
}
const server = createServer((req, res) => {
  let raw = ""
  req.on("data", (chunk) => (raw += chunk))
  req.on("end", () => {
    const path = new URL(req.url, "http://x").pathname
    if (path.startsWith("/bot")) {
      botApiCalls.push(path)
      return path.startsWith(`/bot${TOKEN}/`)
        ? send(res, 200, { ok: true, result: { username: "smoke_bot" } })
        : send(res, 401, { ok: false })
    }
    if (path === "/api/info") return send(res, 200, { version: "fake", pid: process.pid })
    if (path === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      streams.add(res)
      res.on("close", () => streams.delete(res))
      return emit("server.connected", { stream: null })
    }
    if (path === "/api/session" && req.method === "POST") {
      const id = `ses_${sessions.size + 1}`
      sessions.set(id, JSON.parse(raw).location.directory)
      return send(res, 200, { data: { id } })
    }
    const prompt = /^\/api\/session\/([^/]+)\/prompt$/.exec(path)
    if (prompt !== null) {
      const home = sessions.get(prompt[1])
      if (typeof home === "string" && home.endsWith("/slowbot")) {
        slowPromptStarted = true
        return
      }
      // The probe asks for the marker it planted in USER.md.
      const user = readFileSync(join(home, "USER.md"), "utf8")
      emit("session.text.ended", { sessionID: prompt[1], ordinal: 0, text: /MARKER-[A-Z0-9]{5}/.exec(user)?.[0] ?? "" })
      return send(res, 200, { data: { id: "msg_1" } })
    }
    res.writeHead(204)
    res.end()
  })
})
await new Promise((done) => server.listen(0, "127.0.0.1", done))
const url = `http://127.0.0.1:${server.address().port}`

// -- fake gateway /health ---------------------------------------------------

const healthServers = []
async function startHealth(pid) {
  const health = createServer((req, res) => {
    if (req.url === "/health") {
      return send(res, 200, {
        ok: true,
        pid,
        startedAt: new Date().toISOString(),
        uptimeSec: 0,
        engine: { ok: true },
        modules: [],
        store: { ok: true, path: "" },
        config: { path: "" },
      })
    }
    send(res, 404, { ok: false })
  })
  await new Promise((done) => health.listen(0, "127.0.0.1", done))
  const entry = {
    port: health.address().port,
    close: () => {
      health.closeAllConnections()
      health.close()
    },
  }
  healthServers.push(entry)
  return entry
}

// -- throwaway hosts --------------------------------------------------------

const roots = []
function host({ linger = "yes" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "waseet-setup-smoke-"))
  roots.push(root)
  // The host root is its own fake repo root, so default paths resolve here.
  cpSync(join(SOURCE_REPO, "dist"), join(root, "dist"), { recursive: true })
  cpSync(join(SOURCE_REPO, "deploy"), join(root, "deploy"), { recursive: true })
  cpSync(join(SOURCE_REPO, "templates"), join(root, "templates"), { recursive: true })
  const state = join(root, "state", "opencode")
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, "service.json"), JSON.stringify({ url, password: "p", pid: process.pid }))
  const shim = join(root, "shim")
  mkdirSync(shim)
  writeFileSync(join(shim, "systemctl"), `#!/bin/sh\necho "$@" >> "${root}/systemctl.log"\n`)
  chmodSync(join(shim, "systemctl"), 0o755)
  writeFileSync(
    join(shim, "loginctl"),
    `#!/bin/sh\necho "$@" >> "${root}/loginctl.log"\ncase "$*" in *enable-linger*) echo "enable-linger must not be run" >&2; exit 99;; esac\necho "${linger}"\n`,
  )
  chmodSync(join(shim, "loginctl"), 0o755)
  const env = {
    PATH: `${shim}:${process.env.PATH}`,
    HOME: join(root, "home"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "xdg"),
    WASEET_CONFIG: join(root, "config", "waseet.json"),
    WASEET_DATA_DIR: join(root, "data"),
  }
  const paths = {
    root,
    repo: root,
    cli: join(root, "dist", "core", "cli.js"),
    config: env.WASEET_CONFIG,
    data: env.WASEET_DATA_DIR,
    bots: join(root, "bots"),
    unit: join(root, "xdg", "systemd", "user", "waseet.service"),
    systemctl: join(root, "systemctl.log"),
    loginctl: join(root, "loginctl.log"),
  }
  const start = (args, { extra = {}, input = "", unset = [], cwd = root } = {}) => {
    const childEnv = { ...env, ...extra }
    for (const key of unset) delete childEnv[key]
    const child = spawn(process.execPath, [paths.cli, ...args], { env: childEnv, cwd })
    let out = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.stderr.on("data", (chunk) => (out += chunk))
    child.stdin.end(input)
    const done = new Promise((resolveDone) => {
      child.on("close", (status, signal) => resolveDone({ status, signal, out }))
    })
    return { child, done, output: () => out }
  }
  const run = (args, opts = {}) =>
    new Promise((resolveRun) => {
      const started = start(args, opts)
      const timer = setTimeout(() => started.child.kill("SIGKILL"), 60_000)
      started.done.then((result) => {
        clearTimeout(timer)
        resolveRun(result)
      })
    })
  return { ...paths, run, start }
}

const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "")
const json = (file) => JSON.parse(read(file) || "{}")
const mode = (file) => statSync(file).mode & 0o777

/** Every file under `dir` with its content, to prove nothing changed. */
function snapshot(dir) {
  if (!existsSync(dir)) return ""
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !/\.db(-wal|-shm)?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((file) => `${file}\n${readFileSync(file, "utf8")}`)
    .join("\n")
}

function paired(data, adapter, id) {
  const db = new DatabaseSync(join(data, "waseet.db"), { readOnly: true })
  try {
    return db.prepare("SELECT 1 FROM pairings WHERE adapter = ? AND external_id = ?").get(adapter, id) !== undefined
  } finally {
    db.close()
  }
}

/** A host whose config, bot, pairing, unit, health and lock all agree. */
async function readyHost(options = {}) {
  const ready = host(options)
  const run = await ready.run(
    ["setup", "--non-interactive", "--channel", "telegram", "--bot", "helper", "--owner", "4242", "--install-service"],
    { extra: { WASEET_TELEGRAM_TOKEN: TOKEN } },
  )
  const health = await startHealth(process.pid)
  const cfg = json(ready.config)
  cfg.gateway = { ...(cfg.gateway ?? {}), host: "127.0.0.1", port: health.port }
  writeFileSync(ready.config, `${JSON.stringify(cfg, null, 2)}\n`)
  mkdirSync(ready.data, { recursive: true })
  writeFileSync(join(ready.data, "waseet.lock"), JSON.stringify({ pid: process.pid, startedAt: "x" }))
  return { ...ready, health, setupResult: run }
}

const outputs = []
try {
  // a) --check on a fresh host writes nothing
  const fresh = host()
  let result = await fresh.run(["setup", "--check"])
  outputs.push(result.out)
  check(result.status === 1 && result.out.includes("not ready"), "a1 fresh --check reports not ready", result.out)
  check(!existsSync(fresh.config) && !existsSync(fresh.data) && !existsSync(fresh.bots), "a2 --check created nothing")

  // b) non-interactive, token from the environment
  const flags = ["setup", "--non-interactive", "--channel", "telegram", "--bot", "helper", "--owner", "4242"]
  result = await fresh.run(flags, { extra: { WASEET_TELEGRAM_TOKEN: TOKEN } })
  outputs.push(result.out)
  check(result.status === 0, "b1 full non-interactive run exits 0", result.out)
  check(json(fresh.config).channels?.telegram?.token === TOKEN, "b2 token saved")
  check(json(fresh.config).channels?.telegram?.defaultBot === "helper", "b3 default bot set")
  check(mode(fresh.config) === 0o600, "b4 config mode 600", mode(fresh.config).toString(8))
  check(mode(join(fresh.root, "config")) === 0o700, "b5 new config directory mode 700")
  check(result.out.includes("PROBE PASS"), "b6 bot created through bot add", result.out)
  check(/^first-run: pending$/m.test(read(join(fresh.bots, "helper", "USER.md"))), "b7 new home starts in first run")
  check(paired(fresh.data, "telegram", "4242"), "b8 owner paired")
  check(!existsSync(fresh.unit) && !existsSync(fresh.systemctl), "b9 no service without being asked")
  check(result.out.includes("first paired person is treated as the owner"), "b10 setup says the first paired person is the owner", result.out)
  check(botApiCalls.length === 0, "b11 the token was not sent anywhere unasked")
  check(result.out.includes("What to do now"), "b12 closes with next steps")

  // c) rerun changes nothing
  writeFileSync(join(fresh.bots, "helper", "SOUL.md"), "hand edited\n")
  const before = snapshot(join(fresh.root, "config")) + snapshot(fresh.bots)
  result = await fresh.run(flags, { extra: { WASEET_TELEGRAM_TOKEN: "999:other-token" } })
  outputs.push(result.out)
  check(result.status === 0 && result.out.includes("already configured"), "c1 rerun exits 0 and says so", result.out)
  check(snapshot(join(fresh.root, "config")) + snapshot(fresh.bots) === before, "c2 rerun left config and bot files alone")

  // d) service and start are explicit
  result = await fresh.run(["setup", "--non-interactive", "--start"])
  outputs.push(result.out)
  const unit = read(fresh.unit)
  check(result.status === 0 && unit.includes(`WorkingDirectory=${fresh.repo}\n`), "d1 unit written for this checkout", result.out)
  check(unit.includes(fresh.config) && unit.includes(process.execPath), "d2 unit carries this node and config")
  check(/--user enable waseet[\s\S]*--user start waseet/.test(read(fresh.systemctl)), "d3 enabled then started", read(fresh.systemctl))
  writeFileSync(fresh.unit, "[Service]\nWorkingDirectory=/elsewhere\n")
  rmSync(fresh.systemctl)
  result = await fresh.run(["setup", "--non-interactive", "--start"])
  outputs.push(result.out)
  check(result.status === 1 && read(fresh.unit).includes("/elsewhere") && !existsSync(fresh.systemctl),
    "d4 another checkout's unit is neither replaced nor started", result.out)

  // e) ready state, and --check does not touch a live WAL database
  const ready = await readyHost()
  check(ready.setupResult.status === 0, "e0 ready host prepared", ready.setupResult.out)
  const dataBefore = readdirSync(ready.data).sort()
  const configBefore = read(ready.config)
  result = await ready.run(["setup", "--check"])
  outputs.push(result.out)
  check(result.status === 0 && /\nready/.test(result.out), "e1 --check exits 0 when ready", result.out)
  check(result.out.includes("/health ok"), "e2 --check confirms the gateway through /health", result.out)
  check(JSON.stringify(readdirSync(ready.data).sort()) === JSON.stringify(dataBefore),
    "e3 --check created no db-wal/db-shm in data/", `${dataBefore} -> ${readdirSync(ready.data).sort()}`)
  check(read(ready.config) === configBefore, "e4 --check left config untouched")

  // f) partial install: an existing home with no store row, loose config
  const partial = host()
  mkdirSync(join(partial.bots, "old"), { recursive: true })
  writeFileSync(join(partial.bots, "old", "bot.json"), "{}\n")
  writeFileSync(join(partial.bots, "old", "SOUL.md"), "mine\n")
  mkdirSync(join(partial.root, "config"))
  writeFileSync(partial.config, JSON.stringify({ channels: { telegram: { token: TOKEN } }, custom: 1 }))
  chmodSync(partial.config, 0o644)
  result = await partial.run(["setup", "--check"])
  outputs.push(result.out)
  check(result.out.includes("readable by others") && mode(partial.config) === 0o644, "f1 --check warns, does not chmod")
  result = await partial.run(["setup", "--non-interactive"])
  outputs.push(result.out)
  check(result.status === 1 && result.out.includes("--bot"), "f2 asks for a bot choice", result.out)
  result = await partial.run(["setup", "--non-interactive", "--bot", "old"])
  outputs.push(result.out)
  check(result.status === 0 && json(partial.config).channels.telegram.defaultBot === "old", "f3 existing bot chosen", result.out)
  check(read(join(partial.bots, "old", "SOUL.md")) === "mine\n" && !existsSync(join(partial.bots, "old", "USER.md")),
    "f4 existing home not reseeded")
  check(existsSync(join(partial.bots, "old", ".opencode", "agents", "waseet-old.md")), "f5 missing agent file created")
  check(json(partial.config).custom === 1, "f6 unknown keys kept")
  result = await partial.run(["bot", "add", "old"])
  check(result.status === 1 && read(join(partial.bots, "old", "SOUL.md")) === "mine\n",
    "f7 bot add refuses an existing home", result.out)

  // g) token on stdin, explicit validation against the fake Bot API
  const stdin = host()
  mkdirSync(join(stdin.root, "config"))
  writeFileSync(stdin.config, JSON.stringify({ channels: { telegram: { apiBase: url } } }), { mode: 0o600 })
  const validate = ["setup", "--channel", "telegram", "--token-stdin", "--validate-token", "--bot", "helper"]
  result = await stdin.run(validate, { input: "1:wrong\n" })
  outputs.push(result.out)
  check(result.status === 1 && json(stdin.config).channels.telegram.token === undefined, "g1 rejected token not saved", result.out)
  result = await stdin.run(validate, { input: `${TOKEN}\n` })
  outputs.push(result.out)
  check(result.status === 0 && json(stdin.config).channels.telegram.token === TOKEN, "g2 stdin token saved", result.out)
  check(result.out.includes("@smoke_bot"), "g3 validation reports the bot")

  // h) refusals, a broken config, and secrecy
  const bad = host()
  result = await bad.run(["setup", "--token", TOKEN])
  outputs.push(result.out)
  check(result.status === 2 && !existsSync(bad.config), "h1 a token in argv is refused", result.out)
  result = await bad.run(["setup", TOKEN])
  outputs.push(result.out)
  check(result.status === 2, "h2 a stray argument is refused")
  mkdirSync(join(bad.root, "config"))
  const broken = `{"channels": {"telegram": {"token": "${TOKEN}",}}}`
  writeFileSync(bad.config, broken)
  result = await bad.run(["setup", "--non-interactive", "--channel", "telegram", "--bot", "helper"])
  outputs.push(result.out)
  check(result.status === 1 && read(bad.config) === broken, "h3 broken config is reported and left alone", result.out)
  check(result.out.includes("is not valid JSON") && result.out.includes("repair"), "h3b broken config points to hand repair", result.out)
  check(!/JSON at position|line \d+ column|Unexpected token|Expected double-quoted|Expected ','/.test(result.out),
    "h3c raw JSON parse errors are not printed", result.out)
  check(!result.out.includes(TOKEN), "h3d broken config output carries no token", result.out)
  result = await bad.run(["setup", "--non-interactive"], { extra: { XDG_STATE_HOME: join(bad.root, "none") } })
  outputs.push(result.out)
  check(result.out.includes("engine is not registered"), "h4 unreachable engine is reported")

  // i) defaults resolve from the module location, not the cwd
  const cwdHost = host()
  const elsewhere = join(cwdHost.root, "elsewhere")
  mkdirSync(elsewhere)
  result = await cwdHost.run(["config", "set", "smoke.value", "1"], {
    cwd: elsewhere,
    unset: ["WASEET_CONFIG", "WASEET_DATA_DIR"],
  })
  outputs.push(result.out)
  check(result.status === 0 && json(join(cwdHost.repo, "config", "waseet.json")).smoke?.value === 1,
    "i1 CLI default config is under the repo, not the cwd", result.out)
  result = await cwdHost.run(["pair", "telegram", "4242"], {
    cwd: elsewhere,
    unset: ["WASEET_CONFIG", "WASEET_DATA_DIR"],
  })
  outputs.push(result.out)
  check(result.status === 0 && paired(join(cwdHost.repo, "data"), "telegram", "4242"),
    "i2 CLI default data dir is under the repo, not the cwd", result.out)
  check(!existsSync(join(elsewhere, "config")) && !existsSync(join(elsewhere, "data")),
    "i3 nothing was created in the other cwd")

  // j) symlinked config writes through and keeps the link; dangling refuses
  const sym = host()
  mkdirSync(join(sym.root, "config"))
  mkdirSync(join(sym.root, "real"))
  const realConfig = join(sym.root, "real", "waseet.json")
  writeFileSync(realConfig, JSON.stringify({ channels: {} }), { mode: 0o600 })
  symlinkSync("../real/waseet.json", sym.config)
  result = await sym.run(["config", "set", "behavior.proactive", "false"])
  outputs.push(result.out)
  check(result.status === 0, "j1 config set through a symlink exits 0", result.out)
  check(lstatSync(sym.config).isSymbolicLink(), "j2 the symlink remains a symlink")
  check(json(realConfig).behavior?.proactive === false, "j3 the write reached the symlink target")
  check(mode(realConfig) === 0o600, "j4 the target keeps mode 600", mode(realConfig).toString(8))
  rmSync(sym.config)
  symlinkSync("../real/missing.json", sym.config)
  result = await sym.run(["config", "set", "behavior.proactive", "true"])
  outputs.push(result.out)
  check(result.status === 1 && lstatSync(sym.config).isSymbolicLink() && !existsSync(join(sym.root, "real", "missing.json")),
    "j5 a dangling symlink is refused and left alone", result.out)
  check(result.out.includes("does not exist"), "j6 the dangling error names the missing target", result.out)

  // k) a token-shape failure is caught before any API call
  const shape = host()
  const apiBefore = botApiCalls.length
  result = await shape.run(["setup", "--non-interactive", "--channel", "telegram", "--bot", "helper"], {
    extra: { WASEET_TELEGRAM_TOKEN: "not-a-botfather-token" },
  })
  outputs.push(result.out)
  check(result.status === 1 && result.out.includes("does not look like a BotFather token"),
    "k1 malformed token shape is rejected", result.out)
  check(json(shape.config).channels?.telegram?.token === undefined && botApiCalls.length === apiBefore,
    "k2 malformed token is neither saved nor sent")

  // l) a network failure never prints the token
  const net = host()
  mkdirSync(join(net.root, "config"))
  writeFileSync(net.config, JSON.stringify({ channels: { telegram: { apiBase: "http://127.0.0.1:1" } } }), { mode: 0o600 })
  const netToken = "999:netfail_secret"
  result = await net.run(
    ["setup", "--non-interactive", "--channel", "telegram", "--token-stdin", "--validate-token", "--bot", "helper"],
    { input: `${netToken}\n` },
  )
  outputs.push(result.out)
  check(result.status === 1 && result.out.includes("could not reach Telegram"),
    "l1 network failure is reported generically", result.out)
  check(!result.out.includes(netToken) && !result.out.includes("netfail_secret"),
    "l2 network failure message carries no token", result.out)
  check(json(net.config).channels?.telegram?.token === undefined, "l3 token is not saved on network failure")

  // m) bot-homes mismatch is a TODO that blocks "ready"
  const mismatch = await readyHost()
  check(mismatch.setupResult.status === 0, "m0 mismatch host prepared", mismatch.setupResult.out)
  cpSync(join(mismatch.root, "bots"), join(mismatch.root, "other-bots"), { recursive: true })
  result = await mismatch.run(["setup", "--check"], {
    extra: { WASEET_BOTS_DIR: join(mismatch.root, "other-bots") },
  })
  outputs.push(result.out)
  check(result.status === 1 && !/\nready/.test(result.out) && /TODO\s+bot homes/.test(result.out),
    "m1 bot-homes mismatch is a TODO that prevents ready", result.out)

  // n) service installs while a gateway runs, and --start does not start it again
  const svc = host()
  result = await svc.run(
    ["setup", "--non-interactive", "--channel", "telegram", "--bot", "helper", "--owner", "4242"],
    { extra: { WASEET_TELEGRAM_TOKEN: TOKEN } },
  )
  outputs.push(result.out)
  check(result.status === 0 && !existsSync(svc.unit), "n0 gateway host prepared without a service", result.out)
  const svcHealth = await startHealth(process.pid)
  const svcCfg = json(svc.config)
  svcCfg.gateway = { ...(svcCfg.gateway ?? {}), host: "127.0.0.1", port: svcHealth.port }
  writeFileSync(svc.config, `${JSON.stringify(svcCfg, null, 2)}\n`)
  mkdirSync(svc.data, { recursive: true })
  writeFileSync(join(svc.data, "waseet.lock"), JSON.stringify({ pid: process.pid, startedAt: "x" }))
  result = await svc.run(["setup", "--non-interactive", "--install-service", "--start"])
  outputs.push(result.out)
  check(result.status === 0 && existsSync(svc.unit), "n1 service installs while the gateway runs", result.out)
  const svcLog = read(svc.systemctl)
  check(/--user enable waseet/.test(svcLog), "n2 service is enabled", svcLog)
  check(!/--user start waseet/.test(svcLog), "n3 a running gateway is never started again", svcLog)
  check(result.out.includes("already running"), "n4 setup says the running gateway was not restarted", result.out)

  // o) lingering is checked read-only and its enable step is printed when off
  const linger = host({ linger: "no" })
  result = await linger.run(["setup", "--non-interactive"])
  outputs.push(result.out)
  check(result.out.includes("lingering is off") && result.out.includes("loginctl enable-linger"),
    "o1 linger off prints the enable-linger step", result.out)
  check(read(linger.loginctl).includes("show-user") && !read(linger.loginctl).includes("enable-linger"),
    "o2 loginctl is only queried, never changed", read(linger.loginctl))

  // p) a stale probe marker is removed on a bot add rerun
  const marker = host()
  result = await marker.run(
    ["setup", "--non-interactive", "--channel", "telegram", "--bot", "helper", "--owner", "4242"],
    { extra: { WASEET_TELEGRAM_TOKEN: TOKEN } },
  )
  const markerUser = join(marker.bots, "helper", "USER.md")
  const cleanUser = read(markerUser)
  writeFileSync(markerUser, `${cleanUser}MARKER-ABCDE\n`)
  result = await marker.run(["bot", "add", "helper"])
  outputs.push(result.out)
  check(result.status === 1 && read(markerUser) === cleanUser, "p1 stale probe marker is removed on rerun", result.out)

  // q) SIGTERM during the probe restores USER.md without the marker
  const sig = host()
  const sigRun = sig.start(["bot", "add", "slowbot"])
  const sigUser = join(sig.bots, "slowbot", "USER.md")
  let markerSeen = false
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && !(markerSeen && slowPromptStarted)) {
    markerSeen = existsSync(sigUser) && /^MARKER-[A-Z0-9]{5}$/m.test(read(sigUser))
    await delay(25)
  }
  check(markerSeen && slowPromptStarted, "q1 probe marker appears while the probe waits")
  sigRun.child.kill("SIGTERM")
  const sigResult = await sigRun.done
  outputs.push(sigResult.out)
  check(!/^MARKER-[A-Z0-9]{5}$/m.test(read(sigUser)), "q2 SIGTERM during the probe removes the marker", read(sigUser))
  check(read(sigUser).includes("first-run: pending"), "q3 USER.md is restored to its seed content")

  // r) --non-interactive with no channel or bot exits non-zero
  const empty = host()
  result = await empty.run(["setup", "--non-interactive"])
  outputs.push(result.out)
  check(result.status === 1 && result.out.includes("no channel configured") && result.out.includes("no bot chosen"),
    "r1 non-interactive with no channel or bot fails", result.out)

  // h5) no token in any output
  const leak = outputs.find((out) =>
    out.includes("SMOKE-secret") || out.includes("other-token") || out.includes("netfail_secret"),
  )
  check(leak === undefined, "h5 no token in any output", leak)
} finally {
  for (const entry of healthServers) entry.close()
  server.closeAllConnections()
  server.close()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

console.log("")
console.log(failures === 0 ? "PASS all setup smoke checks" : `FAIL ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
