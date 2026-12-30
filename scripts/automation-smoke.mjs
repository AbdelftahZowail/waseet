#!/usr/bin/env node
/**
 * Live smoke for the declarative automation surface (`core/automations.ts`).
 *
 * Uses the *real* engine (discovered from service.json) and the built gateway
 * core from this worktree's `dist/`, with a throwaway root under /tmp/opencode:
 *
 *   a) an enabled job creates exactly one engine automation for the bot anchor
 *   b) the automation FIRES — the target session's transcript grows with the
 *      job's prompt (the `at` trigger is one-shot, so no repeated turns)
 *   c) re-running reconciliation creates no duplicate (same id, "unchanged")
 *   d) a changed definition deletes + recreates (new id, new prompt)
 *   e) a disabled job registers nothing (existing row removed)
 *   f) a staged cron definition parses offline (schedule, prompt file, action)
 *
 * Cleanup is unconditional: every automation created here is deleted, the
 * smoke session is deleted (archived if delete fails), the store is closed and
 * the temp root is removed. The engine is shared and live, so this script never
 * spawns, restarts or signals it.
 *
 * Run:  npm run build && node scripts/automation-smoke.mjs
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const DIST = new URL("../dist/core/", import.meta.url)
const CORE = (name) => new URL(name, DIST).href
const REPO_ROOT = resolve(new URL("..", import.meta.url).pathname)
const REQUIRED = ["engine.js", "store.js", "config.js", "automations.js"]

if (!REQUIRED.every((file) => existsSync(new URL(file, DIST)))) {
  console.error(`FAIL  dist not built — run: npm run build  (missing ${DIST.pathname})`)
  process.exit(2)
}

const { EngineClient } = await import(CORE("engine.js"))
const { Store } = await import(CORE("store.js"))
const { Config } = await import(CORE("config.js"))
const { reconcileAutomations, readJobFile } = await import(CORE("automations.js"))

const SMOKE_TITLE = `waseet-automation-smoke-${process.pid}`
const JOB_NAME = "waseet automation smoke job"
const FIRE_TIMEOUT_MS = 90_000

let failures = 0
const tempBase = "/tmp/opencode"
mkdirSync(tempBase, { recursive: true })
const tempRoot = mkdtempSync(join(tempBase, "waseet-automation-smoke-"))
const configPath = join(tempRoot, "config", "waseet.json")
const botsRoot = join(tempRoot, "bots")
const smokeHome = join(botsRoot, "smoke")
const jobsDir = join(smokeHome, "jobs")
const promptPath = join(jobsDir, "smoke.prompt.md")
const jobPath = join(jobsDir, "smoke-job.json")
const stagedCopyDir = join(botsRoot, "ada", "jobs")

mkdirSync(jobsDir, { recursive: true })
mkdirSync(stagedCopyDir, { recursive: true })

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
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function sameDir(left, right) {
  const normalize = (value) =>
    resolve(typeof value === "string" && value.startsWith("file://") ? value.slice(7) : value ?? "")
  return normalize(left) === normalize(right)
}

const client = new EngineClient()
const store = Store.open(join(tempRoot, "data", "waseet.db"))
const config = new Config(configPath)
const logLines = []
const log = (level, msg, extra = {}) => {
  logLines.push({ level, msg, ...extra })
  console.log(`LOG   ${level} ${msg} ${JSON.stringify(extra)}`)
}

let sessionID = null
let jobDefinition = null

async function rowsFor(name, home) {
  const rows = await client.automationList()
  return rows.filter((row) => row.name === name && sameDir(row.directory, home))
}

async function dismissAutomations() {
  let removed = 0
  try {
    const rows = await client.automationList()
    for (const row of rows) {
      const mine =
        (sessionID !== null && row.sessionID === sessionID) ||
        sameDir(row.directory, smokeHome) ||
        sameDir(row.directory, join(botsRoot, "ada"))
      if (!mine) continue
      try {
        await client.automationDelete(row.id)
        removed += 1
        console.log(`CLEAN  automation deleted ${row.id} (${row.name})`)
      } catch (error) {
        fail("cleanup: delete automation", `${row.id}: ${describe(error)}`)
      }
    }
  } catch (error) {
    fail("cleanup: list automations", describe(error))
  }
  return removed
}

function writeJob({ enabled, at, marker }) {
  writeFileSync(promptPath, `SMOKE ${marker} — scheduled smoke check; no action needed.\n`)
  const definition = {
    id: "smoke-job",
    name: JOB_NAME,
    status: enabled ? "test" : "staged",
    enabled,
    schedule: { kind: "at", at },
    prompt_file: "bots/smoke/jobs/smoke.prompt.md",
    target: { adapter: "smoke", deliver: "origin" },
  }
  writeFileSync(jobPath, `${JSON.stringify(definition, null, 2)}\n`)
  jobDefinition = definition
}

function writeCronJob({ enabled, cron, tz, marker }) {
  writeFileSync(promptPath, `SMOKE ${marker} — cron smoke; no action needed.\n`)
  const definition = {
    id: "smoke-cron",
    name: JOB_NAME,
    status: enabled ? "test" : "staged",
    enabled,
    schedule: { kind: "cron", cron, ...(tz === undefined ? {} : { tz }) },
    prompt_file: "bots/smoke/jobs/smoke.prompt.md",
    target: { adapter: "smoke", deliver: "origin" },
  }
  writeFileSync(jobPath, `${JSON.stringify(definition, null, 2)}\n`)
  jobDefinition = definition
}

async function transcriptHas(session, marker, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const messages = await client.messagesAll(session)
      if (JSON.stringify(messages).includes(marker)) return true
    } catch {
      // Engine may still be flushing the turn; retry until the deadline.
    }
    await delay(1_000)
  }
  return false
}

try {
  // -- setup: one live session + one bot home ---------------------------------
  const created = await client.sessionCreate({
    title: SMOKE_TITLE,
    location: { directory: smokeHome },
  })
  sessionID = created.id
  check(
    typeof sessionID === "string" && sessionID.startsWith("ses"),
    "0 engine session created",
    sessionID,
  )
  store.botAdd("smoke")
  store.anchorSet("smoke", sessionID)
  store.botAdd("ada")
  store.anchorSet("ada", sessionID)

  const markerOne = `marker-one-${process.pid}`
  writeJob({ enabled: true, at: "in 2 seconds", marker: markerOne })

  // -- a) create -------------------------------------------------------------
  const first = await reconcileAutomations({
    engine: client,
    store,
    config,
    log,
    botsRoot,
  })
  const firstOutcome = first.outcomes.find((outcome) => outcome.job === JOB_NAME)
  check(
    firstOutcome?.action === "created" && typeof firstOutcome.automationID === "string",
    "a1 enabled job created one automation",
    `${firstOutcome?.action} ${firstOutcome?.automationID ?? ""}`,
  )
  let rows = await rowsFor(JOB_NAME, smokeHome)
  check(rows.length === 1, "a2 engine list has exactly one row for the job", `count ${rows.length}`)
  const firstID = rows[0]?.id ?? null
  check(
    rows[0]?.sessionID === sessionID && rows[0]?.action?.type === "prompt",
    "a3 automation targets the anchor session with a prompt",
    `session ${rows[0]?.sessionID}, action ${rows[0]?.action?.type}`,
  )
  check(
    rows[0]?.trigger?.type === "at" && Number.isFinite(Date.parse(rows[0]?.trigger?.at ?? "")),
    "a4 trigger is the one-shot at, resolved to an instant",
    JSON.stringify(rows[0]?.trigger),
  )

  // -- b) fire ---------------------------------------------------------------
  const fired = await transcriptHas(sessionID, markerOne, FIRE_TIMEOUT_MS)
  check(fired, "b1 automation fired: session transcript contains the job prompt", markerOne)
  rows = await rowsFor(JOB_NAME, smokeHome)
  check(
    (rows[0]?.runCount ?? 0) >= 1,
    "b2 engine reports at least one run",
    `runCount ${rows[0]?.runCount ?? "n/a"}, outcome ${rows[0]?.lastOutcome ?? "n/a"}`,
  )

  // -- c) idempotent boot ----------------------------------------------------
  const second = await reconcileAutomations({
    engine: client,
    store,
    config,
    log,
    botsRoot,
  })
  const secondOutcome = second.outcomes.find((outcome) => outcome.job === JOB_NAME)
  rows = await rowsFor(JOB_NAME, smokeHome)
  check(
    secondOutcome?.action === "unchanged" &&
      rows.length === 1 &&
      rows[0]?.id === firstID,
    "c1 re-running reconciliation creates no duplicate",
    `${secondOutcome?.action}, count ${rows.length}, same id ${rows[0]?.id === firstID}`,
  )

  // -- d) changed definition replaces ---------------------------------------
  const markerTwo = `marker-two-${process.pid}`
  writeJob({ enabled: true, at: "in 30 minutes", marker: markerTwo })
  const third = await reconcileAutomations({
    engine: client,
    store,
    config,
    log,
    botsRoot,
  })
  const thirdOutcome = third.outcomes.find((outcome) => outcome.job === JOB_NAME)
  rows = await rowsFor(JOB_NAME, smokeHome)
  const secondID = rows[0]?.id ?? null
  check(thirdOutcome?.action === "replaced", "d1 changed definition reported replaced", thirdOutcome?.action ?? "none")
  check(rows.length === 1 && secondID !== firstID, "d2 old automation deleted, one new row", `count ${rows.length}, new id ${secondID}`)
  check(
    typeof rows[0]?.action?.prompt === "string" && rows[0].action.prompt.includes(markerTwo),
    "d3 new row carries the new prompt",
    markerTwo,
  )

  // -- e) disabled registers nothing ----------------------------------------
  writeJob({ enabled: false, at: "in 30 minutes", marker: markerTwo })
  const fourth = await reconcileAutomations({
    engine: client,
    store,
    config,
    log,
    botsRoot,
  })
  const fourthOutcome = fourth.outcomes.find((outcome) => outcome.job === JOB_NAME)
  rows = await rowsFor(JOB_NAME, smokeHome)
  check(
    (fourthOutcome?.action === "deleted" || fourthOutcome?.action === "disabled") &&
      rows.length === 0,
    "e1 disabled job leaves nothing registered",
    `${fourthOutcome?.action}, count ${rows.length}`,
  )
  const fifth = await reconcileAutomations({
    engine: client,
    store,
    config,
    log,
    botsRoot,
  })
  const fifthOutcome = fifth.outcomes.find((outcome) => outcome.job === JOB_NAME)
  check(
    fifthOutcome?.action === "disabled" && (await rowsFor(JOB_NAME, smokeHome)).length === 0,
    "e2 disabled reconcile is a stable no-op",
    fifthOutcome?.action ?? "none",
  )

  // -- f) a staged cron definition parses offline ----------------------------
  const stagedPromptPath = join(stagedCopyDir, "staged-check.prompt.md")
  const stagedJobPath = join(stagedCopyDir, "staged-check.json")
  writeFileSync(
    stagedPromptPath,
    "Daily smoke check — post the result via channel_send.\n",
  )
  const stagedDefinition = {
    id: "staged-check",
    name: "Staged smoke check",
    status: "test",
    enabled: true,
    schedule: { kind: "cron", cron: "0 19 * * *", tz: "Africa/Cairo" },
    prompt_file: "bots/ada/jobs/staged-check.prompt.md",
    target: { adapter: "smoke", deliver: "origin" },
  }
  writeFileSync(stagedJobPath, `${JSON.stringify(stagedDefinition, null, 2)}\n`)
  const staged = readJobFile(stagedJobPath, "ada", botsRoot)
  check(
    staged.error === null &&
      staged.definition?.name === "Staged smoke check" &&
      staged.definition?.enabled === true,
    "f1 staged JSON parses and is live (enabled)",
    staged.error ?? `${staged.definition?.name} enabled=${staged.definition?.enabled}`,
  )
  check(
    staged.trigger?.type === "cron" &&
      staged.trigger?.cron === "0 19 * * *" &&
      staged.trigger?.tz === "Africa/Cairo",
    "f2 staged schedule maps to cron 0 19 * * * Africa/Cairo",
    JSON.stringify(staged.trigger),
  )
  check(
    typeof staged.prompt === "string" && staged.prompt.includes("Daily smoke check"),
    "f3 staged prompt file resolves",
    `${typeof staged.prompt === "string" ? staged.prompt.length : 0} chars`,
  )
  check(
    readFileSync(stagedJobPath, "utf8") === `${JSON.stringify(stagedDefinition, null, 2)}\n`,
    "f4 staged definition stays byte-identical on disk",
    `${readFileSync(stagedJobPath, "utf8").length} bytes`,
  )
  check(
    typeof staged.prompt === "string" && staged.prompt.includes("channel_send"),
    "f5 the staged prompt delivers via channel_send",
    staged.prompt?.includes("channel_send") === true ? "yes" : "missing",
  )
  check(
    staged.action?.type === "prompt" && staged.trigger !== null,
    "f6 the staged definition yields a prompt action",
    staged.action?.type ?? "none",
  )

  // -- g) cron + tz is idempotent (no churn when the engine echoes tz) ------
  const cronMarker = `marker-cron-${process.pid}`
  writeCronJob({ enabled: true, cron: "0 19 * * *", tz: "Africa/Cairo", marker: cronMarker })
  const g1 = await reconcileAutomations({ engine: client, store, config, log, botsRoot })
  const g1Outcome = g1.outcomes.find((outcome) => outcome.job === JOB_NAME)
  let cronRows = await rowsFor(JOB_NAME, smokeHome)
  const cronID = cronRows[0]?.id ?? null
  check(
    g1Outcome?.action === "created" && cronRows.length === 1 && cronID !== null,
    "g1 enabled cron+tz job is created once",
    `${g1Outcome?.action}, count ${cronRows.length}`,
  )
  const g2 = await reconcileAutomations({ engine: client, store, config, log, botsRoot })
  const g2Outcome = g2.outcomes.find((outcome) => outcome.job === JOB_NAME)
  cronRows = await rowsFor(JOB_NAME, smokeHome)
  check(
    g2Outcome?.action === "unchanged" && cronRows.length === 1 && cronRows[0]?.id === cronID,
    "g2 cron+tz reconcile is idempotent (tz normalisation tolerated)",
    `${g2Outcome?.action}, same id ${cronRows[0]?.id === cronID}`,
  )
} catch (error) {
  fail("unexpected error", describe(error))
} finally {
  // -- cleanup (engine is shared and live) ---------------------------------
  try {
    await dismissAutomations()
  } catch (error) {
    fail("cleanup: automations", describe(error))
  }
  if (sessionID !== null) {
    try {
      await client.sessionDelete(sessionID)
      console.log(`CLEAN  session deleted ${sessionID}`)
    } catch (error) {
      try {
        await client.sessionArchive(sessionID)
        console.log(`CLEAN  session archived ${sessionID} (delete failed: ${describe(error)})`)
      } catch (archiveError) {
        fail("cleanup: session", `${sessionID}: ${describe(archiveError)}`)
      }
    }
  }
  try {
    store.close()
  } catch {
    // Closing a throwaway store is best-effort.
  }
  try {
    rmSync(tempRoot, { recursive: true, force: true })
    console.log(`CLEAN  temp root removed ${tempRoot}`)
  } catch (error) {
    fail("cleanup: temp root", describe(error))
  }
}

console.log(
  failures === 0 ? "RESULT  all checks passed" : `RESULT  ${failures} check(s) failed`,
)
process.exit(failures === 0 ? 0 : 1)
