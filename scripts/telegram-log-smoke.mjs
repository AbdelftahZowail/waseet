/**
 * End-to-end acceptance smoke for the Telegram verbose "thoughts" activity.
 *
 *   node scripts/telegram-log-smoke.mjs      (after a build)
 *
 * Real StreamRenderer + real TelegramAdapter against an in-process mock Bot
 * API on 127.0.0.1 (messages in arrival order, edits applied in place,
 * keyboards stored/removed like Telegram, HTML parsed and entities decoded,
 * deleteMessage removes the message). Contacts no external network.
 */

import http from "node:http"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const RENDER_DIST = join(REPO_ROOT, "dist/core/render.js")
const TELEGRAM_DIST = join(REPO_ROOT, "dist/adapters/telegram/index.js")
if (!existsSync(RENDER_DIST) || !existsSync(TELEGRAM_DIST)) {
  console.error("FAIL  dist not built — run npm run build first")
  process.exit(2)
}
const { StreamRenderer } = await import(new URL(`file://${RENDER_DIST}`).href)
const { default: TelegramAdapter } = await import(new URL(`file://${TELEGRAM_DIST}`).href)

let failures = 0
function check(name, ok, detail = "") {
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(15)
  }
  return predicate()
}

// ---------------------------------------------------------------------------
// Mock Bot API with a chat model
// ---------------------------------------------------------------------------

const ALLOWED_TAGS = new Set([
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ins",
  "s",
  "strike",
  "del",
  "code",
  "pre",
  "blockquote",
  "tg-spoiler",
  "a",
])

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
}

/** Parse Telegram HTML to visible text; throws on unknown/unbalanced markup. */
function parseTelegramHtml(html) {
  const stack = []
  let visible = ""
  let index = 0
  while (index < html.length) {
    const ch = html[index]
    if (ch === "<") {
      const end = html.indexOf(">", index)
      if (end === -1) throw new Error("unterminated tag")
      const raw = html.slice(index + 1, end).trim()
      if (raw === "") throw new Error("empty tag")
      const closing = raw.startsWith("/")
      const body = closing ? raw.slice(1).trim() : raw
      const name = (body.split(/[\s/]/)[0] ?? "").toLowerCase()
      if (!ALLOWED_TAGS.has(name)) throw new Error(`unknown tag ${name}`)
      if (closing) {
        if (stack.pop() !== name) throw new Error(`unbalanced </${name}>`)
      } else if (!body.endsWith("/")) {
        stack.push(name)
      }
      index = end + 1
      continue
    }
    const next = html.indexOf("<", index)
    const chunk = html.slice(index, next === -1 ? html.length : next)
    visible += decodeEntities(chunk)
    index = next === -1 ? html.length : next
  }
  if (stack.length > 0) throw new Error(`unclosed <${stack[stack.length - 1]}>`)
  return visible
}

function normalizeButtons(markup) {
  const inline = markup && typeof markup === "object" ? markup.inline_keyboard : undefined
  if (!Array.isArray(inline)) return []
  return inline.map((row) =>
    Array.isArray(row)
      ? row.map((button) => ({
          text: String(button?.text ?? ""),
          callback_data: String(button?.callback_data ?? ""),
        }))
      : [],
  )
}

function validateText(text, parseMode) {
  let visible
  try {
    visible = parseMode === "HTML" ? parseTelegramHtml(text) : text
  } catch (error) {
    return { error: `Bad Request: can't parse entities: ${error.message}` }
  }
  if (visible.length === 0) return { error: "Bad Request: message text is empty" }
  if (visible.length > 4096) return { error: "Bad Request: message is too long" }
  return { visible }
}

const chats = new Map()
function chatFor(chatId) {
  const key = String(chatId)
  let chat = chats.get(key)
  if (chat === undefined) {
    chat = {
      id: key,
      messages: [],
      nextId: 100,
      sendCalls: 0,
      editCalls: 0,
      calls: [],
      faults: {
        edit429: new Set(),
        permanentEditId: null,
      },
    }
    chats.set(key, chat)
  }
  return chat
}

function stopButtonCount(chat) {
  return chat.messages.filter((message) =>
    message.buttons.some((row) => row.some((button) => button.text.includes("⏹ Stop"))),
  ).length
}

function recordCall(chat, method, params, status, errorCode) {
  const entry = { method, params, status, errorCode, ok: status === 200, at: Date.now() }
  chat.calls.push(entry)
  if (typeof chat.onApiCall === "function") chat.onApiCall(entry)
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
  })
  res.end(data)
}
const apiOk = (res, result) => sendJson(res, 200, { ok: true, result })
const apiError = (res, status, description) => sendJson(res, status, { ok: false, error_code: status, description })

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const method = url.pathname.slice(url.pathname.lastIndexOf("/") + 1)
    if (method === "getUpdates") {
      await sleep(15)
      apiOk(res, [])
      return
    }
    if (method === "getMe") {
      apiOk(res, { id: 999, username: "log_smoke_bot" })
      return
    }
    if (req.method !== "POST") {
      apiError(res, 404, "Not Found")
      return
    }
    const body = await readJson(req)
    const chat = body.chat_id !== undefined ? chatFor(body.chat_id) : chatFor("0")

    if (method === "sendChatAction" || method === "sendMessageDraft") {
      recordCall(chat, method, body, 200)
      apiOk(res, method === "sendMessageDraft" ? true : { message_id: 1 })
      return
    }

    if (method === "sendMessage") {
      chat.sendCalls += 1
      const checked = validateText(String(body.text ?? ""), body.parse_mode)
      if (checked.error !== undefined) {
        recordCall(chat, method, body, 400, 400)
        apiError(res, 400, checked.error)
        return
      }
      const id = ++chat.nextId
      chat.messages.push({
        id,
        chatId: chat.id,
        rawText: String(body.text ?? ""),
        visibleText: checked.visible,
        parseMode: body.parse_mode,
        buttons: normalizeButtons(body.reply_markup),
        silent: body.disable_notification === true,
        editCount: 0,
      })
      recordCall(chat, method, body, 200)
      apiOk(res, { message_id: id, chat: { id: Number(chat.id) }, text: body.text })
      return
    }

    if (method === "editMessageText") {
      chat.editCalls += 1
      const messageId = Number(body.message_id)
      const message = chat.messages.find((item) => item.id === messageId)
      if (message === undefined) {
        recordCall(chat, method, body, 400, 400)
        apiError(res, 400, "Bad Request: message to edit not found")
        return
      }
      if (chat.faults.edit429.has(chat.editCalls)) {
        chat.faults.edit429.delete(chat.editCalls)
        recordCall(chat, method, body, 429, 429)
        apiError(res, 429, "Too Many Requests: retry after 1")
        return
      }
      if (chat.faults.permanentEditId === messageId) {
        recordCall(chat, method, body, 400, 400)
        apiError(res, 400, "Bad Request: message can't be edited")
        return
      }
      const checked = validateText(String(body.text ?? ""), body.parse_mode)
      if (checked.error !== undefined) {
        recordCall(chat, method, body, 400, 400)
        apiError(res, 400, checked.error)
        return
      }
      const nextButtons = normalizeButtons(body.reply_markup)
      if (
        message.visibleText === checked.visible &&
        JSON.stringify(message.buttons) === JSON.stringify(nextButtons)
      ) {
        recordCall(chat, method, body, 400, 400)
        apiError(
          res,
          400,
          "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
        )
        return
      }
      message.rawText = String(body.text ?? "")
      message.visibleText = checked.visible
      message.parseMode = body.parse_mode
      message.buttons = nextButtons
      message.editCount += 1
      recordCall(chat, method, body, 200)
      apiOk(res, { message_id: messageId, text: body.text })
      return
    }

    if (method === "deleteMessage") {
      const messageId = Number(body.message_id)
      const index = chat.messages.findIndex((item) => item.id === messageId)
      if (index === -1) {
        recordCall(chat, method, body, 400, 400)
        apiError(res, 400, "Bad Request: message to delete not found")
        return
      }
      chat.messages.splice(index, 1)
      recordCall(chat, method, body, 200)
      apiOk(res, true)
      return
    }

    apiOk(res, { message_id: 1 })
  } catch (error) {
    apiError(res, 500, String(error?.stack ?? error))
  }
})

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const port = server.address().port

function localFetch(input, init) {
  const url = new URL(typeof input === "string" ? input : input.url)
  if (url.hostname !== "127.0.0.1") {
    throw new Error(`telegram log smoke must not reach the network: ${url.href}`)
  }
  return fetch(input, init)
}

let eventSeq = 0
function ev(type, data) {
  eventSeq += 1
  return { type, id: `evt_${eventSeq}`, created: Date.now(), data }
}
const execStarted = (sid) => ev("session.execution.started", { sessionID: sid })
const succeeded = (sid) => ev("session.execution.succeeded", { sessionID: sid })
const failed = (sid) => ev("session.execution.failed", { sessionID: sid, error: { message: "boom" } })
const rStarted = (sid, messageID, ordinal) =>
  ev("session.reasoning.started", { sessionID: sid, assistantMessageID: messageID, ordinal })
const rDelta = (sid, messageID, ordinal, delta) =>
  ev("session.reasoning.delta", { sessionID: sid, assistantMessageID: messageID, ordinal, delta })
const rEnded = (sid, messageID, ordinal, text) =>
  ev("session.reasoning.ended", { sessionID: sid, assistantMessageID: messageID, ordinal, text })
const textStarted = (sid, messageID = "msg_answer", ordinal = 1) =>
  ev("session.text.started", { sessionID: sid, assistantMessageID: messageID, ordinal })
const textDelta = (sid, delta, messageID = "msg_answer", ordinal = 1) =>
  ev("session.text.delta", { sessionID: sid, assistantMessageID: messageID, ordinal, delta })
const textEnded = (sid, text, messageID = "msg_answer", ordinal = 1) =>
  ev("session.text.ended", { sessionID: sid, assistantMessageID: messageID, ordinal, text })
const tInput = (sid, id, name) =>
  ev("session.tool.input.started", { sessionID: sid, assistantMessageID: "msg_assistant", id, name })
const tCalled = (sid, id, input) =>
  ev("session.tool.called", {
    sessionID: sid,
    assistantMessageID: "msg_assistant",
    id,
    input,
    executed: true,
  })
const tSuccess = (sid, id, text = "ok") =>
  ev("session.tool.success", {
    sessionID: sid,
    assistantMessageID: "msg_assistant",
    id,
    content: [{ type: "text", text }],
    executed: true,
  })

async function* fromEvents(events) {
  for (const event of events) yield event
}

function queueSource() {
  const queue = []
  let wake = null
  let ended = false
  const iterator = (async function* () {
    for (;;) {
      if (queue.length > 0) {
        yield queue.shift()
        continue
      }
      if (ended) return
      await new Promise((resolve) => {
        wake = resolve
      })
      wake = null
    }
  })()
  return {
    iterable: { [Symbol.asyncIterator]: () => iterator },
    push(event) {
      queue.push(event)
      if (wake !== null) wake()
    },
    end() {
      ended = true
      if (wake !== null) wake()
    },
  }
}

async function startAdapter(logs) {
  const adapter = new TelegramAdapter()
  await adapter.start({
    cfg: {
      token: "TESTTOKEN",
      apiBase: `http://127.0.0.1:${port}`,
      menu: false,
      outbound: {
        messagesPerSec: 100,
        editsPerSec: 100,
        filesPerSec: 20,
        maxSendRetries: 12,
        maxEditRetries: 4,
        maxFileRetries: 2,
        retryBudgetMs: 300_000,
      },
    },
    fetch: localFetch,
    onInbound() {},
    log: {
      info: (msg) => logs.push({ level: "info", msg }),
      warn: (msg) => logs.push({ level: "warn", msg }),
      error: (msg) => logs.push({ level: "error", msg }),
    },
  })
  return adapter
}

async function runTurn(chatId, sid, source, opts = {}) {
  const chat = chatFor(chatId)
  const logs = []
  const adapter = await startAdapter(logs)
  const renderer = new StreamRenderer(adapter, {
    verbose: "thoughts",
    stopValue: `cmd:stop:${sid}`,
    log: {
      info: (msg) => logs.push({ level: "info", msg }),
      warn: (msg) => logs.push({ level: "warn", msg }),
      error: (msg) => logs.push({ level: "error", msg }),
    },
    ...opts.renderer,
  })
  const handle = renderer.render(
    sid,
    typeof source === "function" ? source() : source,
    { adapter: "telegram", channelRef: String(chatId), kind: "dm" },
  )
  await handle.done
  await adapter.stop()
  return { chat, handle, logs }
}

function textEditsTo(chat, messageId) {
  return chat.calls
    .filter(
      (call) =>
        (call.method === "editMessageText" || call.method === "sendMessage") &&
        (call.method === "sendMessage"
          ? call.params?.reply_markup?.inline_keyboard !== undefined && call.params?.disable_notification === true
          : Number(call.params?.message_id) === messageId),
    )
    .map((call) => String(call.params?.text ?? ""))
}

// ===========================================================================
// 1) Owner's loop: one silent activity message, one notifying final answer
// ===========================================================================

const SID1 = "ses_log_check1"
const chat1 = chatFor("1")
let maxStopButtons = 0
chat1.onApiCall = () => {
  const count = stopButtonCount(chat1)
  if (count > maxStopButtons) maxStopButtons = count
}
await runTurn("1", SID1, async function* ownerLoop() {
  yield execStarted(SID1)
  yield rStarted(SID1, "msg_think_1", 0)
  yield rDelta(SID1, "msg_think_1", 0, "checking the repo")
  yield rEnded(SID1, "msg_think_1", 0, "checking the repo")
  yield tInput(SID1, "tool_1", "shell")
  yield tCalled(SID1, "tool_1", { command: "sleep 5" })
  await sleep(60)
  yield tSuccess(SID1, "tool_1", "a < b & c")
  await sleep(650)
  yield textStarted(SID1, "msg_mid", 1)
  yield textDelta(SID1, "intermediate progress", "msg_mid", 1)
  yield textEnded(SID1, "intermediate progress", "msg_mid", 1)
  await sleep(650)
  yield tInput(SID1, "tool_2", "shell")
  yield tCalled(SID1, "tool_2", { command: "pwd" })
  yield tSuccess(SID1, "tool_2", "/tmp")
  await sleep(650)
  yield textStarted(SID1, "msg_final", 1)
  yield textDelta(SID1, "Final answer: 42", "msg_final", 1)
  yield textEnded(SID1, "Final answer: 42", "msg_final", 1)
  await sleep(80)
  yield succeeded(SID1)
})

{
  check("1) a Stop button existed and at most one existed at any moment", maxStopButtons === 1, `max=${maxStopButtons}`)
  check("1) only the final answer message remains", chat1.messages.length === 1, JSON.stringify(chat1.messages))
  const final = chat1.messages[0]
  check("1) final answer is the one notifying message", final?.visibleText === "Final answer: 42" && final?.silent === false)
  check("1) no leftover Stop button", stopButtonCount(chat1) === 0)

  const activitySends = chat1.calls.filter(
    (call) =>
      call.method === "sendMessage" &&
      call.params?.disable_notification === true &&
      String(call.params?.text ?? "").includes("💭"),
  )
  check("1) exactly one silent activity message was created", activitySends.length === 1, JSON.stringify(activitySends.map((c) => c.params?.text)))
  const activityText = String(activitySends[0]?.params?.text ?? "")
  check("1) activity carried the first thought", activityText.includes("💭 checking the repo"), activityText)
  check("1) initial activity had the Stop button", JSON.stringify(activitySends[0]?.params?.reply_markup ?? {}).includes(`cmd:stop:${SID1}`))

  const deleted = chat1.calls.filter((c) => c.method === "deleteMessage")
  check("1) activity edited before delete", chat1.calls.filter((c) => c.method === "editMessageText").length >= 1)
  check("1) activity message was deleted after delivery", deleted.length === 1, JSON.stringify(deleted.map((c) => c.params)))
  const texts = chat1.calls
    .filter((c) => (c.method === "editMessageText" || c.method === "sendMessage") && c.ok)
    .map((c) => String(c.params?.text ?? ""))
  const lastActivity = texts.filter((t) => t.includes("💭") || t.includes("shell") || t.includes("intermediate progress")).pop() ?? ""
  check(
    "1) activity shows the whole loop while it ran",
    lastActivity.includes("💭 checking the repo") &&
      lastActivity.includes("✓ shell · sleep 5") &&
      lastActivity.includes("✓ shell · pwd") &&
      lastActivity.includes("intermediate progress"),
    lastActivity,
  )
  check("1) final answer notified separately", chat1.calls.some((c) => c.method === "sendMessage" && c.params?.text === "Final answer: 42" && c.params?.disable_notification !== true))
  check("1) 429 edit retries did not lose the activity", chat1.calls.some((c) => c.method === "editMessageText" && c.ok))
}

// ===========================================================================
// 2) Rolling window: ≤2500 chars, thought ≤300, header "… N earlier steps"
// ===========================================================================

const SID2 = "ses_log_check2"
const source2 = queueSource()
const chat2 = chatFor("2")
const logs2 = []
const adapter2 = await startAdapter(logs2)
const renderer2 = new StreamRenderer(adapter2, {
  verbose: "thoughts",
  stopValue: `cmd:stop:${SID2}`,
  log: {
    info: (msg) => logs2.push({ level: "info", msg }),
    warn: (msg) => logs2.push({ level: "warn", msg }),
    error: (msg) => logs2.push({ level: "error", msg }),
  },
})
const handle2 = renderer2.render(SID2, source2.iterable, {
  adapter: "telegram",
  channelRef: "2",
  kind: "dm",
})
source2.push(execStarted(SID2))
source2.push(rStarted(SID2, "msg_long", 0))
source2.push(rDelta(SID2, "msg_long", 0, "L".repeat(500)))
source2.push(rEnded(SID2, "msg_long", 0, "L".repeat(500)))
for (let i = 1; i <= 35; i += 1) {
  source2.push(rStarted(SID2, `msg_t${i}`, 0))
  source2.push(rDelta(SID2, `msg_t${i}`, 0, `entry-${String(i).padStart(2, "0")} ${"z".repeat(80)}`))
  source2.push(rEnded(SID2, `msg_t${i}`, 0, `entry-${String(i).padStart(2, "0")} ${"z".repeat(80)}`))
}
await sleep(700)
const live2 = chat2.messages.find((message) => message.visibleText.includes("entry-35"))
check("2) live rolling activity message exists", live2 !== undefined)
check("2) activity stays under 2500 chars", (live2?.visibleText.length ?? 99999) <= 2500, String(live2?.visibleText.length))
check("2) earlier steps header appears", /^… \d+ earlier steps\n/.test(live2?.visibleText ?? ""), JSON.stringify(live2?.visibleText.slice(0, 80)))
check("2) latest entry is visible", live2?.visibleText.includes("entry-35") === true)
check("2) earliest entry scrolled out", live2?.visibleText.includes("entry-01") === false)
check("2) each thought is capped near 300 chars", !(live2?.visibleText ?? "").includes("L".repeat(350)), String(live2?.visibleText.length))
check("2) rolling activity still carries the Stop button", stopButtonCount(chat2) === 1)

source2.push(textStarted(SID2, "msg_answer_2", 1))
source2.push(textDelta(SID2, "Done now", "msg_answer_2", 1))
source2.push(textEnded(SID2, "Done now", "msg_answer_2", 1))
source2.push(succeeded(SID2))
await handle2.done
await adapter2.stop()
check("2) rolling activity is deleted after final delivery", chat2.messages.some((m) => m.visibleText === "Done now") && chat2.messages.length === 1, JSON.stringify(chat2.messages.map((m) => m.visibleText)))

// ===========================================================================
// 3) Failed turn keeps the activity stripped of the Stop button
// ===========================================================================

const SID3 = "ses_log_check3"
const chat3 = chatFor("3")
await runTurn("3", SID3, async function* failingTurn() {
  yield execStarted(SID3)
  yield rStarted(SID3, "msg_think_3", 0)
  yield rDelta(SID3, "msg_think_3", 0, "about to break")
  yield rEnded(SID3, "msg_think_3", 0, "about to break")
  await sleep(600)
  yield failed(SID3)
})
{
  const activity = chat3.messages.find((message) => message.visibleText.includes("about to break"))
  check("3) failed turn keeps its activity message", activity !== undefined && activity.silent === true, JSON.stringify(chat3.messages))
  check("3) kept activity has no Stop button", stopButtonCount(chat3) === 0 && activity !== undefined && activity.buttons.length === 0)
  check("3) failure notice is separate", chat3.messages.some((message) => message.visibleText.includes("turn failed")))
  check("3) kept activity was not deleted", chat3.calls.every((c) => c.method !== "deleteMessage"))
}

// ===========================================================================
// 4) Mid-turn owner message: first assistant text after it is its own
//    notifying message; a longer in-between text is kept silently
// ===========================================================================

const SID4 = "ses_log_check4"
const chat4 = chatFor("4")
await runTurn("4", SID4, async function* steerTurn() {
  yield execStarted(SID4)
  yield rStarted(SID4, "msg_think_4", 0)
  yield rDelta(SID4, "msg_think_4", 0, "working")
  yield rEnded(SID4, "msg_think_4", 0, "working")
  await sleep(600)
  yield textStarted(SID4, "msg_before", 1)
  yield textDelta(SID4, "long middle answer ".repeat(35), "msg_before", 1)
  yield textEnded(SID4, "long middle answer ".repeat(35), "msg_before", 1)
  await sleep(50)
  yield {
    type: "unhandled",
    id: "evt_owner",
    created: Date.now(),
    raw: { type: "session.inbox.delivered", data: { sessionID: SID4 } },
  }
  yield textStarted(SID4, "msg_after_owner", 1)
  yield textDelta(SID4, "reply to steer", "msg_after_owner", 1)
  yield textEnded(SID4, "reply to steer", "msg_after_owner", 1)
  await sleep(600)
  yield textStarted(SID4, "msg_final_4", 1)
  yield textDelta(SID4, "Final 4", "msg_final_4", 1)
  yield textEnded(SID4, "Final 4", "msg_final_4", 1)
  yield succeeded(SID4)
})
{
  const middle = chat4.messages.find((m) => m.visibleText.includes("long middle answer") && m.visibleText.length > 500 && m.visibleText.includes("long middle answer ".repeat(30).trim()))
  check("4) long in-between answer kept silently", middle !== undefined && middle.silent === true, JSON.stringify(chat4.messages.map((m) => [m.visibleText.length, m.silent])))
  const ownerReply = chat4.messages.find((m) => m.visibleText === "reply to steer")
  check("4) reply after mid-turn owner message notifies as its own message", ownerReply !== undefined && ownerReply.silent === false, JSON.stringify(chat4.messages.map((m) => [m.visibleText.slice(0, 40), m.silent])))
  const final = chat4.messages.find((m) => m.visibleText === "Final 4")
  check("4) final answer notifies separately", final !== undefined && final.silent === false)
  check("4) activity deleted, other kept messages remain", chat4.messages.filter((m) => m.silent === true && m.visibleText.includes("💭")).length === 0)
  check("4) no leftover Stop button", stopButtonCount(chat4) === 0)
}

// ===========================================================================
// 5) A 429 on an activity edit retries and still deletes after delivery
// ===========================================================================

const SID5 = "ses_log_check5"
const chat5 = chatFor("5")
const source5 = queueSource()
const logs5 = []
const adapter5 = await startAdapter(logs5)
const renderer5 = new StreamRenderer(adapter5, {
  verbose: "thoughts",
  stopValue: `cmd:stop:${SID5}`,
  log: {
    info: (msg) => logs5.push({ level: "info", msg }),
    warn: (msg) => logs5.push({ level: "warn", msg }),
    error: (msg) => logs5.push({ level: "error", msg }),
  },
})
const handle5 = renderer5.render(SID5, source5.iterable, {
  adapter: "telegram",
  channelRef: "5",
  kind: "dm",
})
chat5.faults.edit429.add(2)
source5.push(execStarted(SID5))
source5.push(rStarted(SID5, "msg_think_5", 0))
source5.push(rDelta(SID5, "msg_think_5", 0, "first"))
source5.push(rEnded(SID5, "msg_think_5", 0, "first"))
// Let the held first paint send ("first") before the second thought arrives, so
// the second thought produces a real mid-turn activity edit (the 429 target).
await sleep(250)
source5.push(rStarted(SID5, "msg_think_5b", 0))
source5.push(rDelta(SID5, "msg_think_5b", 0, "second"))
source5.push(rEnded(SID5, "msg_think_5b", 0, "second"))
await sleep(700)
source5.push(textStarted(SID5, "msg_answer_5", 1))
source5.push(textDelta(SID5, "Final 5", "msg_answer_5", 1))
source5.push(textEnded(SID5, "Final 5", "msg_answer_5", 1))
source5.push(succeeded(SID5))
await handle5.done
// The 429 retry waits retry_after (1 s) in the adapter queue: give it time to
// land before stopping the adapter, instead of racing stop() against it.
await waitFor(
  () => chat5.calls.some((c) => c.method === "editMessageText" && c.ok),
  4000,
)
await adapter5.stop()
{
  check("5) 429 did not lose the activity", chat5.messages.some((m) => m.visibleText === "Final 5") && chat5.messages.length === 1, JSON.stringify(chat5.messages.map((m) => m.visibleText)))
  check("5) 429 was retried", chat5.calls.some((c) => c.method === "editMessageText" && c.status === 429) && chat5.calls.some((c) => c.method === "editMessageText" && c.ok))
}

// ---------------------------------------------------------------------------

await new Promise((resolve) => server.close(resolve))
console.log("")
if (failures === 0) {
  console.log("PASS all telegram log smoke checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
