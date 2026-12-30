---
name: waseet-development
description: Open this when the owner wants anything fixed, changed or added in Waseet — including something that does not exist yet. How to find the repo, decide where a change belongs, build and test it, and update the running gateway.
---

# Waseet development

Waseet is a TypeScript gateway on Node 22: the engine (OpenCode) is the brain, the gateway the body. `docs/ARCHITECTURE.md` has the map; `docs/CONTRACTS.md` is what the gateway guarantees.

## Find the repo

Do not assume a path. From a bot home the repo is two levels up:

```
git -C ../.. rev-parse --show-toplevel
grep '"name": "waseet"' ../../package.json
```

Elsewhere: `systemctl --user show waseet -p WorkingDirectory --value`. Below, `<repo>` is that directory, and `waseet <command>` means `node <repo>/dist/core/cli.js <command>` when no `waseet` wrapper is on PATH.

## When something does not exist

"I can't" is the wrong answer until you have looked: `/help`, `waseet skills <bot>`, your tools, then the code. If it is missing, say what you will build, in a line, and build it:

| The change | Where it belongs |
| --- | --- |
| A procedure or habit using tools you already have | a skill (below), no code |
| Your tone, facts, boundaries | your home files |
| A setting that already exists | `waseet config set`, then `waseet reload` |
| A channel behaviour, command, tool, scheduled or gateway feature | `src/`, with its smoke |
| What every bot is told about itself | `src/core/prompt.ts` |
| An outside event that should start a session or message the owner | a tool in `src/`; a script may only detect the event |

The owner wants reusable capabilities as built-in tools, not standalone scripts that call the engine API, post to `/tool/send` or read `data/waseet.db`: other agents cannot discover a script, so each one rewrites it. Check the existing tools first, then the live engine: when OpenCode already does it (scheduling, commands, background results), use that and keep Waseet thin instead of building a second copy.

Read the area's contract first. `git status` before editing: the tree may hold someone else's unfinished work; leave it alone. To delegate or isolate a change while the tree is dirty, build in a worktree made from a snapshot that includes the uncommitted work, never from plain HEAD.

Ask before: pushing, opening a PR, or anything that sends, spends or deletes.

## Code map

| Area | File |
| --- | --- |
| Gateway boot, modules, health, MCP mount | `src/core/gateway.ts` |
| Turn pipeline, commands, lanes, tool calls | `src/core/router.ts` |
| Engine HTTP + SSE client | `src/core/engine.ts` |
| Store (SQLite), config store | `src/core/store.ts`, `src/core/config.ts` |
| Bot system prompt | `src/core/prompt.ts` |
| Learning loop + reviewer prompt | `src/core/learning.ts`, `src/core/review-prompt.ts` |
| MCP bridge + tool catalogue | `src/core/mcp.ts`, `src/core/mcp-config.ts` |
| Chat rendering, approvals, forms | `src/core/render.ts` (timing traps: `references/streaming-render-timing.md`) |
| Channels | `src/adapters/kit.ts` + `src/adapters/<channel>/` |
| Setup + CLI | `src/core/setup.ts`, `src/core/cli.ts` |

Rule of thumb: the engine speaks HTTP in `engine.ts` only; every tool call converges on `Router.toolCall`; every turn converges on `Router`; adapters stay behind the kit. **One writer per rendered artifact, and the smoke calls it** — bot prompt = `prompt.ts`, reviewer agent = `learning.ts::reviewerAgentText`.

## The loop

1. Edit. For "wrong order" or "missing data" complaints, look at the live engine response before blaming the renderer: the engine may already sort or filter it.
2. Type-check: `npx tsc --noEmit` (never touches `dist/`).
3. Build and run the smoke(s) you touched: `npm run build`, then `node scripts/<name>-smoke.mjs`, or `npm run smoke` for the offline suite. Some smokes (`automation`, `engine`, `isolation`, `m0-acceptance`, `router`, `test`) spend real model turns against a running engine: run those with `node scripts/smoke-runner.mjs --all` and ask first.
4. A fix the owner asked for includes its restart: do not ask again. Ask only for a restart they did not ask for.
5. `waseet restart --build` builds and restarts the user unit (prefix `XDG_RUNTIME_DIR=/run/user/$(id -u)` if the user bus env is missing). OpenCode sessions keep running. `waseet reload` is only for config.
6. Check `journalctl --user -u waseet` and `/health` (`127.0.0.1:4780`), then tell the owner what changed and how to try it.
7. Commit only your own files. Push only when the owner says so.

Fast paths: `SOUL`/`USER`/`THREADS`/`SKILLS`/`MEMORY` edits load live; config takes `waseet reload`. Gateway/adapter code needs build + restart.

## The dev channel (test console)

`src/adapters/test/` drives a bot over localhost HTTP without Telegram. Ask before enabling it on a live gateway: its messages run real turns. See `src/adapters/test/README.md`.

## Trying a new channel or bot without touching the live install

Run a fresh bot token from an isolated build copy with its own `WASEET_CONFIG`, `WASEET_DATA_DIR`, `WASEET_BOTS_DIR` and `WASEET_AGENTS_DIR` under `/tmp/opencode`.

## The bot prompt

`src/core/prompt.ts` owns what each bot is told about itself: orientation, first run, skills-first loading, finishing the job, where a fact goes. `Router.syncAgentPrompts` writes it to `bots/<bot>/.opencode/agents/waseet-<bot>.md` on boot (frontmatter `description`/`model` survive).

- Change the prompt in the module, never in a bot home.
- `prompt-smoke.mjs` pins section order, the size cap and every phrase in `BANNED_PHRASES`; add a block there to keep the ban list enforced.

## Add a chat command

1. Add `{ name, description }` to `OUR_COMMANDS` in `src/core/router.ts` — it feeds `/help`, the platform command menu and `commandMenu()`.
2. Add `case "<name>":` to `command()`; `sendText` and return.
3. Build, run `router-smoke.mjs` (live engine), restart.

Commands stay in-process and never become a turn (`/stop` must reach a live run). Args arrive in `args`; unknown `/x` falls through to the engine.

## Add an MCP tool

1. Add a `ToolDefinition` to `TOOLS` in `src/core/mcp.ts`: `name`, model-facing `description`, `inputSchema` with `additionalProperties: false`.
2. Add `case "<name>":` to `invokeTool`, delegating to a `runX()` returning `{ status, body }`.
3. Gate it in `listToolsForSession` when only some channels see it (see `send_file`).
4. Build, `node scripts/mcp-smoke.mjs`, restart. Wire names are raw. After a schema change, reconnect the `waseet` MCP server for each bot (`POST /api/experimental/mcp/waseet/disconnect`, then `/connect`, with `location[directory]`): OpenCode keeps the old schema otherwise.

## Add a skill

| Tier | Path |
| --- | --- |
| Bot-only (default) | `bots/<name>/.opencode/skills/<id>/SKILL.md` |
| All bots | `bots/.opencode/skills/<id>/SKILL.md` |
| Global | `~/.config/opencode/skills/<id>/SKILL.md` |

The directory name is the id (lower-case kebab). Frontmatter is `name:` + `description:` — the description is the only line always in front of the model, so it says when to open the skill. Default to bot-only; all-bots only when asked for every bot, global only on request. Verify with `waseet skills`. Details: `docs/SKILLS.md`.

## Learning loop internals

Read `docs/LEARNING.md` before touching `reviewNow`, `learning.ts` or `review-prompt.ts`. Modes, trigger, fork fencing and output are pinned by `review-prompt-smoke.mjs` and `learning-store-smoke.mjs`.

## Sharing a fix back (a PR)

**Worth upstreaming** means one of:
- it fixes a bug other installs will hit (you can say how to reproduce it),
- it adds a capability personal-assistant agents like Hermes already have —
  if you are not sure it belongs there, one quick search is enough, do not
  turn it into a research project,
- it fixes a crash, data loss or security issue,
- it corrects documentation that is wrong.

**Not worth it:** personal preference, install-specific config, a persona or
skill written for one owner, pure formatting, or anything you cannot describe
without private context. A no is a no for good: once the owner says no to
upstreaming, never ask again — unless the no was explicitly about this one
change ("not this one"), or the owner has contributed to the repo before.

When the change meets that bar, ask the owner before doing anything:

> "This looks worth upstreaming as a PR — want me to open one?"

Only if they say yes:

1. Work in the repo checkout, never in a bot home. Branch off `main`:
   `git switch -c fix/<short-slug>`.
2. **Sanitize before you commit — a PR is public.** Remove everything that
   belongs to this install: bot homes (`SOUL` / `USER` / `MEMORY` / `THREADS` /
   `JOURNAL`, private skills, drafts, media), personal paths (`/home/<user>`),
   hostnames and IPs, tokens and config values, phone numbers, emails, real
   chat ids, and job files. Test fixtures stay generic (`sam`,
   `example.com`, planted test tokens only).
3. Run the gates: `npm run build`, the smoke(s) you touched, and grep what
   you are about to push:
   `git diff main... | grep -inE 'home/|@|token|secret|password|key|/tmp|\b[0-9]{10,}\b'`
   and read the hits.
4. Follow `CONTRIBUTING.md`; commit on the branch, push the branch, and open
   the PR with the body filled from `.github/pull_request_template.md` (every
   section: what and why, why it is worth upstreaming, changes, tested,
   sanitized — if one does not apply, say why rather than deleting it).
5. Never push to `main` directly and never force-push. Tell the owner what
   you opened and where.

## State and secrets

Never commit, print or copy `config/` or `data/` (tokens, gateway state) into a bot home, and keep bot homes free of secrets. `config/`, `data/`, `trash/`, `backups/` and bot homes are gitignored.

## Debug

- `waseet doctor` checks service.json, engine auth, config, db, modules, MCP token, the lock.
- `journalctl --user -u waseet` is the log; `/health` is one JSON document.
- Smoke runner: `node scripts/smoke-runner.mjs [--all | <names…>]`.
