#!/usr/bin/env node
/**
 * Acceptance smoke for the bot lifecycle CLI surface.
 *
 *   node scripts/bots-cli-smoke.mjs        (after: npx tsc -p tsconfig.json)
 *
 * Drives the real CLI (`dist/core/cli.js`) with a throwaway WASEET_CONFIG /
 * WASEET_DATA_DIR under /tmp/opencode, so no real bot home, config or database is
 * touched. The agent file is deliberately project-local (the engine discovers
 * agents at <location>/.opencode/agents/<id>.md, live-verified in M1) — it
 * lives inside the throwaway bot home and leaves with it.
 *
 * The live probe is a real engine turn (the engine is used, never spawned):
 * expect ~10–20 s per run. Repeat the whole script to prove the steps are
 * idempotent — every run gets a fresh temp root and store.
 *
 * Prints PASS/FAIL per check and exits non-zero on any failure.
 */

import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const CLI = join(REPO_ROOT, "dist/core/cli.js")
const STORE_MODULE = join(REPO_ROOT, "dist/core/store.js")
const SCRATCH = "/tmp/opencode"

const BOT = "waseet-smokebot"
const AGENTS_DIR = join(homedir(), ".config", "opencode", "agents")

for (const [label, file] of [
  ["cli", CLI],
  ["store", STORE_MODULE],
]) {
  if (!existsSync(file)) {
    console.error(`FAIL  dist not built — missing ${label}: ${file}`)
    console.error("      run: npx tsc -p tsconfig.json")
    process.exit(2)
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0

function check(ok, label, detail = "") {
  if (ok) {
    console.log(`PASS  ${label}`)
  } else {
    failures += 1
    console.log(`FAIL  ${label}${detail === "" ? "" : `  — ${detail}`}`)
  }
  return ok
}

const tmp = mkdtempSync(join(SCRATCH, "waseet-bots-smoke-"))
const configFile = join(tmp, "config", "waseet.json")
const dataDir = join(tmp, "data")
const botsRoot = join(tmp, "bots")
const trashRoot = join(tmp, "trash")
const home = join(botsRoot, BOT)
// Project-local agent discovery (live-verified M1): <home>/.opencode/agents/<id>.md
const AGENT_FILE = join(home, ".opencode", "agents", `waseet-${BOT}.md`)

const env = {
  ...process.env,
  WASEET_CONFIG: configFile,
  WASEET_DATA_DIR: dataDir,
  WASEET_AGENTS_DIR: AGENTS_DIR,
}

function cli(...args) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    env,
    encoding: "utf8",
    timeout: 300_000,
  })
  return {
    status: run.status,
    out: `${run.stdout ?? ""}${run.stderr ?? ""}`,
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
    error: run.error,
  }
}

async function openStore(fn) {
  const { Store } = await import(pathToFileURL(STORE_MODULE).href)
  const store = Store.open(join(dataDir, "waseet.db"))
  try {
    return fn(store)
  } finally {
    store.close()
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

/** `description: "…"` (or a bare scalar) out of a markdown frontmatter block. */
function frontmatterValue(text, key) {
  const match = text.match(new RegExp(`^---\\n([\\s\\S]*?)\\n---`, "m"))
  if (match === null) return undefined
  for (const line of match[1].split("\n")) {
    const hit = line.match(new RegExp(`^${key}:\\s*(.*)$`))
    if (hit !== null) {
      const raw = hit[1].trim()
      try {
        return JSON.parse(raw)
      } catch {
        return raw
      }
    }
  }
  return undefined
}

async function main() {
  // -------------------------------------------------------------------------
  // a) bot add
  // -------------------------------------------------------------------------

  const add = cli("bot", "add", BOT, "--description", "smoke-test bot")
  check(add.status === 0, "a) bot add exits 0", `status ${add.status}: ${add.out.slice(0, 500)}`)

  const seedFiles = ["SOUL.md", "USER.md", "MEMORY.md", "THREADS.md", "JOURNAL.md", "opencode.json", "bot.json"]
  const missing = seedFiles.filter((name) => !existsSync(join(home, name)))
  check(missing.length === 0, "a) home has every seed file", `missing ${missing.join(", ")}`)

  const soul = existsSync(join(home, "SOUL.md")) ? readFileSync(join(home, "SOUL.md"), "utf8") : ""
  check(soul.includes(`# SOUL — ${BOT}`), "a) SOUL.md substitutes <name>")
  check(soul.includes("<name>") === false, "a) SOUL.md has no leftover <name>")

  const user = existsSync(join(home, "USER.md")) ? readFileSync(join(home, "USER.md"), "utf8") : ""
  check(!/^MARKER-[A-Z0-9]{5}$/m.test(user), "a) probe marker removed from USER.md")

  const botJson = readJson(join(home, "bot.json"))
  check(
    botJson !== undefined &&
      botJson.model === null &&
      Array.isArray(botJson.channels) &&
      botJson.channels.length === 0 &&
      typeof botJson.created === "string" &&
      !Number.isNaN(Date.parse(botJson.created)),
    "a) bot.json is {model:null, channels:[], created:ISO}",
    JSON.stringify(botJson),
  )

  const agentText = existsSync(AGENT_FILE) ? readFileSync(AGENT_FILE, "utf8") : ""
  check(existsSync(AGENT_FILE), "a) agent file exists", AGENT_FILE)
  check(
    frontmatterValue(agentText, "description") === "smoke-test bot",
    "a) agent frontmatter carries the description",
    JSON.stringify(frontmatterValue(agentText, "description")),
  )
  check(agentText.includes(`You are ${BOT}.`), "a) agent body is the stable stub")

  const storeRow = await openStore((store) => store.botGet(BOT))
  check(storeRow !== null && storeRow.archived_at === null, "a) store has a live bot row", JSON.stringify(storeRow))

  const cfg = readJson(configFile)
  check(
    cfg?.bots?.[BOT] !== undefined && typeof cfg.bots[BOT].created === "string",
    "a) config bots.<name> written globally",
    JSON.stringify(cfg?.bots),
  )

  // -------------------------------------------------------------------------
  // b) the live probe inside bot add passed
  // -------------------------------------------------------------------------

  check(/PROBE PASS/.test(add.out), "b) live probe printed PROBE PASS", add.out.split("\n").filter((l) => l.includes("PROBE")).join(" | "))
  check(!/PROBE FAIL/.test(add.out), "b) live probe printed no PROBE FAIL")

  // -------------------------------------------------------------------------
  // c) pair
  // -------------------------------------------------------------------------

  const pair = cli("pair", "telegram", "12345")
  check(pair.status === 0, "c) pair exits 0", `status ${pair.status}: ${pair.out.slice(0, 300)}`)
  check(
    pair.stdout.includes("paired telegram 12345 (runtime check, no reload needed)"),
    "c) pair prints the contract line",
    pair.stdout.trim(),
  )
  const paired = await openStore((store) => store.pairingHas("telegram", "12345"))
  check(paired === true, "c) store.pairingHas is true")

  // -------------------------------------------------------------------------
  // e) bot rm
  // -------------------------------------------------------------------------

  const rm = cli("bot", "rm", BOT)
  check(rm.status === 0, "e) bot rm exits 0", `status ${rm.status}: ${rm.out.slice(0, 300)}`)
  check(
    rm.stdout.includes("archived — restore:") && rm.stdout.includes(`mv trash/${BOT} bots/${BOT}`),
    "e) bot rm prints the restore hint",
    rm.stdout.trim(),
  )
  check(existsSync(join(trashRoot, BOT)), "e) home moved to trash/<name>", join(trashRoot, BOT))
  check(existsSync(join(trashRoot, BOT, "SOUL.md")), "e) archived home kept its files")
  check(!existsSync(home), "e) bots/<name> no longer exists")
  check(!existsSync(AGENT_FILE), "e) agent file unlinked", AGENT_FILE)

  const afterRm = await openStore((store) => ({
    live: store.botList(),
    all: store.botList(true),
  }))
  check(
    afterRm.live.every((row) => row.name !== BOT),
    "e) store.botList() hides the bot",
    JSON.stringify(afterRm.live),
  )
  check(
    afterRm.all.some((row) => row.name === BOT && row.archived_at !== null),
    "e) store.botList(true) shows it archived",
    JSON.stringify(afterRm.all),
  )
}

try {
  await main()
} catch (error) {
  failures += 1
  console.log(`FAIL  unexpected error — ${error?.stack ?? error}`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(AGENT_FILE, { force: true })
}

console.log("")
if (failures === 0) {
  console.log("PASS all bot CLI smoke checks")
} else {
  console.log(`FAIL ${failures} check(s) failed`)
}
process.exit(failures === 0 ? 0 : 1)
