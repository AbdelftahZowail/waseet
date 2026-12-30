# Learning loop

A bot learns by writing **skill drafts** after work worth keeping. Fresh drafts
install themselves by default; `/review` remains the audit and manual-approval
surface for anything left behind. Nothing is ever *run* automatically.

```
work turn ──(≥ reviewEvery tool calls)──▶ review agent (own session)
                                             │  writes drafts only
                                             ▼
                              bots/<name>/drafts/<draftId>/
                                             │
                         autoApply ──▶ install into its tier
                                             │  failed, or autoApply off
                                             ▼
                             /review ── open / approve / reject
                                             ▼
                    bot tier · all-bots tier · global tier
```

## When a review runs

| Trigger | Detail |
|---|---|
| Automatic | After a conversation turn that used **≥ `learning.reviewEvery` tool calls** (default 10). Fire-and-forget: the reply is already sent. Fresh drafts auto-apply when the review ends, then the chat gets the per-draft announcement. |
| `/reflect` | Runs one now and announces what it drafted in this lane. |
| `/curate` | A maintenance pass: overlaps → `merge` drafts, contradictions → `update` drafts, no new-skill hunting. |
| Nightly curator | One gateway timer at `learning.curator.hour` (default 03:00, global) runs the pass for every bot with the curator enabled and announces drafts in the bot's most recent DM; a bot with no DM room logs only. |

One review per bot at a time. A review runs in **its own session** at the bot
home and is deleted when it ends, so it never appears in `/sessions`. Its
results live in `drafts/` and the gateway log.

## Auto-apply

`learning.autoApply` is **on by default** (and on in the live config on this
host). When a review finishes, every fresh draft is installed through the same
approval path. Every reviewer outcome that produced drafts is announced in one
message, one line per draft:

```
✅ auto-applied
• <name> — <create|update|merge> — <reason, first sentence> — <tier>
🆕 pending — /review
• <name> — <create|update|merge> — <reason, first sentence> (2 files) — <tier>
```

`(n files)` appears only when the draft carries more than `SKILL.md`. A draft
that fails to apply is left under `drafts/` and listed under the pending
heading. With auto-apply off, every draft is pending. A review that wrote
nothing says nothing on the automatic path; the manual `/reflect` and
`/curate` paths answer `Nothing to save.`

## Controls

```
/learning                     status: reviews, threshold, auto-apply, curator, running review
/learning on | off            automatic reviews (this bot)
/learning auto on | off       install fresh drafts as a review ends
/learning every <n>           tool-call threshold; 0 = never
/learning curator on | off    the nightly library pass
/learning curator <0-23>      the hour (global — one gateway timer)
/learning stop                kill the review running now
/learning global <…>          any of the above for every bot
```

Scope is per bot unless the word `global` appears. `off` only gates the
**automatic** paths. `/reflect` and `/curate` are manual and always work;
`/learning stop` aborts the review turn and interrupts its session, and the
partial draft directory (if any) stays under `drafts/` for `/review`. The
switch is written to `bots/<name>/bot.json` (or the global config with
`global`), so it survives restarts.

## The reviewer's sandbox

`bots/<name>/.opencode/agents/waseet-<name>-reviewer.md` is generated on first use,
with project permissions that:

- **allow** `edit` only under `<home>/drafts/*` (both the location-relative and
  absolute forms — the engine checks both),
- **allow** shell commands in the bot home (the reviewer session's cwd),
- **deny** every other edit and `external_directory`, so the reviewer can work
  in its own home but cannot wander outside it.

The reviewer may run commands in the bot home, but it never edits an active
skill directly: it writes drafts, and the gateway's approval step installs
them. The reviewer can therefore exercise what it drafts; installation is
still not its job.

## Draft format

```
bots/<name>/drafts/20261206-120000-session-summary/
├── draft.json
├── SKILL.md
├── scripts/            optional, inert until approved
└── references/         optional topical depth
```

```json
{
  "id": "20261206-120000-session-summary",
  "action": "create",
  "name": "session-summary",
  "tier": "bot",
  "reason": "The owner stated a standing format for session summaries.",
  "createdAt": "2026-12-06T12:00:00Z",
  "sourceSession": "ses_…",
  "files": ["SKILL.md"]
}
```

- `id` is the draft directory name; `name` is the skill id it would install as.
- `tier` defaults to `bot`; `all-bots` and `global` are only for lessons that
  belong there (see `docs/SKILLS.md`).
- `action` is `create`, `update` (replace an existing skill) or `merge`
  (consolidate overlapping ones).
- Validation is strict: name/action/tier enums, safe relative paths only, the
  draft id must match the directory, `SKILL.md` must exist, total ≤ 256 KiB.
  An invalid draft is skipped by `/review` and refused by approve.

## Review and manual approval

`/review` lists up to three drafts that are still awaiting a decision, with
`open · <name>`, `approve · <name>`, `reject · <name>`. Callback data is a
token (`cmd:approve:<draftId>`), never model input.

- **approve** copies the draft into the tier root. An `update` archives the
  replaced skill to `drafts/archive/<draftId>/<name>/` first, so the previous
  version is recoverable.
- **reject** deletes the draft directory.
- Drafts reach a bot only through approval — automatic when auto-apply is on,
  otherwise the tap in `/review`.

## Scripts

A draft may carry `scripts/`. They are copied on approval and the gateway never
runs them on its own. The reviewer, working in its own session at the bot home,
may run them there; a skill's text can tell a future session to run one, and
the engine's shell permissions decide whether that is allowed.

## Config

```jsonc
{
  "learning": {
    "enabled": true,          // false = no auto reviews, commands still work
    "reviewEvery": 10,        // tool calls in a turn; 0 = never automatic
    "transcriptChars": 20000, // digest budget handed to the reviewer
    "timeoutSec": 180,        // review turn budget
    "autoApply": true,        // true = install fresh drafts when a review ends
    "curator": { "enabled": true, "hour": 3 }
  }
}
```

Per-bot overrides live in `bots/<name>/bot.json` under the same keys (e.g.
`{"learning": {"reviewEvery": 25}}`). Reads use `Config.getForBot`, so a bot
can be noisier or quieter than the default without a code change.

Cost: one model turn per review, on the bot's own model unless the review agent
file pins another.

## Not in this pass

- No automatic deletion or "decay by usage" — the curator proposes merges and
  updates as drafts, which follow the same auto-apply or `/review` path.
- No usage telemetry for skills; staleness is judged from content and mtimes by
  the curator prompt.
- No shared personal/coding split inside the global store; tiers already do the
  separation (`docs/SKILLS.md`).
