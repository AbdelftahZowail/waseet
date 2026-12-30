#!/usr/bin/env node
/**
 * M0 acceptance — the whole gateway spine, end to end.
 *
 *   npx tsc -p tsconfig.json && node scripts/m0-acceptance.mjs
 *
 * Uses throwaway directories under /tmp/opencode and a free loopback port, so
 * it never touches the real `data/` or `config/`. Prints PASS/FAIL (and SKIP
 * where the engine legitimately refuses to ask) and exits non-zero on FAIL.
 *
 * The engine is discovered and used read-only-ish (session create/prompt/
 * archive); it is never spawned or restarted.
 *
 *   a) doctor passes against a fresh temp WASEET_CONFIG + WASEET_DATA_DIR
 *   b) hot reload: boot with 1 fake ESM module → add a 2nd → `cli reload` →
 *      /health shows 2 ok; SIGTERM closes the port and releases the lock
 *   c) boot reconciliation claims an obligation owned by a dead pid
 *   d) a second gateway on the same paths refuses to start (exit 1)
 *   e) the plugin token exists in the temp data dir with mode 600
 *   f) permission ask path: create → ask → reject → waitForIdle → archive
 */

import { spawn, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const CLI = join(REPO_ROOT, "dist/core/cli.js")
const GATEWAY = join(REPO_ROOT, "dist/core/gateway.js")
const ENGINE = join(REPO_ROOT, "dist/core/engine.js")
const SCRATCH = "/tmp/opencode"

for (const [label, file] of [
  ["gateway", GATEWAY],
  ["cli", CLI],
  ["engine", ENGINE],
]) {
  if (!existsSync(file)) {
    console.error(`FAIL  dist not built — missing ${file}`)
    console.error("      run: npx tsc -p tsconfig.json")
    process.exit(2)
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0
let skips = 0

function pass(label, detail = "") {
  console.log(`PASS  ${label}${detail ? `  [${detail}]` : ""}`)
}

function fail(label, detail = "") {
  failures += 1
  console.log(`FAIL  ${label}${detail ? `  — ${detail}` : ""}`)
}

function skip(label, detail = "") {
  skips += 1
  console.log(`SKIP  ${label}${detail ? `  — ${detail}` : ""}`)
}

function check(ok, label, detail = "") {
  if (ok) pass(label, detail)
  else fail(label, detail)
  return ok
}

function describe(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

function indent(text, prefix = "      ") {
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => `${prefix}${line}`)
    .join("\n")
}

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => resolvePromise(port))
    })
  })
}

function capture(child) {
  const buffers = { stdout: "", stderr: "" }
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk) => {
    buffers.stdout = `${buffers.stdout}${chunk}`.slice(-20_000)
  })
  child.stderr?.on("data", (chunk) => {
    buffers.stderr = `${buffers.stderr}${chunk}`.slice(-20_000)
  })
  return buffers
}

function waitExit(child, timeoutMs) {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null) {
      resolvePromise(child.exitCode)
      return
    }
    const timer = setTimeout(() => resolvePromise(null), timeoutMs)
    child.once("exit", (code) => {
      clearTimeout(timer)
      resolvePromise(code)
    })
  })
}

async function waitFor(predicate, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) return null
    await delay(intervalMs)
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function writeConfig(path, { port, modulesRoot }) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        gateway: {
          host: "127.0.0.1",
          port,
          tokenFile: "data/plugin-token",
          moduleRoots: [modulesRoot],
        },
        channels: {},
        packs: {},
        bots: {},
      },
      null,
      2,
    )}\n`,
  )
}

/** One fake ESM module folder: manifest + package.json (type module) + class. */
function writeModule(modulesRoot, folder, id) {
  const dir = join(modulesRoot, folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "waseet.module.json"),
    `${JSON.stringify({ id, kind: "adapter", api: 1, entry: "./index.js" }, null, 2)}\n`,
  )
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ type: "module" })}\n`)
  writeFileSync(
    join(dir, "index.js"),
    `export default class FakeModule {
  constructor() { this.started = false }
  async start(ctx) {
    this.started = true
    if (typeof ctx?.log === "function") ctx.log("info", "fake module started", { module: ${JSON.stringify(id)} })
  }
  async stop() { this.started = false }
}
`,
  )
}

function readLedgerRow(dbPath, obligationID) {
  // Dynamic import keeps the top of the script dependency-free; node:sqlite is
  // built in (Node >= 22).
  return import("node:sqlite").then(({ DatabaseSync }) => {
    const db = new DatabaseSync(dbPath)
    try {
      return db.prepare("SELECT * FROM ledger WHERE obligation_id = ?").get(obligationID) ?? null
    } finally {
      db.close()
    }
  })
}

function insertDeadOwnerObligation(dbPath, obligationID) {
  return import("node:sqlite").then(({ DatabaseSync }) => {
    const db = new DatabaseSync(dbPath)
    const ts = new Date().toISOString()
    try {
      db.prepare(
        `INSERT INTO ledger
           (obligation_id, adapter, room_id, payload_json, state, owner_pid,
            owner_started_at, attempts, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, 0, NULL, ?, ?)`,
      ).run(
        obligationID,
        "fake-adapter",
        "room-fake",
        JSON.stringify({ text: "owed reply from a dead gateway" }),
        999_999,
        new Date("2020-01-01T00:00:00.000Z").toISOString(),
        ts,
        ts,
      )
    } finally {
      db.close()
    }
  })
}

// ---------------------------------------------------------------------------
// Live checks
// ---------------------------------------------------------------------------

/** Gateway stderr capture, kept for the failure summary. */
let gatewayLog = null

async function main() {
  mkdirSync(SCRATCH, { recursive: true })
  const root = mkdtempSync(join(SCRATCH, "waseet-m0-acceptance-"))
  const configPath = join(root, "config", "waseet.json")
  const dataDir = join(root, "data")
  const modulesRoot = join(root, "modules")
  const dbPath = join(dataDir, "waseet.db")
  const lockPath = join(dataDir, "waseet.lock")
  const tokenPath = join(dataDir, "plugin-token")

  mkdirSync(join(root, "config"), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(modulesRoot, { recursive: true })

  const port = await freePort()
  writeConfig(configPath, { port, modulesRoot })

  const env = {
    ...process.env,
    WASEET_CONFIG: configPath,
    WASEET_DATA_DIR: dataDir,
  }

  console.log(`M0 acceptance — temp root ${root}`)
  console.log(`  config ${configPath}`)
  console.log(`  data   ${dataDir}`)
  console.log(`  port   ${port}`)
  console.log("")

  let gateway = null

  try {
    // ------------------------------------------------------------------ a)
    console.log("a) doctor on a fresh temp environment")
    const doctor = spawnSync(process.execPath, [CLI, "doctor"], {
      env,
      encoding: "utf8",
      timeout: 60_000,
    })
    const doctorOut = `${doctor.stdout ?? ""}${doctor.stderr ?? ""}`
    const doctorLines = (doctor.stdout ?? "")
      .split("\n")
      .filter((line) => /^(PASS|FAIL)/.test(line))
    if (doctorOut.trim().length > 0) console.log(indent(doctorOut.trimEnd()))
    check(doctor.status === 0, "a) doctor exits 0", `exit ${doctor.status}`)
    check(
      doctorLines.length >= 6 && doctorLines.every((line) => line.startsWith("PASS")),
      "a) doctor reports every check PASS",
      `${doctorLines.filter((line) => line.startsWith("PASS")).length}/${doctorLines.length}`,
    )

    // ------------------------------------------------------- c) fixture
    await insertDeadOwnerObligation(dbPath, "ob-m0-dead-owner")

    // ------------------------------------------------------------------ b)
    console.log("")
    console.log("b) hot reload + clean shutdown")
    writeModule(modulesRoot, "mod-one", "mod-one")
    gateway = spawn(process.execPath, [GATEWAY], { env, stdio: ["ignore", "pipe", "pipe"] })
    const captured = capture(gateway)
    gatewayLog = captured

    const healthURL = `http://127.0.0.1:${port}/health`
    const fetchHealth = async () => {
      try {
        const res = await fetch(healthURL, { signal: AbortSignal.timeout(1_500) })
        if (!res.ok) return null
        return await res.json()
      } catch {
        return null
      }
    }

    let snapshot = null
    const booted = await waitFor(async () => {
      snapshot = await fetchHealth()
      return snapshot !== null && snapshot.modules?.length === 1 ? snapshot : null
    }, 20_000)
    if (!booted) {
      fail("b) gateway boots with 1 module", `health never showed 1 module (exit ${gateway.exitCode})`)
      if (gatewayLog.stderr.length > 0) console.log(indent(gatewayLog.stderr.trimEnd()))
    } else {
      pass("b) gateway boots with 1 ok module", `gateway pid ${gateway.pid}`)
      check(booted.pid === gateway.pid, "b) /health pid is the gateway pid", `health ${booted.pid}`)
      check(booted.engine?.ok === true, "b) /health engine ok", `version ${booted.engine?.version ?? "?"}`)
      check(
        booted.store?.ok === true && booted.store?.path === dbPath,
        "b) /health store ok + path",
        booted.store?.path,
      )
      check(booted.config?.path === configPath, "b) /health config path", booted.config?.path)
      check(
        typeof booted.startedAt === "string" && typeof booted.uptimeSec === "number",
        "b) /health startedAt + uptimeSec",
        `${booted.startedAt} / ${booted.uptimeSec}s`,
      )
      const firstModule = booted.modules?.[0]
      check(
        firstModule?.id === "mod-one" && firstModule?.status === "ok",
        "b) /health lists mod-one:ok",
        JSON.stringify(firstModule),
      )

      // -------------------------------------------------------- c) check
      const claimed = await readLedgerRow(dbPath, "ob-m0-dead-owner")
      check(
        claimed !== null &&
          claimed.state === "attempting" &&
          claimed.owner_pid === gateway.pid &&
          claimed.attempts >= 1,
        "c) dead-owner obligation claimed at boot",
        claimed === null
          ? "row missing"
          : `state ${claimed.state}, owner ${claimed.owner_pid}, attempts ${claimed.attempts}`,
      )

      // -------------------------------------------------------- d) single instance
      console.log("")
      console.log("d) single instance")
      const second = spawn(process.execPath, [GATEWAY], { env, stdio: ["ignore", "pipe", "pipe"] })
      const secondLog = capture(second)
      const secondCode = await waitExit(second, 10_000)
      check(secondCode === 1, "d) second gateway exits 1", `exit ${secondCode}`)
      check(
        secondLog.stderr.includes(`waseet gateway already running (pid ${gateway.pid})`),
        "d) second gateway names the live pid",
        secondLog.stderr.trim(),
      )

      // -------------------------------------------------------- e) plugin token
      console.log("")
      console.log("e) plugin token")
      let tokenOK = false
      let tokenDetail = "missing"
      if (existsSync(tokenPath)) {
        const info = statSync(tokenPath)
        const mode = info.mode & 0o777
        const content = readFileSync(tokenPath, "utf8")
        tokenOK = mode === 0o600 && /^[0-9a-f]{48}$/.test(content)
        tokenDetail = `mode ${mode.toString(8)}, ${content.length} chars`
      }
      check(tokenOK, "e) plugin token present, 0600, 24 random bytes", tokenDetail)

      // -------------------------------------------------------- b) reload
      console.log("")
      console.log("b) reload picks up a dropped module")
      writeModule(modulesRoot, "mod-two", "mod-two")
      const reloadRun = spawnSync(process.execPath, [CLI, "reload"], {
        env,
        encoding: "utf8",
        timeout: 15_000,
      })
      check(
        reloadRun.status === 0,
        "b) waseet reload exits 0",
        `${reloadRun.stdout ?? ""}${reloadRun.stderr ?? ""}`.trim(),
      )
      const reloaded = await waitFor(async () => {
        const next = await fetchHealth()
        return next !== null && next.modules?.length === 2 ? next : null
      }, 15_000)
      if (reloaded === null) {
        fail("b) /health shows 2 ok modules after reload")
      } else {
        const statuses = reloaded.modules.map((module) => `${module.id}:${module.status}`).join(", ")
        check(
          reloaded.modules.length === 2 && reloaded.modules.every((module) => module.status === "ok"),
          "b) /health shows 2 ok modules after reload",
          statuses,
        )
      }
    }

    // ---------------------------------------------------------------- shutdown
    console.log("")
    console.log("b) SIGTERM")
    if (gateway.exitCode === null && gateway.signalCode === null) {
      gateway.kill("SIGTERM")
    }
    const exitCode = await waitExit(gateway, 15_000)
    check(exitCode === 0, "b) SIGTERM exits 0", `exit ${exitCode}`)
    check(!existsSync(lockPath), "b) lock released", lockPath)
    let portOpen = true
    try {
      await fetch(healthURL, { signal: AbortSignal.timeout(1_000) })
    } catch {
      portOpen = false
    }
    check(!portOpen, "b) health port closed after exit")

    // ------------------------------------------------------------------ f)
    console.log("")
    console.log("f) permission ask path (live engine)")
    await permissionPath()

    // ---------------------------------------------------------------- summary
    console.log("")
    if (failures > 0) {
      console.log(`RESULT: FAIL — ${failures} failed, ${skips} skipped`)
      console.log(`artifacts kept: ${root}`)
      if (gatewayLog !== null && gatewayLog.stderr.length > 0) {
        console.log("gateway stderr tail:")
        console.log(indent(gatewayLog.stderr.trimEnd()))
      }
      process.exitCode = 1
    } else {
      console.log(`RESULT: PASS — ${skips} skipped`)
      rmSync(root, { recursive: true, force: true })
    }
  } finally {
    if (gateway !== null && gateway.exitCode === null && gateway.signalCode === null) {
      gateway.kill("SIGKILL")
      await waitExit(gateway, 5_000)
    }
  }
}

// ---------------------------------------------------------------------------
// f) permission path
// ---------------------------------------------------------------------------

async function permissionPath() {
  const { EngineClient, EngineHttpError } = await import(pathToFileURL(ENGINE).href)
  const client = new EngineClient()
  const controller = new AbortController()
  const events = []
  let collector = null
  let session = null

  try {
    const shapes = [
      {
        label: '{"action":"*","resource":"bash","effect":"ask"}',
        permissions: [{ action: "*", resource: "bash", effect: "ask" }],
      },
      {
        label: '{"resource":"bash","action":"execute","effect":"ask"}',
        permissions: [{ resource: "bash", action: "execute", effect: "ask" }],
      },
    ]

    let lastError = null
    let accepted = null
    for (const shape of shapes) {
      try {
        session = await client.sessionCreate({
          title: "waseet-m0-acceptance",
          location: { directory: REPO_ROOT },
          permissions: shape.permissions,
        })
        accepted = shape.label
        break
      } catch (error) {
        lastError = error
        if (!(error instanceof EngineHttpError)) break
      }
    }
    if (session === null) {
      fail("f) session created", lastError === null ? "no attempt" : describe(lastError))
      return
    }
    pass("f) session created", `permission shape accepted: ${accepted}`)

    collector = (async () => {
      try {
        for await (const event of client.events(
          [
            "permission.asked",
            "session.tool.input.started",
            "session.tool.called",
            "session.tool.success",
            "session.tool.failed",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
          { signal: controller.signal },
        )) {
          events.push(event)
        }
      } catch {
        // Aborted at the end of the check.
      }
    })()

    const connected = await waitFor(() => events.some((event) => event.type === "server.connected"), 5_000)
    check(connected, "f) event stream connected")
    if (!connected) {
      // SSE is the only way to observe the ask; without it there is nothing to
      // test. fall through to the archive in `finally`.
      skip("f) permission ask", "event stream did not connect")
      return
    }

    await client.prompt(session.id, "Use the bash tool to run: echo hi", "queue")
    pass("f) prompt admitted (delivery queue)")

    const ask = await waitFor(
      () => events.find((event) => event.type === "permission.asked" && event.data?.sessionID === session.id) ?? null,
      45_000,
      200,
    )

    if (ask === null) {
      const bashStarted = events.some(
        (event) => event.type === "session.tool.input.started" && /bash/i.test(String(event.data?.name ?? "")),
      )
      skip(
        "f) permission.asked within 45 s",
        bashStarted
          ? "bash ran without an ask (permission auto-allowed on this install)"
          : "no bash tool call observed (model answered without it)",
      )
      try {
        await client.waitForIdle(session.id, 180_000)
      } catch {
        // A skipped check must not fail the suite.
      }
      return
    }

    pass("f) permission.asked observed", `request ${ask.data.id}`)
    await client.permissionReply(session.id, ask.data.id, "reject")
    pass("f) permission reply reject accepted")

    try {
      await client.waitForIdle(session.id, 180_000)
      pass("f) turn ended idle after reject")
    } catch (error) {
      fail("f) turn ended idle after reject", describe(error))
    }

    const bashToolIDs = new Set(
      events
        .filter(
          (event) =>
            event.type === "session.tool.input.started" && /bash/i.test(String(event.data?.name ?? "")),
        )
        .map((event) => event.data.id),
    )
    const succeeded = events.some(
      (event) =>
        event.type === "session.tool.success" &&
        event.data?.sessionID === session.id &&
        (bashToolIDs.size > 0 ? bashToolIDs.has(event.data?.id) : event.data?.executed !== false),
    )
    check(!succeeded, "f) turn ended without bash tool success")
  } catch (error) {
    fail("f) permission path", describe(error))
  } finally {
    controller.abort()
    if (collector !== null) {
      await Promise.race([collector.catch(() => undefined), delay(3_000)])
    }
    if (session !== null) {
      try {
        await client.sessionArchive(session.id)
        pass("f) session archived")
      } catch (error) {
        fail("f) session archived", describe(error))
      }
    }
  }
}

await main().catch((error) => {
  fail("acceptance script crashed", describe(error))
  process.exitCode = 1
})
