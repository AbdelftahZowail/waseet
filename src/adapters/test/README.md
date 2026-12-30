# Test channel adapter

A real `Adapter` (id `test`) that simulates a messaging platform with tunable
fault knobs. Use it to tell "the platform's fault" from "ours": rehearse rate
limits, retries, coalescing, drops, duplicates and degradation deterministically.

The module is inert unless the config it is loaded with says
`channels.test.enabled === true`. That gate is the real safety boundary: a live
gateway restart loads the module from `dist/`, and without that flag it logs the
channel as **not enabled** and stays down. The web console binds `127.0.0.1`
only. The shipped `config/waseet.json` enables it deliberately for the operator's
local console; a throwaway/shadow config is the other supported mode.

## Config shape

Every knob is data. Omitted fields keep their defaults.

```json
{
  "channels": {
    "test": {
      "enabled": true,
      "defaultBot": "ada",
      "allow": ["operator-id"],
      "caps": {
        "edit": true,
        "buttons": true,
        "threads": true,
        "files": true,
        "fileOut": true,
        "typing": true,
        "draft": false,
        "maxLen": 4096,
        "markdown": "limited"
      },
      "knobs": {
        "latencyMs": 0,
        "jitterMs": 0,
        "dropRate": 0,
        "duplicateRate": 0,
        "direction": "both",
        "maxSendsPerSec": 0,
        "maxEditsPerSec": 0,
        "rateLimitMode": "queue",
        "editMode": "edit",
        "coalesceMs": 0,
        "maxRetries": 3,
        "failures": [{ "at": 1, "kind": "429", "retryAfterSec": 0.05 }]
      },
      "console": { "enabled": false, "port": 0 }
    }
  }
}
```

- `direction` selects where `dropRate`/`duplicateRate` apply: `inbound`,
  `outbound` or `both`.
- `rateLimitMode: "queue"` waits for a slot; `"error"` surfaces a 429-style
  `retry_after` and retries (bounded by `maxRetries`) instead of failing a turn.
- `editMode`: `edit` (in place), `draft` (ephemeral update), `append` (a new
  message instead of an edit) or `none` (silently ignored).
- `coalesceMs` merges edit requests that land inside the window into one
  platform edit carrying the latest text; `settle()`/`stop()` flush the tail.
- `failures[].at` is the 1-based outbound call index (`send`/`edit`/`draft`/
  `file`; cosmetic typing/remove calls are not counted).

## Two ways to run it

### Live lane (the real bot)

`config/waseet.json` enables the channel with `console.port: 4781`. After the
gateway is (re)started:

```
http://127.0.0.1:4781/          # localhost only — SSH-tunnel it from your laptop
ssh -L 4781:127.0.0.1:4781 <vps>
```

This is the real gateway, real engine, real bot home and real router/renderer.
The console's default `threadId` is `console`, so its room is
`test:console-room:tconsole` — a dedicated topic lane, **never the bot's DM
anchor**. Switch the lane to another bot with `/bot emad`.

### Shadow instance (isolated)

```sh
npm run build && node scripts/test-console.mjs
```

Starts a throwaway gateway on `4783` with the console on `4782`, a temp config
and data dir, the real `bots/` symlinked, a temp plugin descriptor, and MCP
registration disabled. It never touches the live gateway or its bot configs.
Ctrl-C removes the temp root.

## What the console shows

- **Conversation** — inbound and outbound, edits applied, deletes marked, files
  and audio, inline buttons.
- **Telegram preview** — the real `toTelegramHtml` rendering, the raw text, the
  `4096`-char chunk count and the button labels: what the user would receive.
- **Logs** — the gateway's bounded log ring (secrets redacted) plus adapter
  events, live.
- **Trace** — the room's live session from the engine: tool calls with status,
  duration, input gist and error, plus the final assistant text.
- **Composer** — text, room kind, topic/thread, `mentionsBot`, and **real file
  uploads** (bytes are passed through `fetchFile`, not a placeholder).
- **Button taps** — clicking an inline button synthesizes a Telegram-style
  `cbq:` callback through `onInbound`.
- **Knobs + stats** — the same fault knobs as the headless runner.

Console API: `GET /api/state`, `POST /api/knobs`, `POST /api/inbound`,
`GET /api/logs?limit=`, `GET /api/trace`, `POST /api/upload`,
`POST /api/callback`.

## Security

Localhost only, no auth layer of its own — tunnel it or use it on the box.
Uploads are memory-only and capped at 20 MB. Logs are redacted before they enter
the ring. The live lane exists only while `channels.test.enabled` is explicitly
true; the console is down unless `console.enabled` is true.

## Headless scenarios

```sh
node scripts/test-scenario.mjs scripts/test-scenarios/edit-coalescing.json
```

Fixtures live in `scripts/test-scenarios/`. The runner replays inbound steps with
waits and asserts on delivery, 429 recovery, coalescing, append fallback, hard
failures and dedupe (through the real gateway `Store`).
