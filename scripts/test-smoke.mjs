#!/usr/bin/env node
/**
 * Test-channel smoke (workstream D) — the real adapter through the real gateway
 * core, against the real engine.
 *
 *   npm run build && node scripts/test-smoke.mjs
 *
 * Real `EngineClient`, `Store`, `Config` and `Router` from `dist` (the same
 * imports router-smoke uses); only the *channel* is the new test adapter. A
 * throwaway root under /tmp/opencode holds config/data/bots, so nothing here
 * touches the live gateway. The engine at 127.0.0.1:4097 is discovered and used
 * (create/prompt/archive); it is never spawned, restarted or killed, and every
 * session this script creates is archived on the way out.
 *
 * Checks
 *   a) a normal inbound turn delivers to the test channel
 *   b) an injected 429 + retry_after still delivers the turn (never fails it)
 *   c) pending edits coalesce into fewer platform edits
 *   d) caps.edit=false falls back to append (sends, no edits)
 *   e) a duplicated inbound id is dropped by the gateway dedupe gate
 *   f) with channels.test absent the adapter refuses to start (live safety)
 *   g) the localhost-only web console serves state, knobs and a composer inbound
 *   h) the manifest and contractTest accept the adapter
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const SCRATCH = "/tmp/opencode"
const DIST = {
  router: join(REPO_ROOT, "dist/core/router.js"),
  store: join(REPO_ROOT, "dist/core/store.js"),
  config: join(REPO_ROOT, "dist/core/config.js"),
  engine: join(REPO_ROOT, "dist/core/engine.js"),
  kit: join(REPO_ROOT, "dist/adapters/kit.js"),
  adapter: join(REPO_ROOT, "dist/adapters/test/index.js"),
}

for (const [label, file] of Object.entries(DIST)) {
  if (!existsSync(file)) {
    console.error(`FAIL  dist not built — missing ${label} (${file})`)
    console.error("      run: npm run build")
    process.exit(2)
  }
}

const toUrl = (path) => new URL(`file://${path}`).href
const { Router } = await import(toUrl(DIST.router))
const { Store } = await import(toUrl(DIST.store))
const { Config } = await import(toUrl(DIST.config))
const { EngineClient } = await import(toUrl(DIST.engine))
const { contractTest } = await import(toUrl(DIST.kit))
const { TestAdapter } = await import(toUrl(DIST.adapter))

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0

function pass(label, detail = "") {
  console.log(`PASS  ${label}${detail === "" ? "" : `  [${detail}]`}`)
}

function fail(label, detail = "") {
  failures += 1
  console.log(`FAIL  ${label}${detail === "" ? "" : `  — ${detail}`}`)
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

const logs = []
const log = (level, msg, extra = {}) => {
  const line = { level, msg, ...extra }
  logs.push(line)
  if (level === "error") console.log(`      log  ${JSON.stringify(line)}`)
}
const moduleLog = {
  info: (msg) => logs.push({ level: "info", msg }),
  warn: (msg) => logs.push({ level: "warn", msg }),
  error: (msg) => logs.push({ level: "error", msg }),
}

async function waitFor(fn, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await delay(intervalMs)
  }
  return null
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex")
}

// ---------------------------------------------------------------------------
// Throwaway root
// ---------------------------------------------------------------------------

mkdirSync(SCRATCH, { recursive: true })
const root = mkdtempSync(join(SCRATCH, "waseet-test-channel-"))
const configPath = join(root, "config", "waseet.json")
const noTestConfigPath = join(root, "config", "no-test.json")
const dataDir = join(root, "data")
const botsDir = join(root, "bots")
const home = join(botsDir, "ada")
const BOT = "ada"
const ROOM = "smoke-room"
const SENDER = "tester-1"

mkdirSync(join(root, "config"), { recursive: true })
mkdirSync(dataDir, { recursive: true })
mkdirSync(home, { recursive: true })

const baseConfig = {
  gateway: { host: "127.0.0.1", port: 0, tokenFile: "data/plugin-token" },
  channels: {
    test: {
      enabled: true,
      defaultBot: BOT,
      allow: [SENDER],
      caps: { edit: true, draft: false },
      knobs: { latencyMs: 0, jitterMs: 0, coalesceMs: 0 },
      console: { enabled: false },
    },
  },
  packs: {},
  bots: {},
  prompt: {
    blocks: ["identity", "memory", "journal-digest", "channel-card", "room-policy"],
    budgets: { memory: 1500, journal: 800, threads: 500 },
    answerLength: null,
  },
  behavior: {},
}

writeFileSync(configPath, `${JSON.stringify(baseConfig, null, 2)}\n`, "utf8")
writeFileSync(
  noTestConfigPath,
  `${JSON.stringify(
    { ...baseConfig, channels: { telegram: { defaultBot: BOT, allow: [] } } },
    null,
    2,
  )}\n`,
  "utf8",
)
writeFileSync(join(home, "SOUL.md"), "# ada\n\nA small, direct test bot.\n", "utf8")

const agentsDir = join(home, ".opencode", "agents")
mkdirSync(agentsDir, { recursive: true })
writeFileSync(
  join(agentsDir, `waseet-${BOT}.md`),
  `---\ndescription: the test-channel smoke bot\nmode: primary\n---\n\n` +
    "You are ada, a small, direct test bot. Answer plainly and briefly.\n",
  "utf8",
)

const config = new Config(configPath)
const store = Store.open(join(dataDir, "waseet.db"))
const engine = new EngineClient()
const adapter = new TestAdapter()

let router = null

router = new Router({
  engine,
  store,
  config,
  adapters: () => new Map([[adapter.id, adapter]]),
  log,
  startedAt: new Date().toISOString(),
})

function inbound({ id, text, channel = ROOM, kind = "dm", threadId }) {
  const room = { adapter: "test", channelRef: channel, kind }
  if (threadId !== undefined) {
    room.threadId = threadId
    room.threadKind = "forum"
  }
  return {
    room,
    sender: { externalId: SENDER, name: "Smoke Tester", isOwner: true },
    msgRef: { id, chat: channel },
    text,
    raw: { smoke: true },
  }
}

function messagesFor(channel) {
  return adapter.deliveredMessages().filter((message) => message.room.channelRef === channel)
}

function obligationState(id) {
  const obligationID = sha256(`test:test:${ROOM}:${id}`)
  return store.obligationList().find((row) => row.obligation_id === obligationID)?.state ?? "missing"
}

// ---------------------------------------------------------------------------
// h) manifest + contract before any network
// ---------------------------------------------------------------------------

console.log("h) manifest and contract")
const manifestPath = join(REPO_ROOT, "dist/adapters/test/waseet.module.json")
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
check(manifest.id === "test" && manifest.kind === "adapter" && manifest.api === 1, "h1 manifest declares the test adapter", JSON.stringify({ id: manifest.id, api: manifest.api }))
check(manifest.entry === "./index.ts", "h2 manifest entry points at index.ts", manifest.entry)

const contractProbe = new TestAdapter()
const contractDefault = contractTest(contractProbe)
check(contractDefault.pass, "h3 fresh adapter passes contractTest", JSON.stringify(contractDefault.failures))

contractProbe.configure({
  caps: { buttons: false, files: false, fileOut: false, typing: false, draft: true, edit: false },
})
const contractDegraded = contractTest(contractProbe)
check(contractDegraded.pass, "h4 degraded caps still pass contractTest", JSON.stringify(contractDegraded.failures))

// ---------------------------------------------------------------------------
// a) normal turn through AdapterCtx.onInbound
// ---------------------------------------------------------------------------

console.log("")
console.log("a) normal delivery")

let sessionTracked = false
try {
  await adapter.start({
    cfg: config,
    log: moduleLog,
    fetch: globalThis.fetch,
    onInbound: (incoming) => {
      void router?.inbound(incoming).catch((error) => {
        log("error", "inbound failed", { error: describe(error) })
      })
    },
  })
  console.log(`test-channel smoke — temp root ${root}`)
  console.log(`  config ${configPath}`)
  console.log(`  data   ${dataDir}`)
  console.log("")

  const first = adapter.injectInbound({
    id: "sm-a-1",
    text: "Reply with the single word: pong",
    channel: ROOM,
    senderId: SENDER,
    senderName: "Smoke Tester",
  })
  check(first.delivered, "a1 injectInbound reached the gateway onInbound path")

  const delivered = await waitFor(
    () =>
      /pong/i.test(adapter.transcript()) &&
      store.roomGet(`test:${ROOM}`) !== null &&
      obligationState("sm-a-1") === "delivered",
    180_000,
  )
  check(delivered, "a2 a normal turn delivered and its obligation settled", `obligation=${obligationState("sm-a-1")}`)
  check(/pong/i.test(adapter.transcript()), "a3 the channel transcript contains the answer", JSON.stringify(adapter.transcript().slice(-160)))

  const room = store.roomGet(`test:${ROOM}`)
  check(room !== null && room.bot_name === BOT, "a4 room row created for the test channel", room === null ? "missing" : `${room.id} → ${room.bot_name}`)
  const anchor = store.anchorGet(BOT)
  sessionTracked = anchor !== null

  // b) 429 + retry_after on the next outbound call -------------------------
  console.log("")
  console.log("b) injected 429 with retry_after")
  const callsBefore = adapter.stats().calls
  adapter.configure({
    knobs: {
      failures: [{ at: callsBefore + 1, kind: "429", retryAfterSec: 0.05 }],
      maxRetries: 3,
    },
  })
  const retriesBefore = adapter.stats().retries
  const transcriptBefore = adapter.transcript()
  await router.inbound(inbound({ id: "sm-b-1", text: "Reply with the single word: heron" }))
  const retriesAfter = adapter.stats().retries
  check(
    /heron/i.test(adapter.transcript()),
    "b1 the turn survived the injected 429 and delivered",
    JSON.stringify(adapter.transcript().slice(-160)),
  )
  check(retriesAfter > retriesBefore, "b2 the adapter retried after retry_after", `${retriesBefore} → ${retriesAfter}`)
  check(obligationState("sm-b-1") === "delivered", "b3 the 429 did not fail the obligation", obligationState("sm-b-1"))
  check(!/⚠|something failed/i.test(adapter.transcript().slice(transcriptBefore.length)), "b4 no failure notice reached the channel")

  // c) pending edits coalesce ---------------------------------------------
  console.log("")
  console.log("c) edit coalescing")
  adapter.configure({ knobs: { coalesceMs: 2_000, failures: [] } })
  const coalesceRoom = { adapter: "test", channelRef: "smoke-coalesce", kind: "dm" }
  const base = await adapter.send(coalesceRoom, { text: "base" })
  const ref = base.ref
  const appliedBefore = adapter.stats().editsApplied
  const requestedBefore = adapter.stats().editsRequested
  if (ref !== null) {
    for (const text of ["v1", "v2", "v3", "v4", "v5"]) void adapter.edit(coalesceRoom, ref, text)
  }
  await adapter.settle()
  const appliedDelta = adapter.stats().editsApplied - appliedBefore
  const requestedDelta = adapter.stats().editsRequested - requestedBefore
  const coalesced = adapter.deliveredMessages().find((message) => message.ref.id === ref?.id)
  check(
    requestedDelta === 5 && appliedDelta === 1 && coalesced?.text === "v5",
    "c1 five pending edits coalesced into one platform edit",
    `requested=${requestedDelta} applied=${appliedDelta} final=${JSON.stringify(coalesced?.text)}`,
  )

  // d) append fallback when caps.edit=false --------------------------------
  console.log("")
  console.log("d) caps.edit=false append fallback")
  adapter.configure({ caps: { edit: false, draft: false }, knobs: { coalesceMs: 0 } })
  const appendRoom = "smoke-append"
  const appendSendsBefore = adapter.stats().sends
  const appendEditsBefore = adapter.stats().editsApplied
  await router.inbound(inbound({ id: "sm-d-1", text: "Reply with exactly: harbor", channel: appendRoom }))
  const appendMessages = messagesFor(appendRoom)
  check(adapter.caps.edit === false, "d1 the adapter reports caps.edit=false", String(adapter.caps.edit))
  check(appendMessages.length > 0 && /harbor/i.test(appendMessages.map((m) => m.text).join("")), "d2 the answer was appended to the channel", JSON.stringify(appendMessages.map((m) => m.text)))
  check(adapter.stats().editsApplied === appendEditsBefore, "d3 no edit call was made without the edit cap", `${adapter.stats().editsApplied - appendEditsBefore} edit(s)`)
  check(adapter.stats().sends > appendSendsBefore, "d4 delivery used sends", `${adapter.stats().sends - appendSendsBefore} send(s)`)
  adapter.configure({ caps: { edit: true } })

  // e) duplicate inbound id is dropped ------------------------------------
  console.log("")
  console.log("e) duplicate inbound id")
  const callsBeforeDuplicate = adapter.stats().calls
  await router.inbound(inbound({ id: "sm-a-1", text: "this duplicate must never become a turn" }))
  check(
    adapter.stats().calls === callsBeforeDuplicate,
    "e1 a duplicated inbound id produced no outbound call",
    `calls ${callsBeforeDuplicate} → ${adapter.stats().calls}`,
  )
  check(obligationState("sm-a-1") === "delivered", "e2 the original obligation stayed delivered")

  // f) disabled config refuses to start ------------------------------------
  console.log("")
  console.log("f) live-safety: test channel not enabled")
  const noTestConfig = new Config(noTestConfigPath)
  const disabled = new TestAdapter()
  let refused = null
  try {
    await disabled.start({
      cfg: noTestConfig,
      log: moduleLog,
      fetch: globalThis.fetch,
      onInbound: () => {},
    })
  } catch (error) {
    refused = error
  }
  check(
    refused !== null && /disabled/i.test(describe(refused)) && /channels\.test\.enabled/.test(describe(refused)),
    "f1 the adapter refuses to start without channels.test.enabled",
    refused === null ? "it started" : describe(refused),
  )
  await disabled.stop()
  check(disabled.consoleUrl() === null, "f2 no console listener was opened", String(disabled.consoleUrl()))

  // g) localhost console ----------------------------------------------------
  console.log("")
  console.log("g) web console")
  const consoleAdapter = new TestAdapter()
  let consoleInbound = null
  await consoleAdapter.start({
    cfg: {
      enabled: true,
      console: { enabled: true, port: 0 },
      knobs: { latencyMs: 0 },
    },
    log: moduleLog,
    fetch: globalThis.fetch,
    onInbound: (message) => {
      consoleInbound = message
    },
  })
  const consoleUrl = consoleAdapter.consoleUrl()
  check(consoleUrl !== null && consoleUrl.startsWith("http://127.0.0.1:"), "g1 console bound localhost only", String(consoleUrl))

  if (consoleUrl !== null) {
    const page = await fetch(consoleUrl)
    const pageText = await page.text()
    check(page.ok && /Waseet · test channel/.test(pageText) && /composer/i.test(pageText), "g2 console serves the page")

    const inboundResponse = await fetch(`${consoleUrl}api/inbound`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "hello console",
        mentionsBot: true,
        channel: "console-room",
        kind: "group",
        threadId: "9",
        file: { name: "probe.png", mime: "image/png", size: 12 },
      }),
    })
    const inboundBody = await inboundResponse.json()
    check(
      inboundResponse.ok &&
        inboundBody.ok === true &&
        consoleInbound !== null &&
        consoleInbound.mentionsBot === true &&
        consoleInbound.file?.name === "probe.png" &&
        consoleInbound.room.threadId === "9",
      "g3 composer synthesizes a FileRef + mention through onInbound",
      JSON.stringify({ status: inboundResponse.status, thread: consoleInbound?.room.threadId }),
    )

    const knobsResponse = await fetch(`${consoleUrl}api/knobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ knobs: { latencyMs: 7, maxEditsPerSec: 3 } }),
    })
    const knobsBody = await knobsResponse.json()
    check(
      knobsResponse.ok && knobsBody.state?.knobs?.latencyMs === 7 && knobsBody.state?.knobs?.maxEditsPerSec === 3,
      "g4 console updates knobs",
      JSON.stringify(knobsBody.state?.knobs ?? null),
    )

    const stateResponse = await fetch(`${consoleUrl}api/state`)
    const stateBody = await stateResponse.json()
    check(
      stateResponse.ok && Array.isArray(stateBody.state?.events) && stateBody.state.events.length > 0,
      "g5 console state shows the live conversation",
      `${stateBody.state?.events?.length ?? 0} event(s)`,
    )
  }
  await consoleAdapter.stop()
  check(consoleAdapter.consoleUrl() === null, "g6 console closes with stop()")
} catch (error) {
  fail("unexpected error", error instanceof Error ? String(error.stack ?? error) : describe(error))
  for (const line of logs.filter((entry) => entry.level === "error").slice(-5)) {
    console.log(`      log  ${JSON.stringify(line)}`)
  }
} finally {
  // ---------------------------------------------------------------- cleanup
  try {
    await adapter.stop()
  } catch (error) {
    console.log(`INFO  adapter stop failed: ${describe(error)}`)
  }

  // Archive (never delete) every session this smoke created at the bot home.
  try {
    const sessions = await engine.sessionList(home)
    for (const session of sessions) {
      try {
        await engine.sessionArchive(session.id)
        console.log(`INFO  archived ${session.id} (${session.title ?? "untitled"})`)
      } catch (error) {
        console.log(`INFO  could not archive ${session.id}: ${describe(error)}`)
      }
    }
    if (sessionTracked && sessions.length === 0) {
      console.log("INFO  no sessions to archive at the bot home")
    }
  } catch (error) {
    console.log(`INFO  session archive sweep skipped: ${describe(error)}`)
  }

  try {
    store.close()
  } catch {
    /* process exit closes it anyway */
  }
  try {
    rmSync(root, { recursive: true, force: true })
    console.log(`INFO  removed ${root}`)
  } catch (error) {
    console.log(`INFO  could not remove ${root}: ${describe(error)}`)
  }

  console.log("")
  console.log(failures === 0 ? "RESULT  all checks passed" : `RESULT  ${failures} check(s) failed`)
  process.exit(failures === 0 ? 0 : 1)
}
