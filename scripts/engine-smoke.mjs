#!/usr/bin/env node
/**
 * Live acceptance for the engine client (M0).
 *
 * a) /api/info: 401 without auth, 200 + a version string with auth
 * b) create a session (title "waseet-engine-smoke", location a temp dir),
 *    round-trip it, and list its pending permissions (empty on a fresh session)
 * c) subscribe to events, prompt "Reply with the single word: pong" (queue),
 *    accumulate text deltas until idle, assert the reply contains "pong"
 * d) archive the session
 *
 * Prints PASS/FAIL per line and exits non-zero on any FAIL.
 * Never spawns or restarts the engine — it talks to the running one.
 *
 * Run:  npx tsc -p tsconfig.json && node scripts/engine-smoke.mjs
 */

import { existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"

const DIST = new URL("../dist/core/engine.js", import.meta.url)

if (!existsSync(DIST)) {
  console.error(`FAIL  dist not built — run: npx tsc -p tsconfig.json  (missing ${DIST.pathname})`)
  process.exit(2)
}

const { EngineClient, EngineHttpError } = await import(DIST.href)

const TITLE = "waseet-engine-smoke"
mkdirSync("/tmp/opencode", { recursive: true })
const LOCATION = { directory: mkdtempSync("/tmp/opencode/waseet-engine-smoke-") }
const PROMPT_TEXT = "Reply with the single word: pong"
const IDLE_TIMEOUT_MS = 180_000

let failures = 0

function pass(label, detail = "") {
  console.log(`PASS  ${label}${detail ? `  [${detail}]` : ""}`)
}

function fail(label, detail = "") {
  failures += 1
  console.log(`FAIL  ${label}${detail ? `  [${detail}]` : ""}`)
}

function check(ok, label, detail = "") {
  if (ok) pass(label, detail)
  else fail(label, detail)
  return ok
}

function describe(error) {
  if (error instanceof EngineHttpError) return `${error.message}`
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

const client = new EngineClient()
let sessionID = null
let forkID = null

try {
  // -- a) discovery + auth -------------------------------------------------
  let descriptor
  try {
    descriptor = client.discover()
    pass("a0 discover service.json", descriptor.url)
  } catch (error) {
    fail("a0 discover service.json", describe(error))
    process.exit(1)
  }

  const raw = await fetch(new URL("/api/info", descriptor.url))
  check(raw.status === 401, "a1 GET /api/info unauthenticated → 401", `status ${raw.status}`)
  await raw.body?.cancel()

  const auth = `Basic ${Buffer.from(`opencode:${descriptor.password}`, "utf8").toString("base64")}`
  const authed = await fetch(new URL("/api/info", descriptor.url), {
    headers: { authorization: auth },
  })
  const authedBody = await authed.json().catch(() => null)
  check(
    authed.status === 200 && typeof authedBody?.version === "string" && authedBody.version !== "",
    "a2 GET /api/info with auth → 200 and a version",
    `status ${authed.status}, version ${authedBody?.version}`,
  )

  const info = await client.info()
  check(
    info.version === authedBody?.version && info.pid === descriptor.pid,
    "a3 client.info() matches the registration file",
    `pid ${info.pid}, version ${info.version}`,
  )

  // -- b) create session ---------------------------------------------------
  const session = await client.sessionCreate({ title: TITLE, location: LOCATION })
  sessionID = session.id
  check(
    typeof session.id === "string" && session.id.startsWith("ses"),
    "b1 POST /api/session → session",
    session.id,
  )
  check(
    session.title === TITLE && session.location?.directory === LOCATION.directory,
    "b2 session title + location",
    `${session.title} @ ${session.location?.directory}`,
  )

  const fetched = await client.sessionGet(session.id)
  check(fetched.id === session.id, "b3 GET /api/session/{id} round-trip", fetched.id)

  // -- b4) pending permissions --------------------------------------------
  const pending = await client.permissions(session.id)
  check(
    Array.isArray(pending) && pending.length === 0,
    "b4 GET /api/session/{id}/permission → empty array on a fresh session",
    `isArray=${Array.isArray(pending)}, length ${Array.isArray(pending) ? pending.length : "n/a"}`,
  )

  // -- c) events + prompt --------------------------------------------------
  const abort = new AbortController()
  const deltas = []
  let sawConnected = false
  let idleSeen = false
  let idleBy = null
  let streamError = null
  let signalConnected
  const connected = new Promise((resolve) => {
    signalConnected = resolve
  })

  const consume = (async () => {
    try {
      for await (const event of client.events(
        [
          "session.text.delta",
          "session.text.ended",
          "session.idle",
          "session.status",
          "session.execution.failed",
          "session.retry.scheduled",
          "permission.asked",
        ],
        { signal: abort.signal },
      )) {
        switch (event.type) {
          case "server.connected":
            sawConnected = true
            signalConnected?.()
            break
          case "session.text.delta":
            if (event.data.sessionID === session.id) deltas.push(event.data.delta)
            break
          case "session.status":
            if (event.data.sessionID === session.id && event.data.status.type === "idle") {
              idleSeen = true
            }
            break
          case "session.execution.failed":
            if (event.data.sessionID === session.id) {
              streamError = `execution.failed: ${event.data.error.message}`
            }
            break
          case "session.idle":
            if (event.data.sessionID === session.id) {
              idleSeen = true
              idleBy = "session.idle event"
              return
            }
            break
          default:
            break
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) streamError = describe(error)
    }
  })()

  await Promise.race([connected, delay(5000)])
  check(sawConnected, "c1 SSE subscribed (server.connected)")

  const admitted = await client.prompt(session.id, PROMPT_TEXT, "queue")
  check(
    typeof admitted.id === "string" && admitted.id.startsWith("msg_") && admitted.delivery === "queue",
    "c2 POST /prompt admitted a queued inbox item",
    `${admitted.id} ${admitted.delivery}`,
  )

  const waitTask = client.waitForIdle(session.id, IDLE_TIMEOUT_MS).then(
    () => "waitForIdle 204",
    (error) => {
      throw error
    },
  )

  try {
    const winner = await Promise.race([consume.then(() => idleBy ?? "stream ended"), waitTask])
    if (idleBy === null) idleBy = winner
    pass("c3 turn reached idle", idleBy)
  } catch (error) {
    fail("c3 turn reached idle", describe(error))
  } finally {
    abort.abort()
    await Promise.race([consume, delay(2000)])
  }

  const reply = deltas.join("")
  check(!streamError, "c4 no stream/execution error", streamError ?? "clean")
  check(reply.length > 0, "c5 text deltas accumulated", `${deltas.length} delta(s), ${reply.length} chars`)
  check(/pong/i.test(reply), "c6 reply contains \"pong\"", JSON.stringify(reply.slice(0, 120)))

  // -- d) archive ----------------------------------------------------------
  await client.sessionArchive(session.id)
  pass("d1 PATCH /api/session/{id} {archived:true} → 204")

  const archived = await client.sessionGet(session.id)
  check(
    typeof archived.time.archived === "number",
    "d2 session reports archived",
    `time.archived=${archived.time.archived}`,
  )

  // -- e) patch + fork round-trip (the skill-review shape) ------------------
  // The reviewer forks a finished session and fenced it with session-scoped
  // rules instead of swapping the agent, so assert both halves of that.
  await client.sessionPatch(session.id, { title: `${TITLE} (patched)` })
  const patched = await client.sessionGet(session.id)
  check(patched.title === `${TITLE} (patched)`, "e1 PATCH title lands", patched.title)

  const rules = [{ action: "edit", resource: "drafts/*", effect: "allow" }]
  await client.sessionPatch(session.id, { permissions: rules })
  const fenced = await client.sessionGet(session.id)
  check(
    Array.isArray(fenced.permissions) && fenced.permissions.length === 1,
    "e2 PATCH permissions lands",
    JSON.stringify(fenced.permissions),
  )

  const fork = await client.sessionFork(session.id)
  check(
    typeof fork.id === "string" && fork.id !== session.id,
    "e3 POST /fork returns a new session",
    fork.id,
  )
  check(
    fork.fork?.sessionID === session.id,
    "e4 the fork names its source",
    JSON.stringify(fork.fork ?? null),
  )
  check(
    fork.agent === patched.agent && fork.location?.directory === patched.location?.directory,
    "e5 the fork keeps agent and location",
    `${fork.agent} @ ${fork.location?.directory}`,
  )
  check(
    fork.parentID === undefined || fork.parentID === null,
    "e6 the fork is not a child session",
    String(fork.parentID ?? "null"),
  )
  forkID = fork.id
} catch (error) {
  fail("unexpected error", describe(error))
  // Best effort: never leave a smoke session behind.
  if (forkID !== null) {
    try {
      await client.sessionArchive(forkID)
      console.log(`INFO  archived fork ${forkID} during cleanup`)
    } catch {
      console.log(`INFO  could not archive fork ${forkID} during cleanup`)
    }
  }
  if (sessionID !== null) {
    try {
      await client.sessionArchive(sessionID)
      console.log(`INFO  archived ${sessionID} during cleanup`)
    } catch {
      console.log(`INFO  could not archive ${sessionID} during cleanup`)
    }
  }
}

console.log(
  failures === 0 ? "RESULT  all checks passed" : `RESULT  ${failures} check(s) failed`,
)
process.exit(failures === 0 ? 0 : 1)
