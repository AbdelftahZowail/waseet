# Contracts

**Status:** the settled behaviour surface the code is built against, verified
live against OpenCode engine v2.4.5.

Nothing here is hardcoded where it can be config: §7 is the rule.

---

## 0. The model in one paragraph

A **bot is a workspace, not a session** — a folder: `SOUL`, `USER`, `MEMORY`,
`THREADS`, `JOURNAL`, skills, config. Anchor and tasks are the **same
workspace**: same files, no separation; what the anchor says or does lands in
`JOURNAL`/`MEMORY`/`THREADS`, so tasks inherit it. The **anchor** is the bot's
one persistent session — shared across every private chat on every channel
(one continuous conversation; the engine holds the transcript), kept alive by
auto-compaction + durable notes, never given a fresh start. A **task session**
(`/new`) is clean: no conversation, full identity from the same folder via the
pack; disposable — value escapes through the bot's own writes. **Group rooms**
get one persistent session per room. Durable knowledge lives in files, never
in transcripts.

## 1. Engine plane (verified against v2.4.5)

- **Discovery/auth:** read `~/.local/state/opencode/service.json` →
  `{url, password, pid}`; header `Authorization: Basic base64("opencode:"+password)`.
  The URL is dynamic — read at boot, watch the file, reconnect on pid/url
  change. Never spawn or restart the engine ourselves.
- **Hot path:** `POST /api/session` (title, agent, model `{id,providerID,variant?}`,
  `location.directory`, metadata, permissions, parentID) ·
  `POST /api/session/{sid}/prompt` `{text, delivery:"steer"|"queue"}` →
  an *admitted inbox item*, not a run — **the gateway always sends
  `"steer"`** (§4: idle starts at once, mid-turn folds into the running turn) ·
  completion truth:
  `POST /api/experimental/session/{sid}/wait` → 204 — **`session.idle` and
  `session.status` are never emitted on this engine** (live-verified) ·
  `POST /api/session/{sid}/permission/{rid}/reply` `{"decision":"once"|"always"|"reject","message":null}`
  — the field is `decision`; anything else 400s and the ask pends forever ·
  `POST /api/session/{sid}/compact` `{id:null, delivery}` ·
  `POST /api/experimental/automation` (trigger `at|every|cron|event`, action
  `prompt` with `to:{session}` — **can target an existing session**; cross-
  project requires the target `directory` alongside `sessionID`) ·
  `PUT /api/experimental/session/{sid}/instructions/entries/{key}` — body is
  **`{"value": <any>}`**, per-session context blocks, announced without an
  extra turn.
- **Commands:** `GET /api/command?location[directory]=…` →
  `{data: Command.Info[]}` (`{name, description?}`) — the commands registered
  at a bot home. Location-scoped like §11 (deep-object encoding; `?location=<path>`
  is a 400 and `?location.directory=` is silently ignored). **A cold location
  answers `[]`** until the engine finishes loading it (measured 150 ms – 6 s),
  so an empty list is never authoritative — retry briefly, never cache it for
  the normal TTL ·
  `POST /api/session/{sid}/command` `{name, text}` → 204 — **session-scoped,
  no `location` param**; like `prompt` it admits work and returns before the
  agent finishes, so completion is still `wait` / the execution events.
  Errors are typed and both carry a human `message`:
  `CommandNotFoundError` (404), `CommandExecutionError` (500).
- **SSE:** `GET /api/event`, filtered via **repeated params**
  (`?types=a&types=b` — comma form 400s; `types[]=` is silently ignored and
  delivers everything — never use it; `server.connected` can't be filtered,
  always the first frame). Data-only JSON frames `{id, created, type,
  location, data}` + `: heartbeat` comments. **No replay, no
  last-event-id.** The gateway owns delta accumulation and reconciles after
  any gap via REST + the wait endpoint.
- **Strict bodies:** `{decision}` (permissions), `{name,text}` (commands),
  fork takes `{before}`, interrupt's `resume` is the query *string*
  `"true"|"false"`. Archive = `PATCH /api/session/{sid}` with
  `{archived:true}` (no `/archive` route — DELETE destroys). No v1 names
  exist.
- **Experimental isolation:** entries (three thin wrappers) + automations are
  experimental paths — kept inside `core/engine.ts` so an engine change is a
  one-file patch.

## 2. Adapter kit — `src/adapters/kit.ts`

```ts
type Caps = {
  edit: boolean;  buttons: boolean;
  threads: boolean;  files: boolean;  fileOut?: boolean;  typing: boolean
  draft?: boolean;  maxLen: number;  markdown: "none" | "limited" | "full"
}

interface Adapter {
  readonly id: string
  readonly caps: Caps
  start(ctx: AdapterCtx): Promise<void>          // ctx: onInbound, cfg, log, fetch
  stop(): Promise<void>
  stopIntake?(): void                           // stop polling before graceful shutdown
  send(room: RoomRef, out: OutMessage): Promise<SendResult>
  edit(room: RoomRef, ref: MsgRef, text: string): Promise<void>
  remove(room: RoomRef, ref: MsgRef): Promise<void>
  react?(room: RoomRef, ref: MsgRef, emoji: string): Promise<void>      // caps-gated
  fetchFile?(ref: FileRef): Promise<Blob>                             // caps-gated
  sendFile?(room: RoomRef, file: OutFile): Promise<SendResult>         // caps.fileOut
  typing?(room: RoomRef, on: boolean): Promise<void>                   // caps-gated
  draft?(room: RoomRef, draftId: number, text: string): Promise<void>  // caps.draft
  renameTopic?(room: RoomRef, name: string): Promise<void>
  setCommands?(commands: readonly CommandEntry[]): Promise<void>
}
```

- **Degradation map** (renderer consults caps, never assumes): no `edit` →
  append chunks; no `buttons` → numbered-text command prompt; no `typing` →
  noop; no `threads` → plain refs; text split at `maxLen` on sentence
  boundaries; `markdown:"none"` → plain text fallback.
- **Manifest** (`waseet.module.json` per adapter/pack folder): `{id, kind:
  "adapter"|"pack", api: 1, entry, capabilities, config?}`. Manifests are
  **build assets**: `npm run build` compiles code *and* copies them into
  `dist/` (`scripts/copy-manifests.mjs`) — the registry scans the dist tree.
  Loader scans
  compiled folders, cross-checks declared caps vs code, refuses `api` ≠ current
  with a doctor-visible reason, one failure degrades only that module.
- `contractTest(adapter)` ships in the kit; every adapter must pass it before
  its build brief is accepted.

## 3. Rooms, bindings, pairing

- **DMs:** all private chats on all channels funnel into the bot's single
  current-session pointer (anchor or latest task). Cross-channel continuity
  is free — the engine holds the transcript.
- **Groups:** one room per channel group, persistent session per room,
  mention-gated; `/new` cuts a task inside it.
- **Pairing (ID-blessing):** unknown sender → adapter replies "not paired;
  your ID is `<id>` — tell your operator session to pair you." The operator
  says *"pair my telegram, ID `<id>`"* to any agent session, or runs
  `waseet pair telegram <id>`: allowlist written, hot reload, done. Manual config
  editing always valid. Optional token mode (~20 lines) if ever wanted.
  No anonymous access, ever; group pairing only by an already-paired owner.
- **Chat commands.** `/help`, `/new`, `/anchor`, `/resume`, `/sessions`,
  `/disconnect`, `/bot`, `/stop`, `/status`, `/approve`, `/deny` (and `/more`
  on keyboard channels) are among the gateway's own: handled in-process, always
  checked first, and they never
  enter a turn — which is why `/stop` can reach a live run. **Anything else
  starting with `/`** is looked up in the engine's command list for the bot's
  home (`GET /api/command` with `location[directory]`, cached 60 s per home; a
  failed fetch yields an empty list and one log line, never an error). A hit
  runs **as a turn** through the normal machinery — same `sha256` obligation,
  same renderer, same gap verification — with `engine.commandExecute(sid,
  name, args)` as the sender instead of a composed prompt, and it is
  **serialised** behind any live turn (`enqueueTurn`): commands never *steer*
  into a running turn, because a command is an instruction, not a remark to
  fold into the answer in flight. A miss is answered with
  ``Unknown command `<name>`. Send /help to see what's available.`` and the raw
  `/...` text is never sent to the model. `/help` lists ours, then up to 40
  engine commands as `name — description` (with `+N more` when truncated),
  kept under ~3000 chars, and omits the native section entirely when the list
  is empty. On channels with inline keyboards (Telegram), `/more` opens one
  compact menu of nine common actions (`Status`, `Models`, `Progress` =
  `/verbose`, `Usage`, `Compact`, `Undo`, `Review`, `Export`, `Bot`) plus
  `All commands`/`‹ Back`; action callbacks are `cmd:run:<command>` through a
  fixed allowlist and `cmd:more:all` edits the menu to the `/help` text in place
  (falling back to a new message if the edit is rejected).
- **Contentless inbounds never become turns.** Telegram delivers service
  messages (topic created/edited, pins, member changes) and contentless edits;
  the adapter drops any message with no text or file, and the router
  applies the same rule again so every adapter is covered. Before this, a new
  topic's service message produced an empty prompt — the bot answered a blank
  message and a session titled "Empty Telegram message" existed before the
  real one.
- **Lane birth is single-flight.** Two inbounds can land in a virgin lane
  milliseconds apart; both would see "no active session" and birth a session.
  `sessionForRoom` now shares one in-flight birth per room, so a lane gets
  exactly one session and one reply.
- **Topics follow session titles.** After a turn (and on every switch) the
  lane's thread is renamed to the session's title with `editForumTopic`, once
  per distinct title; `topics.autoRename: false` disables it. Failures are
  cosmetic — private-chat topic support varies.
- **`/new` is deferred.** It queues a fresh session for the lane and creates
  nothing. The session is born on the lane's next real message, untitled, so
  the engine names it from that message — no empty `"<bot> task"` sessions,
  and no wasted context. `/anchor` and `/resume` cancel the queue; a native
  command runs in the lane's current session and never consumes it. Topic
  lanes are born the same way (untitled, named by their first message).
- **Lanes (topics).** A room is a *lane*: the chat's main lane (`<adapter>:<chat>`)
  or a topic lane (`<adapter>:<chat>:t<threadId>`, `thread_kind` = `forum` for
  `message_thread_id`, `dm` for Bot-API `direct_messages_topic_id`). Telegram's
  General topic (id 1) is the main lane, not a lane of its own. A lane owns one
  session (its *anchor*); `/new` only changes what the lane currently talks to,
  so the anchor survives. Lanes are routing, **not ownership**: a session lives
  in one lane at a time and `/resume` moves it, deliberately unlike Hermes'
  topic mode, where a topic and its session are inseparable.
- **`/anchor` opens the bot's anchor.** In a DM (main lane or topic) it
  resolves the bot's single anchor session (`ensureBotAnchor`, created on first
  use), cancels any queued `/new`, and moves that anchor into this lane
  (single occupancy, binding and room card follow, topic title syncs). It
  never overwrites the lane's own `anchor_session_id`: the topic's previous
  session stays its fallback when the anchor later moves elsewhere, and a lane
  with no home session simply births its own on the next message. In a group
  or any non-DM room `/anchor` only returns to that room's own session (or says
  there is none yet) and never brings the bot's private anchor into the room.
- **`/disconnect` unbinds only.** It clears the lane's active session, its lane
  anchor and any queued `/new`, and deletes the session's room card
  (`clearRoomCard`) so it carries no stale room. The session itself keeps
  running, is never archived, and stays reachable through `/resume` (by id/title)
  or `/sessions`. One line announces where it went.
- **`/bot <name>` (alias `/use`) switches a DM lane's bot home.** The name must
  be a home carrying a `bot.json` under `bots/` (read at call time, so a new
  home needs no restart). The lane's current session is released exactly as
  `/disconnect` releases it (no active session, no lane anchor, no queued
  `/new`, no stale room card) and keeps running; a fresh session is queued, so
  the next real message is born in the new bot's home and titled by that
  message. The switch is announced in one line with the way back (`/bot <old>`,
  `/resume <id>`, `/sessions`). Bare `/bot` lists the homes with the current
  one marked; an unknown name gets one refusal line. **Groups keep one
  persistent bot per room**, so a group lane is refused. Same-chat switching is
  DM-only this round.
- **`/resume [n|id|title]`, `/sessions [page|all]`.** `/sessions` lists live,
  top-level sessions at the bot home with tappable buttons
  (`cmd:resume:<sessionID>`); its `[ all ]` button (always present) switches to
  **the rest** — live, top-level engine sessions outside every bot home,
  including coding sessions that never knew this gateway. `/resume` binds this
  lane to one, releasing it from any other lane first (the lane it left falls
  back to its own anchor). Every switch announces itself with a one-line notice
  and `[← back to …] [sessions]` buttons, so the move is visible and reversible
  from the chat. Callback data is a token, never model input. On channels with
  inline keyboards (Telegram) `/resume` and `/sessions` are one command under
  two names: bare opens the picker page 1, `all` opens the rest list, `page <n>`
  opens that page, and anything else (`<n>`, id, title) switches the lane; its
  menu/help lists only `sessions` (`your sessions: pick one, or [n | title |
  all] (alias /resume)`) and `more`, while `/resume` still works when typed.
  Other channels keep the two original commands byte-identically.
- **Following a session is a real follow.** There is no peek mode: `/resume`
  binds the lane, and the chat then has the normal experience — streaming
  drafts, verbose progress, `/stop`, obligations, `/undo`, `/compact`,
  `/usage`, `/models`. Resolution is the union of the two lists: a 1-based
  number indexes bot sessions then the rest (numbers continue across both), an
  exact id matches either list, and a title prefix searches bot sessions first,
  then the rest. A full `ses…` id that missed both lists still falls back to
  `sessionGet`, so **any** engine session the engine knows is followable by id.
  A session whose `location.directory` is not this bot's home gets the **bare
  message text** as its prompt — exactly what a DM at home gets, since every
  inbound prompt is bare; what it does not get is the bot-home agent,
  instructions and world, because it has its own. The chat only steers it.
- **Session → bot resolution.** A tool call resolves its bot in this order:
  a lane's session, the bot anchor, the session's home directory (`bots/<name>`),
  then its parent chain (subagent/automation children inherit the bot). A
  disposable child in a bot home therefore delivers without being bound to a
  lane. Without this a subagent got "no bot is bound to this session" and its
  work could never reach the user (observed live, 2026-12-05).
- **More chat commands.** `/models` pages the engine's chat models as buttons
  (`cmd:model:<provider>|<id>` applies `POST /api/session/{id}/model` to the
  lane's live session), Recents first (per bot, newest first, capped at five,
  with the live session's model ✓ and leading), then the rest newest release
  first; unavailable (`enabled: false`) and non-chat types are skipped;
  `/compact` compacts now and reports the context size before and after;
  `/btw <question>` opens the engine's own side thread in a new Telegram topic
  with a link back, while the session it came from keeps its lane and its turn;
  without topics (or on failure) the engine's `generate` route answers inline; `/undo`
  deletes the last exchange from the chat — the bot's reply and the user
  message, from a small per-room `chat_log` populated by the renderer and the
  inbound path. Undo is chat-only: the engine transcript keeps the turn.
  Deletions are best-effort (Telegram lets a bot delete its own messages and,
  in a DMs, incoming ones; in groups the user half may be refused).
- **`/sessions` is paged, never truncated.** Eight per page with `◀ prev` /
  `next ▶` (`cmd:sessions:<page>`); the numbered index is global, so
  `/resume <n>` works across pages. The pager always carries a middle button:
  `[ all ]` (`cmd:sessions:all`) opens the rest, where pages use
  `cmd:sessions-all:<page>`, the middle button becomes `[ bots ]`
  (`cmd:sessions:0`), and numbers continue after the bot list. On channels with
  inline keyboards (Telegram) the picker shows 9 per page as 3 rows of 3 (the
  last row may be short), the message text lists full titles (`12. <title> —
  <shortID>`, `  ← here` on the current lane's session) and the buttons are
  `12 · <title clipped to 14 chars>` with `● ` in front for the current one;
  navigation is its own bottom row (`◀ prev`, `all`/`bots`, `next ▶`). A
  picker press (`cmd:sessions…`/`cmd:sessions-all…`) edits that same message
  in place through `adapter.edit(…, { buttonRows })` and falls back to a new
  message if the edit rejects; the empty list also uses `buttonRows` and edits
  in place. `cmd:resume` without an argument and typed commands send a fresh
  message.
- **The agent can switch sessions.** `sessions_list` returns live sessions with
  ids and titles; `resume_session` moves the caller's lane to one (id or title
  prefix) through the exact same path as `/resume`, announcement included.
- **Reactive delivery — the channel picks the lane.** A proactive send
  (`channel_send`, `send_file`) names no lane: the tool takes `sessionID` +
  text only, and the gateway decides where in the bot's chat the message
  lands. If the sender's session is the active lane's session, it goes there
  (stay put — already the conversation the user is typing in); else its own
  lane if it lives in one and that lane is not the active one (an old session
  messaging again speaks where it lives; a main "All" lane only counts when
  the chat has no topics at all); else the gateway takes the
  **least-recently-used non-anchor (topic) lane** of the chat by last
  activity, excluding the active lane — or, when the chat has no other lane (a
  plain bot: main lane only), the active lane itself. The sender is **moved
  into that lane as a normal switch** (single occupancy; the replaced
  session's card cleared), including cron/automation sessions and one-off
  task sessions alike. The `/sessions`-style switch notice goes out first —
  `↪ switched this lane to "<title>" (<short id>)` with a
  **back-to-the-replaced-session** button (`cmd:resume:<from id>`) and the
  `sessions` button — the topic title syncs to the session, then the message
  is sent, so a reply in that lane reaches the session that spoke. Reactive
  messages land in a topic, never the chat's main "All" lane, while topics
  exist. `/resume`, `resume_session` and this path share one move helper
  (`moveLaneToSession`) and one switch widget (`announceSwitch`).
  `channel_send` accepts an optional `stay: true`: the message goes to the
  lane the owner used most recently for that bot (dead topics skipped, `/proactive off`
  respected) with **no** lane switch, no switch notice and no binding change.
  Both also accept an optional `channel` (`"adapter:chat"`): the message stays
  inside that chat and the lane inside it is picked the same natively — with
  `stay` it is a plain send to that chat's most recent live lane; without it
  the usual lane plan runs in that chat. A chat the bot has no lane in, or a
  malformed value, is a clear error.
  `POST /tool/send` also accepts `bot` instead of `sessionID`; without a
  `sessionID` it always behaves as a stay send. Unknown bot is a clear error.
- **Session listing is directory-scoped twice.** `GET /api/session` takes a
  plain `directory=` filter (`location[directory]` is silently ignored there,
  learned the hard way), and `resumableSessions` re-checks the location
  client-side. Before the fix, `/resume` listed every session on the machine
  and could bind a lane to an unrelated coding session.
- **Status.** `/status` names the lane, the live session (title + id), the
  lane's own anchor, and the bot anchor. `/stop` interrupts the lane's live
  session only; approvals answer the session recorded on the pending ask, not
  a global pointer. A progress message's Stop button carries
  `cmd:stop:<sessionID>` and interrupts **that** session — even if the lane has
  since switched to another — replying `stopped` (or `Nothing is running.`
  when `engine.interrupt` returns false; errors read as `/stop`).

- **Verbose progress.** Scope is **the bot, then global — never the lane**.
  `/verbose off|tools|thoughts` writes `verbose.level` into
  `bots/<name>/bot.json`; `/verbose global …` writes the global default. Reads
  go through `Config.getForBot` (bot file first, global fallback) — bot.json was
  write-only before this.
  On adapters advertising `caps.progressLog` + `edit`, `thoughts` renders
  **one silent rolling activity message** per turn, edited in place as work
  continues (the first frame paints immediately; later edits are throttled
  ~500 ms):
  - the message is sent **silent** and carries the latest entries under a
    ~2500-char cap, oldest-to-newest, with `… N earlier steps` at the top when
    older entries scroll out;
  - a thought is `💭 <first 300 chars>`, a tool call is its live line
    (`⚙︎ name · gist` → `✓ name · gist · 1.2s · <tail>` / `✗ name failed · …`,
    same tail/redaction/transcript polling below), and assistant text between
    work phases is folded into the activity (capped to 500 chars) instead of
    being sent on its own;
  - while the turn runs the activity carries the one `⏹ Stop` button
    (`cmd:stop:<sessionID>`, `caps.keyboards`); approvals and form cards are
    separate messages and never enter the activity;
  - the turn's final assistant text is sent as its **own notifying message**;
    once delivered, the activity message is deleted (or shrunk to a `✓` stub
    if delete fails) **only after gap verification has finished**
    (`handle.finishActivity()`), so a gap repair never races a deleted
    activity. If the turn fails, is stopped, or the final answer is not
    delivered (including a watchdog abort), the activity stays in the chat
    with its Stop button stripped; a mirrored turn suppressed by a same-turn
    `channel_send` keeps its activity (stripped of Stop) instead of deleting
    it. Telegram `remove()` treats only `message to delete not found` as
    success; other 4xx refusals throw so the shrink-to-`✓` fallback runs;
  - after a mid-turn owner message (`session.inbox.delivered`), the next
    assistant text is kept as its own **notifying** message instead of being
    folded into the activity — including when the owner message arrives after
    the turn started but before any assistant output; any other in-between
    assistant text longer than 500 chars is kept in full as its own **silent**
    message;
  - activity entries (including each tool line's name/gist/status/duration/tail
    so restored tool lines survive), preamble and message ref/text are
    persisted in the delivery state (§4) after every push, so restart recovery
    edits the same activity and finishes the same answer without a recovery
    marker. Activity text matching follows the stable segment identity
    (`text:<assistantMessageID>#<textOrdinal>`), never bare position.
  `verbose: "tools"` and adapters without `caps.progressLog`/`edit` keep the
  original single progress message: tool calls in **one fenced code block**
  (`⚙︎`/`✓`/`✗`, same fields and ~120-char redacted tail, per-call duration,
  ~1.8 s transcript tail polling for lost terminal frames), reasoning below it
  in `thoughts` (first ~500 chars live; transcript `reasoningParts` fallback
  when a provider stores reasoning without streaming it), throttled edits, a
  failed progress edit never fails the turn, the message stays in the chat
  when the answer lands, and one final edit removes the Stop button
  (including abort/fail; stripping never fails a turn).
- **Mirrored external turns (Telegram DMs).** One long-lived
  `session.execution.started` subscription mirrors a turn started outside the
  gateway into the bound Telegram DM lane:
  - only a Telegram **DM** lane whose current active session is that session;
    never groups, never lane-less sessions, never subagents (`parentID` set),
    never a `run_session` with `deliver:"chat"`, and never a turn this gateway
    already runs (`active`, `recovering` or `mirroring`);
  - switching/resuming a lane onto a session that is already running attaches
    the mirror; switching the lane away cancels any active **or pending**
    attach (the pending-attach token is cancelled before it renders and its
    obligation is abandoned with `lane moved away from the mirrored turn`);
    `/disconnect`, `/bot`, `/new` birth and lane moves cancel mirrors too;
    binding = current active session, DM kind and a running adapter are
    re-checked synchronously right before activation, after every await;
  - mirroring forces the `thoughts` activity mode, prefixes the activity with
    `↪ “<first line>”` (first non-empty line of the human user prompt, clipped
    to 200 chars), shows pending approvals, and subscribes with buffered events
    before reading the transcript, so a turn already in flight is joined
    without waiting for its next event;
  - a Telegram message during a mirrored turn steers that same session, and a
    mirror is persisted as an obligation keyed
    `mirror:<adapter>:<room>:<session>:<key>` so it also survives a restart
    through recovery. A recovered mirror goes through the generic recovery
    path but re-checks the DM lane/run/child/binding guards, restores the
    quoted preamble, and honours the per-turn `channelSentRooms` marker
    persisted in delivery state so a restart does not repeat the final;
  - the mirror watcher resubscribes after any subscription error/end with
    capped backoff (250 ms → 5 s) until shutdown. On reconnect
    (`stream.reconnected` or a fresh subscription after a gap) it scans
    DM-bound sessions once for a turn that started/runs during the gap;
  - turns the gateway itself prompted are never mirrored; a `run_session`
    `deliver:"chat"` turn is skipped, and if the mirrored turn itself sent
    through `channel_send` to the same lane, the mirror's final answer is
    suppressed (activity still visible) so the delivery is not duplicated.
    The marker is a per-turn set on the running turn — cleared when it settles,
    never a session-global map and never cleared at attach start.
- **One message per assistant step.** Every step of a turn persists as its
  own message: `session.text.ended` flushes that step's finished text
  immediately, and the next step **sends a new message** instead of editing
  the previous one — nothing is dropped, and long text still splits at
  `maxLen`. (The one-bubble coalescing shipped with the 2026-12-11 batch was
  reverted on 2026-12-16 at the owner's request — the pre-minimization
  packaging is what he wants.) The append-only path (no `caps.edit`) is
  unchanged: one message per step there too. Draft streaming persists each
  step with one real send. `session.execution.*` only flushes a segment that
  never got its ended frame.
- **Streaming drafts (Telegram).** `caps.draft` + `Adapter.draft` render the
  answer as *ephemeral* previews (`sendMessageDraft`, 350 ms apart) and persist
  the finished text with **one** real send: the preview is not a message, so it
  costs no edit quota (Telegram edits are ~1/s/chat, which is why edit-only
  streaming looks slow), nothing is logged for `/undo`, and the client animates
  the growth. Cadence and budget follow Hermes: `sendMessageDraft` and
  `sendChatAction` are metered **together per chat — 20 calls / 5 s and 40 /
  30 s** — so every frame and typing tick claims a slot first and is silently
  skipped when the window is full (`claimAiAction`); a skipped frame is
  superseded by the next one or the final send. The slot is claimed after the
  local length check, so a skipped frame spends nothing. A rejected draft
  disables the path for that segment and falls back to send+edit; a draft whose
  rendered HTML would exceed 4096 is skipped. DM topics accept
  `message_thread_id` (verified live), so the preview lands in the same lane as
  the final message. Trade-offs: if the gateway dies mid-turn the draft expires
  and no partial text is persisted; a rejected draft disables the path for the
  rest of that segment and falls back to send+edit; a chat under a 429 cooldown
  is exactly such pressure — the preview is abandoned for the segment instead
  of streaming into a throttled window.
- **Plain-text fallback.** If Telegram rejects the HTML (`can't parse
  entities`, too many entities), the adapter retries the same message as plain
  text built by `toPlainText` — Markdown markers are stripped rather than sent
  raw, because literal `**` and backticks read worse than unformatted prose.
  The rejection is logged (it was silent before, which hid the cause).
- **Outbound resilience (429 / network / rejected edit).** One serial outbound
  pump per chat owns every send, edit and upload
  (`channels.telegram.outbound`: `messagesPerSec=5`, `editsPerSec=1`,
  `filesPerSec=2`, `retryBudgetMs=300000`, retry caps). It honours
  `retry_after` from a 429 as a **chat-wide cooldown**, logs every retry, and
  retries transient network/5xx failures. Pending edits for the same message
  **coalesce**: a newer edit supersedes the older one and the newest text is
  what lands. The contract is absolute: **an outbound failure never fails a
  turn** — a send that is still throttled after the budget returns `ok:false`
  (logged), the renderer retries and re-sends rather than throwing, and a
  rejected edit falls back to a fresh send. A 429 on an edit may cost a frame,
  never the answer.
- **Groups.** A group room is **deaf unless addressed**: the adapter marks
  `mentionsBot` for an `@username` entity, a `text_mention` of the bot id, a
  reply to one of the bot's messages, or `/command@bot`. `groups.mentionOnly`
  (default true) sets the gate; `/policy mention on|off` overrides it per room.
  `/policy <text>` stores room guidance that rides the room card (§5), never
  the turn text; `/policy off` clears it. Group turns never receive private home context (MEMORY/JOURNAL) or
  context-only notes, and an unpaired sender in a group is ignored silently —
  no pairing lecture, no room row.
- **Proactivity.** `/proactive on|off|status` per bot (`behavior.proactive`,
  default on). `channel_send` refuses while it is off; replies are unaffected.
  Any session that resolves to a bot — lane, anchor, subagent, automation child
  — may send through the same lane rules.
- **Command/state ordering.** Per-lane inbound admission serialises commands
  ahead of later lane messages: `/new` (queue flag set before any engine read),
  `/anchor`, `/resume`, `/disconnect`, `/bot` and callback/topic/session
  switches complete their state effect before the next message in that lane
  chooses its session. `/stop` and ordinary steering still reach a live turn
  as soon as its prompt was admitted.
- **Session commands.** `/fork` copies the live session through the last
  message (`POST /api/session/{id}/fork`) and continues this lane on the copy;
  `/export` pages the session's full transcript through the message route's
  cursor and sends it as a JSON file when the channel advertises
  `caps.fileOut`.
- **Forms (engine v2).** `form.created` opens a card with the form's title and
  fields; selecting a field answers it and the card refreshes in place. Choice
  fields (`boolean`, `single`, `multiselect`, `external` with options) render as
  inline buttons (`cmd:form:<short-token>` — callback data is a token, never
  model input); without `caps.buttons` the same choices are **numbered**, and
  `form <field>=<value>`, `form submit`, `form cancel` are the text answers
  (`number`/`integer` parsed, `boolean` yes/no). The answer is submitted as
  `POST /api/session/{id}/form/{id}/reply` `{"answer":{key:value}}` once every
  required field is answered (a multi-field form also needs its optional fields
  or an explicit submit). The router keeps one pending form per lane with a
  `forms.timeoutMin` timer (default 10, 0 disables); expiry says
  `⏱ form expired — nothing was sent.`, `form.cancelled` clears the card and
  says it was cancelled, and a failed reply is chat-visible and keeps the card
  open for another try. The pending form (schema + partial `answer`) is
  persisted under `store_meta` `form:<roomID>` on create and after every
  select/answer, deleted on clear/submit/cancel/expire, and re-shown on boot
  with its partial answers so it stays answerable.
- **Bot-to-bot broadcast.** `bot_message(to: "*"|"all")` delivers tell, ask
  and context to every other bot; `expecting` passes through on an ask.
- **Learning loop.** A conversation turn that used **≥ `learning.reviewEvery`
  tool calls** (default 10; per-bot override in `bot.json`) triggers a review
  after the reply is delivered — fire-and-forget, never blocking. The review
  runs in its own session at the bot home and **stays visible in `/sessions`**.
  Its agent (`waseet-<bot>-reviewer`, generated on first use) may edit **only**
  `<home>/drafts/*` — every other edit and `external_directory` are denied —
  and may run commands in the bot home, the reviewer session's cwd.
  `learning.autoApply` defaults **true**: fresh drafts are installed through
  the approval path as the review ends. Every outcome that produced drafts is
  announced in one message, one line per draft —
  `• <name> — <create|update|merge> — <reason, first sentence> (n files) — <tier>`
  — grouped under `✅ auto-applied` then `🆕 pending — /review` (the `(n files)`
  marker only when a draft carries more than `SKILL.md`); a draft that fails
  to apply stays in `drafts/` under the pending heading. A review that wrote
  nothing says nothing; the nightly curator announces to the bot's most
  recent DM room (no DM ⇒ log only). Approval copies
  into the chosen tier (bot → all-bots → global) and archives any replaced
  copy, rejection deletes the directory. `/reflect` runs a review on demand,
  `/curate` (and a nightly in-process timer at `learning.curator.hour`) does
  library maintenance. `/learning` controls the automatic paths per bot:
  `on|off`, `auto on|off`, `every <n>` (0 = never), `curator on|off`,
  `curator <hour>` (the hour is global — one gateway timer), `stop`, `status`;
  add `global` for every bot. `off` never disables the manual `/reflect`;
  `stop` aborts the running review and interrupts its session. The gateway
  never executes a draft script.
- **Markdown.** Models write Markdown; Telegram rejects MarkdownV2 on a single
  stray character, so the adapter renders to **HTML** (`parse_mode: "HTML"`)
  through `adapters/telegram/format.ts`: bold/italic/strikethrough/spoilers,
  inline code, fenced code with a language, links, headings, lists, quotes and
  monospace tables. Output is escaped first and always balanced; unmatched
  delimiters stay literal, which is what makes a half-streamed buffer safe to
  send and edit. A parser rejection retries once as plain text, so formatting
  can fail but a message never can.
- **Native command menu.** `/help` teaches the commands in chat; the platform's
  own menu (Telegram's "/" popup and Menu button) is registered separately via
  `Adapter.setCommands?()` — optional in the kit, never caps-gated, and it must
  never throw. The router's `commandMenu(bot, adapter?)` is the single source:
  our commands first, then the engine's commands for that bot home, deduped
  (ours win). On channels with inline keyboards (Telegram) the list has one
  `sessions` entry (its alias description mentions `/resume`) and `more`, with
  no separate `resume` entry; every other adapter (or a call without an
  adapter) gets the original list byte-identically.
  Telegram publishes it with `setMyCommands` under `scope: default` at boot,
  after every reload, and again on each `/help` (the engine's list changes as
  plugins and skills come and go). Names that Telegram cannot accept
  (`^[a-z0-9_]{1,32}$` after lowercasing) are dropped rather than failing the
  batch; descriptions are clipped to 256. A publish failure is one log line,
  never ingress.

## 4. Delivery ledger + dedupe (lean durability)

- **Ledger = one row per owed final reply.** Idempotent obligation id
  `sha256(adapter:room:inboundMsgId)`. States: `pending → attempting →
  delivered | failed | abandoned`. Owner liveness = `{pid, startedAt}`; on boot,
  dead-owner obligations are claimed synchronously and recovered in the
  background (never blocking `/health` or the HTTP surface).
- **Delivery steers by default.** Every prompt is sent with
  `delivery:"steer"`: on an idle session it starts the turn immediately; while
  a turn is live in that session, a second inbound is admitted into the
  **running** turn and the one renderer already streaming answers both — the
  second obligation joins the first and both settle `delivered` when that turn
  ends. One reply covers a burst; no queue, no interleaved renderers. The
  gateway's own commands (`/help /new /anchor /stop /status`) bypass the turn
  chain entirely, so `/stop` still reaches a live run; engine commands are
  serialised behind it instead (§3).
- **Inbound acceptance = durable queue write, never an engine call.** An
  inbound is accepted once its full payload — text, attachment refs,
  target lane/thread, sender and callback refs — is atomically stored in the
  `inbound_queue` table together with the dedupe claim. Acceptance is signalled
  immediately after that synchronous write; the Telegram poll loop never waits
  on a prompt, transcript read or any other engine call, so the update offset
  advances while engine work happens outside the loop. Processing is ordered
  per lane: admission gates the next inbound in that lane until a conversation
  prompt is admitted (so a live turn can still be steered and `/stop` reaches
  it) or a command/state switch has taken effect — `/new` sets `pending_new`
  before its model read, and `/anchor`, `/resume`, `/disconnect`, `/bot` and
  topic/session switches finish before a later lane message decides its
  session. Stored inbounds not yet prompted replay after restart (once);
  a replayed prompt already detectable in the session inbox or transcript is
  skipped instead of duplicated, and if detection is unavailable a duplicate
  is preferred to a lost message. A throwing update logs each failed attempt,
  retries at most three times (only before prompt admission), then sends one
  `⚠ something failed while handling that: …` notice and moves on. Graceful
  shutdown stops intake first, gives in-flight acceptance 1.2 s, and removes
  dedupe rows for inbounds that did not finish accepting; unfinished queue
  rows stay on disk for boot replay. WhatsApp marks a message read only after
  the same acceptance promise and otherwise relies on Baileys redelivery plus
  durable dedupe.
- **Persisted delivery state + silent recovery.** The renderer records
  `delivery_json` on the ledger row after every successful adapter push:
  delivered answer segments (refs, shown chunks, text, closed flag) and, in
  activity mode, the activity message ref/text/button flag plus entries and
  preamble. On boot `prepareRecovery` reserves those sessions immediately (new
  inbounds wait), then background recovery claims the obligations per session,
  subscribes to that session's SSE **before** reading the transcript (no SSE
  replay), probes idle vs running, and reuses the normal
  `runTurn`/`StreamRenderer` path:
  - transcript reads page from newest backward (`order:"desc"` + cursor) until
    the current turn's start boundary (idle marker, running tail, or the
    transcript's true beginning). If the start cannot be located in the pages
    available, no older text is used: idle recovery sends exactly
    `Your reply may be incomplete — the turn ended without a final answer.`
    and running recovery leaves the transcript view empty. Segments carry the
    stable identity `text:<assistantMessageID>#<textOrdinal>`; recovery and
    transcript sync match saved segments by that identity (legacy states fall
    back to exact/prefix text shape), never by array position;
  - recovery always resolves the session's **current lane** and re-checks it
    right before render (including the alternative room lookup). If the
    session has no lane bound to it, the transcript is left untouched, the
    obligation row settles `abandoned` with a clear lane reason, and nothing is
    sent into another session's lane;
  - idle session: deliver the final answer from the transcript, editing or
    continuing messages already delivered instead of resending duplicates;
  - still-running session: follow live events and edit the same messages; a
    mid-turn owner message during recovery steers the same turn once;
  - partial answer already sent: only missing bytes are delivered/edited to
    the full transcript text; no `[recovered]` or `RECOVERED` marker is ever
    prefixed;
  - pending approvals are re-shown from `engine.permissions(session)` so
    interactive cards survive a restart; when the route/session is
    unreachable, archived, unreadable, or the recovery path catches an error,
    pending asks are denied with `"stale after gateway restart"`; open forms
    persisted under `store_meta` `form:<roomID>` are re-shown and re-armed on
    boot. In addition to recovered sessions, boot queries pending permissions
    once in the background for every active DM lane with no recovery
    obligation and re-shows those cards through the normal path. A recovery
    entry is started at most once even if new crash rows arrive while recovery
    starts.
- **Crash honesty and remaining windows.** The bias is no silent loss,
  preferring a duplicate over a lost reply. A hard crash between the platform
  accepting a push and SQLite persisting `delivery_json` can replay that push
  on recovery (duplicate edit/message possible, bytes not lost). Ephemeral
  streaming drafts are not persisted until their real send. A form created
  while the gateway is down cannot be discovered (the engine wrapper has no
  form-list call); only previously persisted open forms re-show. A mirror
  attaches from the transcript/live stream after the start event, so a late
  attach can re-include queued deltas if no `text.ended` frame existed before
  it; pending attaches are cancelled on any lane change. A stored inbound whose
  prompt admission cannot be proven after a crash is replayed (duplicate
  preferred to loss). WhatsApp has no persisted update offset; it relies on
  Baileys redelivery plus durable dedupe.
- **Gap verification at turn end.** When the SSE stream reconnected mid-turn
  (the renderer's `onStreamGap`, §1 — no replay exists), the finished turn is
  checked against the transcript: the newest assistant text `F` versus what the
  adapter actually delivered `D`. `F === D` → nothing; `F` extends `D` → edit
  the existing answer message to `F` where `caps.edit` applies, otherwise
  append only the missing tail; anything divergent → edit/send the transcript
  text as the answer. Every branch is logged and no recovery marker is added;
  a failed repair send is logged once and never fails a settled turn.
  **Hot-path corollary:** turns lose deltas silently across a reconnect, so the
  end-of-turn check — not the stream — is the delivery truth.
- **Dedupe is persisted** (deliberate deviation from Hermes): last 1000
  inbound ids per adapter in SQLite, so restart-on-top-of-redelivery cannot
  double-answer. Unique constraint is the gate: insert-or-ignore → drop.
- Boot reconcile: adapters reconnect → synchronous ledger claim/reservation →
  dedupe gate → background recovery (each session subscribes before reading its
  transcript, then re-shows asks/forms and drives the same renderer) → mirror
  watcher starts. Durable state lives in SQLite, never only in memory.

## 5. Context packs + cache discipline

**Stable persona is fully native — verified live, twice.** Birth: the bot
home is the session location; `bots/<name>/opencode.json` declares
`SOUL`/`USER`/`THREADS`/`SKILLS`/`MEMORY` as instruction sources, loaded into
the system baseline at session start (marker probe through a real session).
`MEMORY.md` is one of those sources, so durable facts reach the model exactly
like persona — never as a per-turn injection. Live edits:
the engine appends a **system message carrying a real diff** ("The
instructions from `<path>` changed. Here's the diff: …", metadata
`notice: instructions`) at the **next turn's step boundary** — observed in
two sessions on 2026-12-05. Detection can lag one turn after an atomic
file write, so the first turn after an edit may still run the old baseline
and the diff arrives the turn after; that native announcement is the only
identity-change notice. `agent.md`'s body is the composed system prompt from
`src/core/prompt.ts` (orientation, skills-first, finishing the job, where a
fact goes, recall before asking, record what you worked out) — written at
`waseet bot add` and refreshed by `Router.syncAgentPrompts` on boot, byte-compared
so an unchanged file is never touched. `scripts/prompt-smoke.mjs` pins the
section order, the size cap and the absence of vetoed wording; each block in
`prompt.ts` names the Hermes file it was adapted from, and the header lists
what is deliberately not ported.

**Inbound prompts are bare.** Nothing is prepended or appended to what the
user sent: a DM prompt is exactly the message text (a photo's caption *is* that
text; a captionless attachment is empty text plus the `files` payload), and a
group prompt is `[Name]: text` — the sender prefix is the one exception, kept
only because a room has several speakers. There is no per-turn `[turn]` block:
no time, room, policy, memory digest, journal digest, notes, sparse anchoring,
or identity-notice line. The bot reads and writes its `JOURNAL` through its own
tools; `remember` writes MEMORY/JOURNAL, and memory now reaches the model as a
native instruction source. `/policy` still stores room guidance, but it rides
the room card below (a durable entry), never the per-turn text. The old
`prompt.blocks`, `prompt.budgets`,
`prompt.time`, `prompt.identityNotice` and `prompt.anchorResendMin` knobs are
inert history.

**Entries API (`instructions/entries`) carries the room card and bus notes** —
wrapped in `core/engine.ts` (`instructionEntries` / `instructionPut` /
`instructionDelete`). The card is the durable answer to "what room is this
session in": adapter, room kind, chat ref, topic/thread, bot name, and the room
policy line when non-empty — nothing else, and never prompt text. It is PUT
under key `room` at lane birth, a room move, `/resume` and `/anchor`; an
unchanged card is skipped, so ordinary turns never re-PUT (move-frequency
only). A PUT does not rewrite in place: the engine appends a "supersedes"
system message, so history growth is accepted and bounded by move rarity, not
eliminated. The second key is `bus.notes`: the bot-bus context queue, PUT as
one array `{from, text}` on delivery and superseded by the next note batch
(§8). Foreign sessions (non-bot-home) carry neither; `/disconnect` and a
session losing its lane DELETE both. If the entries route is missing (older
engine), the gateway logs once and degrades silently — the on-demand
`room_info` tool answers the same facts, and a card or note failure never fails
a birth or a turn.

**Cache NEVERs (verified prefix-killers, from 2.4.5 source):** rewriting the
agent/system prompt per turn · adding/removing tools or MCP mid-session ·
model switch · compaction epoch advance (unavoidable, native — digest-first
per fold-back below) · DELETE+re-PUT to "refresh" · nonce/timestamp values
in entries · mutating existing messages · entry keys containing `/` or
uppercase · payloads over 256 KiB. Breakpoints are engine-managed
(`tools → system → messages`, tail marker, hard cap 4) — nothing for us
to set.

- **No harness restating:** prompts carry the user's message and nothing else —
  never tool-use, session mechanics, compaction, formatting instructions, or
  per-turn context the engine already provides.
- **No default answer length.** The `answerLength` knob exists; unset by
  default; the agent stays natural.
- **Fold-back is behavior, not machinery:** tasks end by the bot writing what
  matters into its files (`remember`, journal notes). The one mechanism we do
  keep: **anchor compaction digests to `JOURNAL`/`MEMORY` before** native
  compaction runs — compaction is accounted for.

## 6. Bot schema

```
bots/<name>/
  bot.json     # model "provider/model#variant"?, channels[] (per-bot OVERRIDES only)
  opencode.json # per-bot project config: `instructions: ["SOUL.md","USER.md",
               #   "THREADS.md","SKILLS.md","MEMORY.md"]` → native loading +
               #   native change announcements; may also carry per-bot permissions
  .opencode/agents/waseet-<name>.md
               # generated by `waseet bot add` — the engine discovers PROJECT
               #   agents at <location>/.opencode/agents/<id>.md (live-verified
               #   in M1); frontmatter description (+model when given); body =
               #   a stable stub — persona lives in the instruction files.
               #   The bot is fully self-contained: nothing global.
  SOUL.md  USER.md  MEMORY.md  THREADS.md  JOURNAL.md
  drafts/      # proposals; installed by approval or auto-apply
  archive/     # deletions land here, never erased
```

- Model choice is **normal agent config** — nothing special.
- `waseet bot rm` archives the home and engine-sessions (archive, not delete).
- Same workspace for anchor and every task — nothing is separated.

## 7. Config store — agent-editable, global by default

One store, two scopes: global defaults in `config/waseet.json`; per-bot overrides
in `bots/<name>/bot.json`, **written only when explicitly requested** ("change
*ada's* replies" scopes to ada; "make bots reply short" scopes global).
Surface: `waseet config get/set <path> <value> [--bot <name>]` + `waseet reload`,
and a permission-gated `gateway_config` gateway (MCP) tool — same store, same
hot-reload watcher. Every knob in these contracts lives there. Nothing
user-facing is hardcoded.

## 8. Bot bus + bot rooms

- **Bus:** `tell` (notify, no reply owed) · `ask` (reply owed — the recipient
  sees the `expecting` line) · `context` (**no turn**: the text becomes a durable
  `bus.notes` instruction entry on the target's current session — current lane
  binding, falling back to its anchor — injected at the next step boundary and
  persisting until a later note PUT supersedes it or the session disconnects.
  It is no longer "rides the next turn, then is gone". If the bot has no
  session yet the note stays queued in the store and is flushed into the entry
  when a session is born. Envelope `{from, chainId, hop}` is **runtime-owned —
  the model cannot reset it**: a message continues its sender's recorded chain
  at the next hop, or opens a fresh one at hop 0, and a recorded chain has no
  maximum and no expiry. Nothing rate-limits, dedupes or caps a send; the only
  refusals are validity checks — `no such bot`, and `bot has no session` for a
  tell/ask target with no binding. The target is the bot's current binding,
  falling back to its anchor, and tell/ask **steer** the text into that
  session. `to: "*"` (or `"all"`) broadcasts tell, ask and context to every
  other bot with `expecting` passed through. Notes are private context: a
  group room never sees them (audience rule).
- **Bot rooms (M7.5):** a room whose members are bots + you. No mention →
  broadcast to all bound bots; `@name` → that bot only; bots may mention each
  other through the same unguarded envelope. Built on the bus — one messaging
  path.

## 9. Learning loop — drafts install by default

- Every review writes **only** to `<home>/drafts/*`. `learning.autoApply`
  (default **true**; true on this host) installs each fresh draft through the
  same approval path as the review ends and reports
  `✅ auto-applied <n> skill(s): <names> (old copies in drafts/archive)`; a
  draft that fails to apply stays behind for `/review`.
- Reviews are kept. A review runs in its own session at the bot home and stays
  visible in `/sessions` for inspection; it is never deleted.
- Trigger: one review after a turn with ≥ `learning.reviewEvery` tool calls
  (default 10), plus `/reflect` on demand — spawned after delivery, so learning
  never competes with the reply.
- Curator = one in-process timer (`learning.curator.hour`, default 03:00); the
  hour is global and the pass visits every bot with the curator enabled.
- `/learning` per bot (add `global` for every bot): `on|off`, `auto on|off`,
  `every <n>` (0 = never), `curator on|off`, `curator <hour>` (0-23, global —
  one gateway timer), `stop`, `status` (which also shows the auto-apply line).
  `/review` remains the audit surface for anything not auto-applied.
- Grounding rules in the review prompt: grounded-in-conversation only; one
  fact → one store; "if unsure, leave it out"; never write up an unresolved
  failure as a reliable workflow.

## 10. Approvals

Engine permission asks render as chat cards: **born-deny-only** (a card denies
by default until the full command is proven shown), timeout ⇒ deny,
`/deny <reason>` feeds the reason back. `/approve` accepts the newest pending
card in the lane; `/deny` rejects it with its reason; when buttons are
unavailable the card's numbered fallback (`Reply with 1 to Approve` / `2 to
Deny`) is answered by a bare `1`/`2` — the same dead path now wired. **The
timeout is enforced**: the router
arms one unref'd timer per card at `permissions.timeoutMin` (default **10**;
`0` disables); when it fires the ask is rejected at the engine with
`"approval timed out"` and the room gets `⏱ approval timed out — denied.`.
If the engine rejects all three attempts while the ask is still listed as
pending, the ask stays open and answerable, the room gets one
`⚠ could not close that approval — it is still open, so you can still answer
it.` warning, and the denial is retried every 60 s; if the engine no longer
lists the ask, it is dropped and the room gets `⏱ approval timed out — denied.`.
A button reply (`approve:<id>` / `deny:<id>`) claims the card and disarms the
timer **before** the engine hears the decision, so a late timer can never answer
over a human and a second press cannot send a second decision; the card stays
open and answerable if the engine rejects the reply (the answer that arrives
while expiry's timeout call is in flight is queued and runs if expiry fails).
An undelivered card is re-sent with backoff until one send lands or the ask is
gone at the engine.
**Boot reconcile / restart survival:** for a session being recovered, pending
asks are re-fetched from the engine and re-shown as approval cards through the
normal card/timeout path with a fresh timeout (an undelivered re-show is
redelivered too) instead of blindly denying the ask; pending asks for
unreachable/archived/adapterless sessions and recovery-catch failures are
rejected with `"stale after gateway restart"`, so a dead gateway cannot leave
a session blocked on an orphaned card forever. Independently of recovery
obligations, boot also queries pending permissions once for active DM-lane
sessions and re-shows any still-pending cards. Pending forms are persisted
under `store_meta` (`form:<roomID>`, including partial answers) on create and
answer and deleted on clear/expire, re-shown and answerable on boot with a
fresh timeout; a form created while the gateway was down cannot be
discovered. Bots are **created permissive**
(permission rules matching the owner's auto-accept posture), so cards
effectively never fire unless a bot is deliberately tightened.

## 11. MCP bridge — the tool surface

The gateway is a **location-scoped remote MCP server**. Each bot home gets one
`waseet` MCP registration in the engine; sessions created in that home see the
tools on their next turn, and sessions elsewhere never do. This replaces the
engine plugin as the model-facing tool surface.

**Registration (V2 project config, 2026-12-29):** the engine keeps runtime MCP
registrations in per-location services and drops them when it evicts an idle
location, so the durable declaration lives in the bot's project config
`<home>/.opencode/opencode.json` (git-ignored, mode 0600):

```json
{
  "mcp": {
    "servers": {
      "waseet": {
        "type": "remote",
        "url": "http://127.0.0.1:<healthPort>/mcp",
        "oauth": false,
        "headers": {
          "Authorization": "Bearer {file:<abs dataDir>/plugin-token}"
        }
      }
    }
  }
}
```

The `{file:...}` reference is the documented config variable substitution
(https://opencode.ai/docs/config), so the plugin token is not copied into the
file. The engine reconnects servers from config both on first location boot and
when the file is edited while the location is loaded; a changed URL rewrites
the entry. A rotated token file does not change the entry text, so the gateway
re-saves it on the next sync (boot or `SIGHUP`) to make the engine reload and
substitute the new token.

**Boot / reload:** after the listener binds, the gateway runs
`ensureMcpRegistrations()` for every directory under `bots/*` that contains a
`bot.json` (home = `resolve(dirname(config.path), "..", "bots", <bot>)`). For
each home it merges the `mcp.servers.waseet` entry through the one shared
`mergeOpencodeConfig` helper, preserving every other key and writing atomically
(mode 0600) only when the JSON value changed. Invalid JSON is left untouched
with one warning; `mcp.enabled=false` removes only the `waseet` entry and leaves
the route mounted. Every `SIGHUP` reload runs it again, so newly added bots get
the entry through `waseet reload`. `/health` reports
`mcp: {bots: [{bot, declared, error}]}` from the last sync (no engine calls, no
secrets).

**Location encoding gotcha (critical):** `location` is a **qs object**, not a
path string. The literal key `location[directory]` must be bracketed and
percent-encoded (`location%5Bdirectory%5D=<abs path>`). `?location=/path` is a
400 (`Expected object at ["location"]`) and `?location.directory=/path` is
**silently ignored** — the engine answers 200 for its own cwd, which makes a
scope test written that way prove nothing. `EngineClient.locationQuery` is the
only place this encoding lives.

**Transport:** `POST /mcp`, JSON-RPC 2.0, plain JSON responses (no SSE stream;
`GET /mcp` → 405). Every request must carry `Authorization: Bearer <plugin
token>` — the same `<dataDir>/plugin-token` written by the gateway (constant-
time compare, read per request). Missing/wrong bearer → 401 JSON-RPC error.
`notifications/initialized` answers 204 with no body; malformed JSON → -32700;
unknown method → -32601.

**Session identity:** the engine sends `params._meta["ai.opencode/sessionID"]`
on `tools/call`. The bridge resolves the session from `_meta` first, then from
an explicit `arguments.sessionID`, and forwards it with the arguments to the
router's one shared `toolCall`. The response is
`{content:[{type:"text", text: JSON.stringify(result)}], isError: !result.ok}`.

**Tools (wire names are raw — no server prefix):**
`channel_send({text, stay?})` · `send_file({path, caption?})` ·
`bot_message({to, text, mode, expecting?})` · `remember({text, scope})` ·
`room_info()` · `sessions_list()` · `resume_session({sessionId?|title?|query?})` ·
`run_session({prompt, title?, model?, deliver?, key?})` ·
`runs_list({limit?})` · `gateway_config({path, value, bot?})`.
Their schemas live in the MCP catalogue
(`src/core/mcp.ts`) and every call runs through the router's one shared
`toolCall`. `send_file` takes a path relative to the bot home (or absolute
inside it) and an optional caption; photos render inline, everything else
arrives as a document. A file over
50 MB is refused — Telegram's own bot upload limit — and the send follows the
same target-room and proactive rules as `channel_send`.

`tools/list` is **session-aware**: the gateway answers through a
`listTools(sessionID)` hook and advertises `send_file` only when a loaded
adapter has `caps.fileOut === true` and a `sendFile` function. Adding a tool is
a gateway-side change to the catalogue plus `Router.toolCall`; the engine
re-reads the catalogue per turn, and **removal is live** (the engine injects a
system notice telling existing sessions the namespace is gone).

**Background runs (`src/core/runs.ts`):** `run_session` creates a new
top-level engine session with the calling bot's agent in its home (no title
unless `title` is passed, so the engine auto-names it), submits `prompt` with
`steer` and returns at once `{ok, runId, sessionID}`. `deliver` is `"chat"`
(default) or `"none"`. `channel` (optional, `"adapter:chat"` e.g.
`telegram:1231911566`) pins the delivery chat; the lane inside that chat is
still picked natively by the reactive send. Without it a run session belongs to
no lane, so the bot-global `lastRoom` decides the chat and a different
chat can swallow the result. The chosen lane is switched onto the run session
like any reactive delivery. When the session goes idle, the newest assistant
text is delivered through the reactive send (so a reply there continues that
session);
a failed session or empty text delivers a short plain failure notice, never
silence. Runs persist in the `runs` table: a restart resumes unfinished runs,
successful sends are marked `delivered` once, and failed deliveries retry a
bounded number of times with backoff before `failed` + error. `key` is a
per-bot idempotency key (duplicate returns the existing run; a failed session
creation or prompt submission frees the key). `runs_list` returns the bot's
recent runs with titles read live from the engine. Both tools refuse sessions
that are, or descend from, group rooms (shared ancestry check with
`telegramAccess`), an agent can only act for its own bot, and a session started
by `run_session` cannot call `run_session` again. CLI:
`waseet send [--bot <name>] [--session <id>] [--stay] <text | ->`,
`waseet run --bot <name> [--title t] [--model m] [--key k] [--no-deliver] [--wait] <prompt | ->`,
`waseet runs [--bot <name>]`.

**Legacy HTTP aliases:** `POST /tool/send`, `POST /tool/bot`,
`POST /tool/remember`, `GET /tool/room`, `POST /tool/config`,
`POST /tool/run`, `GET /tool/runs` remain mounted for
compatibility and call the **same** `Router.toolCall` implementations (no
duplicated logic). `x-waseet-token` auth and status codes are unchanged. `bot_message` is wired to
the bus: the sender is resolved from `sessionID` (lane session → bot anchor →
home directory → parent chain), so a subagent in a bot home can speak as its
bot.

**Plugin status — removed (2026-12-26):** the retired engine plugin's duplicate
tools (`channel_send`, `bot_message`, `remember`, `room_info`,
`gateway_config`) conflicted with the MCP tools of the same names;
`src/plugin/`, its smoke and `waseet plugin install` are gone, and
`~/.config/opencode/plugins/waseet` was deleted on the VPS. The MCP bridge is the
only tool surface.

## 12. Ops

Single-instance lock (pid+startedAt, stale reclaim) · `/health` JSON ·
`waseet doctor` (engine auth, service.json, db, modules+api, plugin token) ·
`waseet backup` · structured logs. **Deployment:** build + run laptop-first;
deploy to the VPS (`ubuntu@vps`, access verified) at end of M1 via one script
(opencode + provider auth installed there in that step).

- **Invisible restart CLI.** `waseet restart [--build] [--timeout <s>]` (default
  timeout 60 s; bad arguments exit 2). Without `--build` it restarts the user
  unit and polls `/health` until a **new pid** is serving, `/health` is ok,
  the engine is reachable, and every module that was ok before is ok again.
  With `--build` it builds into `dist.tmp`, swaps `dist` → `dist.prev`
  atomically, restarts, and on unhealthy/failed restart rolls the previous
  `dist` back and restarts again; a failed build changes nothing and does not
  restart. The CLI runs under the engine/webui service cgroup
  (`system.slice/opencode-webui.service`), outside the user `waseet.service` unit
  cgroup, so the unit stop/restart cannot kill the command; `XDG_RUNTIME_DIR`
  falls back to `/run/user/<uid>` for the user systemctl socket.
- **Graceful shutdown and reload.** On SIGTERM the gateway marks shutting
  down, stops adapter intake (`stopIntake`) so no new platform updates are
  acknowledged, waits up to 1.2 s for in-flight inbound acceptance, then
  `router.stop()` clears every pending approval and form timer (including card
  re-send retries) without denying or expiring anything, flushes active
  renderer handles (bounded 1.2 s) and aborts, disposes modules/health/store
  within the remaining budget, and a hard 7.5 s watchdog exits unconditionally
  so systemd's 8 s stop bound always wins. SIGHUP reloads adapters behind
  stable proxy objects, so active turns keep delivering through the new
  adapter instance. Boot brings up `/health`/MCP first, then runs recovery and
  mirroring in the background; live obligations, approvals, forms and activity
  messages survive the restart through §4.
## 13. Build process (directive)

Narrow, exactly-specified briefs on `opencode-go/deepseek-v4.1-flash`, one
concern per brief, no invented API — only endpoints listed in §1 and the
surface report. The orchestrator reviews and runs each acceptance list;
quality is never traded for leanness.
