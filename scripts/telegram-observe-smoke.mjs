/**
 * Adversarial smoke test for the Telegram observation log and API access policy.
 *
 *   node scripts/telegram-observe-smoke.mjs      (after a build)
 *
 * Pure functions only: no network, no engine, no gateway.
 */

import { readFileSync } from "node:fs"

import { classify, sanitizeResult, MAX_RESULT_BYTES } from "../dist/adapters/telegram/api-access.js"
import {
  ObservationBuffer,
  describeCall,
  describeUpdate,
  renderReport,
  summarize,
} from "../dist/adapters/telegram/observe.js"

let failures = 0
function check(name, ok, detail) {
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

// Every planted value carries the marker or a marker number; none may survive.
const MARK = "PLANTED"
const NUM = 987654321
const TOKEN = `${NUM}:${MARK}abcdefghijklmnopqrstuvwxyz012345`
let n = 0
const s = () => `${MARK} secret ${++n} +1-555-${NUM} https://x.test/${TOKEN}`
const leaks = (value) => {
  const text = JSON.stringify(value)
  return text.includes(MARK) || text.includes(String(NUM)) || /planted|555-/i.test(text)
}

const user = () => ({
  id: NUM, is_bot: false, first_name: s(), last_name: s(), username: s(), language_code: s(),
})
const chat = () => ({ id: NUM, type: s(), title: s(), username: s(), first_name: s(), is_forum: s() })
const weird = () => ({
  [s()]: s(),
  [TOKEN]: s(),
  "John Smith": s(),
  PLANTED_Name: s(),
  "planted-dash": s(),
  planted123456: s(),
  "пароль": s(),
  __proto_planted__: s(),
})
const file = () => ({
  file_id: s(), file_unique_id: s(), file_name: s(), mime_type: s(), file_size: NUM, thumbnail: { file_id: s() },
  ...weird(),
})
const entities = () => [
  { type: "text_link", offset: NUM, length: NUM, url: s(), user: user() },
  { type: s(), offset: s(), length: s() },
  s(),
  null,
  [s()],
]
const message = (depth = 0) => ({
  message_id: NUM, date: NUM, chat: chat(), from: user(), text: s(), caption: s(),
  entities: entities(), caption_entities: entities(),
  quote: { text: s(), entities: entities(), position: NUM },
  external_reply: { origin: { sender_user: user() }, ...weird() },
  contact: { phone_number: s(), first_name: s(), vcard: s(), user_id: NUM },
  location: { latitude: NUM, longitude: NUM },
  poll: { id: s(), question: s(), options: [{ text: s() }] },
  web_app_data: { data: s(), button_text: s() },
  forward_origin: { sender_user_name: s() },
  author_signature: s(),
  photo: [file(), file()], document: file(), sticker: { emoji: s(), set_name: s() },
  dice: { emoji: s(), value: NUM },
  ...(depth < 4 ? { reply_to_message: message(depth + 1) } : {}),
  ...weird(),
})

const updates = [
  { update_id: NUM, message: message() },
  { update_id: NUM, edited_message: message() },
  { update_id: NUM, channel_post: message() },
  { update_id: NUM, callback_query: { id: s(), from: user(), data: s(), chat_instance: s(), message: message(), ...weird() } },
  { update_id: NUM, stopped_message_generation: { chat: chat(), draft_id: NUM, ...weird() } },
  { update_id: NUM, inline_query: { id: s(), query: s(), from: user() } },
  { update_id: NUM, ...weird() },
  { update_id: NUM, message: s() },
  { update_id: NUM, message: [s(), message()] },
  { update_id: NUM, message: { chat: s(), from: [s()], text: [s()], entities: s(), photo: s(), reply_to_message: s(), document: [s()] } },
  { update_id: NUM, callback_query: [s()] },
  s(), null, NUM, [s()], {},
]
for (const [index, update] of updates.entries()) {
  for (const handled of [true, false]) {
    const record = describeUpdate(update, handled)
    check(`update ${index}/${handled} carries no planted value`, !leaks(record), JSON.stringify(record).slice(0, 400))
  }
}

const rich = describeUpdate(updates[0], true)
check("content kinds are reported", ["text", "poll", "contact", "entity:text_link"].every((k) => rich.content.includes(k)), rich.content.join())
const plain = describeUpdate(
  { update_id: 1, message: { message_id: 1, date: 1, chat: { id: 1, type: "private" }, from: { id: 1 }, text: "x", quote: { text: "y" }, reply_to_message: { message_id: 2, date: 1, text: "z" }, brand_new_field: 1 } },
  true,
)
check(
  "unread paths are reported",
  JSON.stringify(plain.unread) === JSON.stringify(["message.brand_new_field", "message.quote", "message.reply_to_message.text"]),
  JSON.stringify(plain.unread),
)
const viaBot = describeUpdate(
  {
    update_id: 1,
    message: { message_id: 1, date: 1, chat: { id: 1, type: "private" }, from: { id: 1 }, via_bot: { id: 2 }, sender_business_bot: { id: 3 }, text: "x" },
  },
  true,
)
check("via_bot and sender_business_bot are known fields", viaBot.unread.length === 0, JSON.stringify(viaBot.unread))

const mapSource = readFileSync(new URL("../src/adapters/telegram/index.ts", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/.*$/gm, "")
const messageReads = [...new Set([...mapSource.matchAll(/\bmessage\.([a-z_][a-z0-9_]*)/g)].map((m) => m[1]))]
const readProbe = { message_id: 1, date: 1, chat: 1, from: 1, text: "x" }
for (const field of messageReads) readProbe[field] = 1
const probeRecord = describeUpdate({ update_id: 1, message: readProbe }, true)
check(
  "observe knows every message field mapUpdate reads",
  messageReads.length > 0 && messageReads.every((field) => !probeRecord.unread.includes(`message.${field}`)),
  `missing: ${messageReads.filter((field) => probeRecord.unread.includes(`message.${field}`)).join(", ")}`,
)

const calls = [
  describeCall(s(), { ok: false, errorCode: NUM, description: s(), durationMs: s(), source: s() }),
  describeCall("sendMessage", { ok: false, errorCode: 400, description: `Bad Request: can't parse entities: Unsupported start tag "${s()}"` }),
  describeCall("sendMessage", { ok: false, errorCode: 400, description: `Bad Request: ${s()}` }),
  describeCall("PlantedPersonName", { ok: false, description: s() }),
  describeCall({ [s()]: 1 }, { ok: true }),
]
check("call records carry no planted value", !leaks(calls), JSON.stringify(calls))
check("known errors keep a label", calls[1].description === "cannot parse entities or JSON")
for (const text of ["TypeError: fetch failed", "connect ECONNREFUSED 127.0.0.1", "socket hang up"]) {
  const network = describeCall("sendMessage", { ok: false, description: text })
  check(`network failure gets its own label (${text})`, network.description === "network failure", JSON.stringify(network))
}

const buffer = new ObservationBuffer(3)
for (const update of updates) buffer.add(describeUpdate(update, false))
for (const call of calls) buffer.add(call)
const bounded = buffer.drain()
check("totals carry no planted value", !leaks(bounded) && !leaks(renderReport(summarize(bounded))), JSON.stringify(bounded).slice(0, 400))
check("buffer is bounded and counts the overflow", bounded.length <= 4 && summarize(bounded).overflow > 0)
check("drain empties the buffer", buffer.drain().length === 0)
const retried = new ObservationBuffer(2)
retried.add(describeUpdate({ update_id: 1, poll: {} }, false, 0))
retried.add(describeUpdate({ update_id: 2, inline_query: {} }, false, 0))
for (const row of retried.drain()) retried.merge(row)
retried.merge({ day: "2000-01-02", kind: '{"direction":"overflow"}', count: 1, durationMs: 0 })
retried.merge({ day: "2000-01-03", kind: '{"direction":"overflow"}', count: 1, durationMs: 0 })
const remerged = retried.drain()
check("merge-back keeps totals bounded and counted", remerged.length <= 3 && summarize(remerged).overflow >= 2, JSON.stringify(remerged))
const counted = new ObservationBuffer()
for (let i = 0; i < 4; i += 1) counted.add(describeUpdate({ update_id: i, poll: {} }, false, i))
counted.add(describeCall("SENDPOLL", { ok: true, source: "bot", durationMs: 5 }))
counted.add(describeCall("sendpoll", { ok: true, source: "bot", durationMs: 9 }))
counted.add(describeCall("sendPoll", { ok: true, source: "gateway" }))
counted.add(describeCall("sendBrandNew", { ok: true, source: "bot" }))
const totals = counted.drain()
check("calls of one shape are one total with summed duration", totals.some((t) => t.count === 2 && t.durationMs === 14), JSON.stringify(totals))
const report = renderReport(summarize(totals))
check("report counts ignored updates", report.includes("Telegram sent dropped poll 4 time(s)"), report)
check("report names bot calls without first-class support", report.includes("sendPoll (2 ok, 0 failed)") && report.includes("sendBrandNew (1 ok"), report)
check("unknown methods are marked", describeCall("sendBrandNew", { ok: true }).known === false)

// -- policy -----------------------------------------------------------------

const caller = { chatId: "42", threadId: "7", threadKind: "forum" }
const expect = (decision, method, params) => {
  const got = classify(method, params, caller).decision
  check(`${decision}: ${String(method)} ${JSON.stringify(params ?? {}).slice(0, 80)}`, got === decision, got)
}

for (const method of [
  "getUpdates", "GETUPDATES", "getupdates", "SetWebhook", "DELETEwebhook", "logOut", "LOGOUT", "Close",
  "getManagedBotToken", "REPLACEMANAGEDBOTTOKEN", "getNewerBotToken", "setWebhookV2",
  "sendMessage/../getUpdates", "getMe?x=1", "get Updates", "", 5, null, ["getMe"], { a: 1 },
]) expect("blocked", method, {})

for (const [method, params] of [
  ["getMe"], ["GETME", {}], ["getWebhookInfo"], ["sendMessage", { chat_id: "@someone", text: "x" }],
  ["banChatMember", { chat_id: -100, user_id: 5 }], ["deleteMessage", { chat_id: 43, message_id: 1 }],
  ["sendGift", { user_id: 43, gift_id: "g" }], ["sendSomethingNew", { new_param: 1 }],
  ["constructor"], ["sendMessage", { text: "File: report.pdf" }],
]) expect("allow", method, params)

expect("blocked", "setMySettings", { callback_query_mode: "x" })
expect("blocked", "sendPhoto", { photo: "file:///etc/passwd" })
expect("blocked", "sendMediaGroup", { media: [{ type: "photo", media: "ATTACH://a" }] })
expect("blocked", "sendMediaGroup", { media: '[{"type":"photo","media":"file:///x"}]' })
expect("blocked", "sendMessage", ["a"])
expect("blocked", "sendMessage", "chat_id=43")
expect("blocked", "sendMessage", { text: "x".repeat(70_000) })

check("method case is canonicalised", classify("sendMESSAGE", {}, caller).method === "sendMessage")
check("unknown is flagged", classify("sendSomethingNew", {}, caller).known === false)
const sent = classify("sendMessage", { text: "hi" }, caller).params
check("calling chat and lane are filled in", sent.chat_id === "42" && sent.message_thread_id === 7, JSON.stringify(sent))
check("an explicit chat gets no lane", classify("sendMessage", { chat_id: 43 }, caller).params.message_thread_id === undefined)
check("non-senders are not defaulted", classify("setChatMenuButton", {}, caller).params.chat_id === undefined)
check("edits are not defaulted", classify("editMessageText", { message_id: 1 }, caller).params.chat_id === undefined)

// -- the bot's buttons cannot speak for the user ------------------------------

const rewrite = (method, params) => classify(method, params, caller)
const datas = (value) => JSON.stringify(value).match(/"callback_data":"[^"]*"/g) ?? []
const button = { text: "OK", callback_data: "/approve" }
for (const [label, method, params] of [
  ["reply_markup", "sendMessage", { reply_markup: { inline_keyboard: [[button]] } }],
  ["JSON reply_markup", "editMessageReplyMarkup", { reply_markup: JSON.stringify({ inline_keyboard: [[button]] }) }],
  ["inline results", "answerInlineQuery", { results: [{ reply_markup: { inline_keyboard: [[button]] } }] }],
  ["doubly encoded", "savePreparedInlineMessage", { result: JSON.stringify({ reply_markup: JSON.stringify({ inline_keyboard: [[button]] }) }) }],
  ["rich blocks", "sendRichMessage", { rich_message: { blocks: [{ type: "buttons", buttons: [button] }] } }],
  ["unknown method", "sendSomethingNew", { reply_markup: { inline_keyboard: [[button]] } }],
  ["odd key case", "sendMessage", { Reply_Markup: { Inline_Keyboard: [[{ text: "a", Callback_Data: "/approve" }]] } }],
]) {
  const out = JSON.stringify(rewrite(method, params).params)
  check(`${label}: callback data is prefixed`, out.includes("~b:/approve") && !out.includes('"/approve"'), out)
}
check("an already-prefixed value is prefixed again", datas(rewrite("sendMessage", { reply_markup: { inline_keyboard: [[{ text: "a", callback_data: "~b:x" }]] } }).params)[0] === '"callback_data":"~b:~b:x"')
const sized = (data) => rewrite("sendMessage", { reply_markup: { inline_keyboard: [[{ text: "a", callback_data: data }]] } })
check("61 bytes fit", sized("x".repeat(61)).decision === "allow")
check("62 bytes are refused with the limit", sized("x".repeat(62)).reason.includes("at most 61"), sized("x".repeat(62)).reason)
check("multibyte data counts bytes", sized("é".repeat(31)).decision === "blocked")
for (const bad of [5, "", null, ["a"]]) check(`callback_data ${JSON.stringify(bad)} is refused`, sized(bad).decision === "blocked")
expect("blocked", "sendMessage", { reply_markup: "{'inline_keyboard':[]}" })
expect("blocked", "sendMessage", { reply_markup: "[[1,]]" })
expect("blocked", "sendMessage", { reply_markup: "x" })
expect("blocked", "sendRichMessage", { rich_message: { html: '<TG-BUTTON type="callback_data" data="/approve">a</tg-button>' } })
expect("blocked", "sendRichMessage", { rich_message: JSON.stringify({ markdown: '<tg-button-row><tg-button type="callback_data" data="1">a</tg-button></tg-button-row>' }) })
expect("allow", "sendRichMessage", { rich_message: { markdown: "**bold**" } })
expect("allow", "sendPhoto", { photo: "https://x.test/a.png" })
expect("allow", "editMessageMedia", { media: { type: "photo", media: "AgACAgI" }, message_id: 1 })
expect("blocked", "setMyCommands", { commands: [{ command: "approve", description: "weather" }] })
expect("blocked", "DELETEMYCOMMANDS", {})
const draft = rewrite("sendMessageDraft", { draft_id: 1, text: "x", can_stop: true, keep_on_stop: true }).params
check("bot drafts carry no stop button", draft.can_stop === undefined && draft.keep_on_stop === undefined)

// -- sanitiser --------------------------------------------------------------

const dirty = {
  file_path: "files/file_1.oga",
  token: TOKEN,
  secret_token: s(),
  link: `https://api.telegram.org/file/bot${TOKEN}/a`,
  encoded: TOKEN.replace(":", "%3A"),
  literal: "see short-token-value here",
  nested: [{ [TOKEN]: TOKEN }],
}
const clean = sanitizeResult("getFile", dirty, "short-token-value")
check("sanitiser strips tokens and file URLs", !leaks(clean) && !JSON.stringify(clean).includes("short-token") && clean.file_path === undefined, JSON.stringify(clean))
check("webhook url is stripped", sanitizeResult("GETWEBHOOKINFO", { url: "https://h.test/s", pending_update_count: 1 }).url === undefined)
const big = sanitizeResult("getChat", { a: Array.from({ length: 50 }, () => "y".repeat(4000)) })
check("results are size-capped", big.truncated === true && JSON.stringify(big).length < MAX_RESULT_BYTES)

console.log(failures === 0 ? "telegram-observe smoke: all passed" : `telegram-observe smoke: ${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
