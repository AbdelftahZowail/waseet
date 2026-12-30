# Skills: three tiers

Waseet does not implement a skill store. Bots are ordinary engine sessions whose
**directory is the bot home**, so the engine's own discovery rules
(`.opencode/skills` from the current directory up to `/`, plus the global store)
give us the tiers for free. This file is the map, and the same map ships inside
every bot home as `SKILLS.md` so the bots know it too.

Below, `<repo>` is this checkout, and `waseet <command>` means
`node <repo>/dist/core/cli.js <command>` when no `waseet` command is on PATH. From
a bot home that is `node ../../dist/core/cli.js <command>`.

```
~/.config/opencode/skills/            global — everything the owner runs
<repo>/bots/.opencode/skills/          all bots — never the owner's other work
<repo>/bots/<name>/.opencode/skills/   one bot
```

| Tier | Path | Loaded by |
| --- | --- | --- |
| Bot-only (default) | `<repo>/bots/<name>/.opencode/skills/<id>/` | that bot's sessions |
| All bots | `<repo>/bots/.opencode/skills/<id>/` | every bot, nothing else |
| Global | `~/.config/opencode/skills/<id>/` | every OpenCode session: all bots + the owner's personal and coding work |

`bots/.opencode/skills` is the sweet spot for "all my agents": it is the common
ancestor of the bot homes and an ancestor of nothing else, so it is invisible to
a session started in `<repo>` or `~`.

The complication to know about: **the all-bots tier is all-or-nothing.** A bot
that should not have a skill cannot opt out by tier — but it can opt out by
permission. Add a rule to that bot's own `opencode.json`, and the skill is
hidden from its model and refused if it tries:

```jsonc
{
  "agents": {
    "waseet-ada": {
      "permissions": [
        { "action": "skill", "resource": "deploy-runbook", "effect": "deny" }
      ]
    }
  }
}
```

`deny` hides matching skills from the advertised list entirely. So: put it in
all-bots when most bots want it, then deny it where they don't; keep it bot-only
when it is genuinely one agent's business.

## Precedence

Skills are selected **by ID**. Sources register from lowest to highest:

1. built-ins (in the engine binary)
2. `~/.claude/skills`, `~/.agents/skills`
3. `~/.config/opencode/skills` — global
4. project `.opencode/skills`, from the farthest ancestor toward the bot home:
   `<repo>/.opencode/skills` → `<repo>/bots/.opencode/skills` → the bot home

Nearest wins: `bots/<name>/.opencode/skills/daily-brief` beats an all-bots
`daily-brief`, which beats a global one. Nothing is merged. `waseet skills <bot>`
prints the effective list and flags `SHADOWED` copies.

Do not use `<repo>/.opencode/skills` for skills: it is an ancestor of both the
bots *and* the repo's own sessions, so it is a leak in both directions. It stays
empty on purpose.

## Anatomy

```
bots/ada/.opencode/skills/daily-brief/
├── SKILL.md
├── references/
└── scripts/
```

```markdown
---
name: daily-brief
description: Build the morning brief from calendar and inbox.
---
```

- The **directory name is the ID** (`daily-brief`), lower-case kebab-case; the
  frontmatter `name` is only a display label.
- `description` is the only part always visible to the model; no description
  means the skill is never advertised.
- A flat `<id>.md` at the source root also works, but the directory form is
  preferred: relative paths inside the skill resolve against it.
- Nothing loads until the model calls the `skill` tool with the ID (or `@<id>`),
  so a large library costs only its descriptions.

## Who writes them

Bots write their own skills. `templates/bot/SKILLS.md` (an instruction source in
every bot home) sets the policy:

- default: **bot-only** — "make a skill for this" means the bot's own tier;
- "every bot" → `bots/.opencode/skills`;
- global → only when the owner explicitly says global / all projects.

Bots verify with `waseet skills <name>`. The owner can audit any bot the same way,
and `waseet skills` lists every bot at once.

A global skill is an ordinary file write outside the bot home; the policy above
is what restricts it, not a sandbox.

## Verify

```
waseet skills ada                  # tiers, effective list, shadowing
waseet skills                      # every bot
```

`waseet skills` reads the filesystem and covers the global store and the
`.opencode/skills` folders above and in the bot home, not the built-ins,
`~/.claude/skills` or `~/.agents/skills`.

## The learning loop

After a tool-heavy turn, on `/reflect` or `/curate`, and from the nightly
curator, a review writes skill drafts under `bots/<name>/drafts/`. Fresh drafts
install by default; `/learning auto off` leaves them for `/review`. See
`docs/LEARNING.md`.
