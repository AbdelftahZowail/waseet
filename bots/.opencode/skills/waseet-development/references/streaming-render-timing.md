# Streaming render timing (`src/core/render.ts`)

When the owner says the first thing that appears is "one token" / "earlier than
that" / a throttle change "did nothing", there are **independent first-paint
paths**, and which one the owner actually sees depends on `logMode`. Name the
bubble before editing a number.

## Which path is live: check `logMode` first

`logMode = verbose === "thoughts" && caps.progressLog === true && caps.edit === true`
(set in the `Turn` constructor). Only the Telegram adapter declares
`progressLog: true`; a bot's `bots/<bot>/bot.json` sets `verbose.level`. With
all three true (a bot on Telegram is configured that way) the turn runs in
`logMode`:

- the first thing on screen is the **activity** bubble (the `💭` line), not the
  answer and not the `scheduleProgress` bubble;
- `scheduleProgress` returns immediately (`if (this.logMode) return`), so a
  hold there changes nothing the owner can see;
- the answer does not draft-stream either: `session.text.delta` only updates
  the log entry and the answer lands via `finishLogTurn` → `flush(true)`, so a
  hold on the answer first push is invisible too.

**The test console does not reproduce this path.** The test adapter's caps have
no `progressLog`, so `logMode` is off there and the console exercises the
progress/answer path. A fix verified in the console while the owner still sees
one token on Telegram is exactly that gap — compare the caps in the boot log's
`modules started` line (`"progressLog":true` only on telegram), not the console.

## The three paths

- **Activity bubble (`logMode` on)** — `scheduleActivity` → `flushActivity`.
  First frame paints **immediately** whenever `progressRef === undefined` (a
  silent plain `send`, not a draft), then edits wait `PROGRESS_THROTTLE_MS`
  (500) on `activityTimer`. Fed by `appendActivityThought` on
  `session.reasoning.delta`, so the first frame carries whatever short text the
  first reasoning token produced — the "one token" bubble.
- **Progress bubble (`logMode` off, verbose `thoughts`)** — `scheduleProgress`
  → `flushProgress`: same shape, first frame immediate, then
  `PROGRESS_THROTTLE_MS`. Its own message (`progressRef`), fed by
  `session.reasoning.delta` or the ~1.8 s transcript poll.
- **Answer text** — `Turn.flush`: `session.text.delta` appends to `buffer` and
  pushes when `Date.now() - lastFlushAt >= gap` (`throttleMs`, capped by
  `DRAFT_THROTTLE_MS` = 350 while `drafting`). The segment's first push is held
  until `FIRST_PAINT_HOLD_MS` (500 ms) after `segmentOpenedAt` while
  `lastFlushBuffer === undefined`; `scheduleFirstPaint` paints on a stall and
  `paintNow` serialises incremental flushes. A reply that finishes inside the
  window is delivered whole by the final flush (`closeSegment` → `flush(true)`),
  so the hold is invisible on one-liners.

To delay the first visible bubble on Telegram with `verbose: thoughts`, hold
the first paint of the path that is actually live — `flushActivity` when
`logMode` is on. Holding one path does not cover the others.

Holds get reverted (an owner "revert all the changes" wipes every attempt in one
go); grep the current `src/core/render.ts` for the hold constant/function names
before trusting any symbol named here.

## Measure, don't argue

- Test console (`:4781`, enabled by `channels.test.enabled`; see
  `src/adapters/test/README.md`):
  `curl -s http://127.0.0.1:4781/api/state` → `state.events[]` carries `at`
  (epoch ms), `dir`, `type` (`typing`, `send`, `edit.requested`, `edit`), `ref`,
  `text`; `state.messages[]` holds the latest content per ref. Send an inbound
  with an explicit `id` on a throwaway lane (`channel` / `threadId` /
  `threadKind: "forum"`) so the run does not land on the anchor session, wait
  for the turn, then read the first `send` and the gaps between edits. Test
  adapter caps have `draft: false`, Telegram `draft: true`, so the
  steady-state gap differs (800 vs 350) — and remember the `logMode` gap above.
- Engine message times: `curl -s -u "opencode:<password>"
  "http://127.0.0.1:<port>/api/session/<ses>/message?limit=10&order=asc"`
  (`password` in `~/.local/state/opencode/service.json`; the route prefix is
  `/api/session/<id>`). The assistant message has `time.firstToken`,
  `time.streamed`, `time.completed`, and `content[]` parts of type `reasoning` /
  `text`. `firstToken` against the first push gives the real hold.
- Did the restart pick up the change? Compare `stat -c '%y' dist/core/render.js`
  with `ps -o lstart= -p $(systemctl --user show -p MainPID --value waseet)`
  (export `XDG_RUNTIME_DIR=/run/user/$(id -u)` first) and grep the constant in
  `dist/`.
- When the owner says "there was a session before this where you couldn't pull
  it off", read that session (`sessions_search` / `sessions_read`) before
  editing: it usually already names the bubble, and it explains why the code is
  in the state you find it.
