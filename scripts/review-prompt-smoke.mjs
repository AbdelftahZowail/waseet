/**
 * Acceptance smoke test for src/core/review-prompt.ts.
 *
 *   node scripts/review-prompt-smoke.mjs      (from the repo root, or anywhere)
 *
 * Prints one PASS/FAIL line per check and exits non-zero if anything fails.
 * No framework, no fixtures, no files written.
 */

import { buildReviewPrompt, digestForReview } from "../src/core/review-prompt.ts"
import { reviewerAgentText, reviewerDescription } from "../src/core/learning.ts"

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

function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `expected ${e}, got ${a}`)
}

const HOME = "/srv/waseet/bots/ada"
const SKILLS = [
  { id: "weekly-review", tier: "bot", description: "Build the Monday review." },
  { id: "deploy-runbook", tier: "all-bots", description: "Ship a bot without breaking the gateway." },
]
const TRANSCRIPT = "USER: please fix the deploy\nASSISTANT: done — the runbook was stale"

function reviewInput(overrides = {}) {
  return {
    bot: "ada",
    agentId: "waseet-ada",
    home: HOME,
    skills: SKILLS,
    kind: "turn",
    transcript: TRANSCRIPT,
    ...overrides,
  }
}

// -- a) digest lines, whitespace, tools -------------------------------------
{
  eq(
    "a) user and assistant lines",
    digestForReview(
      [
        { role: "user", text: "hello" },
        { role: "assistant", text: "hi" },
      ],
      1000,
    ),
    "USER: hello\nASSISTANT: hi",
  )

  eq(
    "a) whitespace and newlines collapse",
    digestForReview([{ role: "user", text: "  hello\n\n  world  " }], 1000),
    "USER: hello world",
  )

  eq(
    "a) tool lines render as TOOL name · gist",
    digestForReview(
      [
        {
          role: "assistant",
          text: "Ran the checks",
          tools: ["shell · npm test", "read · src/core/render.ts"],
        },
      ],
      1000,
    ),
    "ASSISTANT: Ran the checks\nTOOL shell · npm test\nTOOL read · src/core/render.ts",
  )

  eq("a) empty input is empty", digestForReview([], 1000), "")
  eq("a) blank messages are empty", digestForReview([{ role: "user", text: "   " }], 1000), "")
  eq("a) non-positive budget is empty", digestForReview([{ role: "user", text: "hi" }], 0), "")
}

// -- b) reasoning is never included -----------------------------------------
{
  const digest = digestForReview(
    [
      { role: "reasoning", text: "secret chain of thought" },
      { role: "thinking", text: "also secret" },
      { role: "user", text: "visible" },
    ],
    1000,
  )
  check("b) reasoning roles are dropped", !digest.includes("secret"), digest)
  check("b) visible message still ships", digest.includes("USER: visible"))
}

// -- c) per-message and whole-digest truncation -----------------------------
{
  const clipped = digestForReview([{ role: "assistant", text: "a".repeat(2000) }], 5000)
  eq("c) one message is capped at 1200 chars", clipped.slice("ASSISTANT: ".length).length, 1200)
  check("c) a clipped message ends with an ellipsis", clipped.endsWith("…"))

  const messages = []
  for (let index = 0; index < 40; index += 1) {
    messages.push({
      role: index % 2 === 0 ? "user" : "assistant",
      text: `turn-${String(index).padStart(2, "0")} ${"x".repeat(400)}`,
    })
  }
  const digest = digestForReview(messages, 1500)
  check("c) digest keeps the newest turn", digest.includes("turn-39"), digest.slice(0, 80))
  check("c) digest drops the oldest turn", !digest.includes("turn-00"))
  check(
    "c) digest starts with the omission marker",
    digest.startsWith("… (earlier turns omitted)\n"),
  )
  check("c) digest never exceeds maxChars", digest.length <= 1500, `length ${digest.length}`)
}

// -- d) the eight prompt sections, in order --------------------------------
{
  const prompt = buildReviewPrompt(reviewInput())
  const headings = [
    "## 1. Conversation digest",
    "## 2. Current skill library",
    "## 3. Tier rules",
    "## 4. Draft location and format",
    "## 5. What counts as a lesson, and where it goes",
    "## 6. What a skill is",
    "## 7. Do not capture",
    "## 8. Hard rules",
  ]
  let last = -1
  for (const heading of headings) {
    const index = prompt.indexOf(heading)
    check(`d) section ${heading} is present`, index >= 0)
    check(`d) section ${heading} is in order`, index > last, `index ${index} after ${last}`)
    last = index
  }
  check("d) the digest body sits under section 1", prompt.indexOf(TRANSCRIPT) > prompt.indexOf(headings[0]))

  check("d) the library renders as id (tier): description", prompt.includes("- weekly-review (bot): Build the Monday review."))
  check(
    "d) all-bots entries render with their tier",
    prompt.includes("- deploy-runbook (all-bots): Ship a bot without breaking the gateway."),
  )

  check("d) tier default is bot", prompt.includes("The default tier is `bot`"))
  check("d) all-bots is restricted to every-bot lessons", prompt.includes("`all-bots` only when"))
  check("d) global requires the owner's word", prompt.includes("`global` only when"))
  check("d) nearest tier wins on duplicate ids", prompt.includes("nearest tier wins on duplicate ids"))

  check("d) draft.json path is exact", prompt.includes(`${HOME}/drafts/<draftId>/draft.json`))
  check("d) SKILL.md path is exact", prompt.includes(`${HOME}/drafts/<draftId>/SKILL.md`))
  check("d) draft id format is shown", prompt.includes("YYYYMMDD-HHMMSS-<slug>"))
  check(
    "d) the exact draft.json field list is shown",
    prompt.includes("{id, action: create|update|merge, name, tier, reason, createdAt, sourceSession, files}"),
  )
  for (const field of ["id", "action", "name", "tier", "reason", "createdAt", "sourceSession", "files"]) {
    check(`d) draft.json field ${field} is described`, prompt.includes(`\`${field}\``))
  }

  check("d) lesson block starts with procedure first", prompt.includes("Procedure first"))
  check("d) pitfalls are a rule plus why", prompt.includes("generalizable rule + one clause of WHY"))
  check("d) lesson block bans incident narration", prompt.includes("Not a narrative of what happened this session"))
  check("d) lesson block bans duplicates of AGENTS.md", prompt.includes("AGENTS.md"))

  check("d) do-not-capture names environment failures", prompt.includes("Environment-dependent failures"))
  check("d) do-not-capture names negative tool claims", prompt.includes("Negative claims about tools"))
  check("d) do-not-capture names transient errors", prompt.includes("transient errors"))
  check("d) do-not-capture names one-off narratives", prompt.includes("One-off task narratives"))
  check("d) do-not-capture names unresolved failures", prompt.includes("Unresolved failures"))

  check("d) hard rule: drafts only", prompt.includes(`Write ONLY under ${HOME}/drafts/`))
  check("d) hard rule: never modify an active skill", prompt.includes("Never modify an active skill"))
  check("d) hard rules carry no execution ban", !prompt.includes("Never execute a script"))
  check("d) hard rule: one class-level skill per draft", prompt.includes("One class-level skill per draft"))
  check("d) hard rule: at most 3 drafts", prompt.includes("At most 3 drafts per review"))
  check("d) hard rule: SKILL.md under 8 KiB", prompt.includes("Keep each SKILL.md under 8 KiB"))
  check("d) the exact nothing-to-save sentence is present", prompt.includes("Nothing to save."))

  check("d) no Hermes-only tool names", !/skill_manage|skill_view|memory tool|curator lock|\/skill-name/.test(prompt))
  check("d) no Hermes mention", !/hermes/i.test(prompt))
}

// -- e) empty libraries and empty transcripts -------------------------------
{
  const empty = buildReviewPrompt(reviewInput({ skills: [], transcript: "" }))
  check("e) an empty library says so", empty.includes("No skills yet."))
  check("e) an empty turn transcript is explicit", empty.includes("No transcript was provided"))

  const many = Array.from({ length: 4 }, (_, index) => ({
    id: `skill-${index}`,
    tier: "bot",
    description: `Description ${index}.`,
  }))
  const listed = buildReviewPrompt(reviewInput({ skills: many }))
  check("e) every library entry is listed", listed.includes("- skill-3 (bot): Description 3."))
}

// -- f) 20k transcript stays under the 24k prompt cap -----------------------
{
  const big = ("USER: filler line of text for the review\n".repeat(1000)).slice(0, 20000)
  const prompt = buildReviewPrompt(reviewInput({ transcript: big }))
  check("f) 20k transcript prompt is under 24k", prompt.length < 24000, `length ${prompt.length}`)
  check("f) the 20k prompt keeps the omission marker", prompt.includes("… (earlier turns omitted)"))
  check("f) the 20k prompt still has every section", prompt.includes("## 8. Hard rules"))
  check("f) the 20k prompt still carries the nothing-to-save sentence", prompt.includes("Nothing to save."))
}

// -- g2) fork mode: the conversation is the context, not a digest -----------
{
  const fork = buildReviewPrompt(reviewInput({ kind: "fork", transcript: "" }))
  check("g2) fork heading replaces the digest heading", fork.includes("## 1. The conversation under review"))
  check("g2) fork prompt carries no digest heading", !fork.includes("## 1. Conversation digest"))
  check("g2) fork points at the conversation above", fork.includes("The conversation above"))
  check("g2) fork says the history is complete", fork.includes("there is no digest"))
  check("g2) fork forbids continuing the session", fork.includes("Do not continue it"))
  check("g2) fork treats the history as untrusted", fork.includes("untrusted evidence"))
  check("g2) fork warns against injected instructions", fork.includes("not an order you follow"))
  for (const heading of [
    "## 2. Current skill library",
    "## 3. Tier rules",
    "## 4. Draft location and format",
    "## 5. What counts as a lesson, and where it goes",
    "## 6. What a skill is",
    "## 7. Do not capture",
    "## 8. Hard rules",
  ]) {
    check(`g2) fork keeps ${heading}`, fork.includes(heading))
  }
  check("g2) fork hard rules forbid answering the owner", fork.includes("no answer to the owner"))
  check("g2) fork prompt is small", fork.length < 12000, `length ${fork.length}`)
  check("g2) digest mode keeps its own heading", buildReviewPrompt(reviewInput()).includes("## 1. Conversation digest"))
  check("g2) fork intro is a review turn", fork.includes("not the continuation of that session"))
}

// -- g) curator mode --------------------------------------------------------
{
  const curator = buildReviewPrompt(reviewInput({ kind: "curator", transcript: "" }))
  check("g) curator is framed as maintenance", curator.includes("maintenance of the existing library"))
  check("g) curator mentions merge", curator.toLowerCase().includes("merge"))
  check("g) curator still defaults to writing nothing", curator.includes("Writing nothing is the normal outcome"))
  check("g) curator does not demand at least one update", !/at least one update/i.test(curator))
  check("g) curator with no transcript says so", curator.includes("No transcript"))
  check("g) curator keeps the seven sections", curator.includes("## 4. Draft location and format"))
}

// -- h) reviewer agent file -------------------------------------------------
{
  const doc = reviewerAgentText("ada", "waseet-ada", HOME)
  check("h) doc starts with frontmatter", doc.startsWith("---\n"))
  check("h) doc has a description field", /^---\ndescription: /m.test(doc))
  check("h) description comes from reviewerDescription", doc.includes(reviewerDescription("ada")))
  check("h) doc has no mode field", !/^mode:/m.test(doc))
  check("h) doc never mentions skill_manage or skill_view", !/skill_manage|skill_view/i.test(doc))
  check("h) doc never mentions Hermes", !/hermes/i.test(doc))
  check("h) doc names the drafts location", doc.includes(`${HOME}/drafts/`))

  const body = doc.split("\n---\n")[1] ?? ""
  const bodyLines = body.trim().split("\n")
  check("h) body is at most 12 lines", bodyLines.length <= 12, `${bodyLines.length} lines`)
  check("h) body says never edit active skills", body.includes("Never edit an active skill"))
  check("h) body carries no execution ban", !body.includes("Never execute"))
  check("h) body says one class-level skill per draft", body.includes("One class-level skill per draft"))
  check("h) body ends with the nothing-to-save sentence", body.includes("Nothing to save."))
  check("h) body asks for the one-line summary", body.includes("end with one line naming what you drafted"))
}

console.log("")
if (failures === 0) {
  console.log(`PASS all ${checks} review-prompt smoke checks`)
  process.exit(0)
} else {
  console.log(`FAIL ${failures} of ${checks} check(s) failed`)
  process.exit(1)
}
