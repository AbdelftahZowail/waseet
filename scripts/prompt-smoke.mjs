/**
 * Acceptance smoke test for the bot system prompt (`src/core/prompt.ts`) and
 * for the prompt surface as a whole.
 *
 *   node scripts/prompt-smoke.mjs      (from the repo root, or anywhere)
 *
 * Two jobs:
 *   1. the bot prompt carries the sections it should, in order, under the size
 *      cap, naming Waseet's real tools;
 *   2. NOTHING Waseet renders contains a vetoed phrase or a Hermes-only tool name.
 *      The owner's "I don't want that in there" list lives in
 *      `BANNED_PHRASES`, so it fails the build instead of drifting back in.
 *
 * No framework, no fixtures, no files written.
 */

import { readFileSync } from "node:fs"

import { BANNED_PHRASES, BOT_PROMPT_MAX_CHARS, botAgentDoc, botPromptBody } from "../src/core/prompt.ts"
import { buildReviewPrompt } from "../src/core/review-prompt.ts"
import { reviewerAgentText } from "../src/core/learning.ts"

let failures = 0
let checks = 0

function check(name, ok, detail) {
  checks += 1
  if (ok) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

const HOME = "/srv/waseet/bots/ada"
const NAME = "ada"
const body = botPromptBody(NAME)
const doc = botAgentDoc(NAME, `${NAME} — personal agent`)

function bannedHits(text) {
  const lower = text.toLowerCase()
  return BANNED_PHRASES.filter((phrase) => lower.includes(phrase.toLowerCase()))
}

// -- a) the bot prompt -----------------------------------------------------
{
  const sections = [
    "## What you are",
    "## First run",
    "## Skills",
    "## Finishing the job",
    "## Where a fact goes",
    "## Recall before asking",
    "## Record what you worked out",
  ]
  check("a1 the prompt is not empty", body.trim().length > 0)

  let cursor = -1
  let ordered = true
  for (const heading of sections) {
    const at = body.indexOf(heading)
    if (at <= cursor) ordered = false
    cursor = at
  }
  check("a2 every section is present, in order", ordered, sections.join(" → "))

  check("a3 names the bot", body.includes(`You are ${NAME}.`))
  check("a4 points at the home files", body.includes("SOUL") && body.includes("MEMORY.md"))
  check("a5 skills come before the reply", /Before replying, scan the skills/.test(body))
  check("a6 loading is mandatory-ish", body.includes("Only proceed without a skill if genuinely none"))
  check("a16 points at both Waseet skills", body.includes("`onboarding`") && body.includes("`waseet-development`"))
  check(
    "a17 first run keys off the seed line, never in groups",
    body.includes("`first-run: pending`") && body.includes("Never in a group room"),
  )
  const firstRunStart = body.indexOf("## First run")
  const firstRunEnd = body.indexOf("\n\n## Skills", firstRunStart)
  const firstRun = firstRunStart === -1 || firstRunEnd === -1 ? "" : body.slice(firstRunStart, firstRunEnd)
  check(
    "a17b the whole First run section is pinned verbatim",
    firstRun ===
      [
        "## First run",
        "",
        "Only while USER.md has a line reading exactly `first-run: pending`: your home is not set up yet.",
        "In a private chat with the owner, answer what they asked first, then load `onboarding` and set",
        "them up. Never in a group room (its messages start with `[Name]:`), and not for another bot or a",
        "scheduled job.",
      ].join("\n"),
    JSON.stringify(firstRun),
  )
  check("a17c owner is referred to with they/them", !/\b(him|his|himself)\b/i.test(body))
  const seed = readFileSync(new URL("../templates/bot/USER.md", import.meta.url), "utf8")
  check("a18 the seed USER.md carries that line exactly once", seed.match(/^first-run: pending$/gm)?.length === 1)
  check("a7 names the real skill tool", body.includes("`skill` tool"))
  check("a8 names the real search tool", body.includes("sessions_search"))
  check("a9 memory is the narrow exception", body.includes("narrow exception"))
  check("a10 declarative-not-imperative rule", body.includes("declarative facts"))
  check("a11 promises real output, forbids invention", body.includes("Never substitute invented output"))

  check(
    "a12 under the size cap",
    body.length <= BOT_PROMPT_MAX_CHARS,
    `${body.length} > ${BOT_PROMPT_MAX_CHARS}`,
  )
  check("a13 deterministic", botPromptBody(NAME) === body)
  check("a14 no vetoed phrase", bannedHits(body).length === 0, bannedHits(body).join(", "))
  check("a15 no Hermes vocabulary", !/hermes|skill_view|skill_manage|kanban/i.test(body))
}

// -- b) the agent file -----------------------------------------------------
{
  check("b1 starts with frontmatter", doc.startsWith("---\n"))
  check("b2 carries the description", doc.includes(`description: ${JSON.stringify(`${NAME} — personal agent`)}`))
  check("b3 body follows the frontmatter", doc.endsWith(`\n---\n${body}\n`))
  check("b4 no vetoed phrase in the file", bannedHits(doc).length === 0, bannedHits(doc).join(", "))
}

// -- c) the reviewer prompts ----------------------------------------------
{
  const fork = buildReviewPrompt({ bot: NAME, agentId: "waseet-ada-reviewer", home: HOME, skills: [], kind: "fork", transcript: "" })
  const digest = buildReviewPrompt({ bot: NAME, agentId: "waseet-ada-reviewer", home: HOME, skills: [], kind: "turn", transcript: "USER: hi" })
  const curator = buildReviewPrompt({ bot: NAME, agentId: "waseet-ada-reviewer", home: HOME, skills: [], kind: "curator", transcript: "" })
  const agentDoc = reviewerAgentText(NAME, "waseet-ada", HOME)

  check("c1 fork review asks to be active", fork.includes("Be active"))
  check("c2 digest review asks to be active", digest.includes("Be active"))
  check("c3 curator keeps the no-churn stance", curator.includes("Writing nothing is the normal outcome"))
  check("c4 signals section present", fork.includes("## 5. What counts as a lesson, and where it goes"))
  check("c5 preference order present", fork.includes("take the earliest option that fits"))
  check("c6 read-before-write present", fork.includes("Read before you rewrite"))
  check("c7 scripts block present", fork.includes("never write untested code"))
  check("c8 sections renumbered cleanly", fork.includes("## 8. Hard rules") && !fork.includes("## 7. Hard rules"))
  check("c9 nothing-to-save stays available", fork.includes("Nothing to save"))
  check("c10 reviewer agent asks to be active", agentDoc.includes("Be active"))
  check("c11 no vetoed phrase in the reviews", bannedHits(fork + digest + curator + agentDoc).length === 0, bannedHits(fork + digest + curator + agentDoc).join(", "))
}

console.log("")
if (failures === 0) {
  console.log(`PASS all ${checks} prompt smoke checks`)
  process.exit(0)
} else {
  console.log(`FAIL ${failures} of ${checks} check(s) failed`)
  process.exit(1)
}
