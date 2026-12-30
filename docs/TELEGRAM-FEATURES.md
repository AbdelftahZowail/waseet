# Telegram Bot API — feature map

Research note, not a build plan. Written against an early checkout: line numbers
may drift — trust the quoted symbol names. Everything below was checked against the live
Bot API docs on 2026-12-06 and against this repo's working tree at that moment.
Line numbers are `file:line`; the tree was being edited concurrently while this
was written, so if a number drifts, trust the quoted symbol name.

## 1. Summary

The Bot API gives Waseet four kinds of leverage, independent of which version
shipped them: **(1) input** — a persistent reply keyboard turns the chat into a
menu, while inline keyboards already cover per-message choices; **(2)
navigation** — private-chat topics can be created, closed, renamed and shown in
a sidebar, so each Waseet session becomes a visible place; **(3) output** — rich
messages, albums, reactions, pinned messages and streamable drafts make answers
structured and controllable; **(4) reach** — inline mode, ephemeral replies,
guest mode, Mini Apps and Secretary Mode let the agent work outside a single DM.
The current API is **10.5 (22 November 2026)**, which mainly makes (2) and (4)
configurable from code rather than through BotFather.

## 2. Already used by Waseet

Verified in `src/adapters/telegram/index.ts` unless noted. `caps` are declared at
`index.ts:37-49` and mirrored in `src/adapters/telegram/waseet.module.json`.

| Feature | Where in our adapter |
| --- | --- |
| Long polling (`getUpdates`) with offset and 409 skip | `index.ts:810-850` |
| Forum topics, private-chat topics and channel-DM lanes (`message_thread_id`, `direct_messages_topic_id`) | `index.ts:75-78`, `index.ts:218-239`, `index.ts:241-253` |
| Inline keyboards + UTF-8-safe 64-byte `callback_data` clamp | `index.ts:55`, `index.ts:168-179`, `index.ts:520-526` |
| Callback query → inbound token + `answerCallbackQuery` ack | `index.ts:332-343`, `index.ts:864-868` |
| Typing indicator, with a local 20/5 s + 40/30 s budget | `index.ts:612-631`, `index.ts:734-745` |
| Message editing (`editMessageText`) + 429 cooldown + no-op detection | `index.ts:562-595` |
| Streaming previews (`sendMessageDraft`) with same budget | `index.ts:747-766` |
| Bot identity via `getMe`, used for `@mention` / reply detection | `index.ts:421-430`, `index.ts:261-279` |
| Command menu (`setMyCommands`, default scope, validated names) | `index.ts:472-496` |
| Multipart uploads, including media-type routing (`sendPhoto` / `sendAudio` / `sendVideo` / `sendDocument`) | `index.ts:665-723`; the `kind` hint is `src/adapters/kit.ts:103-110`, chosen from MIME in `src/core/router.ts:3601-3613` |
| 429 retry with `retry_after` (send, file, edit) | `index.ts:534-543`, `index.ts:710-719`, `index.ts:581-585` |
| 1024-character caption clip | `index.ts:57`, `index.ts:181-188`, `index.ts:697` |
| Bot file download (`getFile` + `/file/bot…`); platform cap 20 MB | `index.ts:633-651` |
| Markdown → balanced HTML render, plain-text fallback on parser rejection | `src/adapters/telegram/format.ts:117`, `format.ts:190`, `index.ts:500-506`, `index.ts:547-557` |
| Topic rename (`editForumTopic`, 128-char cap) | `index.ts:450-463` |
| Message deletion (`deleteMessage`, 4xx treated as no-op) | `index.ts:597-610` |
| Edited messages re-enter as a new turn (`edit:` prefix) | `index.ts:346-350` |

Two caveats worth knowing:

- `fetchFile` has no local size guard; the 20 MB number is Telegram's own
  download limit. Worth knowing if inbound images are ever sent to the model.

Which of these are actually missed in use is measured by the observation log, and any method
without first-class support is reachable through `telegram_api`: see
`docs/TELEGRAM-API-ACCESS.md`.

## 3. Adoption menu

Legend: **cap** = a new optional flag on `Caps` (`src/adapters/kit.ts:22-44`);
**method** = a new optional method on `Adapter` (`kit.ts:147-182`); **payload** =
a new field on `OutMessage` / `OutButton` (`kit.ts:113-126`). Optional caps are
not checked by the contract test (`kit.ts:319-338`), so adding one is
non-breaking, but every renderer must consult it.

### 3.1 Quick wins — adapter-only, a day or less

| Item | What it is | User-visible payoff | Cost in our kit |
| --- | --- | --- | --- |
| **GIF / animation routing** — quick win | `sendAnimation` for GIF or silent MP4, plus a `sendDocument` fallback when `sendPhoto` rejects a file over Telegram's 10 MB photo-upload cap. Photo/audio/video/document routing is already in the working tree. | Animated reactions and generated GIFs play inline instead of arriving as video files or document cards. Correct behaviour for huge screenshots instead of a failed upload. | **None.** Extend the `kind` union (`kit.ts:103-110`) with `"animation"` or infer it from `image/gif` in the adapter; adjust the MIME picker in `router.ts:3601-3613`. |
| **Draft stop button** — quick win | `sendMessageDraft` gained `can_stop` / `keep_on_stop` (10.3); pressing Stop sends a `stopped_message_generation` update. Map that update to an inbound `/stop`. | Cancel a long answer from the chat instead of waiting or hunting for `/stop`. Natural for an agent you talk to daily. | **None in the kit.** Adapter-only: add `can_stop: true` to the draft payload and translate the new update into `Inbound` with text `/stop`. Router already implements `/stop` (`src/core/router.ts:1318-1337`). The update is `MessageGenerationStopped` — it carries `chat` + optional `message_thread_id` but no message object and no private-topic marker, so the lane comes from the chat type + thread id. |
| **Reactions** — quick win | `setMessageReaction` with one of the fixed emoji list, optionally `is_big`. Bots can set one reaction per message (non-premium); paid reactions are not allowed. | 👀 while working, ✅/🎉 on done — status without extra bubbles. Less clutter than a "working…" message. | **Method already declared:** `react?` (`kit.ts:155`), gated by the unrelated `buttons` cap (`kit.ts:332-338`). Implement it in the adapter, then call it at turn start/end in the router (two call sites; no new kit type). Reaction *updates* are a separate, admin-only feature — skip those. |
| **Reply parameters** — quick win | Send `reply_parameters: { message_id, allow_sending_without_reply: true }` instead of the flat `reply_to_message_id`; optionally `quote`. | A reply still lands if the target was deleted; quoting a specific paragraph makes "what about this?" unambiguous. | **None.** Adapter-only payload swap at `index.ts:514-517`. `quote` must be an exact substring of the original, so only pass it when you have the text. |
| **Granular chat actions** — quick win | `sendChatAction` with `upload_photo`, `upload_document`, `upload_voice`, `record_voice`, not always `typing`. | The status line tells the truth ("sending photo", "sending file") during uploads. | **None.** Two extra calls in `sendFile`; the existing budget helper (`index.ts:734-745`) already covers them. |
| **Link-preview control** — quick win | `link_preview_options: { is_disabled: true }` or `prefer_small_media`, per message. | No giant link cards eating the screen on code/log-heavy answers; small previews when a link matters. | **None** for a global policy. Per-message control needs an `OutMessage` field (`linkPreview?: "off" or "small"`), which makes it a small medium. |
| **Message effects** — quick win (cosmetic) | `message_effect_id` on `sendMessage` and friends; private chats only. The Bot API exposes **no catalogue method**, so IDs must be hardcoded from known effect lists. | A bit of delight on a completed task or a birthday. Purely decorative. | **None.** Adapter-only config map. Low priority: effects are client assets and IDs can change. |
| **Topic sidebar + topic toggle** — quick win | `setMySettings({ has_topic_sidebar: true })` and `has_topics_enabled` (10.5). | Topic-per-session becomes a visible sidebar in the bot chat instead of a hidden menu — a real navigation upgrade for Waseet's lane model. | **None.** One call in `start()`. Needs the bot to have private-chat topics enabled (now settable via the same method, previously BotFather-only). |
| **Callback toast** — quick win | `answerCallbackQuery` accepts `text` (≤200 chars), `show_alert`, `cache_time`. Waseet currently acks with no text. | Pressed buttons confirm instantly ("✓") and failures can surface as an alert instead of a dead spinner. | **None.** Adapter-only at `index.ts:864-868`; the router would need to pass an outcome if you want specific text. |
| **Inbound sticker / dice → text** — quick win | Map `message.sticker` (emoji, file_id) and `message.dice` (emoji, value) into `Inbound.text`, e.g. `[sticker 🐸]` / `🎲 4`. | Sending a sticker or dice stops being silence; the model can react to it. | **None.** Adapter-only mapping; today `mapMessage` drops anything without text or file (`index.ts:318-319`). |
| **Bot profile polish** — quick win (low priority) | `setMyDescription`, `setMyShortDescription`, `setMyName` at startup. | An empty chat or profile page explains what this bot is instead of showing default text. | **None.** Adapter-only startup calls; make them opt-in config, not unconditional writes. |

### 3.2 Medium — kit + adapter + router policy

| Item | What it is | User-visible payoff | Cost in our kit |
| --- | --- | --- | --- |
| **Reply keyboards (persistent button menu)** — medium, and the headline ask | `ReplyKeyboardMarkup`: rows of `KeyboardButton`s under the input field. Fields: `is_persistent`, `resize_keyboard`, `one_time_keyboard`, `input_field_placeholder`, `selective`, `force_reply`. Buttons can be plain text or request users/chats/location/contact/polls, or open a Mini App; `style` (danger/success/primary) and custom-emoji icons are available (10.3/9.4). | An always-visible, app-like menu (`Sessions`, `New task`, `Models`, `Stop`, `Help`) that never scrolls away. This is the thing the owner actually means by "menu buttons, not only /commands". | **payload** `OutMessage.keyboard?: string[][]` plus flags, **cap** `replyKeyboard`, passthrough in `planOut` (`kit.ts:298-305`). Router attaches it on `/start` and after menu changes, and maps label text → command. Two hard constraints: (a) `reply_markup` is a union, so one message cannot carry both an inline keyboard and a reply keyboard — precedence must be decided; (b) a keyboard button sends its **text as a message**, so labels must either be `/commands` (works with `router.ts:682-685` today) or the router must map exact labels to commands before the model sees them. Not supported in channels or on business-account messages. |
| **Auto-created topics per task** — medium, high value | `createForumTopic` works in private chats (9.3/9.4); `closeForumTopic` / `reopenForumTopic` / `deleteForumTopic`; `editForumTopic` already implemented. Topic deep links are `https://t.me/<bot>/<message_thread_id>` (10.4). | `/new fix the deploy` creates a named topic for that task, so sessions become navigable objects instead of hidden state; closing a topic visibly archives the task. This is the strongest match to Waseet's existing lane/session model. | **method** `createTopic?` / `closeTopic?` returning a thread id, **store** mapping `session_id ↔ thread_id`, router policy for `/new`, `/close`, `/resume`. Reuses `renameTopic` (`index.ts:450-463`) for titles. Topic icon stickers are optional polish. |
| **Pinned messages** — medium | `pinChatMessage` / `unpinChatMessage` / `unpinAllChatMessages`. In private chats all non-service messages can be pinned; in groups the bot needs pin rights. | "Pin this" keeps the current plan, answer or artifact at the top of the chat — a cheap memory aid. | **method** `pin?(room, ref)`, adapter call, router `/pin` (pin the bot's last answer) and `/unpin`. Small. |
| **Location and contact sharing** — medium | Inbound `message.location`, `message.venue`, `message.contact` (and `users_shared` / `chat_shared` service messages); outbound `sendLocation` (with `live_period`), `sendVenue`, `sendContact`. Today these messages are dropped before the router (`index.ts:318-319`). | "Where am I?" / "save this address" works, and the agent can drop a map pin or a contact card into the chat. | **kit** `Inbound.location?` / `Inbound.contact?` plus optional outbound methods; adapter mapping; router policy (what a pin means, whether to reply with a map). Medium. |
| **Rich messages (send + edit)** — medium | `sendRichMessage` with exactly one of `html`, `markdown` or `blocks`; `editMessageText` accepts `rich_message`; `sendRichMessageDraft` streams partial rich messages (10.1–10.3). Blocks include paragraphs, headings, lists, tables, collapsible quotations/details, code, math, maps, collages, slideshows and a `thinking` block. | Long answers become structured reports: real tables, collapsible reasoning, media galleries, math — instead of one 4096-char HTML blob. The single biggest answer-quality upgrade available. | **cap** `rich`, adapter branch in `send`/`edit`/`draft`, and a renderer that emits rich markdown (or markdown + a few blocks). Keep the current HTML path as the fallback, and make rich output opt-in per deployment until it is verified on the owner's clients. A full block builder is a big lift; markdown-mode rich messages are not. |
| **Media groups / albums** — medium | `sendMediaGroup` with 2–10 items of the same type (documents/audio only group with their own kind). Returns an array of messages. | Several screenshots or generated images arrive as one album instead of a burst of separate files. | **method** `sendFiles?` taking `OutFile[]` (or extend `sendFile`), adapter multipart array, router when a turn emits multiple images. Caption goes on the first item. |
| **Polls** — medium | `sendPoll`: 1–12 options, regular or quiz, multiple answers (quizzes too, 9.6), revoting, shuffling, adding options, hidden results, media/description, auto-close up to 2,628,000 s. `poll_answer` updates only for non-anonymous polls the bot sent; `stopPoll` closes one. | Native decisions ("which of these three plans?") with a real tally, no free-text parsing. | **method** `sendPoll?`, `Inbound` poll/vote shape, adapter mapping, router `/poll` plus a policy for what a vote means. Medium. |
| **Inline mode** — medium | `answerInlineQuery` (≤50 results, `cache_time` default 300 s, `is_personal`, `next_offset` ≤64 bytes) triggered by typing `@bot query` in any chat; `inline_query` update; enable/disable at runtime with `setMySettings` (10.5). | The owner can invoke the agent in a chat where the bot isn't a member, e.g. produce a polished message the user sends **as themselves**. Good for "draft my reply", less good for agent-identity answers. | **method** `answerInline?`, router policy, privacy decisions (`is_personal: true`, short cache). No new surface beyond one more update type; the payload is inline-result objects. Caveat: results are messages the *user* sends, and the query text leaves the chat. |
| **Ephemeral messages** — medium | `ephemeral_message_parameters` on send methods: target `receiver_user_id`, or reply to a button press with `callback_query_id` (no chat id needed). Visible only to that user; the window is 15 s unless the bot is an admin; delivery is not guaranteed. Reply/delete/edit variants exist. | In a group room, the agent can answer the asker privately without spamming everyone — the right shape for a personal assistant in a shared chat. | **payload/kit** an ephemeral target on `OutMessage`, `Inbound` must carry who asked, router policy "group answers are ephemeral by default". Adapter maps the parameter. Medium; verify the 15 s window against real turn latency. |
| **Richer buttons** — medium | `InlineKeyboardButton` can be `url`, `copy_text`, `web_app`, `switch_inline_query` (and its `_current_chat` / `_chosen_chat` variants), `pay`, `callback_game`, or `disabled` (10.3); `style` colours it. Waseet only emits `callback_data`. | "Open dashboard", "copy session id", "copy the command", greyed-out buttons after use — chat UI that stops feeling like a text parser. | **payload** `OutButton` gains a discriminated kind (`callback` today; `url`, `copy`, `disabled`). Touches every adapter and the degradation prompt. Medium. |
| **Edit markup / caption / media** — medium | `editMessageReplyMarkup` (strip or disable the keyboard after a choice), `editMessageCaption`, `editMessageMedia`. | No stale buttons under an old menu; images can stream with a live caption instead of being re-uploaded. | **method** `editMarkup?` / `editCaption?` or a richer `edit` signature; adapter calls; renderer policy. Medium. |
| **Command scopes + localization** — medium (low priority) | `setMyCommands` accepts `BotCommandScopeChat`, `…AllPrivateChats`, `…AllGroupChats`, `…ChatAdministrators`, `…ChatMember`, plus `language_code`. | A shorter DM menu, an admin-only group menu, translated descriptions. | **signature** `setCommands` (`kit.ts:181`) needs scope/language per entry or per call; router passes the bot's config. Prerequisite: the adapter already *detects* `/command@bot` for addressing (`index.ts:273-277`), but the router's parser keeps the suffix (`router.ts:902-903`), so group-addressed commands currently fall through as unknown. Cheap, but rarely the bottleneck. |

### 3.3 Big lift — new surface or flow

| Item | What it is | Payoff | Cost |
| --- | --- | --- | --- |
| **Mini App + menu button** | `setChatMenuButton` with `MenuButtonWebApp { text, web_app }` (or `MenuButtonCommands`, the default). Mini Apps launch from the menu button, inline buttons, keyboard buttons, direct links, inline mode or the attachment menu; `answerWebAppQuery` returns data, `WebApp.sendData` sends ≤4096 bytes back as a service message, `initData` must be validated server-side. | A real dashboard for sessions, models, files and settings — the only way to get non-command UI beyond a keyboard. | New web surface, auth/validation, hosting, and a kit concept for "open this app". Weeks, not days. Do it only if a browser surface is genuinely wanted; otherwise a reply keyboard gets 80% of the feel for 5% of the work. Note the menu button cannot be arbitrary callback buttons. |
| **Inbound media understanding** | The adapter maps photos and documents to `FileRef` (`index.ts:292-302`) but the router never sends those bytes to the model, and a photo with no caption still starts a turn with empty text. | "What's wrong with this screenshot?" / "summarise this PDF" — table stakes for a daily assistant, currently a dead end. | Adapter side is mostly done; the real cost is engine multimodal input plus prompt attachments and size/type policy. Big lift, high value. |
| **Guest mode** (10.0) | `guest_message` update + `answerGuestQuery`; `supports_guest_queries`. A bot can receive and answer certain messages in chats it is **not** a member of. | Summon the agent into any conversation without adding it — powerful, and privacy-sensitive. | New ingress identity model ("who is the caller in this foreign chat?"), abuse and allowlist design, plus a visible UX for the chat owner. Watch, don't build yet. |
| **Business messaging / Secretary Mode** | Connect the bot to a user account: `business_connection`, `business_message`, `business_connection_id` on sends, rights such as `can_reply`, a 24-hour reply window, plus account/story/gift management. | The agent could triage and answer the owner's own DMs. | High: OAuth-like connection flow, per-chat rights, compliance with Bot ToS §5.4, failure modes where the bot speaks as the owner. Only worth it if DM automation is an explicit goal. |
| **Rich block builder as the default** | Move from "rich markdown" to `InputRichMessage.blocks` and rich drafts with embedded buttons for every answer. | Perfectly structured reports, interactive sections, no renderer guesswork. | A second rendering pipeline and a lot of client-compatibility testing. Do the markdown-rich step first; this is the follow-on. |

### 3.4 Skip — not for a personal-agent gateway

| Item | Why skip |
| --- | --- |
| Payments (physical goods), Telegram Stars, invoices, refunds, subscriptions, paid media, paid broadcasts, gifts | Store/commerce machinery. The agent is not selling anything; Stars only add compliance and failure states. |
| Telegram Passport | Real-world ID upload; no use in a chat assistant. |
| Login widget / OIDC (`oauth.telegram.org`), `login_url` buttons | Website authentication. Waseet is a chat gateway; a dashboard, if built, can reuse the existing host auth. |
| HTML5 games (`sendGame`, scores) | Entertainment surface, not assistant parity. |
| Sticker-set management (create/add/replace/delete sets) | Only for sticker bots. *Sending* a sticker by `file_id` is a quick win; managing sets is not. |
| Chat administration: title/photo/description, bans, restrictions, promotions, invite links, join requests, member tags | Private chats with a bot **cannot** have their title or photo changed at all; in groups this is moderation machinery Waseet does not do. The one useful variant — renaming a topic — is already implemented (`index.ts:450-463`). |
| Communities, channel direct messages, suggested posts | Multi-chat/community and channel-owner workflows; Waseet binds sessions to rooms, not to audiences. |
| Managed bots, bot-to-bot communication, verification | Platform-operator features for bot factories and organisations. |
| HTML widgets (10.4), TON wallet cards/transfers | Private-chat web content with protected media and crypto wallet flows; a Mini App is the saner path if web UI is ever wanted. |
| Attachment-menu integration | Restricted to major advertisers; no path for this bot. |
| `getUserProfilePhotos`, `getUserProfileAudios`, `setUserEmojiStatus` | Privacy-invasive for zero assistant payoff. |
| Live photos, video notes, `copyMessage`/`forwardMessage` | Cosmetic or redundant with photo/video/document sends; add only if a concrete use appears. |
| Checklists (`sendChecklist`) | Business-account only, so it falls with Secretary Mode. |

### 3.5 What the newest versions actually changed

| Version / date | Relevant additions | Why it matters here |
| --- | --- | --- |
| **10.5** — 22 Nov 2026 | `setMySettings` (inline mode, privacy mode, group joining, business, managed bots, guest queries, join-request queries, private-chat topics, topic sidebar, bot-to-bot, `callback_query_mode`); `getMe` now returns `BotFullInfo` with `active_usernames`; bot owner can invite up to 10 users to the bot's private chat via `t.me/botinvite/<bot>`; private topic links. | BotFather is no longer the gate for topics/sidebar/inline mode — Waseet can enable them in code. `getMe` type change is source-compatible for us (we read `id`/`username`, `index.ts:423-425`). |
| **10.4** — 9 Nov 2026 | HTML widgets (`sendWidget`, `sendSharedWidget`, widget queries, TON wallet), ephemeral replies to callback queries in any non-channel-DM chat, chat share themes. | Ephemeral group answers became much easier (no admin needed for the callback path). Widgets are a separate product surface — skip. |
| **10.3** — 24 Aug 2026 | Rich-message buttons and expandable/document blocks; `disabled` inline buttons; `force_reply` on inline and reply keyboards; `can_stop`/`keep_on_stop` on drafts; `stopped_message_generation`; ephemeral "replace the original message". | The stop button and disabled buttons are immediately useful; rich blocks deepen the 10.1 story. |
| **10.2** — 14 Jul 2026 | Ephemeral messages + ephemeral commands (`BotCommand.is_ephemeral`); communities; richer `InputRichMessage` blocks; Mini App origin hardening. | Ephemeral is the right shape for group rooms. Communities are not. |
| **10.1** — 11 Jun 2026 | Rich messages (`sendRichMessage`, `sendRichMessageDraft`, `rich_message` on edit), join-request queries, poll link media. | The main answer-rendering upgrade. |
| **10.0** — 8 May 2026 | Guest mode; live photos; `deleteMessageReaction` / `deleteAllMessageReactions`; poll media/description; bot-to-bot messaging; `getUserPersonalChatMessages`. | Guest mode is the interesting one; the rest is optional. |
| **9.6** — 3 Apr 2026 | Multiple correct quiz answers (`correct_option_ids`), poll revoting/shuffling/hidden results/description, managed bots. | Makes polls genuinely useful if adopted. |
| **9.5** — 1 Mar 2026 | `sendMessageDraft` available to all bots; `date_time` entity; member tags. | Streaming is no longer privileged — Waseet already uses it. |
| **9.4** — 9 Feb 2026 | Custom emoji in bot messages (Premium owner); button `style`; `createForumTopic` in private chats; bot profile photo methods. | Button colours and topic creation are the useful bits; custom emoji is cosmetic. |
| **9.3** — 31 Dec 2025 | Private-chat topics (`message_thread_id` in DMs), `sendMessageDraft`. | The foundation Waseet's lane model already builds on. |

## 4. Recommended order

1. **Reply keyboard menu + stale-button cleanup (`editMessageReplyMarkup`) +
   callback toasts.** The owner's ask, and the smallest change that makes the
   chat feel like an app rather than a command prompt. It needs one
   `OutMessage` field, one optional cap, and a router policy for
   label→command mapping; no new surface.
2. **Draft stop, reactions, GIF routing, reply-parameter robustness.** All
   adapter-level polish that shows up every day: a long answer can be cancelled,
   status arrives as a reaction, GIFs play inline, and replies survive deleted
   targets. No kit redesign.
3. **Rich messages in markdown mode, with HTML fallback, plus link-preview
   control.** The highest answer-quality gain for the least new machinery. Ship
   it as opt-in and verify on the owner's clients before making it the default.
4. **Topics as navigation: auto-create/close per task, sidebar on, pin the
   current artifact.** This uses the model Waseet already has (a session per lane)
   and turns invisible state into something the owner can see and click.
5. **Inline mode ("send as me") and ephemeral replies in group rooms.** Both are
   new interaction modes rather than new plumbing; do them after the daily chat
   is solid. Inline mode is the more useful of the two for a personal agent.
6. **Mini App dashboard, guest mode, business/Secretary Mode.** Only if a web
   surface, foreign-chat summoning, or DM automation is an explicit goal. These
   are products, not parity.

Honest split: waves 1–4 are what makes a bot you chat with every day better.
Payments, Stars, gifts, communities, channel DMs, widgets, managed bots and
verification are store/operator machinery — adopting them would add surface area
without improving a single conversation.

## 5. Sources

All fetched 2026-12-06. The current version and date are published on the
changelog: **Bot API 10.5, 22 November 2026**.

- https://core.telegram.org/bots/api — method/type index and the Bot API manual
- https://core.telegram.org/bots/api-changelog — versions 10.5 down to 9.3 (10.5 dated 2026-11-22)
- https://core.telegram.org/bots/features.md — commands, keyboards, menu button, inline requests, ephemeral messages, streaming replies, private topics, polls, business bots, Mini Apps, Stars
- https://core.telegram.org/bots/inline.md — inline mode behaviour and setup
- https://core.telegram.org/bots/webapps.md — Mini App launch modes, menu button, `sendData`, `answerWebAppQuery`
- https://core.telegram.org/widgets/login — current Telegram Login (OIDC) flow
- https://core.telegram.org/bots/payments and https://core.telegram.org/bots/payments-stars.md — physical payments and Stars
- Method pages: `sendmessage`, `sendmessagedraft`, `sendrichmessage`, `sendrichmessagedraft`, `sendmediagroup`, `sendpoll`, `senddice`, `sendlocation`, `sendcontact`, `sendsticker`, `sendchataction`, `setmessagereaction`, `setchatmenubutton`, `setmysettings`, `setmyname`, `setchattitle`, `setchatphoto`, `pinchatmessage`, `deletemessage`, `getfile`, `answerinlinequery`, `answercallbackquery`
- Type pages: `update`, `replykeyboardmarkup`, `keyboardbutton`, `inlinekeyboardbutton`, `inlinequery`, `linkpreviewoptions`, `menubutton`, `menubuttonwebapp`, `reactiontype`, `reactiontypeemoji`, `replyparameters`, `ephemeralmessageparameters`, `inputrichmessage`

## 6. Shipped since this note (2026-12-28)

The Telegram adapter now sets two optional caps — `keyboards` and
`progressLog` — so the other channels keep their existing rendering byte for
byte.

- **Explicit inline keyboard rows + editable buttons.** `OutMessage.buttonRows`
  and `EditOptions.buttonRows` lay buttons out in exact rows (inline keyboards
  previously forced one button per row); `edit` can set or clear the keyboard.
  Inbound callback queries carry `callbackRef`, the message that owns the
  pressed button, so a menu can edit itself in place.
- **Stop from the progress message.** With `keyboards`, the renderer's Stop
  button carries `cmd:stop:<sessionID>`. Pressing it interrupts that session
  even if the lane has moved to another one, replies `stopped` (or
  `Nothing is running.` when the interrupt returned false), and errors read as
  `/stop`.
- **Sessions picker on Telegram.** `caps.keyboards` switches `/sessions` to 9
  sessions per page as 3 rows of 3, full titles in the message text and
  `12 · <title clipped to 14 chars>` buttons (with `● ` on the current one),
  navigation on its own bottom row. Pressing prev/next/`all`/`bots` edits the
  same message in place and falls back to a new message if the edit is rejected.
  `/resume` and `/sessions` are one handler: bare is the picker page 1, `all`
  the rest list, `page <n>` that page, anything else switches the lane. The
  Telegram command menu and `/help` list only `sessions` with a `/resume` alias
  in its description, plus `more`.
- **`/more` menu.** The reply keyboard's `⋯ More` key maps to `/more`; it sends
  one message with nine allowlisted actions (`Status`, `Models`, `Progress` →
  `/verbose`, `Usage`, `Compact`, `Undo`, `Review`, `Export`, `Bot`) on
  `cmd:run:<command>`, and `All commands` (`cmd:more:all`) which edits the
  message to the `/help` text with a `‹ Back` button (`cmd:more`). Unknown
  `cmd:run:*` values are ignored; other adapters still see `/more` as unknown.
- **Chronological progress log.** With `progressLog` and `edit`, verbose
  `thoughts` renders as multiple ordered messages (thoughts and tools in
  chronological order, `blocks` in `OutMessage`/`EditOptions`) instead of one
  capped progress bubble. Log messages after the first are delivered with
  `silent` (only the first notifies); answers notify as before. See
  `src/core/progress-log.ts`.
