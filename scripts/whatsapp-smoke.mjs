/**
 * Acceptance smoke test for src/adapters/whatsapp/.
 *
 *   node scripts/whatsapp-smoke.mjs      (build first; run from anywhere)
 *
 * Pure mapping/format checks plus one fake Baileys socket driving the adapter
 * end to end (start, inbound, send, edit, typing, remove, files, logged-out
 * wipe, stop). ZERO network — makeSocket, auth state, version resolution and
 * media download are injected.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { contractTest } from "../dist/adapters/kit.js"
import WhatsAppAdapter from "../dist/adapters/whatsapp/index.js"
import {
  formatWhatsAppMarkdown,
  sanitizeOutbound,
} from "../dist/adapters/whatsapp/format.js"
import {
  mapInboundMessage,
  normalizeWhatsAppId,
  planOutboundFile,
} from "../dist/adapters/whatsapp/mapping.js"
import {
  acquireSessionLock,
  hasRegisteredCreds,
  resolveSessionDir,
  sessionLockOwner,
  wipeSessionDir,
} from "../dist/adapters/whatsapp/session.js"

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

const scratch = "/tmp/opencode"
mkdirSync(scratch, { recursive: true })
const tempDir = mkdtempSync(join(scratch, "waseet-whatsapp-smoke-"))

// ===========================================================================
// a) contract
// ===========================================================================

const contract = contractTest(new WhatsAppAdapter())
check("a) contractTest passes", contract.pass, contract.failures.join("; "))
eq("a) adapter id", new WhatsAppAdapter().id, "whatsapp")
eq("a) caps edit/buttons/threads/draft", [
  new WhatsAppAdapter().caps.edit,
  new WhatsAppAdapter().caps.buttons,
  new WhatsAppAdapter().caps.threads,
  new WhatsAppAdapter().caps.draft,
], [true, false, false, false])
eq("a) caps markdown/maxLen", [
  new WhatsAppAdapter().caps.markdown,
  new WhatsAppAdapter().caps.maxLen,
], ["limited", 4096])

// ===========================================================================
// b) formatting
// ===========================================================================

eq("b) bold", formatWhatsAppMarkdown("say **hello** now"), "say *hello* now")
eq("b) italic", formatWhatsAppMarkdown("say *hello* now"), "say _hello_ now")
eq("b) bold + italic", formatWhatsAppMarkdown("**b** and *i*"), "*b* and _i_")
eq("b) underline markdown __x__ becomes bold", formatWhatsAppMarkdown("__bold__"), "*bold*")
eq("b) strike", formatWhatsAppMarkdown("~~gone~~"), "~gone~")
eq("b) heading", formatWhatsAppMarkdown("# Title\nbody"), "*Title*\nbody")
eq("b) heading with bold inner", formatWhatsAppMarkdown("## **Title**"), "*Title*")
eq("b) link", formatWhatsAppMarkdown("[docs](https://x.y/z)"), "docs (https://x.y/z)")
eq(
  "b) fenced code is preserved verbatim",
  formatWhatsAppMarkdown("```js\nconst a = **b**\n```"),
  "```js\nconst a = **b**\n```",
)
eq(
  "b) inline code is preserved verbatim",
  formatWhatsAppMarkdown("run `x **y** z` now"),
  "run `x **y** z` now",
)
eq("b) list bullet star is not italic", formatWhatsAppMarkdown("* item one"), "* item one")
eq("b) zero-width char removed", formatWhatsAppMarkdown("a\u200bb\u2060c\ufeffd"), "abcd")
eq("b) nbsp normalized", sanitizeOutbound("a\u00a0b\u2009c"), "a b c")
eq("b) empty stays empty", formatWhatsAppMarkdown(""), "")

// ===========================================================================
// c) inbound mapping
// ===========================================================================

const BOT_PHONE = "12025550100@s.whatsapp.net"
const BOT_LID = "95481568968855@lid"
const OWNER = "12025550101@s.whatsapp.net"

eq("c) normalize strips device suffix on jid", normalizeWhatsAppId("12025550100:3@s.whatsapp.net"), BOT_PHONE)
eq("c) normalize strips bare device suffix", normalizeWhatsAppId("12345:2"), "12345")
eq("c) normalize empty", normalizeWhatsAppId(undefined), "")

// Real Baileys/protococktail messages carry null for every absent field.
const nullFilled = mapInboundMessage(
  {
    key: { id: "n1", remoteJid: "95481568968855@lid", remoteJidAlt: OWNER, fromMe: false },
    message: {
      conversation: "ping from a real decoded message",
      extendedTextMessage: null,
      imageMessage: null,
      videoMessage: null,
      audioMessage: null,
      documentMessage: null,
      stickerMessage: null,
      reactionMessage: null,
      protocolMessage: null,
      pollUpdateMessage: null,
      locationMessage: null,
      contactMessage: null,
      pollCreationMessage: null,
    },
    pushName: "Z",
  },
  { botIds: [BOT_PHONE, BOT_LID] },
)
check("c) protobuf null fields do not drop a text message", nullFilled !== null)
eq("c) protobuf null-filled text mapped", nullFilled?.text, "ping from a real decoded message")

const dm = mapInboundMessage(
  {
    key: { id: "m1", remoteJid: OWNER, fromMe: false },
    message: { conversation: "hello there" },
    pushName: "Sam",
  },
  { botIds: [BOT_PHONE, BOT_LID] },
)
check("c) dm maps", dm !== null)
eq("c) dm room", dm.room, { adapter: "whatsapp", channelRef: OWNER, kind: "dm" })
eq("c) dm sender", dm.sender, { externalId: OWNER, name: "Sam" })
eq("c) dm msgRef", dm.msgRef, { id: "m1", chat: OWNER })
eq("c) dm text", dm.text, "hello there")
eq("c) dm mentionsBot", dm.mentionsBot, false)

const dmAlt = mapInboundMessage(
  {
    key: {
      id: "m1b",
      remoteJid: "111222333444555@lid",
      remoteJidAlt: "12025550101:1@s.whatsapp.net",
      fromMe: false,
    },
    message: { extendedTextMessage: { text: "hi from lid chat" } },
    pushName: "Z",
  },
  { botIds: [BOT_PHONE] },
)
eq("c) dm phone twin wins as sender", dmAlt.sender.externalId, OWNER)
eq("c) dm room keeps the chat jid", dmAlt.room.channelRef, "111222333444555@lid")
eq("c) extended text mapped", dmAlt.text, "hi from lid chat")

eq(
  "c) own message ignored",
  mapInboundMessage({
    key: { id: "m2", remoteJid: OWNER, fromMe: true },
    message: { conversation: "mine" },
  }),
  null,
)
eq(
  "c) status broadcast ignored",
  mapInboundMessage({
    key: { id: "m3", remoteJid: "status@broadcast", fromMe: false },
    message: { conversation: "story" },
  }),
  null,
)
eq(
  "c) newsletter ignored",
  mapInboundMessage({
    key: { id: "m3b", remoteJid: "1234@newsletter", fromMe: false },
    message: { conversation: "news" },
  }),
  null,
)
eq(
  "c) reaction ignored",
  mapInboundMessage({
    key: { id: "m4", remoteJid: OWNER, fromMe: false },
    message: { reactionMessage: { text: "👍", key: { id: "m1" } } },
  }),
  null,
)
eq(
  "c) protocol/edit ignored",
  mapInboundMessage({
    key: { id: "m5", remoteJid: OWNER, fromMe: false },
    message: { protocolMessage: { type: 14 } },
  }),
  null,
)
eq(
  "c) contentless ignored",
  mapInboundMessage({
    key: { id: "m6", remoteJid: OWNER, fromMe: false },
    message: {},
  }),
  null,
)
eq(
  "c) text-less reply with no quote ignored",
  mapInboundMessage({
    key: { id: "m6b", remoteJid: OWNER, fromMe: false },
    message: { extendedTextMessage: { text: "   " } },
  }),
  null,
)

const groupChat = "120363000000000000@g.us"
const groupMention = mapInboundMessage(
  {
    key: {
      id: "g1",
      remoteJid: groupChat,
      fromMe: false,
      participant: "999888777@lid",
      participantAlt: "12025550102@s.whatsapp.net",
    },
    message: {
      extendedTextMessage: {
        text: "@12025550100 what is the plan?",
        contextInfo: { mentionedJid: ["12025550100:5@s.whatsapp.net"] },
      },
    },
    pushName: "Friend",
  },
  { botIds: [BOT_PHONE, BOT_LID] },
)
check("c) group maps", groupMention !== null)
eq("c) group room", groupMention.room, { adapter: "whatsapp", channelRef: groupChat, kind: "group" })
eq("c) group sender phone twin", groupMention.sender.externalId, "12025550102@s.whatsapp.net")
eq("c) group mentionsBot true", groupMention.mentionsBot, true)
eq("c) bot mention token cleaned", groupMention.text, "what is the plan?")

const groupNoMention = mapInboundMessage(
  {
    key: { id: "g2", remoteJid: groupChat, fromMe: false, participant: OWNER },
    message: { conversation: "talking among ourselves" },
  },
  { botIds: [BOT_PHONE, BOT_LID] },
)
eq("c) group without mention", groupNoMention.mentionsBot, false)

const groupReply = mapInboundMessage(
  {
    key: { id: "g3", remoteJid: groupChat, fromMe: false, participant: OWNER },
    message: {
      extendedTextMessage: {
        text: "yes please",
        contextInfo: {
          participant: BOT_LID,
          quotedMessage: { conversation: "should I do it?" },
        },
      },
    },
  },
  { botIds: [BOT_PHONE, BOT_LID] },
)
eq("c) reply-to-bot mentionsBot", groupReply.mentionsBot, true)
eq("c) reply quote prepended", groupReply.text, "> should I do it?\n\nyes please")

const imageMsg = mapInboundMessage({
  key: { id: "i1", remoteJid: OWNER, fromMe: false },
  message: {
    imageMessage: { caption: "look", mimetype: "image/png", fileLength: 2048 },
  },
})
eq("c) image caption becomes text", imageMsg.text, "look")
eq("c) image file ref", imageMsg.file, { id: "i1", mime: "image/png", size: 2048 })

const docMsg = mapInboundMessage({
  key: { id: "d1", remoteJid: OWNER, fromMe: false },
  message: {
    documentMessage: {
      caption: "spec",
      mimetype: "application/pdf",
      fileName: "spec.pdf",
      fileLength: 900,
    },
  },
})
eq("c) document file ref", docMsg.file, {
  id: "d1",
  mime: "application/pdf",
  size: 900,
  name: "spec.pdf",
})

const ptt = mapInboundMessage({
  key: { id: "v1", remoteJid: OWNER, fromMe: false },
  message: { audioMessage: { ptt: true, mimetype: "audio/ogg; codecs=opus", fileLength: 10 } },
})
eq("c) ptt audio maps to file", ptt.file, { id: "v1", mime: "audio/ogg; codecs=opus", size: 10 })

const audio = mapInboundMessage({
  key: { id: "a1", remoteJid: OWNER, fromMe: false },
  message: { audioMessage: { ptt: false, mimetype: "audio/mpeg", fileLength: 11 } },
})
eq("c) plain audio maps to file", audio.file, { id: "a1", mime: "audio/mpeg", size: 11 })

const sticker = mapInboundMessage({
  key: { id: "s1", remoteJid: OWNER, fromMe: false },
  message: { stickerMessage: { mimetype: "image/webp" } },
})
eq("c) sticker becomes text", sticker.text, "[sticker]")

const ephemeral = mapInboundMessage({
  key: { id: "e1", remoteJid: OWNER, fromMe: false },
  message: { ephemeralMessage: { message: { conversation: "disappearing hi" } } },
})
eq("c) ephemeral wrapper unwrapped", ephemeral.text, "disappearing hi")

const viewOnce = mapInboundMessage({
  key: { id: "vo1", remoteJid: OWNER, fromMe: false },
  message: {
    viewOnceMessageV2: {
      message: { imageMessage: { caption: "once", mimetype: "image/jpeg", fileLength: 5 } },
    },
  },
})
eq("c) viewOnce wrapper unwrapped", [viewOnce.text, viewOnce.file?.mime], ["once", "image/jpeg"])

// ===========================================================================
// d) outbound file planning
// ===========================================================================

const photo = planOutboundFile(
  { data: new Uint8Array([1, 2, 3]), filename: "x.png", mime: "image/png", kind: "photo", caption: "**hi**" },
  "*hi*",
)
check("d) photo payload has image Buffer", Buffer.isBuffer(photo.image))
eq("d) photo mimetype/caption", [photo.mimetype, photo.caption], ["image/png", "*hi*"])
check("d) photo omits document", photo.document === undefined)

const doc = planOutboundFile(
  { data: new Uint8Array([1]), filename: "report.pdf", mime: "application/pdf", caption: "" },
  "",
)
eq("d) document fileName/mimetype", [doc.fileName, doc.mimetype], ["report.pdf", "application/pdf"])
check("d) empty caption omitted", doc.caption === undefined)

const audioOut = planOutboundFile(
  { data: new Uint8Array([1, 2]), filename: "v.ogg", mime: "audio/ogg", kind: "audio" },
  "",
)
eq("d) audio payload mimetype", [audioOut.ptt, audioOut.mimetype], [undefined, "audio/ogg"])
check("d) audio byte payload is Buffer", Buffer.isBuffer(audioOut.audio))

const video = planOutboundFile(
  { data: new Uint8Array([9]), filename: "clip.mp4", mime: "video/mp4", kind: "video" },
  "",
)
check("d) video payload has video Buffer", Buffer.isBuffer(video.video))
eq("d) video mimetype", video.mimetype, "video/mp4")

// ===========================================================================
// e) session helpers
// ===========================================================================

eq("e) resolveSessionDir honors WASEET_DATA_DIR", (() => {
  const previous = process.env.WASEET_DATA_DIR
  process.env.WASEET_DATA_DIR = "/tmp/waseet-data-test"
  const out = resolveSessionDir(undefined)
  if (previous === undefined) delete process.env.WASEET_DATA_DIR
  else process.env.WASEET_DATA_DIR = previous
  return out
})(), "/tmp/waseet-data-test/whatsapp-auth")
eq("e) resolveSessionDir expands ~", resolveSessionDir("~/wa").startsWith("/"), true)

const sessionDir = join(tempDir, "session")
const lock = acquireSessionLock(sessionDir)
eq("e) lock records owner", sessionLockOwner(sessionDir), process.pid)
writeFileSync(join(sessionDir, "adapter.lock"), JSON.stringify({ pid: 1 }))
let lockedError = ""
try {
  acquireSessionLock(sessionDir)
} catch (error) {
  lockedError = error.message
}
check("e) live foreign lock refuses start", lockedError.includes("in use by pid 1"), lockedError)
lock.release()
rmSync(join(sessionDir, "adapter.lock"), { force: true })

writeFileSync(join(sessionDir, "creds.json"), JSON.stringify({ registered: true, me: { id: BOT_PHONE } }))
check("e) registered creds detected", hasRegisteredCreds(sessionDir))
writeFileSync(join(sessionDir, "creds.json"), JSON.stringify({ registered: false, me: { id: BOT_PHONE } }))
check("e) QR-paired creds (registered false, me set) detected", hasRegisteredCreds(sessionDir))
writeFileSync(join(sessionDir, "creds.json"), JSON.stringify({ registered: false }))
check("e) creds without me rejected", !hasRegisteredCreds(sessionDir))
writeFileSync(join(sessionDir, "creds.json"), "not json")
check("e) corrupt creds rejected", !hasRegisteredCreds(sessionDir))
writeFileSync(join(sessionDir, "creds.json"), JSON.stringify({ registered: true, me: { id: BOT_PHONE } }))
writeFileSync(join(sessionDir, "adapter.lock"), "{}")
const wiped = wipeSessionDir(sessionDir)
check("e) wipe removes auth files but keeps lock", wiped >= 1 && existsSync(join(sessionDir, "adapter.lock")) && !existsSync(join(sessionDir, "creds.json")))
rmSync(join(sessionDir, "adapter.lock"), { force: true })

// ===========================================================================
// f) adapter with a fake Baileys socket
// ===========================================================================

const fakeDir = join(tempDir, "adapter-session")
mkdirSync(fakeDir, { recursive: true })
writeFileSync(join(fakeDir, "creds.json"), JSON.stringify({ registered: true, me: { id: BOT_PHONE } }))

const handlers = new Map()
function on(name, fn) {
  if (!handlers.has(name)) handlers.set(name, [])
  handlers.get(name).push(fn)
}
async function emit(name, payload) {
  for (const fn of handlers.get(name) ?? []) await fn(payload)
}

const sent = []
const presence = []
const reads = []
const endCalls = []
let outCounter = 0
let socketConfig = null
let downloadCalls = 0

const fakeSock = {
  user: { id: "12025550100:5@s.whatsapp.net", lid: BOT_LID, name: "Waseet Bot" },
  ev: { on: (name, fn) => on(name, fn) },
  sendMessage: async (jid, content, options) => {
    sent.push({ jid, content, options })
    outCounter += 1
    return {
      key: { id: `out-${outCounter}`, remoteJid: jid, fromMe: true },
      message: content,
    }
  },
  sendPresenceUpdate: async (type, jid) => {
    presence.push({ type, jid })
  },
  readMessages: async (keys) => {
    reads.push(keys)
  },
  updateMediaMessage: async (msg) => msg,
  end: async (error) => {
    endCalls.push(error)
  },
}

const logs = []
const inbounds = []
const ctx = {
  cfg: {
    get: (path) =>
      ({
        "channels.whatsapp.enabled": true,
        "channels.whatsapp.mode": "dedicated",
        "channels.whatsapp.sessionDir": fakeDir,
      })[path],
  },
  log: {
    info: (msg) => logs.push(`info ${msg}`),
    warn: (msg) => logs.push(`warn ${msg}`),
    error: (msg) => logs.push(`error ${msg}`),
  },
  fetch: globalThis.fetch,
  onInbound: (inbound) => inbounds.push(inbound),
  logs: { recent: () => [], subscribe: () => () => {} },
}

const adapter = new WhatsAppAdapter({
  makeSocket: (config) => {
    socketConfig = config
    return fakeSock
  },
  loadAuthState: async () => ({
    state: { creds: { me: { id: BOT_PHONE } }, keys: {} },
    saveCreds: async () => {},
  }),
  resolveVersion: async () => [2, 3000, 1075000000],
  downloadMedia: async () => {
    downloadCalls += 1
    return new Uint8Array([1, 2, 3, 4])
  },
})

await adapter.start(ctx)
check("f) start created a socket", socketConfig !== null)
eq("f) socket version passed", socketConfig?.version, [2, 3000, 1075000000])
eq("f) no custom browser override", socketConfig?.browser, undefined)
eq("f) markOnlineOnConnect false", socketConfig?.markOnlineOnConnect, false)
eq("f) full history not synced", socketConfig?.syncFullHistory, false)
check("f) lock held while running", sessionLockOwner(fakeDir) === process.pid)

await emit("connection.update", { connection: "open" })
check("f) open logged connected", logs.some((line) => line.includes("connected as")), logs.join(" | "))

// Inbound text
await emit("messages.upsert", {
  type: "notify",
  messages: [
    {
      key: { id: "in-1", remoteJid: OWNER, fromMe: false },
      message: { conversation: "hi there" },
      pushName: "Sam",
    },
  ],
})
eq("f) inbound delivered", inbounds.length, 1)
eq("f) inbound text", inbounds[0]?.text, "hi there")
eq("f) inbound sender", inbounds[0]?.sender.externalId, OWNER)
eq("f) read receipt sent", reads[0]?.[0]?.id, "in-1")

// Inbound group mention
await emit("messages.upsert", {
  type: "notify",
  messages: [
    {
      key: {
        id: "in-2",
        remoteJid: groupChat,
        fromMe: false,
        participant: OWNER,
      },
      message: {
        extendedTextMessage: {
          text: "@12025550100 ping",
          contextInfo: { mentionedJid: ["12025550100:2@s.whatsapp.net"] },
        },
      },
      pushName: "Sam",
    },
  ],
})
eq("f) group mention delivered", inbounds.length, 2)
eq("f) group mention flag", inbounds[1]?.mentionsBot, true)
eq("f) group type", inbounds[1]?.room.kind, "group")

// Ignored inbound is not delivered
await emit("messages.upsert", {
  type: "notify",
  messages: [
    { key: { id: "in-3", remoteJid: OWNER, fromMe: true }, message: { conversation: "echo" } },
    { key: { id: "in-4", remoteJid: OWNER, fromMe: false }, message: { reactionMessage: { text: "👍" } } },
  ],
})
eq("f) echo/reaction not delivered", inbounds.length, 2)

// Single-shot: remember media message for fetchFile
await emit("messages.upsert", {
  type: "notify",
  messages: [
    {
      key: { id: "in-img", remoteJid: OWNER, fromMe: false },
      message: { imageMessage: { mimetype: "image/png", fileLength: 4 } },
    },
  ],
})
eq("f) captionless image delivered", inbounds.length, 3)
const blob = await adapter.fetchFile({ id: "in-img", mime: "image/png" })
eq("f) fetchFile type", blob.type, "image/png")
eq("f) fetchFile bytes", Array.from(new Uint8Array(await blob.arrayBuffer())), [1, 2, 3, 4])
eq("f) download called once", downloadCalls, 1)
let missingError = ""
try {
  await adapter.fetchFile({ id: "nope", mime: "image/png" })
} catch (error) {
  missingError = error.message
}
check("f) fetchFile unknown id throws", missingError.includes("no longer available"), missingError)

// Outbound text
const sendResult = await adapter.send(
  { adapter: "whatsapp", channelRef: OWNER, kind: "dm" },
  { text: "**bold** answer", replyTo: { id: "in-1", chat: OWNER } },
)
check("f) send ok", sendResult.ok === true)
eq("f) send ref id", sendResult.ref?.id, "out-1")
eq("f) send formats markdown", sent[0]?.content?.text, "*bold* answer")
eq("f) send attaches quoted message", sent[0]?.options?.quoted?.key?.id, "in-1")

// Edit + identical-edit no-op
const room = { adapter: "whatsapp", channelRef: OWNER, kind: "dm" }
await adapter.edit(room, { id: "out-1" }, "**bold** answer")
eq("f) identical edit is a no-op", sent.length, 1)
await adapter.edit(room, { id: "out-1" }, "final answer")
eq("f) edit sends edit key", sent[1]?.content?.edit?.id, "out-1")
eq("f) edit key fromMe", sent[1]?.content?.edit?.fromMe, true)
eq("f) edit formats text", sent[1]?.content?.text, "final answer")

// Remove
await adapter.remove(room, { id: "out-1" })
eq("f) remove sends delete key", sent[2]?.content?.delete?.id, "out-1")

// Typing
await adapter.typing(room, true)
await adapter.typing(room, false)
eq("f) typing composing/paused", presence, [
  { type: "composing", jid: OWNER },
  { type: "paused", jid: OWNER },
])

// sendFile
const fileResult = await adapter.sendFile(room, {
  data: new Uint8Array([7, 8]),
  filename: "pic.png",
  mime: "image/png",
  kind: "photo",
  caption: "**look**",
})
eq("f) sendFile ok", fileResult.ok, true)
eq("f) sendFile caption formatted", sent[3]?.content?.caption, "*look*")
check("f) sendFile image is Buffer", Buffer.isBuffer(sent[3]?.content?.image))

await adapter.stop()
eq("f) stop closes live socket", endCalls.length, 1)
check("f) stop releases lock", sessionLockOwner(fakeDir) === null)

// Second instance: disconnect/reconnect + logged-out wipe
handlers.clear()
endCalls.length = 0
writeFileSync(join(fakeDir, "creds.json"), JSON.stringify({ registered: true, me: { id: BOT_PHONE } }))
const adapter2 = new WhatsAppAdapter({
  makeSocket: () => fakeSock,
  loadAuthState: async () => ({
    state: { creds: { me: { id: BOT_PHONE } }, keys: {} },
    saveCreds: async () => {},
  }),
  resolveVersion: async () => [2, 3000, 1075000000],
  downloadMedia: async () => new Uint8Array([1, 2, 3, 4]),
})
await adapter2.start(ctx)
await emit("connection.update", { connection: "open" })

await emit("connection.update", {
  connection: "close",
  lastDisconnect: { error: { output: { statusCode: 500 } } },
})
const offline = await adapter2.send(room, { text: "while down" })
eq("f) send while reconnecting returns ok:false", offline.ok, false)
check("f) reconnect scheduled", logs.some((line) => line.includes("reconnecting in")), logs.join(" | "))

// Logged out wipes the session and releases the lock
await emit("connection.update", {
  connection: "close",
  lastDisconnect: { error: { output: { statusCode: 401 } } },
})
check("f) logged-out wipes creds", !existsSync(join(fakeDir, "creds.json")))
check("f) logged-out releases lock", sessionLockOwner(fakeDir) === null)
check("f) logged-out logged", logs.some((line) => line.includes("logged out")), logs.join(" | "))

await adapter2.stop()

// Disabled channel: start resolves quietly, no socket
const disabledAdapter = new WhatsAppAdapter({
  makeSocket: () => {
    throw new Error("must not connect when disabled")
  },
})
const disabledLogs = []
await disabledAdapter.start({
  ...ctx,
  cfg: { get: () => false },
  log: {
    info: (msg) => disabledLogs.push(msg),
    warn: (msg) => disabledLogs.push(msg),
    error: (msg) => disabledLogs.push(msg),
  },
})
check("f) disabled logs and does not connect", disabledLogs.some((line) => line.includes("disabled")))

// Unpaired session: start throws and releases the lock
const emptyDir = join(tempDir, "unpaired")
let unpairedError = ""
const unpairedAdapter = new WhatsAppAdapter({ resolveVersion: async () => null })
try {
  await unpairedAdapter.start({
    ...ctx,
    cfg: {
      get: (path) =>
        ({ "channels.whatsapp.enabled": true, "channels.whatsapp.sessionDir": emptyDir })[path],
    },
  })
} catch (error) {
  unpairedError = error.message
}
check("f) unpaired start names the login command", unpairedError.includes("whatsapp login"), unpairedError)
check("f) unpaired failure releases lock", sessionLockOwner(emptyDir) === null)

// Fatal close codes: no reconnect, session kept, one error; stop/start works.
const ctxForDir = (dir) => ({
  ...ctx,
  cfg: {
    get: (path) =>
      ({
        "channels.whatsapp.enabled": true,
        "channels.whatsapp.mode": "dedicated",
        "channels.whatsapp.sessionDir": dir,
      })[path],
  },
})

async function fatalScenario(code) {
  handlers.clear()
  const dir = join(tempDir, `fatal-${code}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "creds.json"), JSON.stringify({ registered: true, me: { id: BOT_PHONE } }))
  let sockets = 0
  const fatalAdapter = new WhatsAppAdapter({
    makeSocket: () => {
      sockets += 1
      return fakeSock
    },
    loadAuthState: async () => ({
      state: { creds: { me: { id: BOT_PHONE } }, keys: {} },
      saveCreds: async () => {},
    }),
    resolveVersion: async () => [2, 3000, 1075000000],
    downloadMedia: async () => new Uint8Array([1, 2, 3, 4]),
  })
  const dirCtx = ctxForDir(dir)
  await fatalAdapter.start(dirCtx)
  await emit("connection.update", { connection: "open" })
  const mark = logs.length
  await emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: code } } },
  })
  const fresh = logs.slice(mark)
  const errors = fresh.filter((line) => line.startsWith("error "))
  eq(`f) ${code} opens no new socket`, sockets, 1)
  check(`f) ${code} leaves no reconnect timer`, fatalAdapter.reconnectTimer === null, String(fatalAdapter.reconnectTimer))
  check(`f) ${code} logs no reconnect`, !fresh.some((line) => line.includes("reconnecting")), fresh.join(" | "))
  check(`f) ${code} keeps session files`, existsSync(join(dir, "creds.json")))
  check(
    `f) ${code} releases lock and deactivates`,
    sessionLockOwner(dir) === null && fatalAdapter.active === false,
    `owner=${sessionLockOwner(dir)} active=${fatalAdapter.active}`,
  )
  check(
    `f) ${code} logs exactly one error with next step`,
    errors.length === 1 && errors[0].includes("reload the gateway"),
    errors.join(" | "),
  )
  const newerLock = acquireSessionLock(dir)
  await fatalAdapter.stop()
  check(
    `f) ${code} stop does not release a newer lock`,
    sessionLockOwner(dir) === process.pid && existsSync(join(dir, "adapter.lock")),
  )
  newerLock.release()
  handlers.clear()
  await fatalAdapter.start(dirCtx)
  check(
    `f) ${code} stop/start on same adapter works`,
    sockets === 2 && sessionLockOwner(dir) === process.pid,
    `sockets=${sockets} owner=${sessionLockOwner(dir)}`,
  )
  await fatalAdapter.stop()
  check(`f) ${code} final stop releases lock`, sessionLockOwner(dir) === null)
}

await fatalScenario(403)
await fatalScenario(440)

// 515 still reconnects after 1 s.
handlers.clear()
const dir515 = join(tempDir, "restart-515")
mkdirSync(dir515, { recursive: true })
writeFileSync(join(dir515, "creds.json"), JSON.stringify({ registered: true, me: { id: BOT_PHONE } }))
let sockets515 = 0
const adapter515 = new WhatsAppAdapter({
  makeSocket: () => {
    sockets515 += 1
    return fakeSock
  },
  loadAuthState: async () => ({
    state: { creds: { me: { id: BOT_PHONE } }, keys: {} },
    saveCreds: async () => {},
  }),
  resolveVersion: async () => [2, 3000, 1075000000],
  downloadMedia: async () => new Uint8Array([1, 2, 3, 4]),
})
await adapter515.start(ctxForDir(dir515))
await emit("connection.update", { connection: "open" })
const mark515 = logs.length
await emit("connection.update", {
  connection: "close",
  lastDisconnect: { error: { output: { statusCode: 515 } } },
})
check("f) 515 schedules reconnect", adapter515.reconnectTimer !== null)
check(
  "f) 515 logs 1s reconnect",
  logs.slice(mark515).some((line) => line.includes("reconnecting in 1s")),
  logs.slice(mark515).join(" | "),
)
await new Promise((resolve) => setTimeout(resolve, 1200))
check("f) 515 opens a new socket", sockets515 === 2, `sockets=${sockets515}`)
await adapter515.stop()

// getMessage returns stored content for known ids and undefined otherwise.
handlers.clear()
const dirGet = join(tempDir, "get-message")
mkdirSync(dirGet, { recursive: true })
writeFileSync(join(dirGet, "creds.json"), JSON.stringify({ registered: true, me: { id: BOT_PHONE } }))
let getConfig = null
const getAdapter = new WhatsAppAdapter({
  makeSocket: (config) => {
    getConfig = config
    return fakeSock
  },
  loadAuthState: async () => ({
    state: { creds: { me: { id: BOT_PHONE } }, keys: {} },
    saveCreds: async () => {},
  }),
  resolveVersion: async () => [2, 3000, 1075000000],
  downloadMedia: async () => new Uint8Array([1, 2, 3, 4]),
})
await getAdapter.start(ctxForDir(dirGet))
await emit("connection.update", { connection: "open" })
await emit("messages.upsert", {
  type: "notify",
  messages: [
    {
      key: { id: "get-known", remoteJid: OWNER, fromMe: false },
      message: { conversation: "stored content" },
    },
  ],
})
eq(
  "f) getMessage returns stored content for known id",
  await getConfig.getMessage({ id: "get-known", remoteJid: OWNER, fromMe: false }),
  { conversation: "stored content" },
)
eq(
  "f) getMessage returns undefined for unknown id",
  await getConfig.getMessage({ id: "get-unknown", remoteJid: OWNER, fromMe: false }),
  undefined,
)
await getAdapter.stop()

rmSync(tempDir, { recursive: true, force: true })

// ---------------------------------------------------------------------------

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log("\nall checks passed")
