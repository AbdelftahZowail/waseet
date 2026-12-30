/**
 * Pure WhatsApp ↔ Waseet mapping: Baileys message shapes → `Inbound`, and
 * `OutFile` → Baileys media payload. No socket, no I/O — the smoke drives it
 * directly.
 *
 * Shapes follow `docs/WHATSAPP.md` §Inbound/Outbound mapping:
 * - conversation / extendedTextMessage → text (quoted replies get a `> quote` line)
 * - image / video / document / audio → `file`
 * - sticker → `[sticker]`; reactions / protocol / edits ignored
 * - groups: room kind `group`, `mentionsBot` from mentionedJid or a reply to us
 * - broadcasts/newsletters, own (`fromMe`) messages and contentless messages dropped
 */

import type { FileRef, Inbound, OutFile, RoomRef } from "../kit.js"

/** Structural subset of Baileys' WAMessage that the mapper reads. */
export interface WhatsAppMessage {
  key?: {
    id?: string | null
    remoteJid?: string | null
    fromMe?: boolean | null
    participant?: string | null
    participantAlt?: string | null
    remoteJidAlt?: string | null
  } | null
  message?: object | null
  pushName?: string | null
  messageTimestamp?: unknown
}

type Content = Record<string, any>

/** Protobuf-decoded messages carry `null` for every absent field — treat
 * null and undefined alike, or every real message trips the field checks. */
function present(value: unknown): boolean {
  return value !== undefined && value !== null
}

export interface MapInboundOptions {
  /** Our own normalized JIDs (phone + LID), for group mention/reply detection. */
  botIds?: readonly string[]
}

/** Strip the `:device` suffix Baileys carries on own/LID JIDs; keep the domain. */
export function normalizeWhatsAppId(value: unknown): string {
  if (value === undefined || value === null) return ""
  return String(value).trim().replace(/:\d+(?=@)/, "").replace(/:\d+$/, "")
}

function bareJid(jid: string): string {
  return jid.replace(/@.*/, "")
}

/** Status broadcasts, channels/newsletters: never a conversation. */
export function isBroadcastJid(jid: string): boolean {
  const id = jid.trim().toLowerCase()
  return id === "status@broadcast" || id.endsWith("@broadcast") || id.endsWith("@newsletter")
}

function asContent(value: unknown): Content | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as Content
}

/** Peel ephemeral / view-once / document-with-caption envelopes. */
export function unwrapMessageContent(value: unknown): Content | undefined {
  let current = asContent(value)
  for (let i = 0; i < 8 && current !== undefined; i += 1) {
    const next =
      asContent(current.ephemeralMessage?.message) ??
      asContent(current.viewOnceMessage?.message) ??
      asContent(current.viewOnceMessageV2?.message) ??
      asContent(current.viewOnceMessageV2Extension?.message) ??
      asContent(current.documentWithCaptionMessage?.message)
    if (next === undefined) break
    current = next
  }
  return current
}

/** The message's `contextInfo`, wherever the payload type keeps it. */
export function getContextInfo(content: Content | undefined): Content | undefined {
  if (content === undefined) return undefined
  for (const value of Object.values(content)) {
    const record = asContent(value)
    const info = asContent(record?.contextInfo)
    if (info !== undefined) return info
  }
  return undefined
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "object" && value !== null) {
    const maybe = value as { toNumber?: () => number; low?: number }
    if (typeof maybe.toNumber === "function") {
      const n = maybe.toNumber()
      if (Number.isFinite(n)) return n
    }
    if (typeof maybe.low === "number" && Number.isFinite(maybe.low)) return maybe.low
  }
  return undefined
}

/** Text content of any message shape (used for quoted replies and previews). */
export function extractTextFromContent(value: unknown): string {
  const content = unwrapMessageContent(value)
  if (content === undefined) return ""
  if (typeof content.conversation === "string") return content.conversation
  const extended = asContent(content.extendedTextMessage)
  if (extended !== undefined && typeof extended.text === "string") return extended.text
  for (const key of ["imageMessage", "videoMessage", "documentMessage"]) {
    const media = asContent(content[key])
    if (media !== undefined) return str(media.caption)
  }
  if (asContent(content.audioMessage) !== undefined) return "[audio]"
  if (asContent(content.stickerMessage) !== undefined) return "[sticker]"
  const location = asContent(content.locationMessage) ?? asContent(content.liveLocationMessage)
  if (location !== undefined) {
    const name = str(location.name)
    return name !== "" ? `[location: ${name}]` : "[location]"
  }
  const contact = asContent(content.contactMessage)
  if (contact !== undefined) return `[contact: ${str(contact.displayName) || "contact"}]`
  if (asContent(content.contactsArrayMessage) !== undefined) return "[contacts]"
  return ""
}

function mediaRef(id: string, item: Content, fallbackMime: string, name?: string): FileRef {
  const ref: FileRef = { id, mime: str(item.mimetype) || fallbackMime }
  const size = finiteNumber(item.fileLength)
  if (size !== undefined && size > 0) ref.size = size
  if (name !== undefined && name !== "") ref.name = name
  return ref
}

function quoteBlock(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n")
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Remove `@<bot>` mention tokens addressed to us from a group message body. */
function cleanBotMentions(text: string, botBares: readonly string[]): string {
  let cleaned = text
  for (const bare of botBares) {
    if (bare.length === 0) continue
    cleaned = cleaned.replace(new RegExp(`@${escapeRegex(bare)}\\b[,:\\-]*\\s*`, "gi"), "")
  }
  return cleaned.trim() === "" ? text : cleaned.trim()
}

/**
 * Normalize one Baileys message into a Waseet `Inbound`, or `null` when nothing
 * the gateway should see (own echo, broadcast, protocol/reaction, empty).
 */
export function mapInboundMessage(
  msg: WhatsAppMessage,
  opts: MapInboundOptions = {},
): Inbound | null {
  const key = msg.key
  if (key === undefined || key === null) return null
  const messageId = str(key.id)
  const chatId = normalizeWhatsAppId(key.remoteJid)
  if (messageId === "" || chatId === "") return null
  if (key.fromMe === true) return null
  if (isBroadcastJid(chatId)) return null

  const content = unwrapMessageContent(msg.message)
  if (content === undefined) return null
  if (present(content.reactionMessage)) return null
  if (present(content.protocolMessage)) return null
  if (present(content.pollUpdateMessage)) return null

  const isGroup = chatId.endsWith("@g.us")
  const rawSender = isGroup ? str(key.participant) : chatId
  const altSender = normalizeWhatsAppId(
    str(key.participantAlt) !== "" ? key.participantAlt : key.remoteJidAlt,
  )
  const senderId =
    altSender.endsWith("@s.whatsapp.net") && altSender !== ""
      ? altSender
      : normalizeWhatsAppId(rawSender) || chatId

  const context = getContextInfo(content)
  const mentionedIds = Array.isArray(context?.mentionedJid)
    ? (context.mentionedJid as unknown[]).map(normalizeWhatsAppId).filter((id) => id !== "")
    : []

  let text = ""
  let file: FileRef | undefined

  if (typeof content.conversation === "string") {
    text = content.conversation
  } else if (typeof content.extendedTextMessage?.text === "string") {
    text = content.extendedTextMessage.text
  } else if (present(content.imageMessage)) {
    const item = asContent(content.imageMessage)!
    text = str(item.caption)
    file = mediaRef(messageId, item, "image/jpeg")
  } else if (present(content.videoMessage)) {
    const item = asContent(content.videoMessage)!
    text = str(item.caption)
    file = mediaRef(messageId, item, "video/mp4")
  } else if (present(content.audioMessage)) {
    const item = asContent(content.audioMessage)!
    file = mediaRef(messageId, item, "audio/ogg")
  } else if (present(content.documentMessage)) {
    const item = asContent(content.documentMessage)!
    text = str(item.caption)
    file = mediaRef(messageId, item, "application/octet-stream", str(item.fileName) || "document")
  } else if (present(content.stickerMessage)) {
    text = "[sticker]"
  } else if (present(content.locationMessage) || present(content.liveLocationMessage)) {
    const item = asContent(content.locationMessage ?? content.liveLocationMessage)!
    const name = str(item.name)
    const address = str(item.address)
    const label = name !== "" ? `${name}${address !== "" ? ` (${address})` : ""}` : address
    const lat = finiteNumber(item.degreesLatitude)
    const lng = finiteNumber(item.degreesLongitude)
    const coords = lat !== undefined && lng !== undefined ? `${lat},${lng}` : ""
    text = `[location${label !== "" ? `: ${label}` : ""}${coords !== "" ? ` ${coords}` : ""}]`
  } else if (present(content.contactMessage)) {
    const item = asContent(content.contactMessage)!
    text = `[contact: ${str(item.displayName) || "contact"}]`
  } else if (present(content.contactsArrayMessage)) {
    const item = asContent(content.contactsArrayMessage)!
    const contacts = Array.isArray(item.contacts) ? (item.contacts as unknown[]) : []
    const names = contacts
      .map((entry) => str(asContent(entry)?.displayName))
      .filter((name) => name !== "")
    text = names.length > 0 ? `[contacts: ${names.join(", ")}]` : "[contacts]"
  } else if (
    present(content.pollCreationMessage) ||
    present(content.pollCreationMessageV2) ||
    present(content.pollCreationMessageV3)
  ) {
    const item = asContent(
      content.pollCreationMessage ?? content.pollCreationMessageV2 ?? content.pollCreationMessageV3,
    )!
    const options = Array.isArray(item.options)
      ? (item.options as unknown[])
          .map((entry) => str(asContent(entry)?.optionName))
          .filter((name) => name !== "")
      : []
    const question = str(item.name) || str(item.title) || "poll"
    text = `[poll] ${question}${options.length > 0 ? `\n${options.map((o) => `- ${o}`).join("\n")}` : ""}`
  } else {
    return null
  }

  if (text.trim() === "" && file === undefined) return null

  const botIds = (opts.botIds ?? []).map(normalizeWhatsAppId).filter((id) => id !== "")
  const botIdSet = new Set(botIds)
  const botBares = botIds.map(bareJid).filter((bare) => bare !== "")
  const botBareSet = new Set(botBares)

  let mentionsBot = false
  if (isGroup) {
    if (mentionedIds.some((id) => botIdSet.has(id) || botBareSet.has(bareJid(id)))) {
      mentionsBot = true
    }
    if (!mentionsBot && present(context?.quotedMessage)) {
      const quotedAuthor = normalizeWhatsAppId(context?.participant)
      if (
        quotedAuthor !== "" &&
        (botIdSet.has(quotedAuthor) || botBareSet.has(bareJid(quotedAuthor)))
      ) {
        mentionsBot = true
      }
    }
    if (!mentionsBot) {
      const lower = text.toLowerCase()
      if (botBares.some((bare) => bare.length >= 6 && lower.includes(`@${bare.toLowerCase()}`))) {
        mentionsBot = true
      }
    }
    text = cleanBotMentions(text, botBares)
  }

  const quotedText = present(context?.quotedMessage)
    ? extractTextFromContent(context!.quotedMessage)
    : ""
  if (quotedText.trim() !== "" && text.trim() !== "") {
    text = `${quoteBlock(quotedText)}\n\n${text}`
  }

  const room: RoomRef = {
    adapter: "whatsapp",
    channelRef: chatId,
    kind: isGroup ? "group" : "dm",
  }

  return {
    room,
    sender: {
      externalId: senderId,
      name: str(msg.pushName) || bareJid(senderId),
    },
    msgRef: { id: messageId, chat: chatId },
    text,
    ...(file === undefined ? {} : { file }),
    raw: msg,
    mentionsBot,
  }
}

/** Baileys content payload for one outbound file. */
export function planOutboundFile(file: OutFile, caption: string): Record<string, unknown> {
  const bytes = Buffer.from(file.data)
  const text = caption.trim() === "" ? "" : caption
  switch (file.kind) {
    case "photo":
      return {
        image: bytes,
        mimetype: file.mime || "image/jpeg",
        ...(text === "" ? {} : { caption: text }),
      }
    case "video":
      return {
        video: bytes,
        mimetype: file.mime || "video/mp4",
        ...(text === "" ? {} : { caption: text }),
      }
    case "audio":
      return {
        audio: bytes,
        mimetype: file.mime || "audio/ogg",
        ...(text === "" ? {} : { caption: text }),
      }
    default:
      return {
        document: bytes,
        mimetype: file.mime || "application/octet-stream",
        fileName: file.filename || "file",
        ...(text === "" ? {} : { caption: text }),
      }
  }
}

/** Key Baileys needs to edit or delete one of our own sent messages. */
export function ownMessageKey(room: RoomRef, messageId: string): {
  remoteJid: string
  id: string
  fromMe: true
} {
  return { remoteJid: room.channelRef, id: messageId, fromMe: true }
}
