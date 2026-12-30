/**
 * Acceptance smoke test for src/adapters/telegram/.
 *
 *   node scripts/telegram-smoke.mjs      (from the repo root, or anywhere)
 *
 * Runs against an inline mock Telegram Bot API (node:http on 127.0.0.1) — there
 * is ZERO external network; the adapter's fetch wrapper refuses any non-loopback
 * host. Prints one PASS/FAIL line per check and exits non-zero on failure.
 */

import http from "node:http"

import { contractTest } from "../dist/adapters/kit.js"
import TelegramAdapter, { mapUpdate } from "../dist/adapters/telegram/index.js"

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

async function waitFor(predicate, timeoutMs) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Value of one field in a captured multipart body, or undefined. */
function multipartValue(raw, name) {
  const marker = `name="${name}"`
  const at = raw.indexOf(marker)
  if (at === -1) return undefined
  const headerEnd = raw.indexOf("\r\n\r\n", at)
  if (headerEnd === -1) return undefined
  const from = headerEnd + 4
  const end = raw.indexOf("\r\n--", from)
  return end === -1 ? undefined : raw.slice(from, end)
}

// ---------------------------------------------------------------------------
// Mock Telegram Bot API
// ---------------------------------------------------------------------------

const MOCK_FILE = Buffer.from("OGG-MOCK-BYTES-0123456789")
const MOCK_FILE_PATH = "files/mock.oga"

const UPDATES = [
  {
    update_id: 100,
    message: {
      message_id: 11,
      date: 1700000000,
      chat: { id: 1, type: "private" },
      from: { id: 7, first_name: "Ada", username: "ada_t" },
      text: "hello from dm",
    },
  },
  {
    update_id: 101,
    message: {
      message_id: 12,
      date: 1700000001,
      chat: { id: -100, type: "group", title: "Team" },
      from: { id: 8, first_name: "Bob" },
      text: "hello group",
    },
  },
  {
    update_id: 102,
    message: {
      message_id: 13,
      date: 1700000002,
      chat: { id: 1, type: "private" },
      from: { id: 7, first_name: "Ada", username: "ada_t" },
      document: { file_id: "audio-file", mime_type: "audio/ogg", file_name: "note.oga", file_size: 1234 },
    },
  },
  {
    update_id: 103,
    callback_query: {
      id: "cbq-1",
      from: { id: 9, first_name: "Cleo" },
      data: "approve",
      message: {
        message_id: 21,
        date: 1700000003,
        chat: { id: -100, type: "group", title: "Team" },
        from: { id: 7, first_name: "Ada" },
        text: "Approve?",
      },
    },
  },
  {
    // A photo's caption is the turn's text; no `text` field exists.
    update_id: 104,
    message: {
      message_id: 14,
      date: 1700000004,
      chat: { id: 1, type: "private" },
      from: { id: 7, first_name: "Ada", username: "ada_t" },
      caption: "what colour is this?",
      photo: [
        { file_id: "photo-small", file_size: 120 },
        { file_id: "photo-large", file_size: 960 },
      ],
    },
  },
  {
    // An image sent "as file": document with an image MIME keeps name/mime/size.
    update_id: 105,
    message: {
      message_id: 15,
      date: 1700000005,
      chat: { id: 1, type: "private" },
      from: { id: 7, first_name: "Ada", username: "ada_t" },
      caption: "the chart",
      document: {
        file_id: "doc-image",
        mime_type: "image/png",
        file_name: "chart.png",
        file_size: 2048,
      },
    },
  },
]

const sent = []
const edits = []
const deletes = []
const actions = []
const updateOffsets = []
const commandMenus = []
const callbackAnswers = []
const callbackToasts = []
const topicRenames = []
const drafts = []
const uploads = []
let editCount = 0
let deleteCount = 0
const failedOnceChats = new Set()

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) })
  res.end(data)
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

function ok(result) {
  return { ok: true, result }
}

function apiError(description) {
  return { ok: false, error_code: 400, description }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")

    // File download: /file/bot<token>/<file_path>. Real Telegram serves these
    // as `application/octet-stream` (or with no type), which is exactly why the
    // adapter must sniff the path — a typed response here would mask the bug.
    if (url.pathname.startsWith("/file/bot")) {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": MOCK_FILE.length,
      })
      res.end(MOCK_FILE)
      return
    }

    const method = url.pathname.slice(url.pathname.lastIndexOf("/") + 1)

    if (method === "getUpdates" && req.method === "GET") {
      const offset = Number(url.searchParams.get("offset") ?? "0")
      updateOffsets.push(Number.isFinite(offset) ? offset : 0)
      // Honor the offset; hand out at most three updates per call.
      const pending = UPDATES.filter((update) => update.update_id >= offset).slice(0, 3)
      if (pending.length === 0) {
        // Stand-in for the long poll; short so stop() responsiveness is testable.
        await sleep(25)
        sendJson(res, 200, ok([]))
        return
      }
      sendJson(res, 200, ok(pending))
      return
    }

    if (req.method !== "POST") {
      sendJson(res, 404, { ok: false, error_code: 404, description: "Not Found" })
      return
    }

    // File uploads arrive as multipart, not JSON: capture the raw body
    // so the checks can assert on the filename, the bytes and every field.
    if (
      method === "sendDocument" ||
      method === "sendPhoto" ||
      method === "sendAudio" ||
      method === "sendVideo"
    ) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks)
      uploads.push({ method, raw, contentType: String(req.headers["content-type"] ?? "") })
      // A bytes marker the test uses to force an API failure.
      if (raw.includes("UPLOAD-FAIL")) {
        sendJson(res, 500, { ok: false, error_code: 500, description: "Internal Server Error" })
        return
      }
      sendJson(res, 200, ok({ message_id: 900, chat: { id: 0 } }))
      return
    }

    const body = await readJson(req)

    if (method === "editMessageText" && String(body.chat_id) === "ratelimit") {
      sendJson(res, 429, { ok: false, error_code: 429, description: "Too Many Requests: retry after 1" })
      return
    }

    if (method === "sendMessageDraft") {
      drafts.push(body)
      sendJson(res, 200, ok(true))
      return
    }

    if (method === "sendMessage") {
      if (String(body.chat_id) === "menu-fail-first" && !failedOnceChats.has("menu-fail-first")) {
        failedOnceChats.add("menu-fail-first")
        sendJson(res, 400, apiError("Bad Request: forced first-send failure"))
        return
      }
      if (String(body.chat_id) === "reject-html-send" && body.parse_mode === "HTML") {
        sendJson(res, 400, apiError("Bad Request: can't parse entities: forced"))
        return
      }
      sent.push(body)
      sendJson(res, 200, ok({ message_id: 42, chat: { id: Number(body.chat_id) }, text: body.text }))
      return
    }

    if (method === "editMessageText") {
      if (String(body.chat_id) === "reject-html-edit") {
        if (body.parse_mode === "HTML") {
          sendJson(res, 400, apiError("Bad Request: can't parse entities: forced"))
          return
        }
        editCount += 1
        edits.push(body)
        sendJson(res, 200, ok({ message_id: Number(body.message_id), text: body.text }))
        return
      }
      editCount += 1
      edits.push(body)
      if (editCount === 1) {
        sendJson(res, 200, ok({ message_id: Number(body.message_id), text: body.text }))
      } else {
        sendJson(
          res,
          400,
          apiError(
            "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
          ),
        )
      }
      return
    }

    if (method === "deleteMessage") {
      deleteCount += 1
      deletes.push(body)
      if (deleteCount === 1) {
        sendJson(res, 200, ok(true))
      } else {
        sendJson(res, 400, apiError("Bad Request: message to delete not found"))
      }
      return
    }

    if (method === "sendChatAction") {
      actions.push(body)
      sendJson(res, 200, ok(true))
      return
    }

    if (method === "setMyCommands") {
      commandMenus.push(body)
      sendJson(res, 200, ok(true))
      return
    }

    if (method === "editForumTopic") {
      if (String(body.chat_id) === "err") {
        sendJson(res, 400, apiError("Bad Request: not enough rights to edit the topic"))
        return
      }
      topicRenames.push(body)
      sendJson(res, 200, ok(true))
      return
    }

    if (method === "answerCallbackQuery") {
      callbackAnswers.push(body.callback_query_id)
      callbackToasts.push(body)
      sendJson(res, 200, ok(true))
      return
    }

    if (method === "getMe") {
      sendJson(res, 200, ok({ id: 999, username: "waseet_test_bot" }))
      return
    }

    if (method === "getFile") {
      const pathById =
        body.file_id === "doc-image"
          ? "documents/chart.png"
          : body.file_id === "audio-file"
            ? MOCK_FILE_PATH
            : "files/mock.bin"
      sendJson(
        res,
        200,
        ok({ file_id: body.file_id, file_path: pathById, file_size: MOCK_FILE.length }),
      )
      return
    }

    sendJson(res, 404, { ok: false, error_code: 404, description: `Not Found: ${method}` })
  } catch (error) {
    sendJson(res, 500, { ok: false, error_code: 500, description: String(error) })
  }
})

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
const port = typeof address === "object" && address !== null ? address.port : 0

// ---------------------------------------------------------------------------
// Adapter wiring
// ---------------------------------------------------------------------------

const logs = []
const inbounds = []

/** Loopback-only fetch: proves the smoke touches no external network. */
function localFetch(input, init) {
  const url = new URL(typeof input === "string" ? input : input.url)
  if (url.hostname !== "127.0.0.1") {
    throw new Error(`telegram smoke must not reach the network: ${url.href}`)
  }
  return fetch(input, init)
}

function makeCtx(cfg) {
  return {
    onInbound: (msg) => inbounds.push(msg),
    cfg,
    log: {
      info: (msg) => logs.push({ level: "info", msg }),
      warn: (msg) => logs.push({ level: "warn", msg }),
      error: (msg) => logs.push({ level: "error", msg }),
    },
    fetch: localFetch,
  }
}

const room = { adapter: "telegram", channelRef: "1", kind: "dm" }

async function main() {
  // =========================================================================
  // 0) Contract + config guards
  // =========================================================================

  const probe = new TelegramAdapter()
  const contract = contractTest(probe)
  check("0) contractTest passes", contract.pass, JSON.stringify(contract.failures))
  eq("0) id is telegram", probe.id, "telegram")
  eq("0) caps match the manifest", probe.caps, {
    edit: true,
    buttons: true,
    threads: true,
    files: true,
    fileOut: true,
    typing: true,
    draft: true,
    keyboards: true,
    progressLog: true,
    maxLen: 4096,
    markdown: "limited",
  })
  check(
    "0) fetchFile and typing are exposed",
    typeof probe.fetchFile === "function" && typeof probe.typing === "function",
  )
  check("0) sendFile is exposed", typeof probe.sendFile === "function")

  const bare = new TelegramAdapter()
  let tokenError = null
  try {
    await bare.start(makeCtx({}))
  } catch (error) {
    tokenError = error
  }
  check(
    "0) start refuses a missing token with a descriptive error",
    tokenError instanceof Error && /token/i.test(tokenError.message),
    tokenError instanceof Error ? tokenError.message : String(tokenError),
  )

  // =========================================================================
  // a) inbound messages
  // =========================================================================

  const adapter = new TelegramAdapter()
  await adapter.start(makeCtx({ token: "TESTTOKEN", apiBase: `http://127.0.0.1:${port}` }))

  // =========================================================================
  // 0b) native command menu (setMyCommands)
  // =========================================================================

  await adapter.setCommands([
    { name: "help", description: "this list, ours and the engine's" },
    { name: "Bad Name", description: "dropped: invalid characters" },
    { name: "HELP", description: "dropped: duplicate after lowercasing" },
    { name: "init", description: "x" },
    { name: "big", description: "y".repeat(400) },
  ])
  eq("0b) one setMyCommands call", commandMenus.length, 1)
  eq("0b) scope is default", commandMenus[0]?.scope, { type: "default" })
  const menu = commandMenus[0]?.commands ?? []
  eq("0b) invalid and duplicate names are dropped", menu.map((c) => c.command), [
    "help",
    "init",
    "big",
  ])
  eq("0b) short description falls back to the name", menu[1]?.description, "init")
  check(
    "0b) long description is clipped to Telegram's 256",
    typeof menu[2]?.description === "string" &&
      menu[2].description.length <= 256 &&
      menu[2].description.endsWith("…"),
    String(menu[2]?.description?.length),
  )
  let menuThrew = false
  try {
    await new TelegramAdapter().setCommands([{ name: "help", description: "not started" }])
  } catch {
    menuThrew = true
  }
  check("0b) a not-started adapter skips the publish instead of throwing", !menuThrew)

  const gotThree = await waitFor(() => inbounds.length >= 3, 3000)
  check("a) start delivers three inbound updates", gotThree, `saw ${inbounds.length}`)

  const [dm, group, audioDoc] = inbounds
  eq("a) private message room is a dm", dm?.room, {
    adapter: "telegram",
    channelRef: "1",
    kind: "dm",
  })
  eq("a) private sender", dm?.sender, { externalId: "7", name: "Ada" })
  eq("a) private msgRef", dm?.msgRef, { id: "11", chat: "1" })
  eq("a) private text", dm?.text, "hello from dm")
  eq("a) raw update preserved", dm?.raw?.update_id, 100)

  eq("a) group message room is a group", group?.room, {
    adapter: "telegram",
    channelRef: "-100",
    kind: "group",
  })
  eq("a) group sender id", group?.sender?.externalId, "8")
  eq("a) group sender name", group?.sender?.name, "Bob")
  eq("a) group msgRef", group?.msgRef, { id: "12", chat: "-100" })

  eq("a) document FileRef", audioDoc?.file, {
    id: "audio-file",
    mime: "audio/ogg",
    name: "note.oga",
    size: 1234,
  })
  eq("a) document text is empty", audioDoc?.text, "")
  // The second poll needs a moment to start after the first batch is delivered.
  await waitFor(() => updateOffsets.length >= 2, 2000)
  eq("a) getUpdates honors offset", updateOffsets.slice(0, 2), [0, 103])

  // =========================================================================
  // b) callback_query
  // =========================================================================

  const gotCallback = await waitFor(() => inbounds.length >= 4, 3000)
  check("b) callback_query arrives as inbound", gotCallback, `saw ${inbounds.length}`)

  const cbq = inbounds[3]
  eq("b) callback room", cbq?.room, { adapter: "telegram", channelRef: "-100", kind: "group" })
  eq("b) callback sender", cbq?.sender, { externalId: "9", name: "Cleo" })
  eq("b) callback text is the button value", cbq?.text, "approve")
  eq("b) callback msgRef is prefixed", cbq?.msgRef, { id: "cbq:cbq-1", chat: "-100" })
  eq("b) callback raw preserved", cbq?.raw?.update_id, 103)
  check(
    "b) callback is acknowledged with a ✓ toast",
    await waitFor(
      () => callbackToasts.some((t) => t.callback_query_id === "cbq-1" && t.text === "✓"),
      2000,
    ),
    JSON.stringify(callbackToasts),
  )

  // =========================================================================
  // b2) captions and image documents
  // =========================================================================

  const gotMedia = await waitFor(() => inbounds.length >= 6, 4000)
  check("b2) caption/document updates arrive", gotMedia, `saw ${inbounds.length}`)
  const photoMsg = inbounds[4]
  const docMsg = inbounds[5]

  eq("b2) a photo's caption becomes the turn's text", photoMsg?.text, "what colour is this?")
  eq("b2) the largest photo is the FileRef", photoMsg?.file, {
    id: "photo-large",
    mime: "image/jpeg",
    size: 960,
  })
  check("b2) a photo ref carries no file name (it is a photo)", photoMsg?.file?.name === undefined)

  eq("b2) a document image keeps its caption as text", docMsg?.text, "the chart")
  eq("b2) a document image maps id/mime/name/size", docMsg?.file, {
    id: "doc-image",
    mime: "image/png",
    name: "chart.png",
    size: 2048,
  })

  // Mention detection must read caption entities too: a group photo that says
  // "hey @bot" is addressed to the bot.
  const captionMention = mapUpdate(
    {
      update_id: 900,
      message: {
        message_id: 77,
        date: 1700000010,
        chat: { id: -100, type: "group" },
        from: { id: 8, first_name: "Bob" },
        caption: "hey @waseet_test_bot look",
        caption_entities: [{ type: "mention", offset: 4, length: 16 }],
        photo: [{ file_id: "photo-mention", file_size: 10 }],
      },
    },
    { id: 999, username: "waseet_test_bot" },
  )
  check(
    "b2) a caption @mention marks the message as addressed",
    captionMention?.mentionsBot === true,
    JSON.stringify(captionMention?.mentionsBot),
  )
  check(
    "b2) the caption mention still maps the photo",
    captionMention?.file?.id === "photo-mention" && captionMention?.text === "hey @waseet_test_bot look",
    JSON.stringify(captionMention?.file),
  )

  // =========================================================================
  // c) send with buttons + replyTo
  // =========================================================================

  const wide = "€".repeat(30) // 90 bytes; must truncate to 63 bytes / 21 chars
  const result = await adapter.send(room, {
    text: "pick one",
    replyTo: { id: "42", chat: "1" },
    buttons: [
      { label: "Approve", value: "approve" },
      { label: "Wide", value: wide },
    ],
  })

  check("c) send reports ok", result.ok, result.error)
  eq("c) send returns a message ref", result.ref, { id: "42", chat: "1" })

  const body = sent[0]
  check("c) sendMessage was called", body !== undefined)
  eq("c) chat_id is the room channelRef", body?.chat_id, "1")
  eq("c) text is sent as Telegram HTML", body?.parse_mode, "HTML")
  eq("c) replyTo becomes reply_to_message_id", body?.reply_to_message_id, 42)

  const keyboard = body?.reply_markup?.inline_keyboard
  eq("c) one row per button", keyboard?.length, 2)
  eq("c) first row is a single button", keyboard?.[0], [
    { text: "Approve", callback_data: "approve" },
  ])
  check("c) wide value is byte-truncated to 64", (keyboard?.[1]?.[0]?.callback_data ?? "").length > 0)
  eq("c) wide value fits 64 bytes", Buffer.byteLength(keyboard?.[1]?.[0]?.callback_data ?? ""), 63)
  eq("c) wide value is not split mid code point", keyboard?.[1]?.[0]?.callback_data, "€".repeat(21))

  const formatted = sent.length
  await adapter.send(room, { text: "**bold** and `code` and [x](https://a.b)" })
  eq(
    "c2) markdown is rendered as Telegram HTML",
    sent[formatted]?.text,
    '<b>bold</b> and <code>code</code> and <a href="https://a.b">x</a>',
  )
  eq("c2) markdown send uses HTML parse mode", sent[formatted]?.parse_mode, "HTML")

  // c3) explicit button rows, silent sends, blocks rendering
  const rowsAt = sent.length
  await adapter.send(room, {
    text: "rows",
    buttonRows: [
      [{ label: "A", value: "a" }, { label: "B", value: "b" }],
      [{ label: "C", value: "c" }],
    ],
  })
  eq("c3) buttonRows keeps the explicit row layout", sent[rowsAt]?.reply_markup?.inline_keyboard, [
    [
      { text: "A", callback_data: "a" },
      { text: "B", callback_data: "b" },
    ],
    [{ text: "C", callback_data: "c" }],
  ])
  const rowsWinAt = sent.length
  await adapter.send(room, {
    text: "rows win",
    buttons: [{ label: "ignored", value: "ignored" }],
    buttonRows: [[{ label: "Row", value: "r" }]],
  })
  eq("c3) buttonRows wins over buttons", sent[rowsWinAt]?.reply_markup?.inline_keyboard, [
    [{ text: "Row", callback_data: "r" }],
  ])
  const emptyRowsAt = sent.length
  await adapter.send(room, {
    text: "empty rows",
    buttons: [{ label: "ignored", value: "ignored" }],
    buttonRows: [],
  })
  eq("c3) an empty keyboard counts as none", sent[emptyRowsAt]?.reply_markup, undefined)
  const silentAt = sent.length
  await adapter.send(room, { text: "quiet", silent: true, buttonRows: [[{ label: "S", value: "s" }]] })
  eq("c3) silent sets disable_notification", sent[silentAt]?.disable_notification, true)
  const loudAt = sent.length
  await adapter.send(room, { text: "loud" })
  eq("c3) non-silent omits disable_notification", sent[loudAt]?.disable_notification, undefined)
  const blocksAt = sent.length
  await adapter.send(room, {
    text: "a\nb\n**hi**",
    blocks: [
      { kind: "tool", text: "a\nb" },
      { kind: "thought", text: "**hi**" },
    ],
  })
  eq("c3) blocks render through the block renderer", sent[blocksAt]?.text, "<pre>a\nb</pre>\n<b>hi</b>")
  eq("c3) blocks send with HTML parse mode", sent[blocksAt]?.parse_mode, "HTML")
  const fallbackBlocksAt = sent.length
  const fallbackBlockOut = {
    text: "**raw** <tag> `code`",
    blocks: [{ kind: "thought", text: "**raw** <tag> `code`" }],
    buttonRows: [[{ label: "Keep", value: "keep" }]],
  }
  await adapter.send({ adapter: "telegram", channelRef: "reject-html-send", kind: "dm" }, fallbackBlockOut)
  const fallbackSent = sent[fallbackBlocksAt]
  check("c3) blocks HTML rejection falls back to text verbatim", fallbackSent?.text === "**raw** <tag> `code`" && fallbackSent?.parse_mode === undefined, JSON.stringify(fallbackSent))
  eq("c3) blocks send fallback keeps reply_markup", fallbackSent?.reply_markup, {
    inline_keyboard: [[{ text: "Keep", callback_data: "keep" }]],
  })

  // rememberCard covers buttonRows too.
  const rowCardAt = sent.length
  await adapter.send({ adapter: "telegram", channelRef: "row-card-chat", kind: "dm" }, {
    text: "card",
    buttonRows: [[{ label: "X", value: "x" }]],
  })
  check("c3) buttonRows send happened", sent.length > rowCardAt)
  const rowCardEdit = await adapter.botCall("editMessageText", {
    chat_id: "row-card-chat",
    message_id: 42,
    text: "blocked",
  })
  check("c3) a buttonRows message is remembered as a card", rowCardEdit.ok === false && rowCardEdit.blocked === true, JSON.stringify(rowCardEdit))

  // =========================================================================
  // d) edit: success, then "message is not modified" swallowed
  // =========================================================================

  const ref = { id: "42", chat: "1" }
  let editOk = true
  try {
    await adapter.edit(room, ref, "first edit")
  } catch (error) {
    editOk = false
    check("d) first edit succeeds", false, String(error))
  }
  check("d) first edit succeeds", editOk)
  eq("d) editMessageText body", edits[0], { chat_id: "1", message_id: 42, text: "first edit", parse_mode: "HTML" })

  let notModifiedThrew = false
  try {
    await adapter.edit(room, ref, "first edit")
  } catch {
    notModifiedThrew = true
  }
  check("d) not-modified error is swallowed", !notModifiedThrew)
  eq("d) both edits hit the API", editCount, 2)

  const editRowsAt = edits.length
  await adapter.edit(room, ref, "with rows", {
    buttonRows: [[{ label: "⏹ Stop", value: "cmd:stop:s1" }]],
  })
  eq("d) edit buttonRows sets the inline keyboard", edits[editRowsAt]?.reply_markup, {
    inline_keyboard: [[{ text: "⏹ Stop", callback_data: "cmd:stop:s1" }]],
  })
  const editNoRowsAt = edits.length
  await adapter.edit(room, ref, "without rows", { buttonRows: [] })
  eq("d) edit without buttons omits reply_markup", edits[editNoRowsAt]?.reply_markup, undefined)
  check("d) edit without buttons still sends text", edits[editNoRowsAt]?.text === "without rows")

  const editBlocksAt = edits.length
  await adapter.edit(
    { adapter: "telegram", channelRef: "reject-html-edit", kind: "dm" },
    { id: "77", chat: "reject-html-edit" },
    "**raw** <tag> `code`",
    {
      blocks: [{ kind: "thought", text: "**raw** <tag> `code`" }],
      buttonRows: [[{ label: "Keep", value: "keep" }]],
    },
  )
  const editFallback = edits[editBlocksAt]
  check(
    "d) edit blocks HTML fallback is verbatim text without parse_mode",
    editFallback?.text === "**raw** <tag> `code`" && editFallback?.parse_mode === undefined,
    JSON.stringify(editFallback),
  )
  eq("d) edit fallback keeps the reply_markup", editFallback?.reply_markup, {
    inline_keyboard: [[{ text: "Keep", callback_data: "keep" }]],
  })

  // =========================================================================
  // e) remove: 400 swallowed
  // =========================================================================

  let removeThrew = false
  try {
    await adapter.remove(room, ref)
    await adapter.remove(room, ref) // second call: 400 "message to delete not found"
  } catch {
    removeThrew = true
  }
  check("e) delete 400 is swallowed", !removeThrew)
  eq("e) deleteMessage body", deletes[0], { chat_id: "1", message_id: 42 })
  eq("e) both deletes hit the API", deleteCount, 2)

  // =========================================================================
  // f) typing
  // =========================================================================

  await adapter.typing(room, true)
  const typingFired = await waitFor(() => actions.length >= 1, 2000)
  check("f) typing(true) fires sendChatAction", typingFired)
  eq("f) chat action body", actions[0], { chat_id: "1", action: "typing" })

  await adapter.typing(room, false)
  await sleep(120)
  eq("f) typing(false) is a noop", actions.length, 1)

  // =========================================================================
  // g) fetchFile
  // =========================================================================

  const blob = await adapter.fetchFile({ id: "audio-file", mime: "audio/ogg", size: 1234 })
  check("g) fetchFile returns a Blob", blob instanceof Blob)
  eq("g) blob size matches the mock bytes", blob.size, MOCK_FILE.length)
  // The download advertises application/octet-stream; the `.oga` path is what
  // makes the blob audio/ogg. A typeless audio blob is the bug this pins.
  eq("g) blob type is sniffed from the .oga path, not the CDN header", blob.type, "audio/ogg")
  eq("g) blob bytes match", await blob.text(), MOCK_FILE.toString("utf8"))

  const untypedDoc = await adapter.fetchFile({ id: "doc-image" })
  eq("g) a typeless ref is typed from its file path extension", untypedDoc.type, "image/png")

  // =========================================================================
  // g2) sendFile — outbound documents and inline media
  // =========================================================================

  const fileBytes = new TextEncoder().encode("FILE-BYTES-MARKER-xyz")
  const uploadsBefore = uploads.length
  const fileResult = await adapter.sendFile(room, {
    data: fileBytes,
    filename: "report.pdf",
    mime: "application/pdf",
    caption: "Q3 report",
  })
  check("g2) sendFile reports ok", fileResult.ok, fileResult.error)
  eq("g2) sendFile returns the message ref", fileResult.ref, { id: "900", chat: "1" })

  const docUpload = uploads[uploadsBefore]
  eq("g2) a document posts to sendDocument", docUpload?.method, "sendDocument")
  check(
    "g2) the upload is multipart/form-data",
    /^multipart\/form-data; boundary=/.test(docUpload?.contentType ?? ""),
    docUpload?.contentType,
  )
  const docRaw = docUpload?.raw?.toString("utf8") ?? ""
  check("g2) the upload carries the filename", docRaw.includes('filename="report.pdf"'), docRaw.slice(0, 300))
  check("g2) the upload carries the bytes", docRaw.includes("FILE-BYTES-MARKER-xyz"))
  check("g2) the upload uses the document field", docRaw.includes('name="document"'))
  eq("g2) the caption is included", multipartValue(docRaw, "caption"), "Q3 report")
  check("g2) captions are sent without parse_mode", !docRaw.includes('name="parse_mode"'))

  const photoUploadsBefore = uploads.length
  const photoFile = await adapter.sendFile(room, {
    data: new TextEncoder().encode("PHOTO-BYTES-MARKER"),
    filename: "shot.png",
    mime: "image/png",
    kind: "photo",
  })
  check("g2) a photo file reports ok", photoFile.ok, photoFile.error)
  eq("g2) kind photo posts to sendPhoto", uploads[photoUploadsBefore]?.method, "sendPhoto")
  const photoRaw = uploads[photoUploadsBefore]?.raw?.toString("utf8") ?? ""
  check(
    "g2) the photo upload uses the photo field",
    photoRaw.includes('name="photo"; filename="shot.png"'),
    photoRaw.slice(0, 300),
  )

  const audioUploadsBefore = uploads.length
  const audioFile = await adapter.sendFile(room, {
    data: new TextEncoder().encode("AUDIO-BYTES-MARKER"),
    filename: "clip.mp3",
    mime: "audio/mpeg",
    kind: "audio",
  })
  check("g2) an audio file reports ok", audioFile.ok, audioFile.error)
  eq("g2) kind audio posts to sendAudio", uploads[audioUploadsBefore]?.method, "sendAudio")
  const audioRaw = uploads[audioUploadsBefore]?.raw?.toString("utf8") ?? ""
  check(
    "g2) the audio upload uses the audio field",
    audioRaw.includes('name="audio"; filename="clip.mp3"'),
    audioRaw.slice(0, 300),
  )

  const videoUploadsBefore = uploads.length
  const videoFile = await adapter.sendFile(room, {
    data: new TextEncoder().encode("VIDEO-BYTES-MARKER"),
    filename: "clip.mp4",
    mime: "video/mp4",
    kind: "video",
  })
  check("g2) a video file reports ok", videoFile.ok, videoFile.error)
  eq("g2) kind video posts to sendVideo", uploads[videoUploadsBefore]?.method, "sendVideo")
  const videoRaw = uploads[videoUploadsBefore]?.raw?.toString("utf8") ?? ""
  check(
    "g2) the video upload uses the video field",
    videoRaw.includes('name="video"; filename="clip.mp4"'),
    videoRaw.slice(0, 300),
  )

  const topicUploadsBefore = uploads.length
  const topicFile = await adapter.sendFile(
    { adapter: "telegram", channelRef: "-200", kind: "group", threadId: "55", threadKind: "forum" },
    {
      data: new TextEncoder().encode("TOPIC-BYTES"),
      filename: "topic.txt",
      mime: "text/plain",
    },
  )
  check("g2) a topic lane file reports ok", topicFile.ok, topicFile.error)
  eq("g2) a topic lane file returns the ref", topicFile.ref, { id: "900", chat: "-200" })
  const topicRaw = uploads[topicUploadsBefore]?.raw?.toString("utf8") ?? ""
  eq("g2) a topic lane file carries message_thread_id", multipartValue(topicRaw, "message_thread_id"), "55")
  eq("g2) a topic lane file targets the chat", multipartValue(topicRaw, "chat_id"), "-200")

  const longCaption = "c".repeat(2000)
  const longUploadsBefore = uploads.length
  await adapter.sendFile(room, {
    data: new TextEncoder().encode("LONG-CAPTION"),
    filename: "long.txt",
    mime: "text/plain",
    caption: longCaption,
  })
  const longRaw = uploads[longUploadsBefore]?.raw?.toString("utf8") ?? ""
  const clipped = multipartValue(longRaw, "caption")
  eq("g2) the caption is clipped to 1024", clipped?.length, 1024)
  eq("g2) clipping keeps the caption prefix", clipped, "c".repeat(1024))

  const failUploadsBefore = uploads.length
  let failThrew = false
  let failResult = null
  try {
    failResult = await adapter.sendFile(room, {
      data: new TextEncoder().encode("UPLOAD-FAIL"),
      filename: "boom.bin",
      mime: "application/octet-stream",
    })
  } catch {
    failThrew = true
  }
  check(
    "g2) a 500 returns ok:false instead of throwing",
    !failThrew && failResult?.ok === false,
    failThrew ? "threw" : JSON.stringify(failResult),
  )
  check("g2) a failed upload carries an error", typeof failResult?.error === "string" && failResult.error.length > 0)
  // A 5xx is transient and the outbound queue retries it; what matters is that
  // the upload was attempted and the caller still got a clean `ok:false`.
  check(
    "g2) the failed upload reached the API (and was retried)",
    uploads.length - failUploadsBefore >= 1,
    `${uploads.length - failUploadsBefore} attempt(s)`,
  )

  // =========================================================================
  // h) stop
  // =========================================================================
  // =========================================================================
  // 0f) a persistently throttled edit is observable, never a silent success
  // =========================================================================

  let editThrew = false
  try {
    await adapter.edit(
      { adapter: "telegram", channelRef: "ratelimit", kind: "dm" },
      { id: "77", chat: "ratelimit" },
      "throttled",
    )
  } catch {
    editThrew = true
  }
  check("0f) a 429 edit rejects after its retry budget (renderer re-sends)", editThrew)
  check(
    "0f) the exhausted edit is logged",
    logs.some((entry) => /edit .*failed after repeated 429s/i.test(entry.msg)),
    logs.map((entry) => entry.msg).slice(-3).join(" | "),
  )

  // Sampled after the deliberate 429 wait: the check is "nothing polls after
  // stop", not "nothing polls while a retry is in flight".
  const pollsBeforeStop = updateOffsets.length
  const startedAt = Date.now()
  await adapter.stop()
  const stopMs = Date.now() - startedAt
  check("h) stop() returns within ~1.5s", stopMs <= 1500, `${stopMs}ms`)

  // Let any request that was already in flight land before sampling.
  await sleep(100)
  const pollsAfterStop = updateOffsets.length
  await sleep(250)
  eq("h) no polling after stop", updateOffsets.length, pollsAfterStop)
  check("h) stop prevents further polls", pollsAfterStop - pollsBeforeStop <= 1, `${pollsAfterStop - pollsBeforeStop} late poll(s)`)
  eq("h) no error logs during the run", logs.filter((entry) => entry.level === "error").length, 0)

  // =========================================================================
  // 0c) topic lanes — forum threads and Bot-API direct-message topics
  // =========================================================================

  UPDATES.push(
    {
      update_id: 200,
      message: {
        message_id: 20,
        date: 1700000010,
        chat: { id: -200, type: "supergroup", is_forum: true },
        from: { id: 7, first_name: "Ada" },
        text: "hello forum topic",
        message_thread_id: 55,
        is_topic_message: true,
      },
    },
    {
      update_id: 201,
      message: {
        message_id: 21,
        date: 1700000011,
        chat: { id: 2, type: "private" },
        from: { id: 7, first_name: "Ada" },
        text: "hello dm topic",
        is_topic_message: true,
        direct_messages_topic: { topic_id: 900 },
      },
    },
    {
      update_id: 202,
      message: {
        message_id: 22,
        date: 1700000012,
        chat: { id: 3, type: "private" },
        from: { id: 7, first_name: "Ada" },
        text: "general topic",
        message_thread_id: 1,
        is_topic_message: true,
      },
    },
    {
      update_id: 204,
      message: {
        message_id: 30,
        date: 1700000014,
        chat: { id: -200, type: "supergroup", is_forum: true },
        from: { id: 7, first_name: "Ada" },
        message_thread_id: 55,
        is_topic_message: true,
        forum_topic_created: { name: "Test" },
      },
    },
    {
      update_id: 203,
      callback_query: {
        id: "cbq-topic",
        from: { id: 7, first_name: "Ada" },
        data: "cmd:resume",
        message: {
          message_id: 23,
          date: 1700000013,
          chat: { id: 2, type: "private" },
          is_topic_message: true,
          message_thread_id: 77,
        },
      },
    },
  )
  const laneAdapter = new TelegramAdapter()
  await laneAdapter.start(makeCtx({ token: "TESTTOKEN", apiBase: `http://127.0.0.1:${port}` }))
  await waitFor(
    () =>
      inbounds.some((m) => m.text === "hello forum topic") &&
      inbounds.some((m) => m.text === "hello dm topic") &&
      inbounds.some((m) => m.text === "general topic") &&
      inbounds.some((m) => m.msgRef?.id === "cbq:cbq-topic"),
    4000,
  )

  const forum = inbounds.find((m) => m.text === "hello forum topic")
  eq("0c) forum topic becomes a lane", forum?.room, {
    adapter: "telegram",
    channelRef: "-200",
    kind: "group",
    threadId: "55",
    threadKind: "forum",
  })
  const dmTopic = inbounds.find((m) => m.text === "hello dm topic")
  eq("0c) dm topic uses the direct-messages topic id", dmTopic?.room, {
    adapter: "telegram",
    channelRef: "2",
    kind: "dm",
    threadId: "900",
    threadKind: "dm",
  })
  const general = inbounds.find((m) => m.text === "general topic")
  eq("0c) General topic (id 1) is the main lane", general?.room, {
    adapter: "telegram",
    channelRef: "3",
    kind: "dm",
  })
  check(
    "0c) a contentless service message is not an inbound",
    inbounds.every((m) => m.msgRef?.id !== "30"),
  )

  const topicCb = inbounds.find((m) => m.msgRef?.id === "cbq:cbq-topic")
  eq("0c) a callback carries its lane", topicCb?.room, {
    adapter: "telegram",
    channelRef: "2",
    kind: "dm",
    threadId: "77",
    threadKind: "forum",
  })
  check("0c) the callback is acknowledged", await waitFor(() => callbackAnswers.includes("cbq-topic"), 2000))

  const sentBefore = sent.length
  await laneAdapter.send(
    { adapter: "telegram", channelRef: "2", kind: "dm", threadId: "900", threadKind: "dm" },
    { text: "into a dm topic" },
  )
  eq("0c) dm-topic send uses direct_messages_topic_id", sent[sentBefore]?.direct_messages_topic_id, 900)
  eq("0c) dm-topic send omits message_thread_id", sent[sentBefore]?.message_thread_id, undefined)

  const sentBefore2 = sent.length
  await laneAdapter.send(
    { adapter: "telegram", channelRef: "-200", kind: "group", threadId: "55", threadKind: "forum" },
    { text: "into a forum topic" },
  )
  eq("0c) forum-topic send uses message_thread_id", sent[sentBefore2]?.message_thread_id, 55)

  await laneAdapter.send({ adapter: "telegram", channelRef: "1", kind: "dm" }, { text: "main lane" })
  eq(
    "0c) main-lane send carries no thread params",
    [sent[sent.length - 1]?.message_thread_id, sent[sent.length - 1]?.direct_messages_topic_id],
    [undefined, undefined],
  )

  const editsBefore = edits.length
  await laneAdapter.edit(
    { adapter: "telegram", channelRef: "-200", kind: "group", threadId: "55", threadKind: "forum" },
    { id: "42", chat: "-200" },
    "edited in a topic",
  )
  eq(
    "0c) edits never carry thread params (Telegram rejects them)",
    [edits[editsBefore]?.message_thread_id, edits[editsBefore]?.direct_messages_topic_id],
    [undefined, undefined],
  )

  const actionsBefore = actions.length
  await laneAdapter.typing(
    { adapter: "telegram", channelRef: "-200", kind: "group", threadId: "55", threadKind: "forum" },
    true,
  )
  await waitFor(() => actions.length > actionsBefore, 2000)
  eq("0c) typing carries the lane", actions[actionsBefore]?.message_thread_id, 55)
  const actionsBefore2 = actions.length
  await laneAdapter.typing(
    { adapter: "telegram", channelRef: "3", kind: "dm", threadId: "1", threadKind: "forum" },
    true,
  )
  await waitFor(() => actions.length > actionsBefore2, 2000)
  check(
    "0c) typing omits the General topic id 1 (Telegram rejects it)",
    actions[actionsBefore2]?.message_thread_id === undefined,
  )
  // =========================================================================
  // 0d) topic rename (editForumTopic)
  // =========================================================================

  await laneAdapter.renameTopic(
    { adapter: "telegram", channelRef: "-200", kind: "group", threadId: "55", threadKind: "forum" },
    "  Database   WAL   file summary  ",
  )
  eq("0d) renameTopic collapses whitespace", topicRenames[0]?.name, "Database WAL file summary")
  eq("0d) renameTopic targets the lane", topicRenames[0]?.message_thread_id, 55)
  eq("0d) renameTopic targets the chat", topicRenames[0]?.chat_id, "-200")

  await laneAdapter.renameTopic(
    { adapter: "telegram", channelRef: "-200", kind: "group", threadId: "56", threadKind: "forum" },
    "x".repeat(200),
  )
  eq("0d) renameTopic caps at Telegram's 128", topicRenames[1]?.name?.length, 128)

  let noThread = false
  try {
    await laneAdapter.renameTopic({ adapter: "telegram", channelRef: "1", kind: "dm" }, "nope")
  } catch {
    noThread = true
  }
  check("0d) renameTopic refuses a room without a lane", noThread)

  let generalRefused = false
  try {
    await laneAdapter.renameTopic(
      { adapter: "telegram", channelRef: "1", kind: "dm", threadId: "1", threadKind: "forum" },
      "nope",
    )
  } catch {
    generalRefused = true
  }
  check("0d) renameTopic refuses the General topic", generalRefused)

  let apiError = false
  try {
    await laneAdapter.renameTopic(
      { adapter: "telegram", channelRef: "err", kind: "dm", threadId: "77", threadKind: "forum" },
      "will fail",
    )
  } catch {
    apiError = true
  }
  check("0d) renameTopic surfaces API failures to the caller", apiError)

  // =========================================================================
  // 0e) streaming drafts + the shared draft/typing budget
  // =========================================================================

  await laneAdapter.draft(
    { adapter: "telegram", channelRef: "-200", kind: "group", threadId: "55", threadKind: "forum" },
    4242,
    "**partial** answer",
  )
  eq("0e) draft goes through sendMessageDraft", drafts[0]?.draft_id, 4242)
  eq("0e) draft carries HTML", drafts[0]?.text, "<b>partial</b> answer")
  eq("0e) draft uses HTML parse mode", drafts[0]?.parse_mode, "HTML")
  eq("0e) draft asks for a stop button", drafts[0]?.can_stop, true)
  eq("0e) draft lands in the topic", drafts[0]?.message_thread_id, 55)

  await laneAdapter.draft({ adapter: "telegram", channelRef: "1", kind: "dm" }, 7, "plain")
  eq("0e) main-lane draft has no thread", drafts[1]?.message_thread_id, undefined)

  await laneAdapter.draft(
    { adapter: "telegram", channelRef: "1", kind: "dm", threadId: "39913", threadKind: "dm" },
    9,
    "in a dm topic",
  )
  eq("0e) a DM-topic draft carries its thread", drafts[2]?.message_thread_id, 39913)

  // Telegram meters drafts and typing together: 20 per 5s, 40 per 30s. Extra
  // frames are skipped locally, never sent into a flood wait.
  const beforeBudget = drafts.length
  for (let i = 0; i < 25; i += 1) {
    await laneAdapter.draft({ adapter: "telegram", channelRef: "budgetchat", kind: "dm" }, 100 + i, `frame ${i}`)
  }
  eq("0e) at most 20 draft frames per 5s window", drafts.length - beforeBudget, 20)

  const typingBeforeBudget = actions.length
  for (let i = 0; i < 3; i += 1) {
    await laneAdapter.typing({ adapter: "telegram", channelRef: "budgetchat", kind: "dm" }, true)
  }
  await sleep(50)
  eq("0e) typing shares the exhausted budget", actions.length - typingBeforeBudget, 0)

  // =========================================================================
  // 0g) reply keyboard menu
  // =========================================================================

  const menuAdapter = new TelegramAdapter()
  await menuAdapter.start(makeCtx({ token: "TESTTOKEN", apiBase: `http://127.0.0.1:${port}` }))
  const menuRoom = { adapter: "telegram", channelRef: "menu-default", kind: "dm" }

  const firstMenuAt = sent.length
  await menuAdapter.send(menuRoom, { text: "menu please" })
  const firstMenu = sent[firstMenuAt]
  eq("0g) first send carries the default menu rows", firstMenu?.reply_markup?.keyboard, [
    [{ text: "/new" }, { text: "/sessions" }, { text: "/models" }, { text: "/stop" }],
    [{ text: "/help" }, { text: "/status" }, { text: "/verbose" }, { text: "⋯ More" }],
  ])
  eq("0g) the menu is persistent", firstMenu?.reply_markup?.is_persistent, true)
  eq("0g) the menu resizes to fit", firstMenu?.reply_markup?.resize_keyboard, true)

  const secondMenuAt = sent.length
  await menuAdapter.send(menuRoom, { text: "second send" })
  eq("0g) the second send to the same chat carries no menu", sent[secondMenuAt]?.reply_markup, undefined)

  const retryRoom = { adapter: "telegram", channelRef: "menu-fail-first", kind: "dm" }
  const retryFirst = await menuAdapter.send(retryRoom, { text: "first plain send fails" })
  check("0g) a failed first plain send reports ok:false", retryFirst.ok === false, JSON.stringify(retryFirst))
  const retrySecondAt = sent.length
  await menuAdapter.send(retryRoom, { text: "second plain send" })
  check(
    "0g) the send after a failed first send carries the menu",
    Array.isArray(sent[retrySecondAt]?.reply_markup?.keyboard),
    JSON.stringify(sent[retrySecondAt]?.reply_markup),
  )
  const retryThirdAt = sent.length
  await menuAdapter.send(retryRoom, { text: "third plain send" })
  eq("0g) the next send carries no menu", sent[retryThirdAt]?.reply_markup, undefined)

  const inlineRoom = { adapter: "telegram", channelRef: "menu-inline", kind: "dm" }
  const inlineMenuAt = sent.length
  await menuAdapter.send(inlineRoom, {
    text: "inline only",
    buttons: [{ label: "OK", value: "ok" }],
  })
  eq(
    "0g) a send with inline buttons never carries a reply keyboard",
    sent[inlineMenuAt]?.reply_markup?.keyboard,
    undefined,
  )
  eq("0g) the inline send keeps its inline keyboard", sent[inlineMenuAt]?.reply_markup?.inline_keyboard, [
    [{ text: "OK", callback_data: "ok" }],
  ])

  const afterInlineAt = sent.length
  await menuAdapter.send(inlineRoom, { text: "plain after inline" })
  check(
    "0g) an inline send does not consume the chat's one menu",
    Array.isArray(sent[afterInlineAt]?.reply_markup?.keyboard),
    JSON.stringify(sent[afterInlineAt]?.reply_markup),
  )

  const offAdapter = new TelegramAdapter()
  await offAdapter.start(makeCtx({ token: "TESTTOKEN", apiBase: `http://127.0.0.1:${port}`, menu: [] }))
  const offAt = sent.length
  await offAdapter.send({ adapter: "telegram", channelRef: "menu-off", kind: "dm" }, { text: "no menu" })
  eq("0g) menu: [] disables the reply keyboard", sent[offAt]?.reply_markup, undefined)

  const customAdapter = new TelegramAdapter()
  await customAdapter.start(
    makeCtx({ token: "TESTTOKEN", apiBase: `http://127.0.0.1:${port}`, menu: [["/a"], ["/b"]] }),
  )
  const customAt = sent.length
  await customAdapter.send(
    { adapter: "telegram", channelRef: "menu-custom", kind: "dm" },
    { text: "custom" },
  )
  eq("0g) a custom menu is passed through", sent[customAt]?.reply_markup?.keyboard, [
    [{ text: "/a" }],
    [{ text: "/b" }],
  ])

  // =========================================================================
  // 0h) draft stop update, inbound stickers and dice
  // =========================================================================

  UPDATES.push(
    {
      update_id: 300,
      stopped_message_generation: {
        chat: { id: -200, type: "supergroup", is_forum: true },
        message_thread_id: 55,
        draft_id: 4242,
      },
    },
    {
      update_id: 301,
      stopped_message_generation: {
        chat: { id: 2, type: "private" },
        message_thread_id: 900,
        draft_id: 777,
      },
    },
    {
      update_id: 302,
      message: {
        message_id: 41,
        date: 1700000020,
        chat: { id: 5, type: "private" },
        from: { id: 7, first_name: "Ada" },
        sticker: {
          file_id: "sticker-1",
          file_unique_id: "sticker-u1",
          type: "regular",
          width: 512,
          height: 512,
          is_animated: false,
          is_video: false,
          emoji: "🐸",
        },
      },
    },
    {
      update_id: 303,
      message: {
        message_id: 42,
        date: 1700000021,
        chat: { id: 6, type: "private" },
        from: { id: 7, first_name: "Ada" },
        sticker: {
          file_id: "sticker-2",
          file_unique_id: "sticker-u2",
          type: "regular",
          width: 512,
          height: 512,
          is_animated: false,
          is_video: false,
        },
      },
    },
    {
      update_id: 304,
      message: {
        message_id: 43,
        date: 1700000022,
        chat: { id: 7, type: "private" },
        from: { id: 7, first_name: "Ada" },
        dice: { emoji: "🎲", value: 4 },
      },
    },
  )

  const surface = new TelegramAdapter()
  await surface.start(makeCtx({ token: "TESTTOKEN", apiBase: `http://127.0.0.1:${port}` }))
  const sawSurface = await waitFor(
    () =>
      inbounds.some((m) => m.msgRef?.id === "stop:-200:4242") &&
      inbounds.some((m) => m.msgRef?.id === "stop:2:777") &&
      inbounds.some((m) => m.msgRef?.id === "41") &&
      inbounds.some((m) => m.msgRef?.id === "42") &&
      inbounds.some((m) => m.msgRef?.id === "43"),
    6000,
  )
  check("0h) stop/sticker/dice updates arrive as inbounds", sawSurface, `saw ${inbounds.length}`)

  const stopForum = inbounds.find((m) => m.msgRef?.id === "stop:-200:4242")
  eq("0h) a draft stop maps to /stop", stopForum?.text, "/stop")
  eq("0h) a draft stop keeps the forum lane", stopForum?.room, {
    adapter: "telegram",
    channelRef: "-200",
    kind: "group",
    threadId: "55",
    threadKind: "forum",
  })
  eq("0h) a draft stop is dedupe-safe", stopForum?.msgRef, { id: "stop:-200:4242", chat: "-200" })
  eq("0h) a draft stop preserves the raw update", stopForum?.raw?.update_id, 300)

  const stopDm = inbounds.find((m) => m.msgRef?.id === "stop:2:777")
  eq("0h) a private-chat draft stop keeps the dm lane", stopDm?.room, {
    adapter: "telegram",
    channelRef: "2",
    kind: "dm",
    threadId: "900",
    threadKind: "dm",
  })

  const stickerEmoji = inbounds.find((m) => m.msgRef?.id === "41")
  eq("0h) a sticker maps to text with its emoji", stickerEmoji?.text, "[sticker 🐸]")
  eq("0h) a sticker has no FileRef", stickerEmoji?.file, undefined)
  eq("0h) a sticker keeps its room", stickerEmoji?.room, {
    adapter: "telegram",
    channelRef: "5",
    kind: "dm",
  })
  eq("0h) a sticker keeps its sender", stickerEmoji?.sender, { externalId: "7", name: "Ada" })

  const stickerPlain = inbounds.find((m) => m.msgRef?.id === "42")
  eq("0h) an emoji-less sticker still maps", stickerPlain?.text, "[sticker]")

  const dice = inbounds.find((m) => m.msgRef?.id === "43")
  eq("0h) a dice maps to text with emoji and value", dice?.text, "[dice 🎲 4]")
  eq("0h) a dice has no FileRef", dice?.file, undefined)

  // A group command addressed to the bot: the router's parser wants `/cmd`,
  // while mention detection must still see the original `@bot` suffix.
  await sleep(50)
  UPDATES.push({
    update_id: 305,
    message: {
      message_id: 44,
      date: 1700000023,
      chat: { id: -300, type: "group" },
      from: { id: 7, first_name: "Ada" },
      text: "/stop@waseet_test_bot",
      entities: [{ type: "bot_command", offset: 0, length: 18 }],
    },
  })
  check(
    "0h) a /command@bot message arrives as an inbound",
    await waitFor(() => inbounds.some((m) => m.msgRef?.id === "44"), 3000),
  )
  const command = inbounds.find((m) => m.msgRef?.id === "44")
  eq("0h) the @botname suffix is stripped from a command", command?.text, "/stop")
  eq("0h) the addressed command still counts as a mention", command?.mentionsBot, true)

  // =========================================================================
  // 0i) callbackRef, ⋯ More shorthand
  // =========================================================================

  const gatewayCallback = mapUpdate({
    update_id: 951,
    callback_query: {
      id: "cbq-gateway",
      from: { id: 7, first_name: "Ada" },
      data: "cmd:resume:ses_1",
      message: { message_id: 321, date: 1, chat: { id: 1, type: "private" } },
    },
  })
  eq("0i) a gateway button press carries callbackRef", gatewayCallback?.callbackRef, {
    id: "321",
    chat: "1",
  })
  const botCallback = mapUpdate({
    update_id: 950,
    callback_query: {
      id: "cbq-bot",
      from: { id: 7, first_name: "Ada" },
      data: "~b:cmd:resume:ses_1",
      message: { message_id: 322, date: 1, chat: { id: 1, type: "private" } },
    },
  })
  eq("0i) a bot-authored callback has no callbackRef", botCallback?.callbackRef, undefined)

  const more = mapUpdate({
    update_id: 952,
    message: {
      message_id: 50,
      date: 1,
      chat: { id: 1, type: "private" },
      from: { id: 7, first_name: "Ada" },
      text: "  ⋯ More  ",
    },
  })
  eq("0i) a typed ⋯ More becomes /more", more?.text, "/more")
  const botMore = mapUpdate({
    update_id: 953,
    message: {
      message_id: 51,
      date: 1,
      chat: { id: 1, type: "private" },
      from: { id: 7, first_name: "Ada" },
      text: "⋯ More",
      via_bot: { id: 9, is_bot: true },
    },
  })
  check(
    "0i) a bot-authored ⋯ More stays bot-authored",
    botMore?.botAuthored === true && botMore?.text !== "/more",
    JSON.stringify(botMore),
  )
  const keyboardMore = mapUpdate({
    update_id: 954,
    message: {
      message_id: 52,
      date: 1,
      chat: { id: 1, type: "private" },
      from: { id: 7, first_name: "Ada" },
      text: "▸ ⋯ More",
    },
  })
  check(
    "0i) a marked keyboard label ⋯ More is not /more",
    keyboardMore?.botAuthored === true && keyboardMore?.text === "[button press] ⋯ More",
    JSON.stringify(keyboardMore),
  )

  const finalContract = contractTest(adapter)
  check("h) contractTest still passes after stop", finalContract.pass, JSON.stringify(finalContract.failures))
}

// ---------------------------------------------------------------------------
// Observation and botCall, against a private mock and an in-memory sink.
// ---------------------------------------------------------------------------

async function observation() {
  const TOKEN = "987654321:PLANTEDabcdefghijklmnopqrstuvwxyz0123"
  const sent = []
  let pending = [
    { update_id: 1, message: { message_id: 1, date: 1, chat: { id: 5, type: "private" }, from: { id: 5 }, text: "PLANTED hello" } },
    { update_id: 2, poll: { question: "PLANTED" } },
  ]
  let flaky = 0
  const mock = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      const method = req.url.split("?")[0].split("/").pop()
      const answer = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(payload))
      }
      if (method === "getUpdates") {
        const result = pending
        pending = []
        return void setTimeout(() => answer(200, { ok: true, result }), 20)
      }
      if (method !== "getMe") sent.push({ method, params: JSON.parse(body || "{}") })
      if (method === "banChatMember") {
        return answer(400, { ok: false, description: `Bad Request: chat not found PLANTED ${TOKEN}` })
      }
      if (method === "sendGift") {
        flaky += 1
        return answer(500, { ok: false, description: "Internal Server Error" })
      }
      const result = method === "getFile" ? { file_path: "files/a.oga", file_size: 1 } : { message_id: 9 }
      answer(200, { ok: true, result })
    })
  })
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve))

  const rows = []
  let prunes = 0
  const sink = {
    tgObservationAdd: (batch) => rows.push(...batch),
    tgObservationRows: () => rows,
    tgObservationPrune: () => (prunes += 1),
  }
  const before = inbounds.length
  const adapter = new TelegramAdapter()
  await adapter.start({
    ...makeCtx({ token: TOKEN, apiBase: `http://127.0.0.1:${mock.address().port}` }),
    observations: sink,
  })
  // An earlier adapter's aborted poll can still deliver here: wait for this mock's own message.
  const own = await waitFor(() => inbounds.slice(before).some((m) => m.text === "PLANTED hello"), 3000)
  check("i) the mock's updates arrive", own, JSON.stringify(inbounds.slice(before)))
  check("i) updates are not written one by one", rows.length === 0, String(rows.length))

  const room = { adapter: "telegram", channelRef: "5", kind: "dm", threadId: "77", threadKind: "dm" }
  const poll = await adapter.botCall("SENDPOLL", { question: "PLANTED", options: [] }, room)
  eq("i) a bot call returns Telegram's result", [poll.ok, poll.result?.message_id], [true, 9])
  eq("i) the current chat and lane are filled in", [sent.at(-1).method, sent.at(-1).params.chat_id, sent.at(-1).params.direct_messages_topic_id], ["sendPoll", "5", 77])
  const file = await adapter.botCall("getFile", { file_id: "x" })
  eq("i) file_path is stripped", file.result, { file_size: 1 })
  const failed = await adapter.botCall("banChatMember", { chat_id: -1, user_id: 2 })
  check("i) Telegram's error comes back without the token", failed.ok === false && failed.errorCode === 400 && !failed.error.includes(TOKEN), JSON.stringify(failed))
  const gift = await adapter.botCall("sendGift", { user_id: 2, gift_id: "g" })
  check("i) a call that may have run is never repeated", gift.ok === false && flaky === 1, String(flaky))
  const count = sent.length
  const blocked = await adapter.botCall("getUpdates", { offset: -1 })
  check("i) a blocked method sends nothing", blocked.ok === false && blocked.blocked === true && sent.length === count)

  const report = adapter.observationReport()
  check(
    "i) the report names the dropped update and the bot's calls",
    report.ok === true && report.report.includes("dropped poll") && report.report.includes("sendPoll") && report.report.includes("banChatMember failed 1 time(s): chat not found"),
    JSON.stringify(report),
  )
  await adapter.botCall("sendDice", { chat_id: 5 })
  await adapter.stop()
  const stored = JSON.stringify(rows)
  check("i) stop flushes the rest", stored.includes("sendDice"))
  check("i) nothing planted is stored", !/PLANTED|987654321/.test(stored), stored.slice(0, 600))
  eq("i) pruned once for the day", prunes, 1)

  // A poll aborted by stop() may still reach the mock and take queued updates.
  await sleep(150)
  const broken = new TelegramAdapter()
  const seen = inbounds.length
  pending = [{ update_id: 3, message: { message_id: 3, date: 1, chat: { id: 5, type: "private" }, from: { id: 5 }, text: "hi" } }]
  const fail = () => {
    throw new Error("disk full")
  }
  await broken.start({
    ...makeCtx({ token: TOKEN, apiBase: `http://127.0.0.1:${mock.address().port}` }),
    observations: { tgObservationAdd: fail, tgObservationRows: fail, tgObservationPrune: fail },
  })
  check("i) a failing store does not disturb delivery", await waitFor(() => inbounds.length > seen, 3000))
  check("i) a failing store makes the report say so", broken.observationReport().ok === false)
  await broken.stop()
  await sleep(150)

  const retryRows = []
  let retryAdds = 0
  const retrySink = {
    tgObservationAdd: (batch) => {
      retryAdds += 1
      if (retryAdds === 1) throw new Error("disk full")
      retryRows.push(...batch)
    },
    tgObservationRows: () => retryRows,
    tgObservationPrune: () => 0,
  }
  const retrying = new TelegramAdapter()
  pending = [{ update_id: 4, poll: { id: "retry" } }]
  await retrying.start({
    ...makeCtx({ token: TOKEN, apiBase: `http://127.0.0.1:${mock.address().port}` }),
    observations: retrySink,
  })
  await waitFor(() => pending.length === 0, 3000)
  await sleep(80)
  const firstReport = retrying.observationReport()
  const secondReport = retrying.observationReport()
  check(
    "a failed observation flush keeps totals and retries next time",
    firstReport.ok && secondReport.ok && retryAdds === 2 && secondReport.report.includes("dropped poll"),
    JSON.stringify({ retryAdds, firstReport, secondReport }),
  )
  const retryCount = retryRows
    .filter((row) => row.kind.includes('"kind":"poll"'))
    .reduce((sum, row) => sum + row.count, 0)
  check("the retried flush stores the dropped poll once", retryCount === 1, JSON.stringify(retryRows))
  await retrying.stop()

  mock.closeAllConnections()
  await new Promise((resolve) => mock.close(resolve))
}

async function botFixes() {
  const TOKEN = "987654321:PLANTEDabcdefghijklmnopqrstuvwxyz0123"
  const room = { adapter: "telegram", channelRef: "7", kind: "dm" }
  const calls = []
  let handler = () => null
  let throwToken = false
  let mid = 200
  const J = (status, body) => new Response(JSON.stringify(body), { status })
  const fetch_ = async (url, init) => {
    const method = String(url).split("/").pop().split("?")[0]
    if (method === "getUpdates") {
      return await new Promise((_, reject) => {
        const signal = init?.signal
        const stop = () => {
          const error = new Error("aborted")
          error.name = "AbortError"
          reject(error)
        }
        if (signal?.aborted) stop()
        else signal?.addEventListener("abort", stop, { once: true })
      })
    }
    if (throwToken) throw new Error(`fetch failed for https://api.telegram.org/bot${TOKEN}/${method}`)
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
    calls.push({ method, body })
    const response = await handler(method, body)
    if (response) return response
    return J(200, { ok: true, result: method === "getMe" ? { id: 1, username: "fix_bot" } : { message_id: ++mid } })
  }
  const logs = []
  const rows = []
  const adapter = new TelegramAdapter()
  await adapter.start({
    cfg: { token: TOKEN },
    fetch: fetch_,
    onInbound() {},
    observations: {
      tgObservationAdd: (batch) => rows.push(...batch),
      tgObservationRows: () => rows,
      tgObservationPrune: () => 0,
    },
    log: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
      error: (message) => logs.push(message),
      debug() {},
    },
  })

  const viaBot = mapUpdate(
    {
      update_id: 1,
      message: {
        message_id: 1,
        date: 1,
        chat: { id: 7, type: "private" },
        from: { id: 7 },
        via_bot: { id: 1 },
        text: "hi",
      },
    },
    { id: 1, username: "fix_bot" },
  )
  check("a message sent via another bot is bot-authored", viaBot?.botAuthored === true && viaBot?.text === "[sent via a bot] hi", JSON.stringify(viaBot))

  handler = (method) =>
    method === "setMyName" ? J(429, { ok: false, description: "Too Many Requests: retry after 80000" }) : null
  const hugeStarted = Date.now()
  const huge = await adapter.botCall("setMyName", { name: "x" }, room)
  const hugeMs = Date.now() - hugeStarted
  const hugeCalls = calls.filter((call) => call.method === "setMyName").length
  check(
    "a bot call with a huge retry_after returns the error promptly",
    huge.ok === false && /retry after 80000/i.test(huge.error ?? "") && hugeMs < 1500,
    `${hugeMs}ms ${JSON.stringify(huge)}`,
  )
  await sleep(100)
  check("a failed bot call does not run later", calls.filter((call) => call.method === "setMyName").length === hugeCalls)

  let titleOnce = true
  handler = (method) => {
    if (method === "setChatTitle" && titleOnce) {
      titleOnce = false
      return J(429, { ok: false, description: "Too Many Requests: retry after 4" })
    }
    return null
  }
  const titleCall = adapter.botCall("setChatTitle", { chat_id: 7, title: "x" }, room)
  await sleep(50)
  const replyStarted = Date.now()
  const reply = await adapter.send(room, { text: "reply after bot 429" })
  const replyMs = Date.now() - replyStarted
  const titleResult = await titleCall
  check("a bot-only 429 does not delay a gateway reply", reply.ok && replyMs < 500, `${replyMs}ms ${JSON.stringify(reply)}`)
  check(
    "a bot call with a moderate retry_after returns the error with retry_after",
    titleResult.ok === false && /retry after 4/i.test(titleResult.error ?? ""),
    JSON.stringify(titleResult),
  )
  const titleCalls = calls.filter((call) => call.method === "setChatTitle").length
  await sleep(80)
  check("a rejected bot call does not execute later", calls.filter((call) => call.method === "setChatTitle").length === titleCalls)

  let retryOnce = true
  handler = (method) => {
    if (method === "setChatDescription" && retryOnce) {
      retryOnce = false
      return J(429, { ok: false, description: "Too Many Requests: retry after 0" })
    }
    return null
  }
  const retried = await adapter.botCall("setChatDescription", { chat_id: 7 }, room)
  check(
    "a short bot 429 is retried once",
    retried.ok === true && calls.filter((call) => call.method === "setChatDescription").length === 2,
    JSON.stringify(retried),
  )

  logs.length = 0
  handler = (method) =>
    method === "editMessageText"
      ? J(400, { ok: false, description: `Bad Request: can't parse entities: Unsupported start tag "PLANTEDNAME"` })
      : null
  const badEdit = await adapter.botCall("editMessageText", { chat_id: 7, message_id: 5, text: "x" }, room)
  check("a bot edit failure returns Telegram's error", badEdit.ok === false && badEdit.errorCode === 400, JSON.stringify(badEdit))
  let unknownOnce = true
  handler = (method) => {
    if (method === "doPlantedSecret" && unknownOnce) {
      unknownOnce = false
      return J(429, { ok: false, description: "Too Many Requests: retry after 0" })
    }
    return null
  }
  const unknown = await adapter.botCall("doPlantedSecret", { chat_id: 7 }, room)
  check("an unknown method still works after its short 429", unknown.ok === true && unknown.known === false, JSON.stringify(unknown))
  const joinedLogs = logs.join("\n")
  check(
    "gateway logs carry no model-chosen method or raw Telegram text",
    !/PLANTEDNAME|doPlantedSecret/i.test(joinedLogs) && /unknown/.test(joinedLogs),
    joinedLogs,
  )

  logs.length = 0
  throwToken = true
  const tokenSend = await adapter.send(room, { text: "token failure" })
  const tokenBot = await adapter.botCall("sendDice", { chat_id: 7 }, room)
  throwToken = false
  check(
    "a fetch exception carrying the token URL is redacted",
    tokenSend.ok === false &&
      !String(tokenSend.error).includes(TOKEN) &&
      tokenBot.ok === false &&
      !String(tokenBot.error).includes(TOKEN),
    JSON.stringify({ tokenSend, tokenBot }),
  )
  check("gateway logs carry no token from a fetch exception", !logs.join("\n").includes(TOKEN), logs.join("\n"))
  const report = adapter.observationReport()
  check(
    "network failures are reported separately and token-free",
    report.ok && report.report.includes("network failure") && !report.report.includes(TOKEN),
    JSON.stringify(report),
  )

  let releaseHang
  handler = (method) => (method === "setChatDescription" ? new Promise((resolve) => (releaseHang = resolve)) : null)
  void adapter.botCall("setChatDescription", { chat_id: 7 }, room)
  await sleep(80)
  const queuedEdit = adapter.botCall("editMessageText", { chat_id: 7, message_id: 6, text: "q" }, room)
  await sleep(30)
  const afterHangStarted = Date.now()
  const afterHang = await adapter.send(room, { text: "after hung bot call" })
  check("a hung bot call does not block gateway replies", afterHang.ok && Date.now() - afterHangStarted < 500, `${Date.now() - afterHangStarted}ms`)
  const editsBeforeStop = calls.filter((call) => call.method === "editMessageText").length
  await adapter.stop()
  const queuedResult = await queuedEdit
  check(
    "a bot call queued at stop fails and never runs",
    queuedResult.ok === false && calls.filter((call) => call.method === "editMessageText").length === editsBeforeStop,
    JSON.stringify(queuedResult),
  )
  void releaseHang
}

// ---------------------------------------------------------------------------

let crashed = null
try {
  await main()
  await observation()
  await botFixes()
} catch (error) {
  crashed = error
  check("smoke run completed without throwing", false, String(error?.stack ?? error))
} finally {
  // Several adapters keep long-polling until process exit; close their live
  // sockets so the mock server's close() callback cannot starve.
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}

console.log("")
if (crashed === null && failures === 0) {
  console.log("PASS all telegram smoke checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
