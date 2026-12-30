# Telegram API access and observation log

The bot can call any Telegram Bot API method, and the adapter keeps content-free totals of
Telegram traffic so missing features show up. Method and field tables follow Bot API 10.5
(22 November 2026).

## `telegram_api {method, params}`

- The token stays in the gateway. The bot gets Telegram's result or Telegram's own error.
- For sessions of a bot that has a Telegram room, except sessions attached to a group or bot
  room and their child sessions: anyone in a group can prompt the bot. The gate runs on every
  call; with `/proactive off`, `send*`, `copy*` and `forward*` are refused.
- Messages to other chats reach real people; the tool description says to do that only when
  the user asked.
- An omitted `chat_id` on send/copy/forward methods means the calling chat and topic.
- JSON parameters only. Workspace files go through `send_file`.

| Calls | Outcome |
| --- | --- |
| `getUpdates`, `setWebhook`, `deleteWebhook` | blocked: break polling |
| `logOut`, `close` | blocked: end the bot session |
| `getManagedBotToken`, `replaceManagedBotToken` | blocked: hand out bot credentials |
| `setMyCommands`, `deleteMyCommands` | blocked: a menu entry sends a real command |
| edit, delete, copy, forward or stop of a gateway card | blocked; malformed or wrapping id parameters are refused before comparing |
| `callback_query_mode` in any params | blocked: inline buttons would stop arriving |
| `file:/…` or `attach://…` values, also inside JSON strings | blocked: local file access |
| unlisted method with token/webhook/logout/getUpdates in its name | blocked |
| any other unlisted method | allowed, recorded as unknown |
| everything else, in any chat, including admin and payment methods | allowed |

Method names are compared case-insensitively and sent in canonical case. A name that is not
letters only is refused. Params are limited to 64 KiB.

## Nothing the bot makes speaks for the user

The gateway reads approvals, form answers and commands from what the user sends. Content the
bot composed is therefore namespaced on the way out and, on the way back, is a turn for the
model only (`Inbound.botAuthored`): never a callback, approval, numbered reply, form answer or
command. Typed text and the gateway's own buttons work as usual.

| Route | Handling |
| --- | --- |
| Inline `callback_data`, anywhere in params, JSON strings included | sent as `~b:<data>`; a press arrives as `[button press] <data>`. At most 61 bytes of data |
| Buttons written as `<tg-button>` tags in rich HTML or Markdown | refused; use `rich_message.blocks` or `reply_markup` |
| Reply-keyboard labels (they arrive as typed text) | sent as `▸ <label>`; a message starting `▸ ` arrives as `[button press] <label>` |
| Inline results, Mini App answers, business sends (`via_bot`, `sender_business_bot`) | arrive as `[sent via a bot] <text>` |
| Stop button on a bot draft (`can_stop`) | removed: it would send the gateway's `/stop` |
| Command menu | the gateway's only |
| Rewriting or moving an approval or form card | refused for cards sent since the gateway started (last 500). Editing text without `reply_markup` drops the old buttons, and new ones are namespaced |
| `web_app`, `login_url` buttons | send no chat text; `web_app_data` is not read, and `answerWebAppQuery` messages are `via_bot` |

Not closed, because the user sees the text and sends it themselves: `force_reply` or any
message asking the user to type `1`; a visible `/command` in a bot message, which Telegram makes
tappable; `t.me/<bot>?text=` links and `switch_inline_query*` or `copy_text` buttons, which
only fill the input box. A model answer or `channel_send` can do the same.

## Results and limits

**Results** lose `file_path`, `token`, `secret_token`, `provider_token` and, for
`getWebhookInfo`, `url` and `ip_address`. Any string containing a token or a `/bot<id>:` or
`/file/bot` URL becomes `[redacted]`, in errors too. Results over 16 KiB return a short
preview with `truncated: true`.

**Rate limits:** every non-`get` call goes through a per-chat queue with spacing and `429`
cooldowns; bot calls use their own queue so their limits never delay the gateway's replies.
A bot call waits at most a few seconds after a `429`, then returns Telegram's error with
`retry_after`; a failed call is never run later. A bot call is retried only after a `429`;
after any other failure it may already have run, so it is not repeated.

## `telegram_report` and the observation log

One record holds only:

| Incoming update | Outgoing call |
| --- | --- |
| update kind, handled or dropped, mapping failure | method name, gateway or bot, unknown flag |
| content kinds (`photo`, `poll`, `entity:url`, …) | ok, error code, fixed error label |
| field paths present that the adapter does not read | duration |

Never stored: text, captions, names, usernames, phone numbers, file ids, chat or user ids,
callback data, tokens, URLs.

- Names come from fixed tables. An unlisted key is kept only if it is shaped like a field
  name (lowercase words and underscores), otherwise it is `<unknown>`. A secret that happens
  to have that shape, used as a key, would be kept; Telegram does not send dynamic keys.
- Unread fields are never descended into.
- Error text can quote user input, so it is mapped to a fixed label, `network failure` or
  `other`; gateway log lines use the same labels.
- Successful `getUpdates` polls are not recorded.
- Fields that no feature would need (`date`, `from.language_code`, …) are left out.

**Storage:** table `tg_observations` in the gateway database, one row per UTC day and record
shape with a count and summed duration. Writes are batched every 60 seconds and on stop.
30 days are kept, pruned at boot and daily. At most 1,000 shapes a day; the rest are counted
together. Observation writes fail fast when the database is busy, keep their bounded totals
in memory and retry on the next flush. A storage failure never affects message handling.

### What the report answers

"What did Telegram send, or the bot need, that Waseet does not properly support?" Example with
invented numbers:

```
Telegram observations since 2030-01-02
Telegram sent message.quote 41 time(s); Waseet ignored it.
Telegram sent message.reply_to_message.text 33 time(s); Waseet ignored it.
Telegram sent dropped message (location) 7 time(s); Waseet ignored it.
Telegram sent dropped poll_answer 3 time(s); Waseet ignored it.
The bot called sendPoll (5 ok, 1 failed); it has no first-class support.
editMessageText failed 2 time(s): message is not modified.
```

Read as: quoted replies lose their quoted words, shared locations get no answer, and polls
are worth first-class support.

## Coverage of Bot API 10.5 by `mapUpdate`

Line numbers are in `src/adapters/telegram/index.ts`; search by symbol if they have moved.

| Update type | Status |
| --- | --- |
| `message`, `edited_message` | handled (`mapUpdate`, `mapMessage`) |
| `callback_query` | handled, except without `message` (inline-message buttons) (`mapCallback`) |
| `stopped_message_generation` | handled as `/stop` (`mapStopped`) |
| `channel_post`, `edited_channel_post`, `business_connection`, `business_message`, `edited_business_message`, `deleted_business_messages`, `guest_message`, `message_reaction`, `message_reaction_count`, `inline_query`, `chosen_inline_result`, `widget_query`, `shared_widget_query`, `shipping_query`, `pre_checkout_query`, `purchased_paid_media`, `poll`, `poll_answer`, `my_chat_member`, `chat_member`, `chat_join_request`, `chat_boost`, `removed_chat_boost`, `managed_bot`, `subscription` | dropped |

The poller sends no `allowed_updates`, so Telegram applies whatever was last set for the bot
(by default without `chat_member`, `message_reaction`, `message_reaction_count`).

| `Message` content | Status |
| --- | --- |
| `text`, `caption` | read |
| `photo` | largest size only |
| `document`, `voice` | read; a GIF arrives through `document` |
| `sticker`, `dice` | turned into a text placeholder |
| `entities`, `caption_entities` | only mentions of the bot; link targets of `text_link` are lost |
| `reply_to_message` | only the author, for mention detection; quoted words are lost |
| `quote`, `external_reply`, `forward_origin`, `media_group_id` | ignored (albums arrive as separate turns) |
| `animation`, `audio`, `video`, `video_note`, `location`, `venue`, `contact`, `poll`, `checklist`, `rich_message`, `live_photo`, `paid_media`, `story`, `game`, `widget`, `web_app_data`, service messages | ignored; dropped unless there is also text or a file |
