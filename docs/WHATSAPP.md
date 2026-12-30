# WhatsApp channel

**Status: alpha.**

In-process Baileys adapter, dedicated-number mode only. Text, edits, typing,
pairing, reconnect and media are built and covered by the offline smoke test
(`scripts/whatsapp-smoke.mjs`). A live edit-render probe against a real paired
account is still pending manual verification. Group mapping is built in the
adapter, but the router currently rejects group rooms (`Group rooms arrive in
M8.`) so groups are not usable yet. Shared-number/self-chat mode is deferred
and rejected at startup. Treat alpha as alpha: the transport is an unofficial
client and parts of the surface are unverified at scale.

## Why Baileys

Baileys v7 runs as a linked WhatsApp Web device, which keeps the Waseet
experience: instant replies, typing presence, edit-based streaming, proactive
messages at any hour, inbound/outbound media. The Cloud API
does not offer typing indicators or message editing, requires a Meta business
account, registered number and public webhook, and bills service messages
outside the free tier. The trade-off is that Baileys is an **unofficial**
client: WhatsApp's terms forbid automation and a number can be suspended or
banned. Mitigations: a dedicated number, human-scale traffic, no bulk
messaging, and one process per credentials.

## Pairing and CLI

- `waseet whatsapp login [--phone <digits>] [--qr-png <file>] [--session <dir>] [--timeout <sec>]`
  links a dedicated number as a linked device. With no flags it prints a QR
  in the terminal (rotating as WhatsApp refreshes it). `--qr-png <file>`
  writes/overwrites a scannable PNG instead. `--phone <digits>` requests an
  8-digit pairing code (printed as `PAIRING CODE: …`) to enter under
  WhatsApp → Linked devices → Link a device → Link with phone number; the
  request starts on the first `qr` event and retries transient socket errors
  up to 6 times. Default timeout is 300 s. On success it saves credentials
  and exits 0; a `loggedOut` disconnect during login restarts pairing once
  with a fresh session.
- `waseet whatsapp status` prints the session directory, whether `creds.json`
  has a linked account (`me.id`), and whether the single-process lock
  (`adapter.lock`) is free or held by a pid.
- `waseet whatsapp logout` takes the session lock, wipes auth files from the
  session directory (keeping the directory), and prints the re-pair command.
- Pair a sender with `waseet pair whatsapp <sender id>` (or list the id in
  `channels.whatsapp.allow`). An unpaired DM gets `Not paired. Your ID is …`;
  unpaired group messages stay silent. For a phone sender the id is
  `<digits>@s.whatsapp.net`; the adapter prefers the phone twin
  (`remoteJidAlt`/`participantAlt`) when present, and normalizes `:device`
  suffixes.
- Auth state lives in `data/whatsapp-auth/` by default (`<WASEET_DATA_DIR>/whatsapp-auth`),
  which is gitignored under `data/`. Login and the adapter share the
  session lock, so login refuses while a live gateway owns the session.

## Config

```jsonc
"channels": {
  "whatsapp": {
    "enabled": true,                 // must be true; false/unset disables start with a log line
    "defaultBot": "ada",             // router/gateway: bot for new rooms
    "mode": "dedicated",             // only accepted value; default "dedicated"
    "replyPrefix": "",               // optional; prepended to outbound text/edit (not captions)
    "sessionDir": "data/whatsapp-auth", // optional; default <WASEET_DATA_DIR>/whatsapp-auth
    "allow": ["<sender-id>"]         // optional; in addition to waseet pair rows
  }
}
```

- `enabled` must be exactly `true`; otherwise the adapter logs that the
  channel is disabled and does not connect.
- `mode` defaults to `"dedicated"`; any other value throws at start.
- `sessionDir` supports `~`/`~/…`; relative paths resolve against the
  working directory.
- `replyPrefix` defaults to empty (shared mode's bot-name prefix is not
  implemented).
- There is no native command menu on WhatsApp: the adapter does not
  implement `setCommands`, and a `menu` setting is not read.
- `defaultBot` and `allow` are read by the router/gateway, not the adapter.

## Capabilities

```json
{
  "edit": true,
  "buttons": false,
  "threads": false,
  "files": true,
  "fileOut": true,
  "typing": true,
  "draft": false,
  "maxLen": 4096,
  "markdown": "limited"
}
```

- **edit true**: the renderer sends the answer once and edits it as tokens
  stream (throttled by the renderer). Identical edits are skipped locally; a
  failed edit throws and the renderer re-sends that chunk as a new message.
  WhatsApp's edit window is documented at 15 minutes. Whether edits render
  visibly for a real account is the pending P3 live probe; if they do not,
  flip `edit` to false and the renderer appends chunks instead.
- **buttons false**: existing numbered-text fallbacks apply (`/sessions`
  lines + `/resume <n>`, `/sessions all`, `/sessions 0`, text approval
  tokens); no inline keyboards.
- **threads false**: lanes are chat JIDs only (`dm` or `group`), no
  topic/thread kinds.
- **draft false**: no ephemeral draft preview; edit-based streaming is the
  preview.
- **maxLen 4096**: the renderer's `splitForCaps` chunks text on sentence
  boundaries before `send`/`edit`; the adapter sends the text it is given.
- **markdown limited**: `format.ts` converts model markdown to WhatsApp
  markup: `**bold**`/`__bold__` → `*bold*`, `*italic*` → `_italic_`,
  `~~strike~~` → `~strike~`, headings → bold lines, links → `text (url)`;
  inline/fenced code is preserved. Zero-width characters and exotic spaces
  are stripped because WhatsApp renders them as mojibake.

## Connection lifecycle

- **Start**: requires `enabled === true`, `mode === "dedicated"`, a free
  session lock, and `creds.json` with a non-empty `me.id` (QR pairing can
  leave `registered: false`, so `me.id` is the signal). Unpaired start
  throws with the login command and releases the lock; the module registry
  records the failure as `failed:<reason>` and `/health` shows it in the
  `modules` list.
- **Socket options**: `syncFullHistory: false`, `markOnlineOnConnect: false`,
  `printQRInTerminal: false`; Baileys warn/error logs are forwarded to the
  gateway log as `whatsapp[baileys]: …`.
- **Version**: `resolveBaileysVersion` tries Baileys' GitHub version feed,
  then `web.whatsapp.com/sw.js` (single 15 s budget), caches a fresh value in
  `<sessionDir>/waseet-version.json`, falls back to the cached version, and
  finally to the library's bundled version (warning logged). Version-fetch
  failures are log-only, not shown in `waseet doctor`.
- **Reconnect**: on `connection.update` close, status `515` retries after
  1 s; other reasons retry with exponential backoff starting at 3 s, capped
  at 60 s. Attempts reset on `connection === "open"`. A QR event on a saved
  session logs that pairing is needed.
- **Fatal stops**: status `403` (`forbidden`, number restricted) and `440`
  (`connectionReplaced`, another client took over) stop reconnecting, clear
  any reconnect timer, release the lock, mark the adapter inactive, keep the
  saved session, and log one error with the next step (check the number on
  its phone or the other linked client, then reload the gateway).
- **Logged out**: status `401` (`DisconnectReason.loggedOut`) wipes auth
  files, releases the lock, marks the adapter inactive, and logs the re-pair
  instruction.
- **Disconnected outbound**: no memory queue. `send`/`sendFile` return
  `{ok:false, error:"whatsapp: not connected"}`; `edit` throws; `remove` and
  `typing` are no-ops.
- **Ops visibility**: `waseet doctor` adds a `whatsapp paired` PASS/FAIL line
  only when `channels.whatsapp.enabled === true` (session dir, lock owner,
  or the login command). `/health` exposes module `status`/`reason` only;
  live connection state is in the gateway log, not `/health` or doctor.

## Inbound mapping

`messages.upsert` handles `notify` and `append` events. Bounded in-memory
storage keeps the most recent 256 messages for media download and quoted
replies.

| WhatsApp | → Inbound |
|---|---|
| conversation / extendedTextMessage | text (link-preview metadata ignored) |
| image / video / document | `file` (mime, name, size) + caption text |
| audio | `file` |
| sticker | text `[sticker]` |
| location / live location | text `[location…]` |
| contact / contacts array | text `[contact: …]` / `[contacts: …]` |
| poll creation | text `[poll] question` + option lines |
| reaction / protocol (incl. edits) / poll update | ignored |
| quoted reply | quoted text prepended as a `> ` block (when the reply has text) |
| group message | room kind `group`; `mentionsBot` from `mentionedJid`, a reply to the bot, or raw `@<bot number>` |
| mapped inbound | read receipt sent after `onInbound`; `msgRef.id = key.id` for dedupe |

- Ephemeral, view-once and `documentWithCaptionMessage` wrappers are peeled
  before mapping. Own (`fromMe`) echoes, status broadcasts and
  newsletters/channels, malformed/contentless messages, and messages with no
  mapped content are dropped.
- Group messages strip the bot's `@<number>` mention tokens from the text
  when something else remains. The router currently stops at
  `Group rooms arrive in M8.` for any group room, before the mention gate.
- DM room `channelRef` is the chat JID as received (may be `…@lid`); the
  sender `externalId` prefers the phone JID twin when available. `mentionsBot`
  compares both the bot's phone and LID JIDs.
- Attachments flow through the router's media path: photos cap at 10 MB,
  documents at 20 MB; images must be JPEG/PNG/WebP/GIF/HEIC. Size, type and
  download failures are chat-visible (`⚠ could not read your attachment: …`)
  and do not start a turn.

## Outbound mapping

- **send**: converts markdown, prepends `replyPrefix`, and attaches a quoted
  message when `replyTo.id` is still in the recent-message store. Stores the
  sent id/text; returns `ok:false` when disconnected or on a Baileys error.
- **edit**: converts markdown, prepends `replyPrefix`, skips identical text,
  and sends `{ text, edit: ownMessageKey }`; throws if disconnected or if
  WhatsApp rejects the edit (the renderer falls back to re-sending).
- **remove**: best-effort delete-for-everyone for our own message key;
  failures are logged as warnings and never thrown.
- **typing**: sends presence `composing` / `paused`; no-op when disconnected;
  errors are logged when turning typing on.
- **sendFile**: one `OutFile` per call. Photos → image, video → video,
  audio → audio, otherwise document; caption is optional, markdown-converted,
  and not prefixed with `replyPrefix`. The router's `send_file` tool handles
  workspace containment, a 50 MB cap and mime/kind detection.
- **fetchFile**: downloads via Baileys `downloadMediaMessage` with
  `updateMediaMessage` re-upload; only message ids still in the bounded
  store are available, otherwise it throws `… no longer available for
  download`. Errors surface as `whatsapp: media download failed — …`.
- **Read receipts**: sent for every mapped inbound after `onInbound` runs.

## Verification

`node scripts/whatsapp-smoke.mjs` (after `npm run build`) is offline: no
network, injected socket/auth/version/media. It covers `contractTest`,
capabilities, markdown formatting, inbound mapping (text, media,
sticker, ephemeral/view-once, group mentions, reply-to-bot, reactions/echo
drops, JID normalization), outbound file planning, session dir/lock/creds
wipe, and a fake Baileys socket driving start → inbound text/group
mention/media/fetchFile → send/edit/typing/remove/sendFile →
disconnect offline failure + reconnect schedule → logged-out wipe → stop →
disabled/unpaired start failures.

**Pending manual live probe**: pair a real number and verify message in/out,
typing indicator visibility, edit rendering, photos in/out, `/sessions` text
fallback, and `/stop` mid-answer. Shared mode and router group rooms are not
implemented.

## Risks and caveats

| Risk | Mitigation / behavior |
|---|---|
| Number ban (unofficial client) | dedicated number, human-scale traffic, no bulk sends, one process per credentials |
| WhatsApp Web version staleness (405) | startup resolver: Baileys GitHub → `web.whatsapp.com/sw.js` → cached → bundled, warning logged |
| LID vs phone-JID duality | rooms key on the chat JID; sender id prefers phone JID twin; mention checks compare both phone and LID |
| Edit throttling / not rendering | renderer throttles edits; failed edit re-sends as new message; live P3 probe pending; flip `edit` false if needed |
| Buttons don't render | text degradation is the design |
| Logout / re-pair | wipe auth files on `loggedOut`, release lock, log re-pair command |
| Two instances (conflict loops) | `adapter.lock` pid lock; login/start refuse a live lock |
| Media URL expiry / missing message | re-upload retry via `updateMediaMessage`; expired/unknown id throws a visible error |
| Groups | adapter maps group rooms/mentions, but router still replies `Group rooms arrive in M8.` |
