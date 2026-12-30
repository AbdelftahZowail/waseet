#!/usr/bin/env node
/**
 * Headless test-channel scenario runner.
 *
 *   node scripts/test-scenario.mjs scripts/test-scenarios/retry-429.json
 *
 * Applies a knob/caps preset to the real `dist` test adapter, replays a scripted
 * inbound sequence (with waits), drives outbound sends/edits/streams, and
 * asserts on the delivered results. Dedupe is checked with the **real gateway
 * Store** (`dist/core/store.js`), not a reimplementation, so a duplicated
 * inbound id is dropped by the same gate a live channel uses.
 *
 * Scenario shape (JSON):
 * {
 *   "name": "…",
 *   "caps":  { "edit": false, … },          // optional Caps overrides
 *   "knobs": { "latencyMs": 0, … },         // optional fault knobs
 *   "steps": [
 *     { "wait": 250 },
 *     { "inbound": { "id": "in-1", "text": "hi", "mentionsBot": true },
 *       "reply": {
 *         "send": "one message",
 *         "sends": ["a", "b"],              // independent messages
 *         "stream": ["The sea ", "is calm"],// cumulative with caps.edit, deltas otherwise
 *         "edits": ["v1", "v2"],            // sequential edits of the last message
 *         "burstEdits": ["v1", "v2", "v3"]  // fired together (coalescing)
 *       } }
 *   ],
 *   "expect": [
 *     { "check": "sentContains", "text": "pong" },
 *     { "check": "sendCount", "eq": 1 },
 *     …
 *   ]
 * }
 *
 * The throwaway root lives under /tmp/opencode. No live config, no engine, no
 * secrets. Exit 0 only when every assertion passes.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const SCRATCH = "/tmp/opencode"
const DIST = {
  adapter: join(REPO_ROOT, "dist/adapters/test/index.js"),
  store: join(REPO_ROOT, "dist/core/store.js"),
}

function failSetup(message) {
  console.error(`FAIL  ${message}`)
  console.error("      run: npm run build")
  process.exit(2)
}

for (const [label, file] of Object.entries(DIST)) {
  if (!existsSync(file)) failSetup(`dist not built — missing ${label} (${file})`)
}

const scenarioPath = process.argv[2]
if (typeof scenarioPath !== "string" || scenarioPath.trim() === "") {
  console.error("usage: node scripts/test-scenario.mjs <scenario.json>")
  process.exit(2)
}

const absoluteScenario = resolve(scenarioPath)
if (!existsSync(absoluteScenario)) {
  console.error(`FAIL  scenario not found: ${absoluteScenario}`)
  process.exit(2)
}

const toUrl = (path) => new URL(`file://${path}`).href
const { TestAdapter } = await import(toUrl(DIST.adapter))
const { Store } = await import(toUrl(DIST.store))

let scenario
try {
  scenario = JSON.parse(readFileSync(absoluteScenario, "utf8"))
} catch (error) {
  console.error(`FAIL  scenario is not valid JSON: ${error instanceof Error ? error.message : error}`)
  process.exit(2)
}
if (typeof scenario !== "object" || scenario === null || Array.isArray(scenario)) {
  console.error("FAIL  scenario must be a JSON object")
  process.exit(2)
}

const steps = Array.isArray(scenario.steps) ? scenario.steps : []
const expectations = Array.isArray(scenario.expect) ? scenario.expect : []
let failures = 0

function pass(label, detail = "") {
  console.log(`PASS  ${label}${detail === "" ? "" : `  (${detail})`}`)
}

function fail(label, detail = "") {
  failures += 1
  console.log(`FAIL  ${label}${detail === "" ? "" : `  — ${detail}`}`)
}

function check(ok, label, detail = "") {
  if (ok) pass(label, detail)
  else fail(label, detail)
}

function describeError(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

mkdirSync(SCRATCH, { recursive: true })
const root = mkdtempSync(join(SCRATCH, "waseet-test-scenario-"))
const dataDir = join(root, "data")
mkdirSync(dataDir, { recursive: true })

const store = Store.open(join(dataDir, "waseet.db"))
const adapter = new TestAdapter()

let inboundCount = 0
let droppedDuplicates = 0
let deliveredInbounds = 0
const logs = []

const log = {
  info: (msg) => logs.push({ level: "info", msg }),
  warn: (msg) => logs.push({ level: "warn", msg }),
  error: (msg) => logs.push({ level: "error", msg }),
}

console.log(`scenario: ${scenario.name ?? absoluteScenario}`)
if (typeof scenario.description === "string" && scenario.description !== "") {
  console.log(`  ${scenario.description}`)
}
console.log(`  root: ${root}`)
console.log("")

function autoId(index) {
  return `scenario-in-${index + 1}`
}

/** Delivers one scripted inbound; returns its room (or null when dropped). */
function replayInbound(step, index) {
  const input = typeof step.inbound === "object" && step.inbound !== null ? step.inbound : {}
  const id = typeof input.id === "string" && input.id !== "" ? input.id : autoId(index)

  if (!store.dedupeCheck("test", id)) {
    droppedDuplicates += 1
    console.log(`      inbound ${id} → dropped by the gateway dedupe gate`)
    return null
  }

  inboundCount += 1
  const result = adapter.injectInbound({ ...input, id })
  if (!result.delivered) {
    console.log(`      inbound ${id} → not delivered (${result.duplicated ? "duplicate knob" : "drop knob"})`)
    return null
  }
  deliveredInbounds += 1
  return result.inbound.room
}

async function replayReply(room, reply) {
  let lastRef = null
  let delivered = ""
  const allowFailure = reply.allowFailure === true

  if (typeof reply.send === "string") {
    const result = await adapter.send(room, { text: reply.send })
    if (!result.ok && !allowFailure) throw new Error(`send failed: ${result.error ?? "unknown"}`)
    if (result.ok) {
      lastRef = result.ref ?? null
      delivered = reply.send
    }
  }

  if (Array.isArray(reply.sends)) {
    for (const text of reply.sends) {
      const result = await adapter.send(room, { text: String(text) })
      if (!result.ok && !allowFailure) throw new Error(`send failed: ${result.error ?? "unknown"}`)
      if (result.ok) lastRef = result.ref ?? lastRef
    }
  }

  if (Array.isArray(reply.stream) && reply.stream.length > 0) {
    const chunks = reply.stream.map((chunk) => String(chunk))
    if (adapter.caps.edit && lastRef !== null && typeof adapter.edit === "function") {
      // Editable platform: first chunk sent, later cumulative text edited in.
      delivered = chunks[0] ?? ""
      const first = await adapter.send(room, { text: delivered })
      if (!first.ok) throw new Error(`send failed: ${first.error ?? "unknown"}`)
      lastRef = first.ref ?? null
      for (let index = 1; index < chunks.length; index += 1) {
        delivered += chunks[index]
        if (lastRef !== null) await adapter.edit(room, lastRef, delivered)
      }
    } else {
      // No edit cap: append only the bytes not delivered yet, as new messages.
      for (const chunk of chunks) {
        const result = await adapter.send(room, { text: chunk })
        if (!result.ok) throw new Error(`send failed: ${result.error ?? "unknown"}`)
        lastRef = result.ref ?? lastRef
        delivered += chunk
      }
    }
  }

  if (Array.isArray(reply.edits)) {
    for (const text of reply.edits) {
      if (lastRef === null) lastRef = adapter.lastRef()
      if (lastRef === null) throw new Error("cannot edit: no message has been delivered")
      await adapter.edit(room, lastRef, String(text))
    }
  }

  if (Array.isArray(reply.burstEdits) && reply.burstEdits.length > 0) {
    if (lastRef === null) lastRef = adapter.lastRef()
    if (lastRef === null) throw new Error("cannot edit: no message has been delivered")
    const target = lastRef
    for (const text of reply.burstEdits) {
      void adapter.edit(room, target, String(text))
    }
  }

  await adapter.settle()
  return delivered
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const config = { enabled: true }
if (scenario.caps !== undefined) config.caps = scenario.caps
if (scenario.knobs !== undefined) config.knobs = scenario.knobs

try {
  await adapter.start({
    cfg: config,
    log,
    fetch: globalThis.fetch,
    onInbound: (inbound) => {
      console.log(`      inbound ${inbound.msgRef.id} → onInbound (${inbound.room.channelRef})`)
    },
  })

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]
    if (typeof step !== "object" || step === null) continue

    if (typeof step.wait === "number" && Number.isFinite(step.wait) && step.wait > 0) {
      await delay(step.wait)
      continue
    }
    if (step.inbound === undefined) continue

    const room = replayInbound(step, index)
    if (room === null) continue
    if (typeof step.reply === "object" && step.reply !== null) {
      await replayReply(room, step.reply)
    } else {
      await adapter.settle()
    }
  }

  await adapter.settle()

  const stats = adapter.stats()
  const messages = adapter.deliveredMessages()
  const transcript = messages.map((message) => message.text).join("\n---\n")
  const concatenated = messages.map((message) => message.text).join("")
  const lastText = messages.length === 0 ? "" : messages[messages.length - 1].text

  for (const expectation of expectations) {
    if (typeof expectation !== "object" || expectation === null) continue
    const label = typeof expectation.check === "string" ? expectation.check : "unknown"
    const detail = expectation.text !== undefined ? JSON.stringify(expectation.text) : ""

    switch (label) {
      case "sentContains":
        check(
          messages.some((message) => message.text.includes(String(expectation.text ?? ""))),
          `sentContains ${detail}`,
          `${messages.length} message(s)`,
        )
        break
      case "notSentContains":
        check(
          !messages.some((message) => message.text.includes(String(expectation.text ?? ""))),
          `notSentContains ${detail}`,
          `${messages.length} message(s)`,
        )
        break
      case "concatenatedContains":
        check(concatenated.includes(String(expectation.text ?? "")), "concatenatedContains", JSON.stringify(concatenated))
        break
      case "lastMessageIs":
        check(lastText === String(expectation.text ?? ""), "lastMessageIs", JSON.stringify(lastText))
        break
      case "sendCount":
        check(compare(stats.sends, expectation, stats.sends), `sendCount ${describeComparison(expectation)}`)
        break
      case "editCount":
        check(
          compare(stats.editsApplied, expectation, stats.editsApplied),
          `editCount ${describeComparison(expectation)}`,
        )
        break
      case "requestedEdits":
        check(
          compare(stats.editsRequested, expectation, stats.editsRequested),
          `requestedEdits ${describeComparison(expectation)}`,
        )
        break
      case "draftCount":
        check(compare(stats.drafts, expectation, stats.drafts), `draftCount ${describeComparison(expectation)}`)
        break
      case "retryCount":
        check(compare(stats.retries, expectation, stats.retries), `retryCount ${describeComparison(expectation)}`)
        break
      case "rateLimitedCount":
        check(
          compare(stats.rateLimited, expectation, stats.rateLimited),
          `rateLimitedCount ${describeComparison(expectation)}`,
        )
        break
      case "droppedDuplicates":
        check(
          compare(droppedDuplicates, expectation, droppedDuplicates),
          `droppedDuplicates ${describeComparison(expectation)}`,
        )
        break
      case "inboundCount":
        check(
          compare(deliveredInbounds, expectation, deliveredInbounds),
          `inboundCount ${describeComparison(expectation)}`,
        )
        break
      case "noFailures":
        check(stats.failed === 0, "noFailures", `failed=${stats.failed}`)
        break
      case "failedCount":
        check(compare(stats.failed, expectation, stats.failed), `failedCount ${describeComparison(expectation)}`)
        break
      default:
        fail(`unknown check ${JSON.stringify(label)}`)
    }
  }
} catch (error) {
  fail("scenario threw", describeError(error))
} finally {
  try {
    await adapter.stop()
  } catch (error) {
    console.log(`INFO  adapter stop failed: ${describeError(error)}`)
  }
  try {
    store.close()
  } catch {
    /* process exit closes it anyway */
  }

  const errors = logs.filter((entry) => entry.level === "error")
  for (const entry of errors.slice(-3)) console.log(`INFO  log: ${entry.msg}`)

  try {
    rmSync(root, { recursive: true, force: true })
    console.log(`INFO  removed ${root}`)
  } catch (error) {
    console.log(`INFO  could not remove ${root}: ${describeError(error)}`)
  }

  console.log("")
  console.log(
    failures === 0
      ? `RESULT  all ${expectations.length} assertion(s) passed`
      : `RESULT  ${failures} assertion(s) failed`,
  )
  process.exit(failures === 0 ? 0 : 1)
}

function compare(actual, expectation, display) {
  if (typeof expectation.eq === "number" && actual !== expectation.eq) return false
  if (typeof expectation.min === "number" && actual < expectation.min) return false
  if (typeof expectation.max === "number" && actual > expectation.max) return false
  return true
}

function describeComparison(expectation) {
  const parts = []
  if (typeof expectation.eq === "number") parts.push(`== ${expectation.eq}`)
  if (typeof expectation.min === "number") parts.push(`>= ${expectation.min}`)
  if (typeof expectation.max === "number") parts.push(`<= ${expectation.max}`)
  return parts.join(" && ") || "(no comparator)"
}
