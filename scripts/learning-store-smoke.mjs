#!/usr/bin/env node
/**
 * Skill draft store smoke — src/core/learning.ts against throwaway bot homes.
 *
 *   node scripts/learning-store-smoke.mjs      (from the repo root, or anywhere)
 *
 * Everything lives in one mkdtemp under /tmp/opencode and is removed in the
 * finally block. Plain PASS/FAIL lines; exit 1 if anything fails.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"

import {
  approveDraft,
  ensureLearnerAgent,
  learningPaths,
  listDrafts,
  readDraft,
  rejectDraft,
  reviewerDescription,
  skillRootForPaths,
} from "../src/core/learning.ts"

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0
let passes = 0

function pass(label) {
  passes += 1
  console.log(`PASS  ${label}`)
}

function fail(label, detail = "") {
  failures += 1
  console.log(`FAIL  ${label}${detail ? `  — ${detail}` : ""}`)
}

function check(label, ok, detail = "") {
  if (ok) pass(label)
  else fail(label, detail)
  return ok
}

function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  return check(label, a === e, `expected ${e}, got ${a}`)
}

function readText(path) {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

function describe(error) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const scratch = "/tmp/opencode"
mkdirSync(scratch, { recursive: true })
const root = mkdtempSync(join(scratch, "waseet-learning-smoke-"))

const home = join(root, "bots", "ada")
const botsRoot = dirname(home)
const globalRoot = join(root, "global-skills")
mkdirSync(home, { recursive: true })

const paths = learningPaths(home, globalRoot)
const draftsRoot = paths.draftsRoot

// Valid draft ids (8 digits, 6 digits, kebab slug).
const A = "20260301-120000-daily-brief"
const B = "20260309-120000-update-daily-brief"
const C = "20260303-120000-team-notes"
const D = "20260304-120000-ops-runbook"
const E = "20260305-120000-reject-me"
const F = "20260306-120000-tiny-skill"
const G = "20260307-120000-huge-draft"

const BAD_JSON = "20260308-120000-bad-json"
const BAD_NAME = "20260308-130000-bad-name"
const TRAVERSAL = "20260308-140000-traversal"
const ABSOLUTE = "20260308-150000-absolute"
const MISSING_SKILL = "20260308-160000-missing-skill"

function draftMeta(id, overrides = {}) {
  return {
    id,
    action: "create",
    name: "daily-brief",
    tier: "bot",
    reason: "Captured from one finished conversation.",
    createdAt: "2026-03-01T12:00:00.000Z",
    sourceSession: null,
    files: ["SKILL.md"],
    ...overrides,
  }
}

function createDraft(id, metaOverrides = {}, files = { "SKILL.md": "# skill\n" }) {
  const dir = join(draftsRoot, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "draft.json"),
    `${JSON.stringify(draftMeta(id, metaOverrides), null, 2)}\n`,
    "utf8",
  )
  for (const [relative, content] of Object.entries(files)) {
    const destination = join(dir, relative)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, content)
  }
  return dir
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

try {
  // a) paths + empty store ------------------------------------------------
  console.log("a) paths and listing")

  eq("a1 bot tier root", skillRootForPaths(paths, "bot"), join(home, ".opencode", "skills"))
  eq(
    "a2 all-bots tier root",
    skillRootForPaths(paths, "all-bots"),
    join(botsRoot, ".opencode", "skills"),
  )
  eq("a3 global tier root", skillRootForPaths(paths, "global"), globalRoot)
  eq("a4 drafts root", draftsRoot, join(home, "drafts"))
  check("a5 empty store lists nothing", listDrafts(home).length === 0)

  // b) valid drafts of every action + tier --------------------------------
  console.log("")
  console.log("b) create/update/merge drafts and ordering")

  createDraft(
    A,
    {
      action: "create",
      name: "daily-brief",
      tier: "bot",
      createdAt: "2026-03-01T12:00:00.000Z",
      sourceSession: "ses_alpha",
      reason: "Build the morning brief.",
      files: ["SKILL.md", "references/notes.md"],
    },
    {
      "SKILL.md": "# Daily brief\n\nv1\n",
      "references/notes.md": "notes v1\n",
    },
  )
  createDraft(
    B,
    {
      action: "update",
      name: "daily-brief",
      tier: "bot",
      createdAt: "2026-03-09T12:00:00.000Z",
    },
    { "SKILL.md": "# Daily brief\n\nv2\n" },
  )
  createDraft(
    C,
    {
      action: "merge",
      name: "team-notes",
      tier: "all-bots",
      createdAt: "2026-03-03T12:00:00.000Z",
    },
    { "SKILL.md": "# Team notes\n" },
  )
  createDraft(
    D,
    {
      action: "create",
      name: "ops-runbook",
      tier: "global",
      createdAt: "2026-03-04T12:00:00.000Z",
    },
    { "SKILL.md": "# Operations\n" },
  )

  // c) invalid drafts are skipped -----------------------------------------
  console.log("")
  console.log("c) invalid drafts are skipped")

  const badJsonDir = join(draftsRoot, BAD_JSON)
  mkdirSync(badJsonDir, { recursive: true })
  writeFileSync(join(badJsonDir, "draft.json"), "{ this is not json\n", "utf8")
  writeFileSync(join(badJsonDir, "SKILL.md"), "# broken\n", "utf8")

  createDraft(BAD_NAME, { name: "Bad_Name" })
  createDraft(TRAVERSAL, { name: "escape-skill", files: ["SKILL.md", "../escape.md"] })
  createDraft(ABSOLUTE, { name: "abs-skill", files: ["SKILL.md", "/etc/passwd"] })
  createDraft(MISSING_SKILL, { name: "missing-skill" }, {})
  createDraft(
    G,
    { name: "huge-draft", files: ["SKILL.md", "blob.bin"] },
    { "SKILL.md": "# Huge\n", "blob.bin": "x".repeat(300 * 1024) },
  )

  const listed = listDrafts(home)
  eq(
    "c1 only valid drafts are listed",
    listed.map((draft) => draft.meta.id),
    [B, D, C, A],
  )
  eq(
    "c2 newest first by meta.createdAt",
    listed.map((draft) => draft.meta.createdAt),
    [
      "2026-03-09T12:00:00.000Z",
      "2026-03-04T12:00:00.000Z",
      "2026-03-03T12:00:00.000Z",
      "2026-03-01T12:00:00.000Z",
    ],
  )
  eq(
    "c3 actions survive a round trip",
    listed.map((draft) => draft.meta.action),
    ["update", "create", "merge", "create"],
  )

  const firstRead = readDraft(home, A)
  check(
    "c4 readDraft returns dir and skill text",
    firstRead !== null &&
      firstRead.dir === join(draftsRoot, A) &&
      firstRead.skill.includes("v1") &&
      firstRead.meta.sourceSession === "ses_alpha",
    firstRead === null ? "null" : firstRead.skill.slice(0, 20),
  )
  check("c5 invalid draft cannot be read", readDraft(home, BAD_JSON) === null)
  check("c6 huge draft cannot be read", readDraft(home, G) === null)

  // d) approve create ------------------------------------------------------
  console.log("")
  console.log("d) approve create")

  const botRoot = skillRootForPaths(paths, "bot")
  const created = approveDraft(paths, A)
  const botTarget = join(botRoot, "daily-brief")
  check("d1 approve create ok", created.ok === true, JSON.stringify(created))
  eq("d2 create targets the bot tier", created.target, botTarget)
  check(
    "d3 SKILL.md copied",
    (readText(join(botTarget, "SKILL.md")) ?? "").includes("v1"),
  )
  check(
    "d4 nested draft file copied",
    readText(join(botTarget, "references", "notes.md")) === "notes v1\n",
  )
  check("d5 draft directory removed", !existsSync(join(draftsRoot, A)))
  eq(
    "d6 removed draft disappears from list",
    listDrafts(home).map((draft) => draft.meta.id),
    [B, D, C],
  )

  // e) approve update archives the previous skill -------------------------
  console.log("")
  console.log("e) approve update archives the old skill")

  writeFileSync(join(botTarget, "SKILL.md"), "OLD VERSION\n", "utf8")
  writeFileSync(join(botTarget, "old-extra.md"), "old extra\n", "utf8")

  const updated = approveDraft(paths, B)
  const archive = join(draftsRoot, "archive", B, "daily-brief")
  check("e1 approve update ok", updated.ok === true, JSON.stringify(updated))
  eq("e2 archive path reported", updated.archived, archive)
  eq("e3 previous SKILL.md archived", readText(join(archive, "SKILL.md")), "OLD VERSION\n")
  eq("e4 previous extra file archived", readText(join(archive, "old-extra.md")), "old extra\n")
  check(
    "e5 new SKILL.md installed",
    (readText(join(botTarget, "SKILL.md")) ?? "").includes("v2"),
  )
  check("e6 stale file absent from target", !existsSync(join(botTarget, "old-extra.md")))
  check("e7 update draft removed", !existsSync(join(draftsRoot, B)))

  // f) all-bots and global tiers ------------------------------------------
  console.log("")
  console.log("f) all-bots and global approval")

  const merged = approveDraft(paths, C)
  const allBotsTarget = join(botsRoot, ".opencode", "skills", "team-notes")
  check("f1 approve merge to all-bots ok", merged.ok === true, JSON.stringify(merged))
  eq("f2 all-bots target", merged.target, allBotsTarget)
  check(
    "f3 all-bots SKILL.md installed",
    (readText(join(allBotsTarget, "SKILL.md")) ?? "").includes("Team notes"),
  )

  const global = approveDraft(paths, D)
  const globalTarget = join(globalRoot, "ops-runbook")
  check("f4 approve global ok", global.ok === true, JSON.stringify(global))
  eq("f5 global target uses the given globalRoot", global.target, globalTarget)
  check(
    "f6 global SKILL.md installed",
    (readText(join(globalTarget, "SKILL.md")) ?? "").includes("Operations"),
  )

  // g) refusals ------------------------------------------------------------
  console.log("")
  console.log("g) invalid drafts are refused")

  const refusedBadJson = approveDraft(paths, BAD_JSON)
  check("g1 bad JSON refused", refusedBadJson.ok === false)
  check("g2 traversal file refused", approveDraft(paths, TRAVERSAL).ok === false)
  check("g3 absolute file refused", approveDraft(paths, ABSOLUTE).ok === false)
  check("g4 missing SKILL.md refused", approveDraft(paths, MISSING_SKILL).ok === false)
  check("g5 oversized draft refused", approveDraft(paths, G).ok === false)
  check(
    "g6 traversal draft wrote no target",
    !existsSync(join(botRoot, "escape-skill")),
  )

  check("g7 '..' id is not readable", readDraft(home, "..") === null)
  check("g8 parent-relative id is not readable", readDraft(home, `../${A}`) === null)
  check("g9 '..' id cannot be approved", approveDraft(paths, "..").ok === false)
  check(
    "g10 traversal id cannot be approved",
    approveDraft(paths, `${A}/../../etc`).ok === false,
  )
  check("g11 '..' id cannot be rejected", rejectDraft(home, "..") === false)

  createDraft(F, { name: "tiny-skill" }, { "SKILL.md": "tiny draft body\n" })
  const limited = approveDraft(paths, F, { maxSkillBytes: 4 })
  check("g12 maxSkillBytes refusal", limited.ok === false, JSON.stringify(limited))
  check("g13 refused draft remains", existsSync(join(draftsRoot, F)))
  check("g14 refused draft wrote nothing", !existsSync(join(botRoot, "tiny-skill")))

  // h) reject --------------------------------------------------------------
  console.log("")
  console.log("h) reject")

  createDraft(E, { name: "reject-me" }, { "SKILL.md": "# Reject me\n" })
  check("h1 reject removes the draft", rejectDraft(home, E) === true)
  check("h2 rejected draft is gone", !existsSync(join(draftsRoot, E)))
  check("h3 rejecting an absent draft is false", rejectDraft(home, E) === false)

  // i) learner agent -------------------------------------------------------
  console.log("")
  console.log("i) learner agent")

  const opencodeDir = join(home, ".opencode")
  const configFile = join(opencodeDir, "opencode.json")
  const agentFile = join(opencodeDir, "agents", "waseet-ada.md")

  writeFileSync(
    configFile,
    `${JSON.stringify(
      {
        theme: "waseet-test",
        custom: { keep: true },
        agents: { other: { model: "x/y" } },
      },
      null,
      2,
    )}\n`,
    "utf8",
  )

  const firstAgent = ensureLearnerAgent(home, "ada", "waseet-ada")
  const agentText = readText(agentFile) ?? ""
  check("i1 first call creates the agent", firstAgent.changed === true)
  eq("i2 agent path", firstAgent.path, agentFile)
  check(
    "i3 agent frontmatter description",
    agentText.includes(`description: ${JSON.stringify(reviewerDescription("ada"))}`),
  )
  check("i4 agent body names drafts/", agentText.includes("drafts/"))
  check("i5 agent body forbids active skill edits", agentText.includes("Never edit an active skill"))
  check("i6 agent body is drafting-only", agentText.includes("write drafts only under") && agentText.includes("Never edit an active skill"))
  check("i6b agent body does not forbid running", !agentText.includes("never run scripts"))

  const configDoc = JSON.parse(readText(configFile) ?? "{}")
  eq("i7 unrelated theme preserved", configDoc.theme, "waseet-test")
  eq("i8 unrelated nested key preserved", configDoc.custom, { keep: true })
  eq("i9 unrelated agent preserved", configDoc.agents?.other, { model: "x/y" })
  eq("i10 permission block in last-match-wins order", configDoc.agents?.["waseet-ada"]?.permissions, [
    { action: "edit", resource: "*", effect: "deny" },
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "edit", resource: "drafts/*", effect: "allow" },
    { action: "edit", resource: join(home, "drafts", "*"), effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
  ])
  check(
    "i10b edits stay drafts-only",
    (configDoc.agents?.["waseet-ada"]?.permissions ?? []).filter(
      (rule) => rule.action === "edit" && rule.effect === "allow",
    ).every((rule) => rule.resource.includes("drafts/")),
  )
  check(
    "i10c external_directory stays denied",
    (configDoc.agents?.["waseet-ada"]?.permissions ?? []).some(
      (rule) =>
        rule.action === "external_directory" && rule.resource === "*" && rule.effect === "deny",
    ),
  )

  const configAfterFirst = readText(configFile)
  const secondAgent = ensureLearnerAgent(home, "ada", "waseet-ada")
  check("i11 second call is unchanged", secondAgent.changed === false)
  eq("i12 agent file unchanged", readText(agentFile), agentText)
  eq("i13 config file unchanged", readText(configFile), configAfterFirst)

  const home2 = join(root, "bots", "bob")
  mkdirSync(home2, { recursive: true })
  const freshAgent = ensureLearnerAgent(home2, "bob", "waseet-bob")
  const freshConfig = JSON.parse(
    readText(join(home2, ".opencode", "opencode.json")) ?? "{}",
  )
  check("i14 missing opencode.json is created", freshAgent.changed === true)
  eq(
    "i15 fresh permission block",
    freshConfig.agents?.["waseet-bob"]?.permissions?.length,
    5,
  )
  check(
    "i16 fresh agent names its bot",
    (readText(join(home2, ".opencode", "agents", "waseet-bob.md")) ?? "").includes(
      `description: ${JSON.stringify(reviewerDescription("bob"))}`,
    ),
  )
} catch (error) {
  fail("unexpected error", describe(error))
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // the temp root is disposable
  }

  console.log("")
  console.log(
    failures === 0
      ? `PASS all ${passes} learning store smoke checks`
      : `FAIL ${failures} check(s) failed`,
  )
  process.exit(failures === 0 ? 0 : 1)
}
