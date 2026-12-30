/**
 * Acceptance smoke test for src/core/context.ts.
 *
 *   node scripts/context-smoke.mjs      (from the repo root, or anywhere)
 *
 * The per-turn `[turn]` block is retired: a prompt is the bare message text
 * (DM) or `[Name]: text` (group). What remains in context.ts is the bot-home
 * file reader/writer, the tail-budget helper, and sender-name sanitizing — plus
 * the retired composer, kept only for the bus smoke. This script pins the
 * retired state (`src/` never calls the composer) and exercises the survivors.
 *
 * Uses a throwaway directory under /tmp/opencode (removed afterwards). Prints
 * one PASS/FAIL line per check and exits non-zero if anything fails.
 */

import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  budget,
  composeTurnBlock,
  readHome,
  sanitizeName,
  writeHomeFile,
} from "../src/core/context.ts"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const tempRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir()
const homeDir = await mkdtemp(join(tempRoot, "waseet-context-smoke-"))

let failures = 0

function check(name, ok, detail) {
  if (ok) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `expected ${e}, got ${a}`)
}

// -- a) readHome: missing files are empty, present files read verbatim -------
{
  const emptyHome = join(homeDir, "empty-home")
  let missing
  let threw = false
  try {
    missing = await readHome(emptyHome)
  } catch {
    threw = true
  }
  check("a) readHome on a missing directory does not throw", threw === false)
  eq("a) missing home files are empty strings", missing, {
    soul: "",
    user: "",
    memory: "",
    threads: "",
    journal: "",
  })

  const fullHome = join(homeDir, "full-home")
  await mkdir(fullHome, { recursive: true })
  const files = {
    "SOUL.md": "# Soul\n\nsteady.\n",
    "USER.md": "owner: sam\n",
    "MEMORY.md": "remember: one fact\n",
    "THREADS.md": "thread: context composer\n",
    "JOURNAL.md": "2026-12-05 built it\n",
  }
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(fullHome, name), content, "utf8")
  }
  const read = await readHome(fullHome)
  eq("a) SOUL.md read verbatim", read.soul, files["SOUL.md"])
  eq("a) USER.md read verbatim", read.user, files["USER.md"])
  eq("a) MEMORY.md read verbatim", read.memory, files["MEMORY.md"])
  eq("a) THREADS.md read verbatim", read.threads, files["THREADS.md"])
  eq("a) JOURNAL.md read verbatim", read.journal, files["JOURNAL.md"])
}

// -- b) budget keeps the tail, capped at maxChars + marker line -------------
{
  const big = Array.from({ length: 3000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("")
  const tail = big.slice(-100)
  const trimmed = budget(big, 1500)
  const markerLine = "…(trimmed)\n"
  check(
    "b) budget caps at maxChars plus the marker line",
    trimmed.length <= 1500 + markerLine.length,
    `length ${trimmed.length}`,
  )
  check("b) budget prepends the marker on its own line", trimmed.startsWith(markerLine))
  check("b) budget preserves the original tail verbatim", trimmed.endsWith(tail))
  eq("b) budget leaves short text untouched", budget("short", 1500), "short")
  eq("b) budget keeps text exactly at the limit", budget("abc", 3), "abc")
  eq("b) budget is pure tail arithmetic", budget("abcde", 2), "…(trimmed)\nde")
}

// -- c) sanitizeName: the one group prefix --------------------------------
{
  const hostile = `Ev\u0000il\nName-of-doom-${"z".repeat(200)}`
  check("c) sender name has no control characters", !/[\u0000-\u001f\u007f-\u009f]/.test(sanitizeName(hostile)))
  check("c) sender name is capped at 64 chars", sanitizeName(hostile).length <= 64)
  check("c) sender keeps its visible prefix", sanitizeName(hostile).startsWith("Ev il Name-of-doom-"))
  eq("c) sender name caps at exactly 64", sanitizeName(hostile).length, 64)
  eq("c) empty sender becomes user", sanitizeName(""), "user")
  eq("c) whitespace plus newlines collapse", sanitizeName("a\n\n  \tb"), "a b")
  eq("c) surrounding whitespace is trimmed", sanitizeName("  ada  "), "ada")
}

// -- d) atomic home writes, round trip -------------------------------------
{
  const writeHome = join(homeDir, "write-home")
  await writeHomeFile(writeHome, "MEMORY.md", "first version\n")
  eq("d) writeHomeFile round trip", (await readHome(writeHome)).memory, "first version\n")

  await writeHomeFile(writeHome, "MEMORY.md", "second version\n")
  eq("d) overwrite replaces the file", (await readHome(writeHome)).memory, "second version\n")
  const leftovers = (await readdir(writeHome)).filter((name) => name.endsWith(".tmp"))
  eq("d) no temp files left behind", leftovers, [])
  check(
    "d) other home files stay empty",
    (await readHome(writeHome)).soul === "" && (await readHome(writeHome)).journal === "",
  )
  let rejected = false
  try {
    await writeHomeFile(writeHome, "../escape.md", "nope")
  } catch {
    rejected = true
  }
  check("d) a path-y file name is rejected", rejected)
}

// -- e) the per-turn block is retired --------------------------------------
{
  // Nothing under src/ may compose a prompt block again. The function still
  // exists for scripts/bus-smoke.mjs; that is the only allowed caller.
  const router = await readFile(join(repoRoot, "src/core/router.ts"), "utf8")
  check("e) router.ts never imports composeTurnBlock", !router.includes("composeTurnBlock"))
  check("e) router.ts never writes a [turn] block", !router.includes('"[turn]"'))
  check("e) the retired composer still answers the bus smoke shape", composeTurnBlock({
    audience: "private",
    channelCard: "dm on telegram",
    roomPolicy: "",
    now: new Date("2026-12-05T21:03:00"),
    memory: "- a fact",
    journal: "",
    budgets: { memory: 1500, journal: 800 },
  }).includes("[turn]"))
}

await rm(homeDir, { recursive: true, force: true })

console.log("")
if (failures === 0) {
  console.log("PASS all context smoke checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
