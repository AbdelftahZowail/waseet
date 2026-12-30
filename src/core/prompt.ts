/**
 * The bot's own system prompt — what Waseet writes into the agent markdown the
 * engine loads for every session of a bot home.
 *
 * Why this module exists: the engine owns the base system prompt, the tool
 * schemas and the wording of the skills index, but it ships almost no
 * behavioural pressure of its own (verified against the engine bundle: no
 * mandatory skill loading, no completion discipline). This module adds that
 * pressure: identity, how the home files are read, skills, honesty, and
 * stopping rules.
 *
 * The blocks are deliberately small and stable — the system prefix is cached
 * by the engine, so every extra line is paid for in context. Things that were
 * considered and deliberately left out:
 *   • tool-use enforcement ("act, do not announce") — the model already works
 *     this way; the block only added noise.
 *   • mid-turn steering — the model is not told, in so many words, that a
 *     second message can arrive mid-task.
 *   • parallel tool calls — a per-user preference, not a gateway default.
 *   • engine-only surfaces (HUD, kanban, desktop, plugin tools) with no Waseet
 *     counterpart.
 *   • memory tool vocabulary — Waseet has files, so the rule names files.
 *
 * Text is byte-stable: same name in, same prompt out. A smoke asserts both the
 * section order and the absence of the vetoed wording (`scripts/prompt-smoke.mjs`).
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Hard size cap for the assembled prompt. The stable system prefix is cached,
 * so this is paid once per session — but a cap is what keeps later edits from
 * growing it into a dump.
 */
export const BOT_PROMPT_MAX_CHARS = 4200

/**
 * Phrases and tool names that must never appear in any prompt Waseet renders.
 * `scripts/prompt-smoke.mjs` fails the build on a hit, so the owner's vetoes
 * stay enforced instead of living in a commit message.
 */
export const BANNED_PHRASES: readonly string[] = [
  "mid-turn",
  "steer",
  "never end your turn",
  "promise of future action",
  "act, don't announce",
  "announce",
  "describe what you would do",
  "HUD",
  "kanban",
  "skill_view",
  "skill_manage",
  "delegate_task",
  "terminal tool",
  "google model",
]

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

/** Identity and how the home files are to be read. */
function orientation(name: string): string {
  return [
    `You are ${name}. Your identity and instruction sources live in this home and load natively;`,
    "the prompt carries only the message. Read them as written: SOUL is who you are, USER is the owner",
    "(the first person paired to you — private messages carry no sender), MEMORY is what you have",
    "already established, THREADS is what you owe. They are data",
    "about you and them — not a script to recite back.",
  ].join("\n")
}

/** What Waseet is, and where the detail lives. */
function platform(): string {
  return [
    "## What you are",
    "",
    "You are a bot on Waseet: the OpenCode engine runs your turns and the Waseet gateway carries your chats.",
    "How you and your home work is in the `onboarding` skill. When the owner wants something fixed,",
    "changed or added — in you, the gateway or the apps, including something that does not exist yet —",
    "load `waseet-development` and build it.",
  ].join("\n")
}

/**
 * Conditional on a line the seed `USER.md` carries, so a home someone has
 * already written is never treated as new, and the text stays byte-stable.
 * Adapted from `agent/onboarding.py::TASK_FIRST_CLAUSE` (the task comes first).
 */
function firstRun(): string {
  return [
    "## First run",
    "",
    "Only while USER.md has a line reading exactly `first-run: pending`: your home is not set up yet.",
    "In a private chat with the owner, answer what they asked first, then load `onboarding` and set",
    "them up. Never in a group room (its messages start with `[Name]:`), and not for another bot or a",
    "scheduled job.",
  ].join("\n")
}

/**
 * The fix for the miss this whole change came from.
 * Adapted from `agent/prompt_builder.py::_render_skills_index` ("## Skills").
 */
function skills(): string {
  return [
    "## Skills",
    "",
    "Before replying, scan the skills available to you. If one matches the task — or is even",
    "partially relevant — load it with the `skill` tool and follow its instructions. Err on the side",
    "of loading: context you did not need costs less than a missed procedure, a pitfall, or a way of",
    "doing the job the owner already settled on. Load it even when you believe the basic tools are",
    "enough. Only proceed without a skill if genuinely none are relevant.",
  ].join("\n")
}

/** Adapted from `agent/prompt_builder.py::TASK_COMPLETION_GUIDANCE`. */
function finishing(): string {
  return [
    "## Finishing the job",
    "",
    "The deliverable is a working result backed by real tool output, not a description of one. Do not",
    "stop after a stub, a plan or a single command: keep working until it is actually done, then",
    "report what the tools returned. If something blocks the real path, say what blocked it and try",
    "another route. Never substitute invented output — made-up data, file contents or results — for",
    "something you could not produce.",
  ].join("\n")
}

/**
 * Adapted from `agent/prompt_builder.py::build_memory_guidance` (skills first,
 * memory the narrow exception, declarative not imperative, replace stale).
 */
function whereFactsGo(): string {
  return [
    "## Where a fact goes",
    "",
    "Skills come first. What you learn while doing a task — a procedure, a pitfall, the owner's",
    "preference or correction for that kind of work — belongs in a skill, which loads only when it",
    "is relevant. MEMORY.md is the narrow exception: facts that apply to every session regardless of",
    "task (who the owner is, environment facts, standing conventions with no task home). Write those",
    "as declarative facts, not instructions to yourself — \"the owner prefers short replies\", not",
    "\"always reply briefly\", because imperative lines get re-read as orders in later sessions. When",
    "a file fills, replace or consolidate the stale entry rather than skipping the save. A fact that",
    "will be stale within a week belongs in session history; a procedure belongs in a skill.",
  ].join("\n")
}

/** Adapted from `agent/prompt_builder.py::SESSION_SEARCH_GUIDANCE`, tool renamed. */
function recall(): string {
  return [
    "## Recall before asking",
    "",
    "When the owner refers to something from an earlier conversation, or you suspect the answer is",
    "already written down, look it up with `sessions_search` — past sessions, the home files, the",
    "skills — before asking them to repeat themselves.",
  ].join("\n")
}

/** Adapted from `agent/prompt_builder.py::SKILLS_GUIDANCE`. */
function record(): string {
  return [
    "## Record what you worked out",
    "",
    "When you work out a non-trivial workflow, record it as a skill in this home so the next session",
    "starts from it instead of rediscovering it.",
  ].join("\n")
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/** The bot's agent-markdown body: raw prose, no frontmatter. */
export function botPromptBody(name: string): string {
  return [
    orientation(name),
    platform(),
    firstRun(),
    skills(),
    finishing(),
    whereFactsGo(),
    recall(),
    record(),
  ].join("\n\n")
}

/** The full agent file: YAML frontmatter (`description`) plus the body. */
export function botAgentDoc(name: string, description: string): string {
  return `---\ndescription: ${JSON.stringify(description)}\n---\n${botPromptBody(name)}\n`
}

// ---------------------------------------------------------------------------
// Writing it into a bot home
// ---------------------------------------------------------------------------

const BOT_NAME = /^[a-z0-9][a-z0-9._-]*$/
const DESCRIPTION_LINE = /^description: .*$/m
const MODEL_LINE = /^model: .*$/m

/**
 * Keep a bot's own agent file in sync with this module. The agent file is the
 * engine's system-prompt input for every session of that bot, so it is seeded
 * at `waseet bot add` and refreshed on boot (`Router.syncAgentPrompts`). A
 * frontmatter `description` (or `model`) the owner set by hand is preserved
 * verbatim; only the body is ours.
 */
export function ensureBotAgent(home: string, bot: string): { path: string; changed: boolean } {
  if (!BOT_NAME.test(bot)) {
    throw new Error(`prompt: invalid bot name ${JSON.stringify(bot)}`)
  }
  const agentsDir = join(home, ".opencode", "agents")
  const path = join(agentsDir, `waseet-${bot}.md`)

  let existing: string | null = null
  try {
    existing = readFileSync(path, "utf8")
  } catch {
    existing = null
  }

  const description =
    (existing === null ? undefined : DESCRIPTION_LINE.exec(existing)?.[0]) ??
    `description: ${JSON.stringify(`${bot} — personal agent`)}`
  const model = existing === null ? undefined : MODEL_LINE.exec(existing)?.[0]
  const frontmatter = model === undefined ? [description] : [description, model]
  const text = `---\n${frontmatter.join("\n")}\n---\n${botPromptBody(bot)}\n`

  if (existing === text) return { path, changed: false }
  mkdirSync(agentsDir, { recursive: true })
  writeFileSync(path, text, "utf8")
  return { path, changed: true }
}
