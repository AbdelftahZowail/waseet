/**
 * Policy for the bot's raw Bot API access — pure, no I/O.
 *
 * Every method is allowed except those that would take the gateway's update
 * stream, session or bot credentials away. See `docs/TELEGRAM-API-ACCESS.md`.
 */

/** Bot API 10.5 method names. */
const METHOD_NAMES =
  "getUpdates setWebhook deleteWebhook getWebhookInfo getMe logOut close sendMessage " +
  "forwardMessage forwardMessages copyMessage copyMessages sendPhoto sendLivePhoto sendAudio " +
  "sendDocument sendVideo sendAnimation sendVideoNote sendWidget sendSharedWidget " +
  "sendPaidMedia sendMediaGroup sendLocation sendVenue sendContact sendPoll sendChecklist " +
  "sendDice sendMessageDraft sendChatAction setMessageReaction getUserProfilePhotos " +
  "getUserProfileAudios setUserEmojiStatus getFile banChatMember unbanChatMember " +
  "restrictChatMember promoteChatMember setChatAdministratorCustomTitle setChatMemberTag " +
  "banChatSenderChat unbanChatSenderChat setChatPermissions exportChatInviteLink " +
  "createChatInviteLink editChatInviteLink createChatSubscriptionInviteLink " +
  "editChatSubscriptionInviteLink revokeChatInviteLink approveChatJoinRequest " +
  "declineChatJoinRequest answerChatJoinRequestQuery sendChatJoinRequestWebApp setChatPhoto " +
  "deleteChatPhoto setChatTitle setChatDescription pinChatMessage unpinChatMessage " +
  "unpinAllChatMessages leaveChat getChat getChatAdministrators getChatMemberCount " +
  "getChatMember getChatShareThemeBackdrops getUserPersonalChatMessages setChatStickerSet " +
  "deleteChatStickerSet getForumTopicIconStickers createForumTopic editForumTopic " +
  "closeForumTopic reopenForumTopic deleteForumTopic unpinAllForumTopicMessages " +
  "editGeneralForumTopic closeGeneralForumTopic reopenGeneralForumTopic hideGeneralForumTopic " +
  "unhideGeneralForumTopic unpinAllGeneralForumTopicMessages answerCallbackQuery " +
  "answerWidgetQuery answerGuestQuery getUserChatBoosts getBusinessConnection " +
  "getManagedBotToken replaceManagedBotToken getManagedBotAccessSettings " +
  "setManagedBotAccessSettings setMySettings setMyCommands deleteMyCommands getMyCommands " +
  "setMyName getMyName setMyDescription getMyDescription setMyShortDescription " +
  "getMyShortDescription setMyProfilePhoto removeMyProfilePhoto setChatMenuButton " +
  "getChatMenuButton setMyDefaultAdministratorRights getMyDefaultAdministratorRights " +
  "getAvailableGifts sendGift giftPremiumSubscription verifyUser verifyChat " +
  "removeUserVerification removeChatVerification readBusinessMessage deleteBusinessMessages " +
  "setBusinessAccountName setBusinessAccountUsername setBusinessAccountBio " +
  "setBusinessAccountProfilePhoto removeBusinessAccountProfilePhoto " +
  "setBusinessAccountGiftSettings getBusinessAccountStarBalance transferBusinessAccountStars " +
  "getBusinessAccountGifts getUserGifts getChatGifts getUniqueGift convertGiftToStars " +
  "upgradeGift transferGift deleteBusinessAccountGift postStory repostStory editStory " +
  "deleteStory answerWebAppQuery savePreparedInlineMessage savePreparedKeyboardButton " +
  "editMessageText editMessageCaption editMessageMedia editMessageLiveLocation " +
  "stopMessageLiveLocation editMessageChecklist editMessageWidgetData editSharedWidgetData " +
  "editMessageReplyMarkup stopPoll editEphemeralMessageText editEphemeralMessageMedia " +
  "editEphemeralMessageCaption editEphemeralMessageReplyMarkup approveSuggestedPost " +
  "declineSuggestedPost deleteMessage deleteMessages deleteEphemeralMessage " +
  "deleteMessageReaction deleteAllMessageReactions sendSticker getStickerSet " +
  "getCustomEmojiStickers uploadStickerFile createNewStickerSet addStickerToSet " +
  "setStickerPositionInSet deleteStickerFromSet replaceStickerInSet setStickerEmojiList " +
  "setStickerKeywords setStickerMaskPosition setStickerSetTitle setStickerSetThumbnail " +
  "setCustomEmojiStickerSetThumbnail deleteStickerSet sendRichMessage sendRichMessageDraft " +
  "answerInlineQuery sendInvoice createInvoiceLink answerShippingQuery answerPreCheckoutQuery " +
  "getMyStarBalance getStarTransactions refundStarPayment editUserStarSubscription " +
  "setPassportDataErrors sendGame setGameScore getGameHighScores"

const words = (text: string): string[] => text.split(" ").filter((word) => word !== "")
/** Lowercased method name → canonical name: Telegram accepts any case. */
const METHODS = new Map(words(METHOD_NAMES).map((name) => [name.toLowerCase(), name]))
const lower = (text: string): Set<string> => new Set(words(text).map((word) => word.toLowerCase()))

/**
 * Every inline button the bot creates carries this prefix, so a press can never
 * be read as one of the gateway's own callbacks, whatever the data says.
 */
export const BOT_CALLBACK_PREFIX = "~b:"
/** The same for reply-keyboard labels, which arrive as typed text. Visible on purpose. */
export const BOT_KEYBOARD_MARK = "▸ "
const CALLBACK_DATA_MAX_BYTES = 64

/** Would take the gateway's update stream, session or bot identity away. */
const BLOCKED = lower(
  "getUpdates setWebhook deleteWebhook logOut close getManagedBotToken replaceManagedBotToken",
)
/** A menu entry sends a real command, under whatever description the bot wrote. */
const BLOCKED_MENU = lower("setMyCommands deleteMyCommands")
/** An unreviewed method with such a name is assumed to be one of the above. */
const BLOCKED_UNKNOWN = /token|webhook|logout|getupdates/

/** Message senders: an omitted `chat_id` means the calling chat. */
const FILL_CHAT = lower(
  "sendMessage sendPhoto sendLivePhoto sendAudio sendDocument sendVideo sendAnimation " +
    "sendVideoNote sendMediaGroup sendLocation sendVenue sendContact sendPoll sendDice " +
    "sendSticker sendRichMessage sendRichMessageDraft sendMessageDraft sendChatAction " +
    "sendWidget sendSharedWidget sendGame forwardMessage forwardMessages copyMessage copyMessages",
)

const MAX_PARAMS_BYTES = 64 * 1024
const MAX_DEPTH = 12

export interface CallerChat {
  chatId: string
  threadId?: string
  threadKind?: "forum" | "dm"
}

export interface Classification {
  decision: "allow" | "blocked"
  reason: string
  /** The method name to send; "" when it is not a method name at all. */
  method: string
  /** False for a method that is not in the reviewed list. */
  known: boolean
  /** The parameters to send: a copy. */
  params: Record<string, unknown>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Canonical name of a known method, matched case-insensitively. */
export function canonicalMethod(method: unknown): string | null {
  if (typeof method !== "string" || !/^[A-Za-z]{1,64}$/.test(method)) return null
  return METHODS.get(method.toLowerCase()) ?? null
}

/**
 * A local Bot API server reads `file:` paths off its own disk, and `attach://`
 * needs a multipart body. Structured parameters may arrive JSON-encoded.
 */
function hasLocalReference(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return true
  if (typeof value === "string") {
    if (/^\s*(file:\/|attach:\/\/)/i.test(value)) return true
    if (!/^\s*[[{]/.test(value)) return false
    try {
      return hasLocalReference(JSON.parse(value) as unknown, depth + 1)
    } catch {
      return false
    }
  }
  if (value === null || typeof value !== "object") return false
  return Object.values(value).some((item) => hasLocalReference(item, depth + 1))
}

/** Parameters that can hold buttons, which Telegram also accepts JSON-encoded. */
const BUTTON_CARRIERS = new Set(
  words(
    "reply_markup inline_keyboard keyboard rich_message results result media button buttons " +
      "blocks input_message_content",
  ),
)
/** Of those, the ones that are never a plain string such as a file id or URL. */
const ALWAYS_JSON = new Set(words("reply_markup inline_keyboard keyboard rich_message results result"))

class Refused extends Error {}

function markLabel(button: unknown): unknown {
  if (typeof button === "string") return BOT_KEYBOARD_MARK + button
  if (!isPlainObject(button) || typeof button.text !== "string") {
    throw new Refused("every keyboard button needs a text")
  }
  return { ...button, text: BOT_KEYBOARD_MARK + button.text }
}

/**
 * A copy of `value` in which no button can speak for the user or drive the
 * gateway. `key` is the parameter the value sits under.
 */
function neutralise(value: unknown, key: string, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Refused("params are nested too deeply")
  if (key === "callback_data") {
    if (typeof value !== "string" || value === "") throw new Refused("callback_data must be a non-empty string")
    const marked = BOT_CALLBACK_PREFIX + value
    const bytes = Buffer.byteLength(marked)
    if (bytes > CALLBACK_DATA_MAX_BYTES) {
      const limit = CALLBACK_DATA_MAX_BYTES - BOT_CALLBACK_PREFIX.length
      throw new Refused(`callback_data is ${Buffer.byteLength(value)} bytes; bot buttons allow at most ${limit}`)
    }
    return marked
  }
  if (typeof value === "string") {
    // Rich-message HTML and Markdown can declare buttons in tags.
    if ((key === "html" || key === "markdown") && /<tg-button/i.test(value)) {
      throw new Refused("buttons written as tags are not accepted; use rich_message.blocks or reply_markup")
    }
    if (!BUTTON_CARRIERS.has(key)) return value
    if (!/^\s*[[{]/.test(value)) {
      if (ALWAYS_JSON.has(key)) throw new Refused(`${key} must be an object or array`)
      return value
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(value) as unknown
    } catch {
      throw new Refused(`${key} is not valid JSON`)
    }
    return neutralise(parsed, key, depth + 1)
  }
  if (Array.isArray(value)) {
    // `keyboard` is rows of buttons.
    if (key === "keyboard") {
      return value.map((row) => {
        if (!Array.isArray(row)) throw new Refused("keyboard must be an array of rows")
        return row.map((button) => neutralise(markLabel(button), "", depth + 1))
      })
    }
    return value.map((item) => neutralise(item, key, depth + 1))
  }
  if (!isPlainObject(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, neutralise(item, name.toLowerCase(), depth + 1)]),
  )
}

/** Decide whether the bot's `{method, params}` may be sent. */
export function classify(method: unknown, params: unknown, caller?: CallerChat): Classification {
  const blocked = (reason: string, name = ""): Classification => ({
    decision: "blocked",
    reason,
    method: name,
    known: canonicalMethod(name) !== null,
    params: {},
  })
  if (typeof method !== "string" || !/^[A-Za-z]{1,64}$/.test(method)) {
    return blocked("method must be a Bot API method name")
  }
  const key = method.toLowerCase()
  const known = METHODS.get(key)
  const name = known ?? method
  if (BLOCKED.has(key)) return blocked("would break the gateway or take the bot over", name)
  if (BLOCKED_MENU.has(key)) return blocked("the command menu belongs to the gateway", name)
  if (known === undefined && BLOCKED_UNKNOWN.test(key)) {
    return blocked("unknown method touching tokens or update delivery", name)
  }

  if (params !== undefined && params !== null && !isPlainObject(params)) {
    return blocked("params must be an object", name)
  }
  let encoded: string
  try {
    encoded = JSON.stringify(params ?? {})
  } catch {
    return blocked("params are not JSON", name)
  }
  if (Buffer.byteLength(encoded) > MAX_PARAMS_BYTES) return blocked("params are too large", name)
  let sent: Record<string, unknown>
  try {
    sent = neutralise(JSON.parse(encoded), "", 0) as Record<string, unknown>
  } catch (error) {
    if (error instanceof Refused) return blocked(error.message, name)
    throw error
  }
  // A stop button on a draft sends the gateway's own /stop.
  if (/draft$/.test(key)) {
    delete sent.can_stop
    delete sent.keep_on_stop
  }
  if (hasLocalReference(sent)) return blocked("local file and attach references are not accepted", name)
  if (sent.callback_query_mode !== undefined) {
    return blocked("changing callback_query_mode would break button handling", name)
  }

  if (
    caller !== undefined &&
    FILL_CHAT.has(key) &&
    sent.chat_id === undefined &&
    sent.ephemeral_message_parameters === undefined
  ) {
    sent.chat_id = caller.chatId
    const thread = Number(caller.threadId)
    if (
      Number.isSafeInteger(thread) &&
      thread > 1 &&
      sent.message_thread_id === undefined &&
      sent.direct_messages_topic_id === undefined
    ) {
      sent[caller.threadKind === "dm" ? "direct_messages_topic_id" : "message_thread_id"] = thread
    }
  }
  return {
    decision: "allow",
    reason: known === undefined ? "unknown method: not in the reviewed Bot API list" : "allowed",
    method: name,
    known: known !== undefined,
    params: sent,
  }
}

// ---------------------------------------------------------------------------
// Response sanitiser
// ---------------------------------------------------------------------------

export const MAX_RESULT_BYTES = 16 * 1024
const MAX_ITEMS = 50
const MAX_STRING = 4096
const REDACTED = "[redacted]"
const SECRET_KEYS = new Set(["file_path", "token", "secret_token", "provider_token"])
const TOKEN_SHAPE = /\d{5,}(?::|%3a)[A-Za-z0-9_-]{30,}|\/file\/bot|\/bot\d+(?::|%3a)/i

/** Replace a whole string that carries a token or a tokenised file URL. */
export function scrubText(text: string, token = ""): string {
  if (TOKEN_SHAPE.test(text) || (token !== "" && text.includes(token))) return REDACTED
  return text.length > MAX_STRING ? `${text.slice(0, MAX_STRING)}…` : text
}

/** Strip credentials from a Bot API result and cap its size. */
export function sanitizeResult(method: string, result: unknown, token = ""): unknown {
  const webhook = method.toLowerCase() === "getwebhookinfo"
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") return scrubText(value, token)
    if (value === null || typeof value !== "object") return value
    if (depth > MAX_DEPTH) return "…"
    if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => walk(item, depth + 1))
    const out: [string, unknown][] = []
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEYS.has(key.toLowerCase())) continue
      if (webhook && (key === "url" || key === "ip_address")) continue
      out.push([scrubText(key, token), walk(item, depth + 1)])
    }
    return Object.fromEntries(out)
  }
  const clean = walk(result, 0)
  const encoded = JSON.stringify(clean) ?? "null"
  const bytes = Buffer.byteLength(encoded)
  if (bytes <= MAX_RESULT_BYTES) return clean
  return { truncated: true, bytes, preview: encoded.slice(0, MAX_RESULT_BYTES / 4) }
}
