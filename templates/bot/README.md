# Bot home seeds — copied by `waseet bot add` (M1)

- `SOUL` / `USER` / `THREADS` / `SKILLS` / `MEMORY` are **instruction sources**
  (declared in `opencode.json`): loaded natively at session birth, watched by
  the engine — edits announce themselves to live sessions as cache-safe tail
  diffs.
- `SKILLS` teaches the bot where skills live and how to write one: default to
  its own home, "all bots" on request, global only when told explicitly
  (docs/SKILLS.md).
- `JOURNAL` is not an instruction source; the bot reads it on demand.
- `USER.md` carries the line `first-run: pending`. While it is there the bot
  sets the owner up in their first private chat (`src/core/prompt.ts`, the
  `onboarding` skill) and then removes it.
- The agent file is not templated here — `waseet bot add` generates it at
  `.opencode/agents/waseet-<name>.md` inside the home, body from
  `src/core/prompt.ts`, and the gateway refreshes it on boot.
