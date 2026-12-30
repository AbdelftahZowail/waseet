/**
 * Acceptance smoke test for the bot bus (src/core/bus.ts) and its context-only
 * notes (store + turn block).
 *
 *   node scripts/bus-smoke.mjs      (from the repo root, or anywhere)
 *
 * No engine, no network: the bus takes its world as four callbacks, so this
 * test supplies fakes. Drafts of the real turn block come from the same
 * composer the gateway uses.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Store } from "../dist/core/store.js"
import { BotBus } from "../dist/core/bus.js"
import { composeTurnBlock } from "../dist/core/context.js"

let failures = 0
function check(name, ok, detail) {
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

const root = mkdtempSync(join(tmpdir(), "waseet-bus-smoke-"))
const store = Store.open(join(root, "waseet.db"))

try {
  for (const name of ["alpha", "beta", "gamma"]) store.botAdd(name)
  store.currentBindingSet("alpha", "ses_alpha", "anchor")
  store.currentBindingSet("beta", "ses_beta", "anchor")
  // gamma is deliberately unbound: context notes must still reach it.

  // -------------------------------------------------------------------------
  // notes: queued for the next turn, taken once, oldest first
  // -------------------------------------------------------------------------
  store.noteAdd("alpha", "beta", "first")
  store.noteAdd("alpha", "gamma", "second")
  store.noteAdd("alpha", "beta", "third")

  const firstTake = store.noteTake("alpha", 2)
  check(
    "notes come back oldest first",
    firstTake.map((n) => n.text).join(",") === "first,second",
    JSON.stringify(firstTake),
  )
  check("notes name their sender", firstTake[1]?.from_bot === "gamma")
  const secondTake = store.noteTake("alpha", 2)
  check("taking clears only what was taken", secondTake.length === 1 && secondTake[0].text === "third")
  check("a drained queue is empty", store.noteTake("alpha").length === 0)

  // -------------------------------------------------------------------------
  // the turn block carries notes privately, never in a group
  // -------------------------------------------------------------------------
  const base = {
    channelCard: "telegram · private chat",
    roomPolicy: "",
    now: new Date("2026-12-06T12:00:00Z"),
    memory: "- a fact",
    journal: "## 2026-12-06\n- something",
    notes: ["from beta: the deploy is done"],
    budgets: { memory: 500, journal: 500 },
  }
  const priv = composeTurnBlock({ ...base, audience: "private" })
  check("private turn block shows notes", priv.includes("notes:") && priv.includes("from beta: the deploy is done"), priv)
  const group = composeTurnBlock({ ...base, audience: "group" })
  check("group turn block drops notes", !group.includes("notes:") && !group.includes("deploy is done"), group)
  check("group turn block drops memory too", !group.includes("a fact"), group)
  check("no notes means no notes line", !composeTurnBlock({ ...base, notes: [], audience: "private" }).includes("notes:"))

  // -------------------------------------------------------------------------
  // bus: tell / ask / context — no guards, no caps
  // -------------------------------------------------------------------------
  const prompts = []
  const notes = []
  const bus = new BotBus({
    getBot: (name) => (["alpha", "beta", "gamma", "delta"].includes(name) ? { name } : null),
    getCurrentBinding: (name) =>
      name === "alpha"
        ? { session_id: "ses_alpha" }
        : name === "beta"
          ? { session_id: "ses_beta" }
          : name === "delta"
            ? { session_id: "ses_delta" }
            : null,
    prompt: (sessionID, text, delivery) => {
      prompts.push({ sessionID, text, delivery })
      return Promise.resolve()
    },
    noteAdd: (toBot, from, text) => notes.push({ toBot, from, text }),
  })

  const tell = await bus.deliver({ fromBot: "alpha", fromSession: "ses_alpha", toBot: "beta", text: "build done", mode: "tell" })
  check(
    "tell is accepted at hop 0 with a chainId",
    tell.ok === true && typeof tell.chainId === "string" && tell.chainId !== "" && tell.hop === 0,
    JSON.stringify(tell),
  )
  check("tell wakes the target session once", prompts.length === 1 && prompts[0].sessionID === "ses_beta")
  check("tell carries the [bot-message] envelope", String(prompts[0]?.text).startsWith("[bot-message] from: alpha"))
  check("tell carries mode: tell — no reply owed", String(prompts[0]?.text).includes("mode: tell — no reply owed"))
  check("tell carries the body", String(prompts[0]?.text).endsWith("\n\nbuild done"))

  const ask = await bus.deliver({ fromBot: "beta", fromSession: "ses_beta", toBot: "alpha", text: "which port?", mode: "ask", expecting: "one number" })
  check("ask is accepted", ask.ok === true, JSON.stringify(ask))
  check(
    "ask owes a reply",
    String(prompts[1]?.text).includes("mode: ask — reply owed: one number"),
    String(prompts[1]?.text),
  )
  check("ask carries the body", String(prompts[1]?.text).endsWith("\n\nwhich port?"))

  const beforeContext = prompts.length
  const ctx = await bus.deliver({ fromBot: "alpha", fromSession: "ses_alpha", toBot: "gamma", text: "FYI only", mode: "context" })
  check("context is accepted without a live session", ctx.ok === true, JSON.stringify(ctx))
  check("context does not wake anyone", prompts.length === beforeContext, `${prompts.length} prompts`)
  check(
    "context queues a note instead",
    notes.length === 1 && notes[0].toBot === "gamma" && notes[0].from === "alpha" && notes[0].text === "FYI only",
    JSON.stringify(notes),
  )

  const beforeSelf = prompts.length
  const self = await bus.deliver({ fromBot: "alpha", fromSession: "ses_alpha", toBot: "alpha", text: "hi", mode: "tell" })
  check("a bot may message itself", self.ok === true, JSON.stringify(self))
  check(
    "a self-message still wakes the session",
    prompts.length === beforeSelf + 1 && prompts.at(-1)?.sessionID === "ses_alpha",
  )

  const ghost = await bus.deliver({ fromBot: "alpha", toBot: "nobody", text: "hi", mode: "tell" })
  check("an unknown bot is refused", ghost.ok === false && ghost.error === "no such bot", JSON.stringify(ghost))

  const unbound = await bus.deliver({ fromBot: "alpha", toBot: "gamma", text: "hi", mode: "tell" })
  check(
    "tell to an unbound bot is refused",
    unbound.ok === false && unbound.error === "bot has no session",
    JSON.stringify(unbound),
  )

  const long = "L".repeat(20_000)
  const longSend = await bus.deliver({ fromBot: "alpha", fromSession: "ses_alpha", toBot: "beta", text: long, mode: "tell" })
  check("a text over 16k is accepted", longSend.ok === true, JSON.stringify(longSend))
  const longPrompt = String(prompts.at(-1)?.text)
  check(
    "a long text is passed through untruncated",
    longPrompt.endsWith(long) && !longPrompt.includes("[truncated]"),
    `${longPrompt.length} chars`,
  )

  const askA = await bus.deliver({ fromBot: "alpha", fromSession: "ses_alpha", toBot: "beta", text: "same question", mode: "ask", expecting: "yes" })
  const askB = await bus.deliver({ fromBot: "alpha", fromSession: "ses_alpha", toBot: "beta", text: "same question", mode: "ask", expecting: "yes" })
  check("the same ask twice both deliver", askA.ok === true && askB.ok === true, JSON.stringify({ askA, askB }))

  let rapid = 0
  for (let i = 0; i < 20; i += 1) {
    const result = await bus.deliver({ fromBot: "alpha", fromSession: "ses_alpha", toBot: "beta", text: `burst ${i}`, mode: "tell" })
    if (result.ok) rapid += 1
  }
  check("20 rapid sends all deliver", rapid === 20, `${rapid}/20`)

  // A relay continues the chain recorded on the target session; there is no
  // maximum hop, so it reaches hop 4 (and beyond) with ok:true.
  const first = await bus.deliver({ fromBot: null, toBot: "delta", text: "hop 0", mode: "tell" })
  const chainId = first.ok === true ? first.chainId : null
  let hop = first.ok === true ? first.hop : -1
  for (let i = 1; i <= 4 && hop < 4; i += 1) {
    const next = await bus.deliver({ fromBot: "delta", fromSession: "ses_delta", toBot: "delta", text: `hop ${i}`, mode: "tell" })
    if (next.ok !== true || next.chainId !== chainId) break
    hop = next.hop
  }
  check("a chain relay has no hop limit", hop >= 4, `hop ${hop}`)
} finally {
  store.close()
  rmSync(root, { recursive: true, force: true })
}

console.log("")
if (failures === 0) {
  console.log("PASS all bus smoke checks")
  process.exit(0)
}
console.log(`FAIL ${failures} check(s) failed`)
process.exit(1)
