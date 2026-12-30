---
name: migrate-to-waseet
description: Use when the owner wants to move or import their setup from another personal assistant (Hermes, OpenClaw, Claude Code, ChatGPT, another bot framework) — point it at where the old data lives, read it read-only, and put each piece where it belongs in Waseet.
---

# Migrate to Waseet

The owner has a personal assistant somewhere else and wants its persona, memory,
skills and routines here. You read the old store **read-only** and write into
this bot's home (`bots/<name>/`).

Do not delete, move or stop the old assistant. Work one kind of knowledge at a
time, show what you plan to write, and confirm before overwriting anything the
owner already edited (anything that is not a template placeholder).

## Find the old store

Ask where it lives if you do not know. Names vary by assistant — look for
shapes, not brands:

| Look for | Usually means |
| --- | --- |
| `SOUL.md`, `IDENTITY.md`, `AGENTS.md`, a persona/instructions file | who the bot was |
| `USER.md`, `OWNER.md`, `IDENTITY.md` (owner bits), profile JSON | who the owner is |
| `MEMORY.md`, `memories/`, `memory/YYYY-MM-DD.md`, a `CLAUDE.md`, a memory list | durable facts, day notes |
| `THREADS.md`, `HEARTBEAT.md`, `TODO.md`, an open-loops or reminders file | what was still owed |
| `skills/`, `*.skill`, `commands/`, `agents/` with `SKILL.md` frontmatter | procedures the bot could load |
| `cron/jobs.json`, `cron/`, `schedules.json`, a task file with cron expressions | recurring or scheduled work |
| `config.yaml`, `openclaw.json`, `settings.json`, `.env` | channel tokens, models, providers |
| `state.db`, `conversations.json`, `transcripts/`, `*.jsonl` | chat history — do not import |

Known roots, as examples: Hermes `~/.hermes` (`SOUL.md`, `memories/USER.md` and
`MEMORY.md`, `skills/`, `cron/jobs.json`, `config.yaml`); OpenClaw
`~/.openclaw` (`workspace/SOUL.md`, `USER.md`, `IDENTITY.md`, `MEMORY.md`,
`memory/`, `cron/`, `openclaw.json`); Claude Code `~/.claude` (`CLAUDE.md`,
`skills/`, `agents/`, `commands/`, `settings.json`); ChatGPT exports only
`conversations.json` + a memory list.

Never grep a big store recursively — vendor trees and caches can be GB and a
whole-tree search hangs mid-task. Look at one known subtree at a time and skip
`node_modules`, `cache`, `logs`, `media`, `audio_cache`, `backups`.

## What each place in the home is for

Decide by **what the piece of information is**, not by which old file it came
from. Read each old file and ask: is this identity, owner, fact, open loop,
procedure, schedule, secret or history?

| In the home | It is for | Write it there when… | Not for |
| --- | --- | --- | --- |
| `SOUL.md` | who the bot is | identity, name they gave it, tone, how it handles uncertainty, boundaries it must never cross | facts about the owner, task steps |
| `USER.md` | who the owner is | what to call them, timezone/city, languages, reply style, what they use the bot for, devices, schedule, standing preferences | secrets, task procedures |
| `MEMORY.md` | durable facts that will matter in any future conversation | accounts, projects, people, standing rules — one dated line per fact | procedures (that is a skill), open tasks |
| `THREADS.md` | what is still owed | promises, follow-ups, a one-off reminder with a date | finished things, facts |
| `JOURNAL.md` | dated narrative | a short summary of what happened on a day, or of where things stood when the switch happened | facts, procedures |
| `SKILLS.md` | the skill policy | leave it alone; read it before writing a skill | content from the old assistant |
| `.opencode/skills/<id>/` | a repeatable *how* | the old thing is a procedure or habit you'd want to load again: read it, rewrite the frontmatter `description` as "Use when…", strip tool names/paths that do not exist here, put bot-specific ones in this home's tier (`bots/.opencode/skills/` only if generic, `~/.config/opencode/skills/` only if the owner wants it everywhere) | one-off facts, persona text |
| `jobs/<id>.json` + `<id>.prompt.md` | work that runs on a schedule or an external event | cron/interval tasks, watchers, monitors, recurring reports | a one-off reminder (that is a `THREADS.md` line) |
| `jobs/state/` | secrets and progress state for those jobs | tokens, creds, delta state — mode 600, and check `.gitignore` covers the path before copying | anything else |
| config (`waseet setup`, `waseet config set`) | channels, tokens, models, global behaviour | channel tokens and provider settings — tell the owner the command, never copy a token into a home | persona, memory |
| — nowhere | — | chat transcripts, caches, media, logs, backups, vendored/bundled skills | — |

Rules of thumb:

- One fact, one place. If two sources disagree, ask the owner which is current.
- Persona text is merged into the template sections of `SOUL.md`; keep the
  Waseet paragraphs that explain how a bot works (anchor, home files).
- After a migration fills a file, delete the template placeholders it replaced
  (`?`, `first-run: pending`).
- Everything old that points at `~/.hermes/...` or `~/.openclaw/...` inside a
  prompt or script gets repointed at this bot home; diff old vs new and expect
  path-only changes.
- If in doubt where something goes, say what you think it is and ask.

## Jobs: the delivery trap

A Waseet job runs in the bot's anchor session, and **a turn there renders to no
chat unless the prompt itself sends the result**. Put a delivery step at the
end of the prompt: call the `channel_send` MCP tool once with the final text
(text only — the channel picks the lane; no fixed room id). Reference the
prompt file as `bots/<bot>/jobs/<id>.prompt.md` relative to the repo root:

```json
{"name": "…", "enabled": true,
 "schedule": {"kind": "cron", "expr": "0 19 * * *", "timezone": "Africa/Cairo"},
 "prompt_file": "bots/<bot>/jobs/<id>.prompt.md"}
```

The gateway reconciles `bots/<bot>/jobs/*.json` at boot and on `waseet reload`:
enabled + absent → created, definition changed → replaced, disabled → removed.
Convert `interval` schedules to the nearest cron expression; leave out the old
model/provider names or keep them only as a comment. Start a migrated job with
`"enabled": false` until its prompt has been read once, then enable it.

## Order of work

1. Survey the old store and say in one message what you found, what you will
   put where, and what you will leave — ask the owner to confirm.
2. Identity and owner files first (`SOUL.md`, `USER.md`); then memory, threads,
   journal.
3. Then skills — one at a time; `waseet skills <bot>` after a batch must list
   them in the bot tier.
4. Then jobs and state: copy credentials into `jobs/state/` (0600), write the
   job JSON disabled, test the script by hand once, then enable.
5. Verify: `waseet doctor`, `waseet skills <bot>`, `waseet reload`, and for a
   job read `journalctl --user -u waseet` for its reconcile line.
6. Only after the new side is verified, tell the owner they can pause or retire
   the old assistant — pause its jobs, do not delete its data.

## What never moves

Secrets into a bot home, chat transcripts, vendored/bundled skills, caches,
media, logs, backups, machine-specific paths and old tokens. If in doubt, leave
it out and say so in your summary.
