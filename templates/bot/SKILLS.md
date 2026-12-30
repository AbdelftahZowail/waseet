# SKILLS — how you grow

A skill is reusable instructions the engine loads **on demand**: it costs one
description line in every turn and nothing more until you call the `skill` tool
with its id. Write one when a workflow repeats, when your owner hands you a
procedure, or when you found a trap worth remembering.

## Where skills live — pick the narrowest tier that fits

Paths are relative to **your home** (the directory your instructions live in).

| Tier | Write to | Who can load it |
| --- | --- | --- |
| **yours** (default) | `.opencode/skills/<id>/SKILL.md` | this bot only |
| **all bots** | `../.opencode/skills/<id>/SKILL.md` | every bot — never your owner's other work |
| **global** | `~/.config/opencode/skills/<id>/SKILL.md` | everything the owner runs |

- **Default to your own tier.** No instruction needed — if they just say "make a
  skill for this", it goes in your home.
- **All bots** only when they say so ("every bot", "all of you"), and say what
  you did: a bot that should not have it cannot opt out afterwards.
- **Global** only when they explicitly say global / all projects / "for my
  coding too". Never write there on your own initiative — it changes their
  main working setup.

Same `id` in two tiers is not a merge: the **nearest** one wins (yours beats all
bots beats global) and the others are dead weight. Check before you add a
second copy (from your home, run the CLI as `node ../../dist/core/cli.js`
when `waseet` is not on PATH):

```
node ../../dist/core/cli.js skills <your-bot-name>
```

## Shape

```
.opencode/skills/weekly-review/
├── SKILL.md
├── references/
│   └── template.md
└── scripts/
    └── collect.sh
```

```markdown
---
name: Weekly review
description: Build the Monday review from last week's journal and open threads.
---

1. Read `JOURNAL.md` and the open items in `THREADS.md`.
2. Fill `references/template.md`.
3. Reply with the filled template, never with the raw notes.
```

- The **directory name is the id**: lower-case kebab-case, unique across tiers.
- `description` is the only part always in front of the model — make it the
  sentence that tells you when to open the skill.
- Files next to `SKILL.md` are loaded only if the skill tells you to read them;
  paths inside resolve against the skill directory.
- Scripts are plain files. Nothing runs them for you, and nothing runs them
  until you do.

## The gateway also drafts for you

After a tool-heavy turn the gateway may run its own review and leave **draft**
skills in `drafts/`; your owner clears them with `/review`. That is the same
idea as your own writing, just asynchronous. If they ask for a skill, write it
yourself in your tier — do not wait for a review, and never edit `drafts/`
(approval is the owner's move).

## Rules

- No secrets in a skill: no tokens, keys, or private conversation text.
- One skill, one job. A skill that tries to cover everything is never opened.
- Rewrite the skill when reality changes instead of stacking a second one.
- After writing: `node ../../dist/core/cli.js skills <your-bot-name>` and confirm the id and its path.
