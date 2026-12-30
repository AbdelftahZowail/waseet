/**
 * Metadata-only observation of Telegram traffic — pure, no I/O.
 *
 * A record never carries a value from an update or a call: only names from the
 * tables below, identifier-shaped field names, numbers for time/duration/error
 * code, and fixed description labels.
 */

import { canonicalMethod } from "./api-access.js"

const words = (text: string): ReadonlySet<string> => new Set(text.split(" ").filter((word) => word !== ""))

/** Bot API 10.5 `Update` fields (besides `update_id`). */
const UPDATE_KINDS = words(
  "message edited_message channel_post edited_channel_post business_connection business_message " +
    "edited_business_message deleted_business_messages guest_message message_reaction " +
    "message_reaction_count inline_query chosen_inline_result callback_query widget_query " +
    "shared_widget_query shipping_query pre_checkout_query purchased_paid_media poll poll_answer " +
    "my_chat_member chat_member chat_join_request chat_boost removed_chat_boost managed_bot " +
    "subscription stopped_message_generation",
)

const ENTITY_TYPES = words(
  "mention hashtag cashtag bot_command url email phone_number bank_card_number ton_address bold " +
    "italic underline strikethrough spoiler blockquote expandable_blockquote code pre text_link " +
    "text_mention custom_emoji date_time",
)

/** Message fields whose presence says what the message is made of. */
const CONTENT_KINDS = words(
  "text caption rich_message animation audio document live_photo paid_media photo sticker story " +
    "video video_note widget checklist contact dice game poll venue location " +
    "new_chat_members left_chat_member chat_owner_left chat_owner_changed new_chat_title " +
    "new_chat_photo delete_chat_photo group_chat_created supergroup_chat_created " +
    "channel_chat_created message_auto_delete_timer_changed migrate_to_chat_id " +
    "migrate_from_chat_id pinned_message invoice successful_payment refunded_payment users_shared " +
    "chat_shared gift unique_gift gift_upgrade_sent connected_website write_access_allowed " +
    "passport_data proximity_alert_triggered boost_added chat_background_set checklist_tasks_done " +
    "checklist_tasks_added community_chat_added community_chat_joined community_chat_removed " +
    "direct_message_price_changed forum_topic_created forum_topic_edited forum_topic_closed " +
    "forum_topic_reopened general_forum_topic_hidden general_forum_topic_unhidden " +
    "giveaway_created giveaway giveaway_winners giveaway_completed managed_bot_created " +
    "paid_message_price_changed paid_messages_waived poll_option_added poll_option_deleted " +
    "suggested_post_approved suggested_post_approval_failed suggested_post_declined " +
    "suggested_post_paid suggested_post_refunded ton_wallet_transfer video_chat_scheduled " +
    "video_chat_started video_chat_ended video_chat_participants_invited web_app_data",
)

/**
 * One object type as the adapter sees it. `read` fields are consumed (a child
 * shape walks into them), `ambient` fields carry nothing a feature would need,
 * `fields` are the other schema fields: present means unread.
 */
interface Shape {
  read: Record<string, Shape | null>
  ambient: ReadonlySet<string>
  fields: ReadonlySet<string>
}

const shape = (read: Record<string, Shape | null>, fields = "", ambient = ""): Shape => ({
  read,
  fields: words(fields),
  ambient: words(ambient),
})
const leaves = (names: string): Record<string, null> =>
  Object.fromEntries([...words(names)].map((name) => [name, null]))

const USER = shape(
  leaves("id first_name username"),
  "added_to_attachment_menu",
  "is_bot last_name language_code is_premium",
)
const CHAT = shape(leaves("id type is_forum"), "is_direct_messages", "title username first_name last_name")
const ENTITY = shape(
  { ...leaves("type offset length"), user: USER },
  "url language custom_emoji_id unix_time date_time_format",
)
const FILE_AMBIENT = "file_unique_id width height duration thumbnail"
const PHOTO = shape(leaves("file_id file_size"), "", FILE_AMBIENT)
const DOCUMENT = shape(leaves("file_id file_name mime_type file_size"), "", FILE_AMBIENT)
const STICKER = shape(
  leaves("emoji"),
  "file_id type is_animated is_video set_name premium_animation mask_position custom_emoji_id",
  `${FILE_AMBIENT} needs_repainting file_size`,
)
const DICE = shape(leaves("emoji value"))
const TOPIC = shape(leaves("topic_id"), "user")

const MESSAGE_FIELDS = [
  ...CONTENT_KINDS,
  ..."sender_chat sender_boost_count sender_business_bot sender_tag receiver_user ephemeral_message_id guest_query_id business_connection_id forward_origin is_automatic_forward external_reply quote reply_to_story reply_to_checklist_task_id reply_to_poll_option_id via_bot guest_bot_caller_user guest_bot_caller_chat edit_date is_paid_post media_group_id author_signature paid_star_count link_preview_options suggested_post_info effect_id show_caption_above_media has_media_spoiler reply_markup reply_to_message".split(
    " ",
  ),
].join(" ")
const MESSAGE_AMBIENT = "date has_protected_content is_from_offline"

/** The quoted message: the adapter reads only who wrote it. */
// Every message in a topic quotes the topic's creation notice.
const REPLY = shape(
  { from: USER },
  MESSAGE_FIELDS,
  `${MESSAGE_AMBIENT} message_id chat message_thread_id is_topic_message forum_topic_created`,
)

const MESSAGE: Shape = shape(
  {
    ...leaves("message_id message_thread_id is_topic_message text caption"),
    chat: CHAT,
    from: USER,
    via_bot: USER,
    sender_business_bot: USER,
    entities: ENTITY,
    caption_entities: ENTITY,
    reply_to_message: REPLY,
    photo: PHOTO,
    document: DOCUMENT,
    sticker: STICKER,
    dice: DICE,
    direct_messages_topic: TOPIC,
  },
  MESSAGE_FIELDS,
  MESSAGE_AMBIENT,
)

/** A pressed button's message is the bot's own, so only its lane matters. */
const CALLBACK_MESSAGE = shape(
  { ...leaves("message_thread_id"), chat: CHAT, direct_messages_topic: TOPIC },
  "",
  `${MESSAGE_FIELDS} ${MESSAGE_AMBIENT} message_id from is_topic_message`,
)

const PAYLOADS: Readonly<Record<string, Shape>> = {
  message: MESSAGE,
  edited_message: MESSAGE,
  callback_query: shape(
    { ...leaves("id data"), from: USER, message: CALLBACK_MESSAGE },
    "inline_message_id game_short_name",
    "chat_instance",
  ),
  stopped_message_generation: shape({ ...leaves("message_thread_id draft_id"), chat: CHAT }),
}

const UNKNOWN = "<unknown>"
const MAX_PATHS = 24
const MAX_ITEMS = 50
const MAX_KEYS = 120

/** Lowercase words joined by underscores: what a Bot API field name looks like. */
const fieldName = (key: string): string =>
  key.length <= 40 && /^[a-z]{1,15}(_[a-z]{1,15}){0,5}$/.test(key) ? key : UNKNOWN

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export interface InboundRecord {
  time: number
  direction: "in"
  kind: string
  /** False when the adapter dropped the update. */
  handled: boolean
  content: string[]
  unread: string[]
  /** The adapter threw while mapping the update. */
  failed?: true
}

export interface CallRecord {
  time: number
  direction: "out"
  source: "gateway" | "bot"
  method: string
  /** Present when the method is not in the reviewed list. */
  known?: false
  ok: boolean
  errorCode?: number
  description?: string
  durationMs?: number
}

export type ObservationRecord = InboundRecord | CallRecord

function walk(value: unknown, spec: Shape, path: string, unread: Set<string>, content: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value.slice(0, MAX_ITEMS)) walk(item, spec, path, unread, content)
    return
  }
  if (!isObject(value)) return
  if (spec === ENTITY) {
    const type = typeof value.type === "string" && ENTITY_TYPES.has(value.type) ? value.type : UNKNOWN
    content.add(`entity:${type}`)
  }
  for (const key of Object.keys(value).slice(0, MAX_KEYS)) {
    if (spec === MESSAGE && CONTENT_KINDS.has(key)) content.add(key)
    if (Object.hasOwn(spec.read, key)) {
      const child = spec.read[key]
      if (child !== null && child !== undefined) walk(value[key], child, `${path}.${key}`, unread, content)
    } else if (!spec.ambient.has(key)) {
      // Never descend into an unread field: its keys are not ours to record.
      unread.add(`${path}.${spec.fields.has(key) ? key : fieldName(key)}`)
    }
  }
}

/** Describe one raw update. `handled` is whether the adapter produced an inbound. */
export function describeUpdate(update: unknown, handled: boolean, now = Date.now()): InboundRecord {
  const record: InboundRecord = {
    time: now,
    direction: "in",
    kind: UNKNOWN,
    handled: handled === true,
    content: [],
    unread: [],
  }
  if (!isObject(update)) return record
  const unread = new Set<string>()
  const content = new Set<string>()
  const keys = Object.keys(update).filter((key) => key !== "update_id").slice(0, MAX_KEYS)
  const first = keys.find((key) => UPDATE_KINDS.has(key)) ?? keys[0]
  if (first !== undefined) record.kind = UPDATE_KINDS.has(first) ? first : fieldName(first)
  for (const key of keys) {
    const spec = Object.hasOwn(PAYLOADS, key) ? PAYLOADS[key] : undefined
    if (key === first) {
      if (spec !== undefined) walk(update[key], spec, key, unread, content)
    } else {
      unread.add(UPDATE_KINDS.has(key) ? key : fieldName(key))
    }
  }
  record.content = [...content].sort().slice(0, MAX_PATHS)
  record.unread = [...unread].sort().slice(0, MAX_PATHS)
  return record
}

/** Telegram error text can quote user input, so only a fixed label is kept. */
const DESCRIPTIONS: readonly (readonly [RegExp, string])[] = [
  [/message is not modified/i, "message is not modified"],
  [/message to (edit|delete|be replied|react|pin|forward|copy)[^:]*not found/i, "target message not found"],
  [/message can't be (edited|deleted)/i, "message cannot be changed"],
  [/can't parse/i, "cannot parse entities or JSON"],
  [/chat not found/i, "chat not found"],
  [/user not found/i, "user not found"],
  [/(message )?thread not found|TOPIC_(ID_INVALID|DELETED|CLOSED)/i, "topic not available"],
  [/not enough rights|CHAT_ADMIN_REQUIRED|need administrator rights/i, "not enough rights"],
  [/bot was (blocked|kicked)/i, "bot was blocked or removed"],
  [/bot can't initiate conversation/i, "bot cannot start a conversation"],
  [/fetch failed|network|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_/i, "network failure"],
  [/too many requests/i, "too many requests"],
  [/(message|caption) is too long/i, "text too long"],
  [/message text is empty/i, "text is empty"],
  [/file is too big|request entity too large/i, "file too large"],
  [/wrong (file identifier|remote file)|failed to get http url/i, "bad file reference"],
  [/query is too old/i, "callback query expired"],
  [/conflict/i, "conflict"],
  [/unauthorized/i, "unauthorized"],
  [/not found/i, "not found"],
  [/forbidden/i, "forbidden"],
  [/bad request/i, "bad request"],
]

export function describeError(description: unknown): string {
  if (typeof description !== "string") return "other"
  const text = description.slice(0, 500)
  return DESCRIPTIONS.find(([pattern]) => pattern.test(text))?.[1] ?? "other"
}

export interface CallOutcome {
  ok: boolean
  errorCode?: unknown
  description?: unknown
  durationMs?: unknown
  source?: "gateway" | "bot"
}

export function describeCall(method: unknown, outcome: CallOutcome, now = Date.now()): CallRecord {
  const ok = outcome.ok === true
  let name = canonicalMethod(method)
  const known = name !== null
  // A name Telegram accepted is a real (newer) method; otherwise it is free text.
  if (name === null) {
    name = ok && typeof method === "string" && /^[a-z][A-Za-z]{2,39}$/.test(method) ? method : UNKNOWN
  }
  const record: CallRecord = {
    time: now,
    direction: "out",
    source: outcome.source === "bot" ? "bot" : "gateway",
    method: name,
    ok,
  }
  if (!known) record.known = false
  const code = outcome.errorCode
  if (typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599) record.errorCode = code
  if (!ok) record.description = describeError(outcome.description)
  const duration = outcome.durationMs
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
    record.durationMs = Math.round(duration)
  }
  return record
}

/** Methods the gateway itself drives; a bot call to anything else has no first-class support. */
const FIRST_CLASS = words(
  "getMe getUpdates sendMessage editMessageText deleteMessage sendChatAction sendMessageDraft " +
    "answerCallbackQuery editForumTopic setMyCommands getFile sendPhoto sendAudio " +
    "sendVideo sendDocument",
)

/** One persisted total: `kind` is a record's shape as JSON, without its time. */
export interface ObservationRow {
  day: string
  kind: string
  count: number
  durationMs: number
}

/** Where totals are kept; implemented by the gateway store. */
export interface ObservationSink {
  tgObservationAdd(rows: readonly ObservationRow[]): void
  tgObservationRows(): ObservationRow[]
  tgObservationPrune(): number
}

export const OVERFLOW_KIND = '{"direction":"overflow"}'

/** UTC day of a timestamp, `YYYY-MM-DD`. */
export const dayOf = (time: number): string => new Date(time).toISOString().slice(0, 10)

/** Records waiting for the next batched write, aggregated by day and shape. */
export class ObservationBuffer {
  private rows = new Map<string, ObservationRow>()

  constructor(private readonly limit = 500) {}

  add(record: ObservationRecord): void {
    const { time, ...rest } = record
    const { durationMs, ...shapeOnly } = rest as typeof rest & { durationMs?: number }
    this.merge({ day: dayOf(time), kind: JSON.stringify(shapeOnly), count: 1, durationMs: durationMs ?? 0 })
  }

  /** Also used to put rows back after a failed write. */
  merge(row: ObservationRow): void {
    let key = `${row.day} ${row.kind}`
    let target = row
    if (!this.rows.has(key) && this.rows.size >= this.limit) {
      let overflowKey = `${row.day} ${OVERFLOW_KIND}`
      if (!this.rows.has(overflowKey) && this.rows.size >= this.limit + 1) {
        const existing = [...this.rows.keys()].find((name) => name.endsWith(` ${OVERFLOW_KIND}`))
        if (existing !== undefined) overflowKey = existing
      }
      const space = overflowKey.indexOf(" ")
      target = { ...row, day: overflowKey.slice(0, space), kind: OVERFLOW_KIND }
      key = overflowKey
    }
    const existing = this.rows.get(key)
    if (existing === undefined) {
      this.rows.set(key, { ...target })
    } else {
      existing.count += target.count
      existing.durationMs += target.durationMs
    }
  }

  drain(): ObservationRow[] {
    const rows = [...this.rows.values()]
    this.rows = new Map()
    return rows
  }
}

export interface Summary {
  /** First day with data, or null. */
  since: string | null
  /** Records lost to the bound on distinct shapes. */
  overflow: number
  /** Update kinds, content and field paths that arrived and were not used. */
  ignored: { what: string; count: number }[]
  /** Bot calls with no first-class support. */
  unsupported: { method: string; ok: number; failed: number }[]
  /** Failed calls by method and label. */
  errors: { method: string; description: string; count: number }[]
}

export function summarize(rows: readonly ObservationRow[]): Summary {
  const ignored = new Map<string, number>()
  const unsupported = new Map<string, Summary["unsupported"][number]>()
  const errors = new Map<string, Summary["errors"][number]>()
  let since: string | null = null
  let overflow = 0
  const bump = (what: string, count: number): void => {
    ignored.set(what, (ignored.get(what) ?? 0) + count)
  }
  for (const row of rows) {
    if (since === null || row.day < since) since = row.day
    if (row.kind === OVERFLOW_KIND) {
      overflow += row.count
      continue
    }
    let entry: Omit<InboundRecord, "time"> | Omit<CallRecord, "time">
    try {
      entry = JSON.parse(row.kind) as typeof entry
    } catch {
      continue
    }
    if (entry.direction === "in") {
      const content = entry.content.length > 0 ? ` (${entry.content.join(", ")})` : ""
      if (entry.failed === true) bump(`unmappable ${entry.kind}${content}`, row.count)
      else if (!entry.handled) bump(`dropped ${entry.kind}${content}`, row.count)
      for (const path of entry.unread) bump(path, row.count)
      continue
    }
    if (!entry.ok) {
      const description = entry.description ?? "other"
      const key = `${entry.method} ${description}`
      const error = errors.get(key) ?? { method: entry.method, description, count: 0 }
      error.count += row.count
      errors.set(key, error)
    }
    if (entry.source === "bot" && !FIRST_CLASS.has(entry.method)) {
      const found = unsupported.get(entry.method) ?? { method: entry.method, ok: 0, failed: 0 }
      found[entry.ok ? "ok" : "failed"] += row.count
      unsupported.set(entry.method, found)
    }
  }
  return {
    since,
    overflow,
    ignored: [...ignored].map(([what, count]) => ({ what, count })).sort((a, b) => b.count - a.count),
    unsupported: [...unsupported.values()].sort((a, b) => b.ok + b.failed - (a.ok + a.failed)),
    errors: [...errors.values()].sort((a, b) => b.count - a.count),
  }
}

/** The missing-feature report as plain text. */
export function renderReport(summary: Summary, top = 20): string {
  const lines = [`Telegram observations since ${summary.since ?? "now"}`]
  for (const row of summary.ignored.slice(0, top)) {
    lines.push(`Telegram sent ${row.what} ${row.count} time(s); Waseet ignored it.`)
  }
  for (const row of summary.unsupported.slice(0, top)) {
    lines.push(
      `The bot called ${row.method} (${row.ok} ok, ${row.failed} failed); it has no first-class support.`,
    )
  }
  for (const row of summary.errors.slice(0, top)) {
    lines.push(`${row.method} failed ${row.count} time(s): ${row.description}.`)
  }
  if (lines.length === 1) lines.push("Nothing ignored, unsupported or failing so far.")
  if (summary.overflow > 0) lines.push(`${summary.overflow} record(s) were too varied to keep apart.`)
  return lines.join("\n")
}
