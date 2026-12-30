# Architecture

Waseet sits between a running OpenCode engine and one or more chat channels.
The engine does all model work; Waseet is the body that gives it a home, a
memory, a chat surface and a way to grow.

```
chat platform ──▶ adapter ──▶ gateway router ──▶ engine session
                      ▲              │                │
                      │              ▼                ▼
                   renderer ◀── outbound queue    SSE events
```

## The three planes

| Plane | Runs as | Responsibility |
|---|---|---|
| **Engine** | `opencode serve --service` (not managed by Waseet) | sessions, turns, tools, permissions, compaction, skills, subagents, automations, models |
| **Gateway** | `node dist/core/gateway.js` (systemd user unit) | config, store, adapters, routing, context, rendering, learning, health, MCP bridge |
| **Bot home** | a folder per bot (`bots/<name>/`) | the persona and memory: `SOUL`, `USER`, `MEMORY`, `THREADS`, `JOURNAL`, skills |

The gateway never spawns, restarts or configures the engine. It reads
`~/.local/state/opencode/service.json` for the engine's URL and password,
watches that file, and reconnects if the engine comes back on a new port. A
missing engine degrades `/health`; it does not stop the gateway from booting.

## A bot is a workspace

`waseet bot add <name>` creates a bot home and an agent file:

```
bots/<name>/
  SOUL.md          who the bot is              ┐
  USER.md          who it serves               │ instruction sources: declared in
  THREADS.md       open loops it owes          │ opencode.json, loaded natively by
  MEMORY.md        durable facts               ┘ the engine, edits announced live
  JOURNAL.md       day pages (read on demand)
  SKILLS.md        skill policy (read on demand)
  bot.json         per-bot config overrides
  opencode.json    declares instruction files
  .opencode/
    agents/        agent definition (prompt body refreshed by the gateway on boot)
    opencode.json  generated: MCP server declaration + per-agent permissions
    skills/        bot-only skills
  drafts/          skill drafts awaiting review
```

Because every engine session for a bot uses this folder as its working
directory, the engine's own mechanisms (instruction files, skill discovery,
agent files, project config) do the work; Waseet doesn't re-implement a memory
store or a prompt injector.

## Sessions: anchor, tasks, lanes

- **Anchor** — the bot's one persistent session. It is the bot's continuous
  life and is shared by every private chat with it, on any channel. The engine
  holds the transcript; compaction plus the home files keep it coherent.
- **Task session** (`/new`) — disposable. Same identity and files, empty
  conversation. Value survives only if the bot writes it down.
- **Room** — a chat or a topic in a chat. **Lane** — a binding from a room to a
  session. A lane points at the anchor by default; `/resume` can point it at a
  task session; `/anchor` snaps it back.
- **Messages** flow: adapter normalises platform payload → router checks
  pairing, dedupes, records in the delivery ledger → slash command or turn →
  the turn is sent to the bound session with `delivery: "steer"` (starts when
  idle, folds into a running turn otherwise) → the engine's SSE events are
  accumulated and rendered back to the lane as throttled edits, with the final
  answer replacing the preview.

## Pairing and privacy

A sender must be paired before a bot answers them: an unpaired DM gets
`Not paired. Your ID is <id>`, unpaired group traffic is ignored. Pair with
`waseet pair <channel> <id>`. Private messages carry no sender identity by
design: whoever is paired can talk to the bot.

Each bot's files are private to it. Group rooms never receive the instruction
files or private memory; room policy and the mention gate live in config
(`/policy`).

## Context

- Instruction files (`SOUL`, `USER`, `MEMORY`, `THREADS`) are loaded by the
  engine as native instructions — the system prompt goes through the engine's
  prompt cache, and edits are announced without a restart.
- The gateway writes `MEMORY.md` / `JOURNAL.md` when a bot calls its
  `remember` tool.
- Inbound prompts are bare: the message text only (in a group room, prefixed
  with the sender name).
- `prompt.blocks` / `prompt.budgets` in config tune what the gateway adds to
  the bot's system prompt (identity, owner, memory excerpt, threads, channel
  card, room policy, behaviour). See `docs/CONTRACTS.md` §5.

## Skill tiers

Skills are just folders with `SKILL.md`. The engine discovers them by walking
up from the bot home. Three tiers, nearest wins:

| Tier | Path | Loaded by |
|---|---|---|
| bot only (default) | `bots/<name>/.opencode/skills/<id>/` | that bot |
| all bots | `bots/.opencode/skills/<id>/` | every bot in the repo |
| global | `~/.config/opencode/skills/<id>/` | every OpenCode session the owner runs |

`waseet skills [bot]` prints what a bot can load. Details: `docs/SKILLS.md`.

## Learning loop

After a turn with at least `learning.reviewEvery` tool calls (default 10), a
review agent runs in its own session, sees the conversation (fork or digest),
and writes skill drafts to `bots/<name>/drafts/`. Fresh drafts auto-apply by
default (configurable); `/review` lists pending ones with approve/reject
buttons; `/reflect` and `/curate` run manually; a nightly curator merges
overlaps. Nothing is ever executed automatically. Details: `docs/LEARNING.md`.

## Gateway tools (MCP bridge)

The gateway serves one remote MCP server per bot home (declared in
`.opencode/opencode.json`, authenticated with a per-machine bearer token in
`data/`). Tools: `channel_send`, `send_file`, `bot_message`, `remember`,
`room_info`, `sessions_list`, `resume_session`, `run_session`, `runs_list`,
`gateway_config`, plus whatever the active adapters advertise. The gateway is
also reachable over HTTP for the same calls (used by the CLI and by scripts).

## Multiple bots

A bot is cheap: another home, another agent file, an optional `defaultBot` per
channel. `/bot <name>` (alias `/use`) switches a private chat between bots;
bare `/bot` lists them.

Bots can message each other through the bot bus (`bot_message`), routed by the
gateway without the engine knowing about it:

- `tell` — notify, no reply owed
- `ask` — a reply is owed (the recipient sees the `expecting` line)
- `context` — no turn: the text becomes a durable instruction note on the
  target's current session, injected at its next step boundary
- `to: "*"` broadcasts to every other bot; the envelope (`from`, `chainId`,
  `hop`) is runtime-owned so a message continues its sender's chain

**Bot rooms** are rooms whose members are you and your bots: no mention
broadcasts to all bound bots, `@name` addresses one, and bots may mention each
other through the same bus.

## Automations, reminders and background runs

- `/jobs` and the `automation` gateway tools manage scheduled prompts and
  reminders, stored as engine automations plus gateway-side state.
- `run_session` starts a background session for a long task and delivers the
  result to a lane; `runs` lists recent runs.

## Config and state

- `config/waseet.json` — global config, one JSON document, created by `setup`,
  mode 0600, never committed.
- `bots/<name>/bot.json` — per-bot overrides (models, verbose level, learning
  knobs, channel overrides).
- `data/` — SQLite store (`waseet.db`: rooms, bindings, pairings, delivery
  ledger, obligations), gateway lock, MCP token, WhatsApp auth. Never commit.
- `waseet config get|set <path> [--bot <name>]` edits both scopes from the
  shell; the gateway watches the file and logs changes; `waseet reload` / the
  bots' `gateway_config` tool apply them.

## Modules (adapters and packs)

Adapters and packs are plain modules under `src/adapters/*` and `src/packs/*`.
Each ships an `*.module.json` manifest (`id`, `kind`, `api: 1`, `entry`,
`capabilities`, default `config`) compiled into `dist/`. The gateway scans
`dist/adapters` and `dist/packs`, loads every module, and starts the ones whose
config enables them. A broken module logs and is isolated — it cannot take the
gateway down. Adding a channel means writing an adapter that implements the
kit in `src/adapters/kit.ts`.

## Delivery reliability

Inbound messages are deduped and recorded in a ledger in SQLite before any turn
starts; outbound sends go through a per-chat queue with retries, a 429-aware
retry, and a `[recovered]` mechanism for answers interrupted by a gateway
restart. Restarting the gateway mid-turn does not lose or duplicate messages.
The exact rules are in `docs/CONTRACTS.md` §4.

## Health and ops

- `/health` on the gateway's loopback port (default 4780) reports engine,
  modules, MCP and bot status.
- `waseet doctor` checks service discovery, engine auth, config, db, modules,
  the MCP token and the lock.
- `waseet backup` tars `data/`, `bots/` and `config/` into `backups/`.
- `waseet restart [--build]` rebuilds, restarts the user unit, waits for health
  and rolls back on failure.
