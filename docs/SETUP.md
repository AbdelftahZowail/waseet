# Setup

## Requirements

- **Node 22+** (the gateway uses `node:sqlite`).
- A running **OpenCode engine**: `opencode serve --service` on the same machine.
  Waseet discovers it through `~/.local/state/opencode/service.json`; it never
  starts or restarts the engine.
- Linux with systemd user units is the happy path (the service install is
  optional). macOS works without the service: run `node dist/core/gateway.js`
  yourself.
- A bot token for the channel you want (for Telegram: create one with
  [@BotFather](https://t.me/BotFather), `/newbot`).

## Install

```bash
git clone https://github.com/AbdelftahZowail/waseet.git && cd waseet
npm install
npm run build
node dist/core/cli.js setup
```

`scripts/install.sh` does `npm install` + `npm run build` for you, then points
you at `setup`. With `npm link` (or `npm install -g .`) the CLI is available as
`waseet`; below, `waseet x` means `node dist/core/cli.js x`.

## Guided setup

`waseet setup` inspects the host and only fills what is missing — it is safe to
rerun at any time and never overwrites an existing config, bot home or service
unit.

It walks through:

1. **Host check** — Node version, engine reachable (`service.json` + auth).
2. **Config** — creates `config/waseet.json` (directory 0700, file 0600).
3. **Channel** — prompts for `telegram` (or `whatsapp`), then asks for the
   token **without echoing** it; for Telegram it validates the token with `getMe`.
   Create the bot with @BotFather first.
4. **Bot** — prompts for a bot name (e.g. `assistant`), an optional model and a
   one-line description, creates `bots/<name>/` from the seeds in `templates/`,
   writes the agent file, and proves instruction discovery with a live probe.
   The channel's `defaultBot` points at it.
5. **Owner pairing** — the first person paired is the owner. If you already
   know your sender ID, enter it; otherwise leave it blank, message the bot, and
   it replies `Not paired. Your ID is …` — then:
   ```bash
   waseet pair telegram <id>
   ```
6. **Service** — offers to write `~/.config/systemd/user/waseet.service` and
   start it. Logs: `journalctl --user -u waseet -f`.

`waseet setup --check` runs the same inspection read-only and exits 0 when the
wiring is ready. Non-interactive form:

```bash
WASEET_TELEGRAM_TOKEN=… node dist/core/cli.js setup --non-interactive \
  --channel telegram --bot assistant --owner <your id> --start
```

Flags: `--channel`, `--bot`, `--model`, `--description`, `--owner`,
`--install-service`, `--start`, `--validate-token`, `--token-stdin`. The token
is only ever read from the environment, stdin, or a hidden prompt — never from
argv.

## First conversation

Message your bot privately. Its first turns run onboarding: it reads
`USER.md` (which carries `first-run: pending`), offers to **migrate** from any
other personal assistant if you have one (point it at that assistant's data
directory — see the `migrate-to-waseet` skill), then asks a few questions about
you, writes the answers into `USER.md` and removes the marker. From then on it
is a normal assistant bound to the **anchor** session.

Nothing about the setup is fixed: files in the bot home are yours to edit, new
abilities are skills, and the gateway itself is plain TypeScript — the bot's
`waseet-development` skill covers changing it (and when to offer a PR).

Useful first commands: `/help`, `/status`, `/verbose tools`, `/new`,
`/sessions`, `/models`.

## What setup creates

```
config/waseet.json      global config (0600)
data/waseet.db          SQLite store: rooms, bindings, pairings, ledger
data/plugin-token       bearer token for the MCP bridge (0600)
data/waseet.lock        single-instance lock
bots/<name>/            the bot home (see docs/ARCHITECTURE.md)
~/.config/systemd/user/waseet.service
```

Config shape (all keys optional except one enabled channel):

```jsonc
{
  "gateway": { "host": "127.0.0.1", "port": 4780, "tokenFile": "data/plugin-token" },
  "channels": {
    "telegram": {
      "enabled": true,
      "token": "123456:…",          // or telegram.tokenFile
      "defaultBot": "assistant",
      "allow": ["<your sender id>"] // optional; pairing rows also work
    }
  },
  "packs": {},
  "bots": {},
  "prompt": {
    "blocks": ["identity", "user", "memory", "threads", "journal-digest",
               "channel-card", "room-policy", "behavior"],
    "budgets": { "memory": 1500, "journal": 800, "threads": 500 }
  },
  "behavior": { "proactive": true },
  "groups": { "mentionOnly": true },
  "learning": {
    "enabled": true, "reviewEvery": 10, "autoApply": true,
    "curator": { "enabled": true, "hour": 3 }
  }
}
```

Paths for config and data can be moved with `WASEET_CONFIG` and
`WASEET_DATA_DIR` (the systemd unit sets both to the checkout-relative paths so
the CLI and the gateway always agree). Edit with
`waseet config set <path> <value>` (add `--bot <name>` for a per-bot override in
`bots/<name>/bot.json`) or edit the file by hand and run `waseet reload`. The
gateway logs config file changes but only applies them on reload or restart.

## Operating

```bash
waseet doctor                  # PASS/FAIL wiring health
waseet reload                  # SIGHUP the running gateway
waseet restart [--build]       # rebuild (optional), restart the unit, roll back if unhealthy
waseet backup                  # tar data/ bots/ config/ into backups/
systemctl --user status waseet
journalctl --user -u waseet -f
curl -s http://127.0.0.1:4780/health
```

Adding another bot:

```bash
waseet bot add reviewer --description "Reviews pull requests"
```

Then `/bot reviewer` in a private chat switches to it (or give another channel
its own `defaultBot`). `waseet bot rm <name>` archives the home under `trash/`.

## Updating

```bash
git pull && npm install && waseet restart --build
```

`restart --build` reserves a `dist.prev`, builds, restarts, waits for healthy,
and rolls back if it does not come up. Messages in flight are recovered on the
next boot (`[recovered]` prefix), and the ledger prevents duplicates.

## Troubleshooting

- `waseet doctor` covers almost everything: service discovery, engine auth,
  config validity, db, loaded modules, MCP token, lock and gateway health.
- Startup logs go to the journal; `waseet setup --check` shows which step is
  missing without writing anything.
- **Bot silent?** Check the sender is paired (`waseet pair <channel> <id>`),
  the gateway is running, and the channel logged in (WhatsApp:
  `waseet whatsapp status`).
- **Engine moves?** Waseet re-reads `service.json` when its pid/url changes; if
  the engine is down only `/health` degrades, boot still succeeds.
- `waseet skills <bot>` lists the skills a bot can load and from which tier.
