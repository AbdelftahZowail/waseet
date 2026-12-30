/**
 * Forms, approvals and /disconnect smoke — deterministic, no engine.
 *
 *   npm run build && node scripts/forms-smoke.mjs
 *
 * The real `Router`, `Store` and `Config` from `dist` run against a fake
 * `EngineClient` and a recording adapter in a throwaway root under
 * /tmp/opencode. Checks:
 *   a) form.created renders a card (title, field, buttons) and a tap replies
 *      through POST form/{id}/reply with the field map
 *   b) the numbered-text fallback answers a form without buttons
 *   c) the numbered approval fallback ("1") answers the pending card
 *   d) /deny <reason> rejects with the reason passed to the engine
 *   e) /disconnect unbinds the lane, clears the room card, keeps the session
 *      reachable, and /resume brings it back
 *   f) /help lists /disconnect
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const SCRATCH = "/tmp/opencode"

const toUrl = (path) => new URL(`file://${path}`).href
const { Router } = await import(toUrl(join(REPO_ROOT, "dist/core/router.js")))
const { Store } = await import(toUrl(join(REPO_ROOT, "dist/core/store.js")))
const { Config } = await import(toUrl(join(REPO_ROOT, "dist/core/config.js")))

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
async function waitFor(predicate, timeoutMs = 2000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await delay(intervalMs)
  }
  return await predicate()
}

mkdirSync(SCRATCH, { recursive: true })
const root = mkdtempSync(join(SCRATCH, "waseet-forms-"))
const configPath = join(root, "config", "waseet.json")
const dataDir = join(root, "data")
const home = join(root, "bots", "ada")
mkdirSync(join(root, "config"), { recursive: true })
mkdirSync(dataDir, { recursive: true })
mkdirSync(home, { recursive: true })
writeFileSync(join(home, "SOUL.md"), "# ada\n\nA tiny smoke bot.\n", "utf8")
writeFileSync(
  configPath,
  `${JSON.stringify(
    {
      gateway: { host: "127.0.0.1", port: 0, tokenFile: "data/plugin-token" },
      channels: { test: { enabled: true, defaultBot: "ada", allow: ["tester"] } },
      forms: { timeoutMin: 0 },
      permissions: { timeoutMin: 10 },
    },
    null,
    2,
  )}\n`,
  "utf8",
)

const BOT = "ada"
const SID = "ses_forms_anchor"
const ROOM_ID = "test:room-forms"
const ROOM = { adapter: "test", channelRef: "room-forms", kind: "dm" }

// ---------------------------------------------------------------------------
// Fake engine
// ---------------------------------------------------------------------------

const engineCalls = {
  formReply: [],
  permissionReply: [],
  instructionPut: [],
  instructionDelete: [],
  archived: [],
  prompts: [],
}
const engineScripts = []
const engineEntries = new Map()

const fakeEngine = {
  nextScript(events) {
    engineScripts.push(events)
  },
  events() {
    const script = engineScripts.shift() ?? [
      { type: "session.execution.succeeded", data: { sessionID: SID } },
    ]
    return (async function* () {
      for (const event of script) {
        yield { id: `evt_${Math.random().toString(36).slice(2)}`, created: Date.now(), ...event }
        await delay(5)
      }
    })()
  },
  async sessionCreate(input) {
    return {
      id: SID,
      title: input.title ?? null,
      location: { directory: input.location.directory },
      time: { created: Date.now(), updated: Date.now() },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      projectID: "smoke",
    }
  },
  async sessionGet(sessionID) {
    return {
      id: sessionID,
      title: "smoke session",
      location: { directory: home },
      time: { created: Date.now(), updated: Date.now() },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      projectID: "smoke",
    }
  },
  async sessionList() {
    return [await this.sessionGet(SID)]
  },
  async sessionListAll() {
    return [await this.sessionGet(SID)]
  },
  async messages() {
    return []
  },
  async messagesAll() {
    return []
  },
  async prompt(sessionID, text) {
    engineCalls.prompts.push({ sessionID, text })
  },
  async commandExecute() {},
  async commands() {
    return []
  },
  async info() {
    return { version: "smoke" }
  },
  async permissions() {
    return []
  },
  async permissionReply(sessionID, requestID, decision, message) {
    engineCalls.permissionReply.push({ sessionID, requestID, decision, message })
  },
  async formReply(sessionID, formID, answer) {
    engineCalls.formReply.push({ sessionID, formID, answer })
  },
  async instructionPut(sessionID, key, value) {
    engineCalls.instructionPut.push({ sessionID, key, value })
    engineEntries.set(`${sessionID}:${key}`, value)
  },
  async instructionDelete(sessionID, key) {
    engineCalls.instructionDelete.push({ sessionID, key })
    engineEntries.delete(`${sessionID}:${key}`)
  },
  async instructionEntries(sessionID) {
    return [...engineEntries.entries()]
      .filter(([key]) => key.startsWith(`${sessionID}:`))
      .map(([key, value]) => ({ key: key.slice(sessionID.length + 1), value }))
  },
  async sessionArchive(sessionID) {
    engineCalls.archived.push(sessionID)
  },
  async interrupt() {
    return false
  },
  async compact() {},
  async models() {
    return []
  },
  async setModel() {},
  async sessionFork() {
    return await this.sessionGet(SID)
  },
  async waitForIdle() {},
}

// ---------------------------------------------------------------------------
// Recording adapter
// ---------------------------------------------------------------------------

const adapterState = { capsButtons: true, sends: [], edits: [], removes: [] }

function makeAdapter() {
  let seq = 0
  const adapter = {
    id: "test",
    caps: {
      edit: true,
      buttons: true,
      threads: false,
      files: false,
      typing: false,
      maxLen: 4096,
      markdown: "full",
    },
    start: async () => {},
    stop: async () => {},
    send: async (room, out) => {
      const ref = { id: `m${++seq}`, chat: room.channelRef }
      adapterState.sends.push({ room, text: out.text, buttons: out.buttons, ref })
      return { ok: true, ref }
    },
    edit: async (room, ref, text) => {
      adapterState.edits.push({ room, ref, text })
    },
    remove: async (room, ref) => {
      adapterState.removes.push({ room, ref })
    },
  }
  Object.defineProperty(adapter.caps, "buttons", {
    get: () => adapterState.capsButtons,
  })
  return adapter
}

const adapter = makeAdapter()
const store = Store.open(join(dataDir, "waseet.db"))
store.pairingAdd("test", "tester")
const config = new Config(configPath)
const logs = []
const router = new Router({
  engine: fakeEngine,
  store,
  config,
  adapters: () => new Map([[adapter.id, adapter]]),
  log: (level, msg, extra = {}) => logs.push({ level, msg, ...extra }),
  startedAt: new Date().toISOString(),
})

let msgSeq = 0
function inbound(text, extra = {}) {
  const id = extra.id ?? `m-${++msgSeq}`
  return {
    room: ROOM,
    sender: { externalId: "tester", name: "Tester", isOwner: true },
    msgRef: { id, chat: ROOM.channelRef },
    text,
    raw: {},
    ...extra,
  }
}

function lastSend() {
  return adapterState.sends.at(-1)
}

function turnScript(extra = []) {
  return [
    { type: "session.execution.started", data: { sessionID: SID } },
    ...extra,
    {
      type: "session.text.started",
      data: { sessionID: SID, assistantMessageID: "a", ordinal: 1 },
    },
    {
      type: "session.text.delta",
      data: { sessionID: SID, assistantMessageID: "a", ordinal: 1, delta: "ok" },
    },
    {
      type: "session.text.ended",
      data: { sessionID: SID, assistantMessageID: "a", ordinal: 1, text: "ok" },
    },
    { type: "session.execution.succeeded", data: { sessionID: SID } },
  ]
}

try {
  // =========================================================================
  // a) form.created → card → button tap → formReply
  // =========================================================================
  console.log("a) form round-trip")
  engineScripts.length = 0
  fakeEngine.nextScript(
    turnScript([
      {
        // Real engine shape (`/openapi.json`): form.created data = {form: Form.Info}.
        type: "form.created",
        data: {
          form: {
            id: "frm_deploy",
            sessionID: SID,
            title: "Deploy",
            fields: [
              {
                key: "env",
                title: "Environment",
                description: "Pick where this goes.",
                type: "single",
                required: true,
                options: [
                  { value: "prod", label: "Production" },
                  { value: "staging", label: "Staging" },
                ],
              },
            ],
          },
        },
      },
    ]),
  )
  await router.inbound(inbound("deploy please"))
  const card = await waitFor(() =>
    adapterState.sends.find((entry) => /Deploy/.test(entry.text) && entry.buttons !== undefined),
  )
  check("a1 the form card carries its title", card !== undefined && card.text.includes("Deploy"), card?.text)
  check(
    "a2 the card lists the field and its choices",
    card !== undefined && card.text.includes("Environment") && card.text.includes("Production"),
    card?.text,
  )
  check(
    "a3 the card offers token buttons",
    Array.isArray(card?.buttons) &&
      card.buttons.length === 2 &&
      card.buttons.every((button) => button.value.startsWith("cmd:form:")),
    JSON.stringify(card?.buttons),
  )

  const token = card?.buttons?.[0]?.value ?? ""
  await router.inbound(inbound(token, { id: `cbq:${++msgSeq}`, text: token }))
  const reply = await waitFor(() => engineCalls.formReply.at(-1))
  eq("a4 the tap answers through the reply route", reply?.formID, "frm_deploy")
  eq("a5 the answer carries the field value", reply?.answer, { env: "prod" })
  eq("a6 the answer names the session", reply?.sessionID, SID)
  check(
    "a7 the room got a one-line confirmation",
    /✅ Deploy sent\./.test(adapterState.sends.at(-1)?.text ?? ""),
    adapterState.sends.at(-1)?.text,
  )
  // The card's pending state must be gone (not just "the room row still exists"):
  // a stale card would keep answering taps after the reply was sent.
  check("a8 the pending form card is cleared afterwards", router.forms.get(ROOM_ID) === undefined)

  // =========================================================================
  // b) numbered-text fallback for a form (no buttons)
  // =========================================================================
  console.log("")
  console.log("b) numbered form fallback")
  adapterState.capsButtons = false
  engineScripts.length = 0
  fakeEngine.nextScript(
    turnScript([
      {
        // Real engine shape (`/openapi.json`): form.created data = {form: Form.Info}.
        type: "form.created",
        data: {
          form: {
            id: "frm_region",
            sessionID: SID,
            title: "Region",
            fields: [
              {
                key: "region",
                title: "Region",
                type: "single",
                required: true,
                options: [
                  { value: "eu", label: "Europe" },
                  { value: "us", label: "United States" },
                ],
              },
            ],
          },
        },
      },
    ]),
  )
  await router.inbound(inbound("region please"))
  const numberedCard = await waitFor(() =>
    adapterState.sends.find((entry) => /Region/.test(entry.text) && /1\. Region: Europe/.test(entry.text)),
  )
  check("b1 no buttons: the card numbers the choices", numberedCard !== undefined, numberedCard?.text)
  await router.inbound(inbound("2"))
  const numberedReply = await waitFor(() =>
    engineCalls.formReply.find((entry) => entry.formID === "frm_region"),
  )
  eq("b2 a numbered text reply answers the form", numberedReply?.answer, { region: "us" })

  // =========================================================================
  // c) numbered approval fallback
  // =========================================================================
  console.log("")
  console.log("c) numbered approval fallback")
  engineScripts.length = 0
  fakeEngine.nextScript(
    turnScript([
      {
        type: "permission.asked",
        data: {
          id: "prq_forms_1",
          sessionID: SID,
          action: "bash",
          resources: ["rm -rf /tmp/nothing"],
          message: "Allow?",
        },
      },
    ]),
  )
  await router.inbound(inbound("run it"))
  const askCard = await waitFor(() =>
    adapterState.sends.find((entry) => entry.text.includes("Approval needed:")),
  )
  check(
    "c1 no buttons: the card teaches the numbered reply",
    askCard !== undefined && askCard.text.includes("Reply with 1 to Approve"),
    askCard?.text,
  )
  await router.inbound(inbound("1"))
  const decision = await waitFor(() => engineCalls.permissionReply.at(-1))
  eq("c2 a numbered reply approves the pending ask", decision?.decision, "once")
  eq("c3 the decision names the ask", decision?.requestID, "prq_forms_1")

  // =========================================================================
  // d) /deny <reason>
  // =========================================================================
  console.log("")
  console.log("d) /deny with a reason")
  engineScripts.length = 0
  fakeEngine.nextScript(
    turnScript([
      {
        type: "permission.asked",
        data: {
          id: "prq_forms_2",
          sessionID: SID,
          action: "bash",
          resources: ["curl evil.example"],
          message: "Allow?",
        },
      },
    ]),
  )
  await router.inbound(inbound("another one"))
  await waitFor(() => adapterState.sends.find((entry) => entry.text.includes("prq_forms_2") || entry.text.includes("Approval needed:")))
  await router.inbound(inbound("/deny no external network"))
  const denied = await waitFor(() => engineCalls.permissionReply.at(-1))
  eq("d1 /deny rejects", denied?.decision, "reject")
  eq("d2 /deny passes the reason to the engine", denied?.message, "no external network")
  check(
    "d3 the chat confirms the denial with its reason",
    /denied — no external network/.test(adapterState.sends.at(-1)?.text ?? ""),
    adapterState.sends.at(-1)?.text,
  )

  // =========================================================================
  // e) /disconnect + /resume
  // =========================================================================
  console.log("")
  console.log("e) /disconnect")
  const bound = store.roomGet(ROOM_ID)
  check("e1 the lane was bound before /disconnect", bound?.active_session_id === SID, bound?.active_session_id)
  const deletesBefore = engineCalls.instructionDelete.length
  await router.inbound(inbound("/disconnect"))
  const after = store.roomGet(ROOM_ID)
  check(
    "e2 /disconnect clears the active session",
    after?.active_session_id === "" || after?.active_session_id === null,
    JSON.stringify(after?.active_session_id),
  )
  check(
    "e3 /disconnect clears the lane anchor",
    after?.anchor_session_id === "" || after?.anchor_session_id === null,
    JSON.stringify(after?.anchor_session_id),
  )
  check(
    "e4 /disconnect removes the room card and bus notes",
    (() => {
      const keys = engineCalls.instructionDelete
        .slice(deletesBefore)
        .map((entry) => entry.key)
      return keys.includes("room") && keys.includes("bus.notes")
    })(),
    JSON.stringify(engineCalls.instructionDelete.slice(deletesBefore)),
  )
  check(
    "e5 the announcement names the session and /resume",
    /disconnected .* — it keeps running; \/resume/.test(adapterState.sends.at(-1)?.text ?? ""),
    adapterState.sends.at(-1)?.text,
  )
  check("e6 the session was not archived", !engineCalls.archived.includes(SID))

  await router.inbound(inbound(`/resume ${SID}`))
  check(
    "e7 /resume brings the session back",
    store.roomGet(ROOM_ID)?.active_session_id === SID,
    JSON.stringify(store.roomGet(ROOM_ID)?.active_session_id),
  )

  // =========================================================================
  // f) /help lists the new command
  // =========================================================================
  console.log("")
  console.log("f) /help")
  await router.inbound(inbound("/help"))
  const help = adapterState.sends.at(-1)?.text ?? ""
  check("f1 /help lists /disconnect", help.includes("/disconnect —"), help.slice(0, 400))
  check("f2 /help still lists /sessions and /resume", help.includes("/sessions —") && help.includes("/resume —"))
} finally {
  await delay(20)
  try {
    store.close?.()
  } catch {
    // The smoke process exits anyway.
  }
  rmSync(root, { recursive: true, force: true })
}

console.log("")
if (failures === 0) {
  console.log("PASS all forms/approval/disconnect checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
