/**
 * Acceptance smoke test for src/core/render.ts (StreamRenderer).
 *
 *   node scripts/render-smoke.mjs      (from the repo root, or anywhere)
 *
 * No live engine, no network: every case feeds a synthetic
 * `AsyncIterable<EngineEvent>` into an inline fake adapter that records each
 * call. Prints one PASS/FAIL line per check and exits non-zero on any failure.
 *
 * The renderer imports runtime helpers from `../adapters/kit.js` (NodeNext
 * source style), so this script installs a same-process resolve hook mapping
 * `.js` specifiers back to their `.ts` sources before importing the renderer.
 * Nothing is written to disk.
 */

import { registerHooks } from "node:module"
import { setTimeout as delay } from "node:timers/promises"

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (err) {
      if (specifier.endsWith(".js") && context.parentURL !== undefined) {
        const source = new URL(specifier.slice(0, -".js".length) + ".ts", context.parentURL)
        return nextResolve(source.href, context)
      }
      throw err
    }
  },
})

const { StreamRenderer, TOOL_LINE_SLOT } = await import("../src/core/render.ts")
const { blocksToTelegramHtml } = await import("../src/adapters/telegram/format.ts")

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0
const unhandled = []

process.on("unhandledRejection", (reason) => {
  unhandled.push(reason)
  failures += 1
  console.log(`FAIL unhandled rejection: ${String(reason)}`)
})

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

const SID = "ses_render_smoke"
const ROOM = { adapter: "fake", channelRef: "chat-1", kind: "dm" }

const baseCaps = {
  edit: true,
  buttons: true,
  threads: false,
  files: false,
  typing: false,
  maxLen: 4096,
  markdown: "full",
}

/**
 * Inline adapter implementing the kit `Adapter` shape. `caps` is what the
 * renderer sees; `messages` mirrors platform state so tests can assert on the
 * *current* text of each message, not just the calls.
 */
function makeAdapter(capsOverrides = {}) {
  const caps = { ...baseCaps, ...capsOverrides }
  const calls = []
  const messages = []
  let nextId = 0

  const adapter = {
    id: "fake",
    caps,
    start: async () => {},
    stop: async () => {},
    send: async (_room, out) => {
      calls.push({
        method: "send",
        text: out.text,
        buttons: out.buttons,
        buttonRows: out.buttonRows,
        blocks: out.blocks,
        silent: out.silent,
      })
      const ref = { id: `msg_${++nextId}` }
      messages.push({
        ref,
        text: out.text,
        buttons: out.buttons,
        buttonRows: out.buttonRows,
        blocks: out.blocks,
        silent: out.silent,
      })
      return { ok: true, ref }
    },
    edit: async (_room, ref, text, opts) => {
      calls.push({ method: "edit", ref, text, opts })
      const target = messages.find((message) => message.ref.id === ref.id)
      if (target !== undefined) {
        target.text = text
        target.buttons = undefined
        target.buttonRows = opts?.buttonRows
        target.blocks = opts?.blocks
      }
    },
    remove: async (_room, ref) => {
      calls.push({ method: "remove", ref })
      const index = messages.findIndex((message) => message.ref.id === ref?.id)
      if (index >= 0) messages.splice(index, 1)
    },
  }

  if (caps.typing) {
    adapter.typing = async (_room, on) => {
      calls.push({ method: "typing", on })
    }
  }

  return { adapter, calls, messages }
}

// Event constructors ---------------------------------------------------------

let eventSeq = 0
function event(type, data) {
  eventSeq += 1
  return { type, id: `evt_${eventSeq}`, created: Date.now(), data }
}

function started(sid = SID) {
  return event("session.text.started", {
    sessionID: sid,
    assistantMessageID: "msg_assistant_1",
    ordinal: 1,
  })
}

function delta(text, sid = SID) {
  return event("session.text.delta", {
    sessionID: sid,
    assistantMessageID: "msg_assistant_1",
    ordinal: 1,
    delta: text,
  })
}

function succeeded(sid = SID) {
  return event("session.execution.succeeded", { sessionID: sid })
}

function failed(message) {
  return event("session.execution.failed", {
    sessionID: SID,
    error: { type: "provider", message },
  })
}

function permissionAsked(id) {
  return event("permission.asked", {
    id,
    sessionID: SID,
    action: "bash",
    resources: ["rm -rf /tmp/waseet-render-smoke"],
    message: "Allow this command?",
    metadata: {},
  })
}

/** Synthetic gap marker — no `id`/`created` on this variant by design. */
function reconnected(afterMs = 42) {
  return { type: "stream.reconnected", data: { afterMs } }
}

async function* sourceOf(...events) {
  for (const item of events) yield item
}

/** Run a whole fixture and hand back the handle + fake adapter records. */
async function runTurn(caps, events, opts = {}) {
  const fake = makeAdapter(caps)
  if (opts.tamper !== undefined) opts.tamper(fake.adapter)
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, ...(opts.renderer ?? {}) })
  const handle = renderer.render(SID, sourceOf(...events), ROOM)
  await handle.done
  return { ...fake, handle }
}

const pushCalls = (calls) => calls.filter((call) => call.method === "send" || call.method === "edit")
const finalText = (messages) => messages.map((message) => message.text).join("")

// ===========================================================================
// a) streaming deltas: one send + edits (edit cap), append only without
// ===========================================================================

const chunksABCD = ["Hel", "lo ", "wor", "ld"]

{
  const { calls, messages } = await runTurn({ edit: true }, [
    started(),
    ...chunksABCD.map((chunk) => delta(chunk)),
    succeeded(),
  ])

  const sends = calls.filter((call) => call.method === "send")
  const edits = calls.filter((call) => call.method === "edit")
  eq("a) edit cap: exactly one send", sends.length, 1)
  check("a) edit cap: at least one edit", edits.length >= 1, `edits=${edits.length}`)
  eq("a) edit cap: final message is the complete text", messages.map((m) => m.text), ["Hello world"])
  eq("a) edit cap: no duplicated text", finalText(messages), "Hello world")
}

{
  const { calls, messages } = await runTurn({ edit: false }, [
    started(),
    ...chunksABCD.map((chunk) => delta(chunk)),
    succeeded(),
  ])

  const edits = calls.filter((call) => call.method === "edit")
  eq("a) no edit cap: zero edit calls", edits.length, 0)
  check(
    "a) no edit cap: sends only",
    calls.every((call) => call.method === "send"),
    calls.map((call) => call.method).join(","),
  )
  eq("a) no edit cap: appended messages form the complete text", finalText(messages), "Hello world")
}

// ===========================================================================
// b) throttle: 8 rapid deltas collapse into few pushes, content stays exact
// ===========================================================================

{
  const letters = ["a", "b", "c", "d", "e", "f", "g", "h"]
  const { calls, messages } = await runTurn(
    { edit: true },
    [started(), ...letters.map((letter) => delta(letter)), succeeded()],
    { renderer: { throttleMs: 50 } },
  )

  const pushes = pushCalls(calls)
  check("b) throttled pushes stay <= 4", pushes.length <= 4, `pushes=${pushes.length}`)
  check("b) throttling collapses per-delta pushes", pushes.length < letters.length, `pushes=${pushes.length}`)
  eq("b) throttled content is exact", finalText(messages), "abcdefgh")
}

// ===========================================================================
// c) 9000 chars at maxLen 4096 with edit cap → 3 messages, exact concat
// ===========================================================================

const sentence = "The quick brown fox jumps over the lazy dog. "
const longText = sentence.repeat(Math.ceil(9000 / sentence.length)).slice(0, 9000)

{
  check("c) fixture is exactly 9000 chars", longText.length === 9000, `len=${longText.length}`)
  const { messages } = await runTurn(
    { edit: true, maxLen: 4096 },
    [started(), delta(longText), succeeded()],
  )

  eq("c) 9000 chars at maxLen 4096 is 3 messages", messages.length, 3)
  check(
    "c) every message fits maxLen",
    messages.every((message) => message.text.length <= 4096),
    messages.map((message) => message.text.length).join(","),
  )
  eq("c) message concatenation equals the original", finalText(messages), longText)
}

// ===========================================================================
// d) permission.asked: buttons with the ask id; numbered fallback without
// ===========================================================================

{
  const seen = []
  const { calls, messages } = await runTurn(
    { buttons: true },
    [permissionAsked("prq_smoke_1"), succeeded()],
    { renderer: { onPermissionAsk: (ask, replyHint) => seen.push({ ask, replyHint }) } },
  )

  eq("d) buttons cap: one approval message", messages.length, 1)
  check("d) approval text names the action", messages[0].text.includes("Approval needed:"), messages[0].text)
  check("d) approval text shows the command", messages[0].text.includes("rm -rf /tmp/waseet-render-smoke"), messages[0].text)
  eq("d) approval buttons carry the ask id", messages[0].buttons, [
    { label: "Approve", value: "approve:prq_smoke_1" },
    { label: "Deny", value: "deny:prq_smoke_1" },
  ])
  eq("d) onPermissionAsk fires once", seen.length, 1)
  eq("d) onPermissionAsk gets the ask", seen[0]?.ask?.id, "prq_smoke_1")
  check(
    "d) onPermissionAsk reply hint names both tokens",
    seen[0]?.replyHint?.includes("approve:prq_smoke_1") && seen[0]?.replyHint?.includes("deny:prq_smoke_1"),
    seen[0]?.replyHint,
  )
  check(
    "d) buttons cap: no numbered fallback text",
    !calls.some((call) => typeof call.text === "string" && call.text.includes("Reply with 1 to Approve")),
  )
}

{
  const { messages } = await runTurn(
    { buttons: false },
    [permissionAsked("prq_smoke_2"), succeeded()],
  )

  const text = messages.map((message) => message.text).join("\n")
  check("d) no buttons cap: numbered fallback present", text.includes("Reply with 1 to Approve") && text.includes("Reply with 2 to Deny"), text)
  check(
    "d) no buttons cap: no button payload",
    messages.every((message) => message.buttons === undefined),
    JSON.stringify(messages.map((message) => message.buttons)),
  )
}

// ===========================================================================
// e) execution.failed with no deltas → the warning line
// ===========================================================================

{
  const { messages } = await runTurn({}, [started(), failed("provider exploded")])
  eq("e) failed turn with no text sends one warning line", messages.length, 1)
  eq("e) warning line names the failure", messages[0].text, "⚠ turn failed: provider exploded")
}

// ===========================================================================
// f) typing indicator follows caps.typing
// ===========================================================================

{
  const { calls } = await runTurn({ typing: true }, [started(), delta("hi"), succeeded()])
  const typing = calls.filter((call) => call.method === "typing")
  eq("f) typing cap: on then off", typing.map((call) => call.on), [true, false])

  const order = calls.map((call) => call.method)
  check(
    "f) typing on precedes sends and off follows them",
    order[0] === "typing" && order[order.length - 1] === "typing",
    order.join(","),
  )
}

{
  const { calls } = await runTurn({ typing: false }, [started(), delta("hi"), succeeded()])
  eq("f) no typing cap: zero typing calls", calls.filter((call) => call.method === "typing").length, 0)
}

// ===========================================================================
// g) abort mid-stream settles without throwing
// ===========================================================================

{
  async function* endless() {
    yield started()
    for (let index = 0; index < 1000; index += 1) {
      yield delta(`chunk-${index} `)
      await delay(5)
    }
  }

  const fake = makeAdapter({ typing: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, firstPaintMs: 0 })
  const handle = renderer.render(SID, endless(), ROOM)

  await delay(25)
  handle.abort()
  const settled = await Promise.race([
    handle.done.then(() => "resolved"),
    delay(1000).then(() => "timeout"),
  ])
  eq("g) abort settles done", settled, "resolved")
  check("g) abort is idempotent", (() => {
    handle.abort()
    return true
  })())
  await delay(30)
}

// ===========================================================================
// h) adapter delivery failure is logged, never fatal (§3 outbound contract)
// ===========================================================================

{
  const fake = makeAdapter({ edit: true })
  fake.adapter.send = async () => {
    throw new Error("boom: platform down")
  }
  const warnings = []
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    log: { warn: (message) => warnings.push(message), error: (message) => warnings.push(message) },
  })
  const handle = renderer.render(SID, sourceOf(started(), delta("hello"), succeeded()), ROOM)

  let rejection = null
  try {
    await handle.done
  } catch (err) {
    rejection = err
  }
  check("h) an outbound failure never rejects the turn", rejection === null, String(rejection))
  check(
    "h) the failed send is logged (with retries)",
    warnings.some((line) => line.includes("boom: platform down")),
    warnings.join(" | ").slice(0, 160),
  )
  eq("h) nothing was delivered", fake.messages.length, 0)
}

// ===========================================================================
// i) one renderer instance serves sequential turns without state bleed
// ===========================================================================

{
  const OTHER = "ses_render_smoke_2"
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, firstPaintMs: 0 })

  const first = renderer.render(SID, sourceOf(started(), delta("first"), succeeded()), ROOM)
  await first.done
  const second = renderer.render(
    OTHER,
    sourceOf(started(OTHER), delta("second", OTHER), succeeded(OTHER)),
    ROOM,
  )
  await second.done

  eq("i) reused renderer keeps turns isolated", fake.messages.map((message) => message.text), [
    "first",
    "second",
  ])
}

// ===========================================================================
// j) text(): "" before the first flush, delivered content afterwards
// ===========================================================================

{
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, firstPaintMs: 0 })
  const handle = renderer.render(
    SID,
    sourceOf(started(), delta("Hello "), delta("world"), succeeded()),
    ROOM,
  )
  eq("j) text() is empty before the first flush", handle.text(), "")
  await handle.done
  eq("j) text() returns the delivered content", handle.text(), "Hello world")
  eq("j) text() matches what the adapter received", handle.text(), finalText(fake.messages))
}

{
  const fake = makeAdapter({ edit: false })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, firstPaintMs: 0 })
  const handle = renderer.render(
    SID,
    sourceOf(started(), delta("append "), delta("mode"), succeeded()),
    ROOM,
  )
  await handle.done
  eq("j) text() works in append mode", handle.text(), "append mode")
}

{
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, firstPaintMs: 0 })
  const handle = renderer.render(SID, sourceOf(succeeded()), ROOM)
  await handle.done
  eq("j) text() stays empty for a turn with no text", handle.text(), "")
}

// ===========================================================================
// k) stream.reconnected mid-turn → onStreamGap once per gap
// ===========================================================================

{
  const gaps = []
  const { messages } = await runTurn(
    { edit: true },
    [started(), delta("part one "), reconnected(120), delta("part two"), succeeded()],
    { renderer: { onStreamGap: () => gaps.push(1) } },
  )

  eq("k) one gap mid-turn fires onStreamGap exactly once", gaps.length, 1)
  eq("k) the gap does not disturb delivered text", finalText(messages), "part one part two")
}

{
  const gaps = []
  await runTurn(
    { edit: true },
    [
      started(),
      delta("a"),
      reconnected(),
      delta("b"),
      reconnected(),
      delta("c"),
      succeeded(),
    ],
    { renderer: { onStreamGap: () => gaps.push(1) } },
  )

  eq("k) two gaps in one turn fire twice", gaps.length, 2)
}

{
  const gaps = []
  await runTurn(
    { edit: true },
    [started(), delta("before"), succeeded(), reconnected()],
    { renderer: { onStreamGap: () => gaps.push(1) } },
  )

  eq("k) a gap after the turn's terminal event fires nothing", gaps.length, 0)
}

{
  // A throwing callback must not break the turn.
  const { messages } = await runTurn(
    { edit: true },
    [started(), delta("resilient"), reconnected(), succeeded()],
    {
      renderer: {
        onStreamGap: () => {
          throw new Error("gap handler exploded")
        },
      },
    },
  )

  eq("k) a throwing onStreamGap does not break delivery", finalText(messages), "resilient")
}

// ===========================================================================
// l) stream.reconnected outside an open turn → ignored
// ===========================================================================

{
  const gaps = []
  const { messages } = await runTurn(
    { edit: true },
    [reconnected(), reconnected(), started(), delta("hi"), succeeded()],
    { renderer: { onStreamGap: () => gaps.push(1) } },
  )

  eq("l) gaps before the turn opens fire nothing", gaps.length, 0)
  eq("l) pre-turn gaps do not affect output", finalText(messages), "hi")
}

// ===========================================================================
// m) no onStreamGap option set: gaps are a no-op
// ===========================================================================

{
  const { messages } = await runTurn({ edit: true }, [
    started(),
    delta("quiet "),
    reconnected(),
    delta("turn"),
    succeeded(),
  ])

  eq("m) a gap with no callback is harmless", finalText(messages), "quiet turn")
}

// ===========================================================================
// n) verbose progress: one message, kept when the answer lands
// ===========================================================================

const toolInputStarted = (id, name) =>
  event("session.tool.input.started", {
    sessionID: SID,
    assistantMessageID: "msg_assistant_1",
    id,
    name,
  })
const toolCalled = (id, input) =>
  event("session.tool.called", {
    sessionID: SID,
    assistantMessageID: "msg_assistant_1",
    id,
    input,
    executed: true,
  })
const reasoningDelta = (text) =>
  event("session.reasoning.delta", {
    sessionID: SID,
    assistantMessageID: "msg_assistant_1",
    ordinal: 0,
    delta: text,
  })

async function* toolsThenAnswer() {
  yield toolInputStarted("call_1", "shell")
  yield toolCalled("call_1", { command: "npm run build" })
  await delay(650)
  yield toolInputStarted("call_2", "read")
  yield toolCalled("call_2", { path: "src/core/router.ts" })
  await delay(650)
  yield started()
  yield delta("All green.")
  yield succeeded()
}

{
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0, verbose: "tools" })
  const handle = renderer.render(SID, toolsThenAnswer(), ROOM)
  await handle.done

  const progressSends = fake.calls.filter(
    (call) => call.method === "send" && String(call.text).includes("⚙︎"),
  )
  const progressEdits = fake.calls.filter(
    (call) => call.method === "edit" && String(call.text).includes("⚙︎"),
  )
  eq("n) tools appear in one progress message", progressSends.length, 1)
  check(
    "n) the first progress line names the command",
    String(progressSends[0]?.text ?? "").includes("⚙︎ shell · npm run build"),
    String(progressSends[0]?.text ?? ""),
  )
  check("n) later tools replace it via edit, not a new message", progressEdits.length >= 1)
  const removed = fake.calls.filter((call) => call.method === "remove")
  eq("n) nothing is deleted when the answer starts", removed.length, 0)
  check(
    "n) the progress message stays beside the answer",
    fake.messages.length === 2 &&
      String(fake.messages[0]?.text ?? "").includes("⚙︎ shell · npm run build") &&
      fake.messages[1]?.text === "All green.",
    JSON.stringify(fake.messages.map((m) => m.text)),
  )
}

{
  async function* thoughtsThenAnswer() {
    yield reasoningDelta("checking the router first")
    await delay(650)
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0, verbose: "thoughts" })
  const handle = renderer.render(SID, thoughtsThenAnswer(), ROOM)
  await handle.done
  const progress = fake.calls.find(
    (call) => call.method === "send" && String(call.text).includes("💭"),
  )
  check(
    "n) thoughts ride the same progress message",
    progress !== undefined && String(progress.text).includes("checking the router first"),
    String(progress?.text ?? "none"),
  )
  check(
    "n) the thoughts message stays beside the answer",
    fake.messages.length === 2 && fake.messages[1]?.text === "Done.",
    JSON.stringify(fake.messages.map((m) => m.text)),
  )
}

{
  // The engine emits no reasoning events (verified), so thoughts are polled
  // from the transcript while the turn runs.
  async function* polledThoughts() {
    yield event("session.execution.started", { sessionID: SID })
    yield toolInputStarted("call_1", "shell")
    yield toolCalled("call_1", { command: "echo hi" })
    await delay(2200)
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "thoughts",
    reasoningTail: async () => "The user wants the current time, so run date.",
  })
  const handle = renderer.render(SID, polledThoughts(), ROOM)
  await handle.done
  const seen = fake.calls.find(
    (call) => (call.method === "send" || call.method === "edit") && String(call.text).includes("💭"),
  )
  check(
    "n) thoughts are polled when the engine sends no reasoning events",
    seen !== undefined && String(seen.text).includes("run date"),
    String(seen?.text ?? "none"),
  )
  check(
    "n) polled thoughts stay beside the answer",
    fake.messages.length === 2 &&
      String(fake.messages[0]?.text ?? "").includes("run date") &&
      fake.messages[1]?.text === "Done.",
    JSON.stringify(fake.messages.map((m) => m.text)),
  )
}

{
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0, verbose: "off" })
  const handle = renderer.render(
    SID,
    sourceOf(toolInputStarted("call_1", "shell"), toolCalled("call_1", { command: "x" }), started(), delta("hi"), succeeded()),
    ROOM,
  )
  await handle.done
  check(
    "n) verbose off sends no progress",
    !fake.calls.some((call) => String(call.text ?? "").includes("⚙︎")),
  )
}

// ===========================================================================
// o) draft streaming: previews while generating, one persisted message
// ===========================================================================

{
  async function* streamedAnswer() {
    yield started()
    yield delta("Hello ")
    await delay(220)
    yield delta("world")
    await delay(220)
    yield delta("!")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true, draft: true })
  const draftCalls = []
  fake.adapter.draft = async (_room, draftId, text) => {
    draftCalls.push({ draftId, text })
    fake.calls.push({ method: "draft", draftId, text })
  }
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0 })
  const handle = renderer.render(SID, streamedAnswer(), ROOM)
  await handle.done

  const sends = fake.calls.filter((call) => call.method === "send")
  eq("o) only the final answer is a real message", sends.length, 1)
  eq("o) the final message holds the whole answer", sends[0]?.text, "Hello world!")
  check("o) previews used sendMessageDraft", draftCalls.length >= 2, `${draftCalls.length} drafts`)
  eq(
    "o) one draft id per answer segment (animated)",
    new Set(draftCalls.map((call) => call.draftId)).size,
    1,
  )
  eq("o) no edit traffic while drafting", fake.calls.filter((c) => c.method === "edit").length, 0)
}

{
  // A platform that rejects drafts must fall back to send+edit, not lose text.
  async function* streamedAnswer() {
    yield started()
    yield delta("Fallback ")
    await delay(220)
    yield delta("works")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true, draft: true })
  fake.adapter.draft = async () => {
    throw new Error("drafts unsupported")
  }
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0 })
  const handle = renderer.render(SID, streamedAnswer(), ROOM)
  await handle.done
  eq("o) draft rejection falls back to a normal message", fake.messages.map((m) => m.text).join(""), "Fallback works")
}

{
  // Telegram wraps inline code like any text: a long command would become a
  // three-line block, so the line is cut to fit one line on a phone.
  async function* longCommand() {
    yield toolInputStarted("call_9", "shell")
    yield toolCalled("call_9", {
      command: "python3 - <<'EOF'\nimport json\nprint(json.dumps({'a': 1}))\nEOF",
    })
    await delay(600)
    yield started()
    yield delta("ok")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0, verbose: "tools" })
  const handle = renderer.render(SID, longCommand(), ROOM)
  await handle.done
  const seen = fake.calls.find((call) => String(call.text ?? "").includes("⚙︎")) ?? {}
  const text = String(seen.text ?? "")
  check(
    "n) tool calls are one fenced block",
    text.startsWith("```\n⚙︎") && text.includes("\n```"),
    text.slice(0, 80),
  )
  check(
    "n) a long tool line is not trimmed",
    text.includes("print(json.dumps({'a': 1}))"),
    text.slice(0, 120),
  )
}

// ===========================================================================
// p) live reasoning + one message per step
// ===========================================================================

{
  // Reasoning streams (`started`/`delta`/`ended`) just like text: the scratch
  // message must grow with it, and the transcript poll must never be used.
  let polled = 0
  const thinkStart = event("session.reasoning.started", {
    sessionID: SID,
    assistantMessageID: "msg_assistant_1",
    ordinal: 0,
  })
  const think = (text) =>
    event("session.reasoning.delta", {
      sessionID: SID,
      assistantMessageID: "msg_assistant_1",
      ordinal: 0,
      delta: text,
    })
  const thinkEnd = (text) =>
    event("session.reasoning.ended", {
      sessionID: SID,
      assistantMessageID: "msg_assistant_1",
      ordinal: 0,
      text,
    })

  async function* liveThoughts() {
    yield event("session.execution.started", { sessionID: SID })
    yield thinkStart
    yield think("The user wants the date. ")
    await delay(600)
    yield think("I will run `date`.")
    await delay(600)
    yield thinkEnd("The user wants the date. I will run `date`.")
    yield toolInputStarted("call_1", "shell")
    yield toolCalled("call_1", { command: "date" })
    await delay(600)
    yield started()
    yield delta("Done.")
    yield succeeded()
  }

  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "thoughts",
    reasoningTail: async () => {
      polled += 1
      return null
    },
  })
  const handle = renderer.render(SID, liveThoughts(), ROOM)
  await handle.done

  const thoughtFrames = fake.calls
    .filter((call) => (call.method === "send" || call.method === "edit") && String(call.text).includes("💭"))
    .map((call) => String(call.text))
  check("p) reasoning is shown front-first", thoughtFrames.length > 0 && thoughtFrames[0].includes("The user wants the date."))
  check("p) reasoning keeps streaming", thoughtFrames.length >= 2, `${thoughtFrames.length} frames`)

  // Tool calls are inline code (one line, monospace) and sit above the
  // reasoning, which grows downwards.
  const toolFrame = thoughtFrames.find((frame) => frame.includes("⚙︎")) ?? ""
  check(
    "p) tool calls are one fenced block",
    toolFrame.includes("```\n⚙︎ shell · date\n```"),
    toolFrame,
  )
  check(
    "p) tools come first, reasoning last",
    toolFrame.indexOf("⚙︎") < toolFrame.indexOf("💭"),
    toolFrame,
  )
  eq("p) no transcript poll while reasoning streams", polled, 0)
  check(
    "p) the answer lands as its own message beside the progress",
    fake.messages.length === 2 && fake.messages[1]?.text === "Done.",
    JSON.stringify(fake.messages.map((m) => m.text)),
  )
}

{
  // Long reasoning keeps scrolling: the window shows the newest text, not a
  // frozen opening excerpt, and is larger than the old 300-char thought line.
  const fake = makeAdapter({ edit: true })
  const long = "OLD-HEAD-MARK " + "a".repeat(700) + " TAIL-MARK"
  async function* longThoughts() {
    yield event("session.execution.started", { sessionID: SID })
    yield event("session.reasoning.started", { sessionID: SID, assistantMessageID: "m1", ordinal: 0 })
    yield event("session.reasoning.delta", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, delta: long.slice(0, 200) })
    await delay(600)
    yield event("session.reasoning.delta", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, delta: long.slice(200) })
    await delay(600)
    yield event("session.reasoning.ended", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, text: long })
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  const renderer = new StreamRenderer(fake.adapter, { throttleMs: 0, firstPaintMs: 0, verbose: "thoughts" })
  await renderer.render(SID, longThoughts(), ROOM).done
  const frames = fake.calls
    .filter((call) => (call.method === "send" || call.method === "edit") && String(call.text).includes("💭"))
    .map((call) => String(call.text))
  const last = frames.at(-1) ?? ""
  check("p2) long reasoning scrolls to its newest text", last.includes("TAIL-MARK") && !last.includes("OLD-HEAD-MARK"), last.slice(0, 80))
  check("p2) reasoning window is larger than the old 300-char cap", last.length > 400, `${last.length} chars`)
}

{
  const fake = makeAdapter({ edit: true, buttons: true, keyboards: true, progressLog: true })
  const long = "ACT-HEAD-MARK " + "b".repeat(700) + " ACT-TAIL"
  const events = [
    event("session.execution.started", { sessionID: SID }),
    event("session.reasoning.delta", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, delta: long }),
    event("session.reasoning.ended", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, text: long }),
    started(),
    delta("ok"),
    succeeded(),
  ]
  const renderer = new StreamRenderer(fake.adapter, { throttleMs: 0, firstPaintMs: 0, verbose: "thoughts", stopValue: "cmd:stop:ses_render_smoke" })
  await renderer.render(SID, sourceOf(...events), ROOM).done
  const frames = fake.calls
    .filter((call) => (call.method === "send" || call.method === "edit") && String(call.text).includes("💭"))
    .map((call) => String(call.text))
  const last = frames.at(-1) ?? ""
  check("p2) activity thought scrolls to its newest text", last.includes("ACT-TAIL") && !last.includes("ACT-HEAD-MARK"), last.slice(0, 80))
  check("p2) activity thought is larger than the old 300-char cap", last.length > 400, `${last.length} chars`)
}

{
  // Un-minimized (2026-12-16 revert): two assistant steps of one turn persist
  // as TWO messages, one per step; every byte of both steps survives, in
  // order, and no step is folded into another.
  const textEnded = (text) =>
    event("session.text.ended", {
      sessionID: SID,
      assistantMessageID: "msg_assistant_1",
      ordinal: 1,
      text,
    })

  async function* twoSteps() {
    yield started()
    yield delta("Let me check the file.")
    await delay(120)
    yield textEnded("Let me check the file.")
    yield toolInputStarted("call_1", "read")
    yield toolCalled("call_1", { path: "README.md" })
    await delay(120)
    yield started()
    yield delta("It documents the gateway.")
    await delay(120)
    yield textEnded("It documents the gateway.")
    yield succeeded()
  }

  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0 })
  const handle = renderer.render(SID, twoSteps(), ROOM)
  await handle.done

  const answers = fake.calls.filter((call) => call.method === "send")
  eq("p) two assistant steps persist as two messages", answers.length, 2)
  eq(
    "p) each message holds exactly its own step",
    JSON.stringify(fake.messages.map((m) => m.text)),
    JSON.stringify(["Let me check the file.", "It documents the gateway."]),
  )
  check(
    "p) no step's bytes are dropped or duplicated",
    finalText(fake.messages).split("Let me check the file.").length - 1 === 1 &&
      finalText(fake.messages).split("It documents the gateway.").length - 1 === 1,
  )
}

{
  // No edit cap: append mode — both steps land, one send per chunk, nothing
  // dropped.
  const textEnded = (text) =>
    event("session.text.ended", {
      sessionID: SID,
      assistantMessageID: "msg_assistant_1",
      ordinal: 1,
      text,
    })
  async function* twoSteps() {
    yield started()
    yield delta("first.")
    await delay(60)
    yield textEnded("first.")
    yield started()
    yield delta("second.")
    await delay(60)
    yield textEnded("second.")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: false })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0 })
  await renderer.render(SID, twoSteps(), ROOM).done
  eq("p) append mode keeps both steps", finalText(fake.messages), "first.second.")
  eq("p) append mode sends, never edits", fake.calls.filter((c) => c.method === "edit").length, 0)
}

// ===========================================================================
// q) 429 pressure: a failed send is retried and the answer still lands
// ===========================================================================

{
  const fake = makeAdapter({ edit: true })
  const original = fake.adapter.send
  let attempts = 0
  fake.adapter.send = async (room, out) => {
    attempts += 1
    if (attempts === 1) {
      const error = new Error("Too Many Requests: retry after 1")
      error.status = 429
      throw error
    }
    return await original(room, out)
  }
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    log: { warn: () => {} },
  })
  const handle = renderer.render(SID, sourceOf(started(), delta("survives the 429"), succeeded()), ROOM)
  await handle.done
  check("q) the send was retried after the 429", attempts >= 2, `${attempts} attempts`)
  eq("q) the complete answer still lands", finalText(fake.messages), "survives the 429")
}

// ===========================================================================
// q2) a final edit that exhausts 429s is observable: the renderer re-sends the
//     full current segment, so no answer bytes are silently dropped
// ===========================================================================

{
  const fake = makeAdapter({ edit: true })
  let edits = 0
  fake.adapter.edit = async () => {
    edits += 1
    const error = new Error("Too Many Requests: retry after 1")
    error.status = 429
    throw error
  }
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 10_000,
    log: { warn: () => {} },
  })
  async function* twoDeltas() {
    yield started()
    yield delta("no silent ")
    await delay(10)
    yield delta("loss")
    yield succeeded()
  }
  await renderer.render(SID, twoDeltas(), ROOM).done
  check("q2) the final edit was attempted and failed", edits >= 1, `${edits} edit(s)`)
  eq("q2) the full segment lands via a new send", fake.messages.at(-1)?.text, "no silent loss")
}

// ===========================================================================
// r) D3: per-call tool state, gated by verbose tools|thoughts
// ===========================================================================

const toolSuccess = (id, text, metadata) =>
  event("session.tool.success", {
    sessionID: SID,
    assistantMessageID: "msg_assistant_1",
    id,
    content: [{ type: "text", text }],
    metadata,
    executed: true,
  })
const toolFailed = (id, message) =>
  event("session.tool.failed", {
    sessionID: SID,
    assistantMessageID: "msg_assistant_1",
    id,
    error: { type: "provider", message },
    executed: true,
  })
const toolProgress = (id, output) =>
  // Real engine shape (`/openapi.json`): {sessionID, assistantMessageID, id,
  // metadata} — status/output live in metadata, never at the root.
  event("session.tool.progress", {
    sessionID: SID,
    assistantMessageID: "msg_assistant_1",
    id,
    metadata: { status: "done", output },
  })

{
  async function* doneTool() {
    yield toolInputStarted("call_done", "shell")
    yield toolCalled("call_done", { command: "npm test" })
    await delay(40)
    yield toolSuccess("call_done", "12 tests passed\nsk-abcdefghijklmnopqrstuvwxyz012345")
    await delay(60)
    yield started()
    yield delta("Green.")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0, verbose: "tools" })
  await renderer.render(SID, doneTool(), ROOM).done
  const frames = fake.calls.filter((call) => String(call.text ?? "").includes("⚙︎") || String(call.text ?? "").includes("✓"))
  const finalFrame = frames.at(-1)?.text ?? ""
  check("r) a finished call turns running into ✓ with duration", finalFrame.includes("✓ shell · npm test ·"), finalFrame)
  check("r) the output tail is shown", finalFrame.includes("12 tests passed"), finalFrame)
  check("r) the tail is redacted", !finalFrame.includes("sk-abcdefghijklmnopqrstuvwxyz"), finalFrame)
  check("r) the tail is capped", finalFrame.split("\n").length === 3, JSON.stringify(finalFrame))
}

{
  async function* failedTool() {
    yield toolInputStarted("call_bad", "read")
    yield toolCalled("call_bad", { path: "missing.ts" })
    await delay(30)
    yield toolFailed("call_bad", "file not found")
    await delay(30)
    yield started()
    yield delta("Could not read it.")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0, verbose: "tools" })
  await renderer.render(SID, failedTool(), ROOM).done
  const frame = fake.calls.map((call) => String(call.text ?? "")).find((text) => text.includes("✗")) ?? ""
  check("r) a failed call renders ✗ with its reason", frame.includes("✗ read · missing.ts failed") && frame.includes("file not found"), frame)
}

{
  async function* progressOnly() {
    yield toolInputStarted("call_prog", "shell")
    yield toolCalled("call_prog", { command: "echo hi" })
    await delay(30)
    yield toolProgress("call_prog", "hi")
    await delay(40)
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0, verbose: "tools" })
  await renderer.render(SID, progressOnly(), ROOM).done
  const frame = fake.calls.map((call) => String(call.text ?? "")).find((text) => text.includes("✓ shell · echo hi")) ?? ""
  check("r) session.tool.progress closes a running call", frame.length > 0, frame)
}

{
  // Gating: with verbose off, none of the per-call state reaches the chat.
  async function* doneTool() {
    yield toolInputStarted("call_done", "shell")
    yield toolCalled("call_done", { command: "npm test" })
    yield toolSuccess("call_done", "12 tests passed")
    yield started()
    yield delta("Green.")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0, throttleMs: 0, verbose: "off" })
  await renderer.render(SID, doneTool(), ROOM).done
  check(
    "r) verbose off renders no tool state at all",
    !fake.calls.some((call) => /⚙︎|✓|✗/.test(String(call.text ?? ""))),
    fake.calls.map((call) => String(call.text ?? "")).join("|"),
  )
  eq("r) verbose off keeps only the answer", finalText(fake.messages), "Green.")
}

{
  // A lost success frame is recovered from the transcript metadata.
  async function* lostFrame() {
    yield toolInputStarted("call_lost", "shell")
    yield toolCalled("call_lost", { command: "sleep 2" })
    await delay(2200)
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  let polls = 0
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "tools",
    toolTail: async (id) => {
      polls += 1
      return id === "call_lost" ? { status: "done", output: "woke up" } : null
    },
  })
  await renderer.render(SID, lostFrame(), ROOM).done
  const frame = fake.calls.map((call) => String(call.text ?? "")).find((text) => text.includes("✓ shell · sleep 2")) ?? ""
  check("r) the transcript fallback closes a call with no event", polls > 0 && frame.includes("woke up"), frame)
}

// ===========================================================================
// s) D4: form events are forwarded to the gateway (rendering lives there)
// ===========================================================================

{
  const seen = { created: [], replied: [], cancelled: [] }
  // Real engine shapes from the live `/openapi.json`: form.created is
  // {form: Form.Info} (sessionID nested); replied/cancelled are {id, sessionID,...}.
  const form = {
    id: "frm_smoke",
    sessionID: SID,
    title: "Deploy",
    fields: [{ key: "env", title: "Environment", type: "single", required: true }],
  }
  async function* forms() {
    yield event("form.created", { form })
    yield event("form.replied", { id: "frm_smoke", sessionID: SID, answer: { env: "prod" } })
    yield event("form.cancelled", { id: "frm_smoke", sessionID: SID })
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    onFormCreated: (value) => seen.created.push(value.form.id),
    onFormReplied: (value) => seen.replied.push(value.id),
    onFormCancelled: (value) => seen.cancelled.push(value.id),
  })
  await renderer.render(SID, forms(), ROOM).done
  eq("s) form.created is forwarded", seen.created, ["frm_smoke"])
  eq("s) form.replied is forwarded", seen.replied, ["frm_smoke"])
  eq("s) form.cancelled is forwarded", seen.cancelled, ["frm_smoke"])
}

// ===========================================================================
// t) Stop button lifecycle (tools mode) + progressLog gating
// ===========================================================================

const STOP_VALUE = "cmd:stop:ses_render_smoke"
const STOP_BUTTON = { label: "⏹ Stop", value: STOP_VALUE }
const interrupted = (sid = SID) =>
  event("session.execution.interrupted", { sessionID: sid, reason: "user" })
const hasStopButton = (rows) =>
  Array.isArray(rows) && rows.some((row) => row.some((button) => button.label === "⏹ Stop"))

{
  const fake = makeAdapter({ edit: true, keyboards: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "tools",
    stopValue: STOP_VALUE,
  })
  async function* liveTool() {
    yield toolInputStarted("call_stop", "shell")
    yield toolCalled("call_stop", { command: "sleep 5" })
    await delay(20)
    yield toolSuccess("call_stop", "done")
    await delay(20)
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  await renderer.render(SID, liveTool(), ROOM).done
  const progressSend = fake.calls.find(
    (call) => call.method === "send" && String(call.text).includes("⚙︎"),
  )
  eq("t) first progress send carries the Stop button", progressSend?.buttonRows, [[STOP_BUTTON]])
  const progressEdits = fake.calls.filter(
    (call) =>
      call.method === "edit" &&
      call.ref?.id === fake.messages[0]?.ref.id &&
      hasStopButton(call.opts?.buttonRows),
  )
  check(
    "t) progress edits carry the Stop button while the turn runs",
    progressEdits.length >= 1 &&
      progressEdits.every((call) => JSON.stringify(call.opts?.buttonRows) === JSON.stringify([[STOP_BUTTON]])),
    JSON.stringify(progressEdits.map((call) => call.opts)),
  )
  const strip = fake.calls.filter(
    (call) => call.method === "edit" && call.ref?.id === fake.messages[0]?.ref.id,
  ).at(-1)
  check(
    "t) a succeeded turn strips the Stop button with the last shown text",
    strip !== undefined &&
      !hasStopButton(strip.opts?.buttonRows) &&
      strip.text === fake.messages[0]?.text &&
      progressEdits.length > 0 &&
      strip.text === progressEdits.at(-1).text,
    JSON.stringify(strip),
  )
  eq("t) no Stop button remains after success", fake.messages[0]?.buttonRows, undefined)
  check(
    "t) the progress message text is unchanged",
    String(fake.messages[0]?.text).includes("✓ shell · sleep 5"),
    String(fake.messages[0]?.text),
  )
}

for (const [label, terminal] of [
  ["failed", failed("boom")],
  ["interrupted", interrupted()],
]) {
  const fake = makeAdapter({ edit: true, keyboards: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "tools",
    stopValue: STOP_VALUE,
  })
  async function* endsInTerminal() {
    yield toolInputStarted(`call_${label}`, "shell")
    yield toolCalled(`call_${label}`, { command: "sleep 5" })
    await delay(20)
    yield terminal
  }
  await renderer.render(SID, endsInTerminal(), ROOM).done
  const progressMessage = fake.messages.find((message) => String(message.text).includes("⚙︎"))
  check(
    `t) a ${label} turn leaves no Stop button`,
    progressMessage !== undefined && progressMessage.buttonRows === undefined,
    JSON.stringify(progressMessage),
  )
  const strip = fake.calls.filter((call) => call.method === "edit").at(-1)
  check(
    `t) a ${label} turn re-sends the last shown text without a button`,
    strip !== undefined && !hasStopButton(strip.opts?.buttonRows),
    JSON.stringify(strip),
  )
}

{
  const fake = makeAdapter({ edit: true, keyboards: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "tools",
    stopValue: STOP_VALUE,
  })
  async function* streamEnds() {
    yield toolInputStarted("call_end", "shell")
    yield toolCalled("call_end", { command: "sleep 5" })
    await delay(20)
  }
  await renderer.render(SID, streamEnds(), ROOM).done
  const progressMessage = fake.messages.find((message) => String(message.text).includes("⚙︎"))
  check(
    "t) a stream that ends without a terminal event strips the button",
    progressMessage !== undefined && progressMessage.buttonRows === undefined,
    JSON.stringify(progressMessage),
  )
}

{
  const fake = makeAdapter({ edit: true, keyboards: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "tools",
    stopValue: STOP_VALUE,
  })
  async function* endlessTool() {
    yield toolInputStarted("call_abort", "shell")
    yield toolCalled("call_abort", { command: "sleep 5" })
    await delay(500)
    yield succeeded()
  }
  const handle = renderer.render(SID, endlessTool(), ROOM)
  await delay(40)
  handle.abort()
  await handle.done
  await delay(40)
  const progressMessage = fake.messages.find((message) => String(message.text).includes("⚙︎"))
  check(
    "t) abort() strips the Stop button fire-and-forget",
    progressMessage !== undefined && progressMessage.buttonRows === undefined,
    JSON.stringify(progressMessage),
  )
}

{
  const fake = makeAdapter({ edit: true, keyboards: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "tools",
    stopValue: STOP_VALUE,
    log: { warn: () => {} },
  })
  async function* throwsMidTurn() {
    yield toolInputStarted("call_fail", "shell")
    yield toolCalled("call_fail", { command: "sleep 5" })
    await delay(20)
    throw new Error("source exploded")
  }
  const handle = renderer.render(SID, throwsMidTurn(), ROOM)
  let rejected = false
  try {
    await handle.done
  } catch {
    rejected = true
  }
  await delay(50)
  const progressMessage = fake.messages.find((message) => String(message.text).includes("⚙︎"))
  check("t) fail() rejects done", rejected)
  check(
    "t) fail() strips the Stop button fire-and-forget",
    progressMessage !== undefined && progressMessage.buttonRows === undefined,
    JSON.stringify(progressMessage),
  )
}

{
  const fake = makeAdapter({ edit: true, keyboards: true })
  const originalSend = fake.adapter.send
  fake.adapter.send = async (room, out) => {
    await delay(120)
    return await originalSend(room, out)
  }
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "tools",
    stopValue: STOP_VALUE,
  })
  async function* fastTurnSlowSend() {
    yield toolInputStarted("call_slow", "shell")
    yield toolCalled("call_slow", { command: "sleep 5" })
    yield succeeded()
  }
  await renderer.render(SID, fastTurnSlowSend(), ROOM).done
  const sends = fake.calls.filter((call) => call.method === "send")
  eq("t) slow first send still creates one progress message", sends.length, 1)
  check("t) slow first send carried the Stop button", hasStopButton(sends[0]?.buttonRows))
  const progressMessage = fake.messages.find((message) => String(message.text).includes("⚙︎"))
  check(
    "t) finish waits for the slow first send, then strips the button",
    progressMessage !== undefined && progressMessage.buttonRows === undefined,
    JSON.stringify(progressMessage),
  )
  const edit = fake.calls.filter((call) => call.method === "edit").at(-1)
  check(
    "t) strip edit comes after the slow send",
    edit !== undefined && !hasStopButton(edit.opts?.buttonRows) && fake.calls.indexOf(edit) > fake.calls.indexOf(sends[0]),
  )
}

{
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "tools",
    stopValue: STOP_VALUE,
  })
  async function* noKeyboard() {
    yield toolInputStarted("call_nk", "shell")
    yield toolCalled("call_nk", { command: "sleep 5" })
    await delay(20)
    yield toolSuccess("call_nk", "done")
    await delay(20)
    yield succeeded()
  }
  await renderer.render(SID, noKeyboard(), ROOM).done
  check(
    "t) an adapter without caps.keyboards gets no Stop button",
    !fake.calls.some(
      (call) =>
        (call.method === "send" && (hasStopButton(call.buttonRows) || hasStopButton(call.buttons))) ||
        (call.method === "edit" && hasStopButton(call.opts?.buttonRows)),
    ),
    JSON.stringify(fake.calls),
  )
  check(
    "t) no Stop button message field for an adapter without keyboards",
    fake.messages.every((message) => message.buttonRows === undefined && message.buttons === undefined),
  )
}

{
  const fake = makeAdapter({ edit: true })
  const renderer = new StreamRenderer(fake.adapter, { firstPaintMs: 0,
    throttleMs: 0,
    verbose: "thoughts",
  })
  async function* oldThoughts() {
    yield reasoningDelta("old thought")
    await delay(20)
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  await renderer.render(SID, oldThoughts(), ROOM).done
  const progress = fake.calls.filter(
    (call) => call.method === "send" && String(call.text).includes("💭"),
  )
  eq("t) old thoughts path sends the same single capped message", progress.map((call) => call.text), [
    "💭 old thought",
  ])
  check(
    "t) old thoughts path has no blocks/silent/buttonRows",
    progress[0]?.blocks === undefined &&
      progress[0]?.silent === undefined &&
      progress[0]?.buttonRows === undefined,
    JSON.stringify(progress[0]),
  )
  eq("t) old thoughts path output is byte-identical", fake.messages.map((message) => message.text), [
    "💭 old thought",
    "Done.",
  ])
}

// ===========================================================================
// u) verbose "thoughts": one silent activity message, final answer separate
// ===========================================================================

const ACTIVITY_CAPS = { edit: true, buttons: true, keyboards: true, progressLog: true }
const ACTIVITY_OPTS = { throttleMs: 0, firstPaintMs: 0, verbose: "thoughts", stopValue: "cmd:stop:ses_render_smoke" }

{
  const fake = makeAdapter(ACTIVITY_CAPS)
  const renderer = new StreamRenderer(fake.adapter, ACTIVITY_OPTS)
  const events = [
    event("session.execution.started", { sessionID: SID }),
    event("session.reasoning.started", { sessionID: SID, assistantMessageID: "m1", ordinal: 0 }),
    event("session.reasoning.delta", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, delta: "checking files" }),
    event("session.reasoning.ended", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, text: "checking files" }),
    event("session.tool.input.started", { sessionID: SID, id: "t1", name: "shell" }),
    event("session.tool.called", { sessionID: SID, id: "t1", input: { command: "ls" } }),
    event("session.tool.success", { sessionID: SID, id: "t1", content: [], metadata: {} }),
    started(),
    delta("intermediate progress"),
    event("session.text.ended", { sessionID: SID, assistantMessageID: "ma", ordinal: 1, text: "intermediate progress" }),
    event("session.tool.called", { sessionID: SID, id: "t2", input: { command: "pwd" } }),
    event("session.tool.success", { sessionID: SID, id: "t2", content: [], metadata: {} }),
    started(),
    delta("Final answer"),
    event("session.text.ended", { sessionID: SID, assistantMessageID: "ma", ordinal: 1, text: "Final answer" }),
    succeeded(),
  ]
  await renderer.render(SID, sourceOf(...events), ROOM).done
  const sends = fake.calls.filter((call) => call.method === "send")
  const activitySends = sends.filter((call) => call.silent === true)
  const finalSends = sends.filter((call) => call.silent !== true)
  check("u) one silent activity message", activitySends.length === 1, JSON.stringify(sends.map((c) => c.text)))
  const activityFrames = fake.calls
    .filter((call) => call.method === "send" || call.method === "edit")
    .map((call) => String(call.text))
    .filter((text) => text.includes("💭") || text.includes("shell") || text.includes("intermediate progress"))
  const lastActivity = activityFrames[activityFrames.length - 1] ?? ""
  check(
    "u) activity carries thought, tool and in-between text",
    lastActivity.includes("checking files") &&
      lastActivity.includes("shell") &&
      lastActivity.includes("intermediate progress"),
    lastActivity,
  )
  check(
    "u) activity had the Stop button",
    JSON.stringify(activitySends[0]?.buttonRows ?? []).includes("cmd:stop:ses_render_smoke"),
  )
  check("u) one notifying final answer", finalSends.length === 1 && finalSends[0].text === "Final answer", JSON.stringify(finalSends))
  check("u) in-between text is not its own message", !sends.some((call) => call.text === "intermediate progress"))
  check("u) activity deleted after final delivery", fake.messages.length === 1 && fake.messages[0].text === "Final answer")
}

{
  const fake = makeAdapter(ACTIVITY_CAPS)
  const renderer = new StreamRenderer(fake.adapter, ACTIVITY_OPTS)
  const events = [
    event("session.execution.started", { sessionID: SID }),
    event("session.reasoning.delta", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, delta: "working" }),
    failed("boom"),
  ]
  await renderer.render(SID, sourceOf(...events), ROOM).done
  const activity = fake.messages.find((message) => message.silent === true)
  check("u) failed turn keeps the activity message", activity !== undefined && activity.text.includes("working"))
  check(
    "u) kept activity has no Stop button",
    activity !== undefined && (activity.buttonRows === undefined || activity.buttonRows.length === 0),
  )
}

{
  const fake = makeAdapter(ACTIVITY_CAPS)
  const renderer = new StreamRenderer(fake.adapter, ACTIVITY_OPTS)
  const longText = "x".repeat(650)
  const events = [
    event("session.execution.started", { sessionID: SID }),
    started(),
    delta(longText),
    event("session.text.ended", { sessionID: SID, assistantMessageID: "ma", ordinal: 1, text: longText }),
    event("session.tool.called", { sessionID: SID, id: "t1", input: { command: "ls" } }),
    event("session.tool.success", { sessionID: SID, id: "t1", content: [], metadata: {} }),
    started(),
    delta("done"),
    event("session.text.ended", { sessionID: SID, assistantMessageID: "ma", ordinal: 2, text: "done" }),
    succeeded(),
  ]
  await renderer.render(SID, sourceOf(...events), ROOM).done
  const longKept = fake.calls.find((call) => call.method === "send" && call.text === longText)
  check("u) long in-between text kept in full (silent)", longKept !== undefined && longKept.silent === true)
}

// ===========================================================================
// v) first-paint hold: a segment's first frame carries accumulated text
// ===========================================================================

{
  const HOLD = 400
  // Answer path is NOT held: the first draft goes out on the first delta.
  const fake = makeAdapter({ edit: true, draft: true })
  const drafts = []
  fake.adapter.draft = async (_room, draftId, text) => {
    drafts.push({ at: Date.now(), draftId, text })
    fake.calls.push({ method: "draft", draftId, text })
  }
  const renderer = new StreamRenderer(fake.adapter, { throttleMs: 0, firstPaintMs: HOLD })
  const t0 = Date.now()
  async function* unheld() {
    yield started()
    yield delta("Hel")
    await delay(120)
    yield delta("lo ")
    await delay(120)
    yield delta("world")
    await delay(HOLD + 150)
    yield event("session.text.ended", {
      sessionID: SID,
      assistantMessageID: "m1",
      ordinal: 0,
      text: "Hello world",
    })
    yield succeeded()
  }
  await renderer.render(SID, unheld(), ROOM).done
  const firstDraft = drafts[0]
  check("v) answer first paint is not held", firstDraft !== undefined && firstDraft.at - t0 < HOLD - 100)
  eq("v) answer first paint is the first token", firstDraft?.text, "Hel")

  // Activity (logMode) path: the thoughts bubble is held too.
  const fake2 = makeAdapter(ACTIVITY_CAPS)
  const sends = []
  const baseSend = fake2.adapter.send
  fake2.adapter.send = async (room, out) => {
    sends.push({ at: Date.now(), text: out.text })
    return baseSend(room, out)
  }
  const renderer2 = new StreamRenderer(fake2.adapter, {
    throttleMs: 0,
    firstPaintMs: HOLD,
    verbose: "thoughts",
    stopValue: "cmd:stop:ses_render_smoke",
  })
  const t1 = Date.now()
  async function* heldThought() {
    yield event("session.execution.started", { sessionID: SID })
    yield event("session.reasoning.started", { sessionID: SID, assistantMessageID: "m1", ordinal: 0 })
    yield event("session.reasoning.delta", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, delta: "Th" })
    await delay(120)
    yield event("session.reasoning.delta", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, delta: "inking about it" })
    await delay(HOLD + 150)
    yield event("session.reasoning.ended", { sessionID: SID, assistantMessageID: "m1", ordinal: 0, text: "Thinking about it" })
    yield started()
    yield delta("Done.")
    yield succeeded()
  }
  await renderer2.render(SID, heldThought(), ROOM).done
  const firstBubble = sends.find((send) => String(send.text).includes("💭") || String(send.text).includes("Thinking"))
  check("v) activity first paint waits for the hold", firstBubble !== undefined && firstBubble.at - t1 >= HOLD - 30)
  check(
    "v) activity first paint is not one token",
    firstBubble !== undefined && String(firstBubble.text).includes("Thinking about it"),
    firstBubble === undefined ? "no bubble" : JSON.stringify(firstBubble.text),
  )
}

// ---------------------------------------------------------------------------

await delay(20)

console.log("")
if (unhandled.length > 0) {
  console.log(`FAIL ${unhandled.length} unhandled rejection(s)`)
}
if (failures === 0) {
  console.log("PASS all render smoke checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
