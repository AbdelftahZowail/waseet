/**
 * Acceptance smoke test for src/adapters/kit.ts.
 *
 *   node scripts/kit-smoke.mjs      (from the repo root, or anywhere)
 *
 * Pure checks only — no network, no platform calls. Prints one PASS/FAIL line
 * per check and exits non-zero if anything fails.
 */

import {
  contractTest,
  fallbackPrompt,
  planOut,
  splitForCaps,
} from "../src/adapters/kit.ts"

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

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

/** Whitespace-normalized text, for "content preserved modulo separators". */
function normalize(text) {
  return text.replace(/\s+/g, " ").trim()
}

const chunkCaps = (chunks, maxLen) => chunks.every((chunk) => chunk.length <= maxLen)

// ===========================================================================
// a) splitForCaps
// ===========================================================================

eq("a) short text is one chunk", splitForCaps("hello there", 4096), ["hello there"])
eq("a) empty text yields one empty chunk", splitForCaps("", 4096), [""])

const sentences = Array.from(
  { length: 400 },
  (_, i) => `Sentence number ${String(i).padStart(3, "0")} sits right here. `,
).join("")
const longText = sentences.slice(0, 9000)
check("a) long fixture is 9000 chars", longText.length === 9000)

const longChunks = splitForCaps(longText, 4096)
eq("a) 9000 chars at maxLen 4096 is 3 chunks", longChunks.length, 3)
check(
  "a) every long chunk fits maxLen",
  chunkCaps(longChunks, 4096),
  longChunks.map((c) => c.length).join(","),
)
check(
  "a) long chunk concatenation preserves content",
  normalize(longChunks.join("")) === normalize(longText),
)
check(
  "a) chunks never start mid-sentence-gap",
  longChunks.every((chunk) => chunk.trimStart() === chunk),
)

const noBreaks = Array.from({ length: 1200 }, () => "wordword").join(" ")
const noBreakChunks = splitForCaps(noBreaks, 500)
check(
  "a) no-sentence-break text fits maxLen",
  chunkCaps(noBreakChunks, 500),
  noBreakChunks.map((c) => c.length).join(","),
)
check(
  "a) no-sentence-break text keeps words whole",
  noBreakChunks.every((chunk) => chunk.trim().split(" ").every((word) => word === "wordword")),
)
check(
  "a) no-sentence-break text preserves content",
  normalize(noBreakChunks.join("")) === normalize(noBreaks),
)

const token = "x".repeat(6000)
const tokenChunks = splitForCaps(token, 4096)
eq("a) unbroken 6000-char token hard-cuts to 2 chunks", tokenChunks.length, 2)
check("a) hard cut fits maxLen", chunkCaps(tokenChunks, 4096))
eq("a) hard cut loses nothing", tokenChunks.join(""), token)

// ===========================================================================
// b) planOut + fallbackPrompt
// ===========================================================================

const caps = {
  edit: true,
  buttons: true,
  threads: false,
  files: false,
  typing: false,
  maxLen: 4096,
  markdown: "full",
}

const withButtons = {
  text: "pick one",
  buttons: [
    { label: "Approve", value: "approve" },
    { label: "Reject", value: "reject" },
  ],
}

eq("b) editable caps keep canEdit", planOut(withButtons, caps).canEdit, true)
eq("b) buttons survive when supported", planOut(withButtons, caps).buttons, withButtons.buttons)
eq("b) text is split to caps.maxLen", planOut(withButtons, caps).chunks, ["pick one"])

const noEdit = planOut(withButtons, { ...caps, edit: false })
eq("b) no edit cap disables canEdit", noEdit.canEdit, false)

const noButtons = planOut(withButtons, { ...caps, buttons: false })
eq("b) no buttons cap drops buttons", noButtons.buttons, null)
eq("b) dropped buttons leave text intact", noButtons.chunks, ["pick one"])

const splitPlan = planOut({ text: sentences.slice(0, 4000) }, { ...caps, maxLen: 512 })
check("b) planOut splits long text to caps.maxLen", splitPlan.chunks.length > 1)
check("b) planOut chunks fit caps.maxLen", chunkCaps(splitPlan.chunks, 512))
check(
  "b) dropped buttons fall back to a numbered prompt",
  fallbackPrompt(withButtons.buttons).startsWith("Reply with 1 to Approve"),
)

const prompt = fallbackPrompt(withButtons.buttons)
const promptLines = prompt.split("\n")
eq("b) fallback prompt has one line per button", promptLines.length, 2)
check("b) fallback prompt numbers 1", /^Reply with 1 to /.test(promptLines[0]), promptLines[0])
check("b) fallback prompt numbers 2", /^Reply with 2 to /.test(promptLines[1]), promptLines[1])
check("b) fallback prompt carries labels", prompt.includes("Approve") && prompt.includes("Reject"))
eq("b) empty fallback prompt", fallbackPrompt([]), "")

// ===========================================================================
// c) contractTest
// ===========================================================================

function makeAdapter(overrides = {}) {
  const { caps: capOverrides, ...rest } = overrides
  return {
    id: "fake",
    caps: { ...caps, buttons: true, files: true, typing: true, ...capOverrides },
    start: async () => {},
    stop: async () => {},
    send: async () => ({ ok: true }),
    edit: async () => {},
    remove: async () => {},
    ...rest,
  }
}

const good = contractTest(makeAdapter())
eq("c) minimal fake adapter passes", good.pass, true)
eq("c) minimal fake adapter has no failures", good.failures, [])

const badShape = [
  ["maxLen 10", makeAdapter({ caps: { maxLen: 10 } }), "maxLen"],
  [
    "missing send",
    (() => {
      const { send, ...rest } = makeAdapter()
      return rest
    })(),
    "missing required method: send",
  ],
  [
    "react without caps.buttons",
    makeAdapter({ caps: { buttons: false }, react: async () => {} }),
    "caps.buttons",
  ],
  ["uppercase id", makeAdapter({ id: "Fake" }), "id"],
]

for (const [label, adapter, needle] of badShape) {
  const result = contractTest(adapter)
  eq(`c) ${label} fails`, result.pass, false)
  check(
    `c) ${label} reports ${needle}`,
    result.failures.some((failure) => failure.includes(needle)),
    JSON.stringify(result.failures),
  )
}

// Optional methods are fine when their cap is on.
eq(
  "c) gated optional methods accepted",
  contractTest(makeAdapter({ react: async () => {}, fetchFile: async () => new Blob([]), typing: async () => {} }))
    .pass,
  true,
)
eq(
  "c) non-function optional method fails",
  contractTest(makeAdapter({ typing: "yes" })).failures.includes(
    "optional method typing must be a function when present",
  ),
  true,
)
eq(
  "c) optional keyboards/progressLog caps pass the contract",
  contractTest(makeAdapter({ caps: { keyboards: true, progressLog: true } })).pass,
  true,
)

// Shared progress-log message fields are additive to OutMessage/EditOptions.
const progressOut = {
  text: "log",
  blocks: [{ kind: "thought", text: "log" }],
  buttonRows: [[{ label: "⏹ Stop", value: "cmd:stop:s" }]],
  silent: true,
}
eq("b) planOut still splits a progress-log OutMessage", planOut(progressOut, caps).chunks, ["log"])

// ---------------------------------------------------------------------------

console.log("")
if (failures === 0) {
  console.log("PASS all kit smoke checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
