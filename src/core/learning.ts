/**
 * Skill draft store — the filesystem half of the learning loop.
 *
 * Bots write candidate skills under `<home>/drafts/<id>/`; the owner approves
 * or rejects them from chat. A draft is inert until approval: nothing here is
 * visible to the engine's skill discovery. Approval copies the draft into the
 * chosen tier (bot / all bots / global) and archives any copy it replaces, so
 * the previous version is always recoverable.
 *
 * Every path a draft can name is validated before it is read or written: the
 * store must never let a draft escape its own directory or the tier roots.
 */

import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join } from "node:path"

import type { PermissionRule } from "./engine.js"

export type DraftAction = "create" | "update" | "merge"
export type SkillTier = "bot" | "all-bots" | "global"

export interface DraftMeta {
  id: string
  action: DraftAction
  name: string
  tier: SkillTier
  reason: string
  createdAt: string
  sourceSession: string | null
  files: string[]
}

export interface Draft {
  meta: DraftMeta
  dir: string
  /** The SKILL.md text, already validated as non-empty. */
  skill: string
}

export interface LearningPaths {
  home: string
  botsRoot: string
  draftsRoot: string
  globalRoot: string
}

export interface ApproveResult {
  ok: boolean
  target?: string
  archived?: string
  error?: string
}

export interface LearnerAgent {
  path: string
  changed: boolean
}

type JsonObject = Record<string, unknown>

const DRAFT_ID = /^[0-9]{8}-[0-9]{6}-[a-z0-9]+(-[a-z0-9]+)*$/
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
const BOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MAX_DRAFT_BYTES = 256 * 1024
const MAX_SKILL_BYTES = 256 * 1024
const MAX_REASON_CHARS = 400

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function learningPaths(home: string, globalRoot: string): LearningPaths {
  return {
    home,
    botsRoot: dirname(home),
    draftsRoot: join(home, "drafts"),
    globalRoot,
  }
}

export function skillRootForPaths(paths: LearningPaths, tier: SkillTier): string {
  switch (tier) {
    case "bot":
      return join(paths.home, ".opencode", "skills")
    case "all-bots":
      return join(paths.botsRoot, ".opencode", "skills")
    case "global":
      return paths.globalRoot
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAction(value: unknown): value is DraftAction {
  return value === "create" || value === "update" || value === "merge"
}

function isTier(value: unknown): value is SkillTier {
  return value === "bot" || value === "all-bots" || value === "global"
}

/**
 * A relative path that stays inside its root: no absolute form, no drive
 * letter, no backslash, no NUL, no empty or dot segments.
 */
function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false
  if (value.includes("\0") || value.includes("\\")) return false
  if (isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function parseMeta(value: unknown, id: string): DraftMeta | null {
  if (!isPlainObject(value)) return null

  const metaId = value.id
  if (typeof metaId !== "string" || metaId !== id || !DRAFT_ID.test(metaId)) return null

  const action = value.action
  if (!isAction(action)) return null

  const tier = value.tier
  if (!isTier(tier)) return null

  const name = value.name
  if (typeof name !== "string" || name.length < 1 || name.length > 64) return null
  if (!SKILL_NAME.test(name)) return null

  const reason = value.reason
  if (typeof reason !== "string" || reason.length > MAX_REASON_CHARS) return null

  const createdAt = value.createdAt
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) return null

  const sourceSession = value.sourceSession
  if (sourceSession !== null && typeof sourceSession !== "string") return null

  const rawFiles = value.files
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) return null
  const files: string[] = []
  for (const file of rawFiles) {
    if (!isSafeRelativePath(file)) return null
    files.push(file)
  }
  if (!files.includes("SKILL.md")) return null

  return { id: metaId, action, name, tier, reason, createdAt, sourceSession, files }
}

/**
 * Total bytes of every regular file (metadata included), or null when the
 * tree contains anything that is not a plain file/directory. Symlinks and
 * special files are refused so approval can never copy from outside the draft.
 */
function directoryBytes(dir: string): number | null {
  try {
    let total = 0
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const info = lstatSync(path)
      if (info.isDirectory()) {
        const nested = directoryBytes(path)
        if (nested === null) return null
        total += nested
      } else if (info.isFile()) {
        total += info.size
      } else {
        return null
      }
      if (total >= MAX_DRAFT_BYTES) return total
    }
    return total
  } catch {
    return null
  }
}

/** Load and validate one draft directory; null on anything malformed. */
function loadDraft(draftsRoot: string, id: string): Draft | null {
  if (!DRAFT_ID.test(id)) return null
  const dir = join(draftsRoot, id)

  try {
    if (!lstatSync(dir).isDirectory()) return null

    const raw = readFileSync(join(dir, "draft.json"), "utf8")
    const parsed: unknown = JSON.parse(raw)
    const meta = parseMeta(parsed, id)
    if (meta === null) return null

    const bytes = directoryBytes(dir)
    if (bytes === null || bytes >= MAX_DRAFT_BYTES) return null

    const skillPath = join(dir, "SKILL.md")
    const skillInfo = lstatSync(skillPath)
    if (!skillInfo.isFile() || skillInfo.size === 0) return null
    const skill = readFileSync(skillPath, "utf8")
    if (skill.trim().length === 0) return null

    return { meta, dir, skill }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

/** Valid drafts, newest first by `meta.createdAt`. */
export function listDrafts(home: string): Draft[] {
  const root = join(home, "drafts")
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return []
  }

  const drafts: Draft[] = []
  for (const name of names) {
    const draft = loadDraft(root, name)
    if (draft !== null) drafts.push(draft)
  }

  drafts.sort((left, right) => {
    const byTime = Date.parse(right.meta.createdAt) - Date.parse(left.meta.createdAt)
    if (byTime !== 0) return byTime
    if (left.meta.id === right.meta.id) return 0
    return left.meta.id < right.meta.id ? 1 : -1
  })
  return drafts
}

export function readDraft(home: string, id: string): Draft | null {
  return loadDraft(join(home, "drafts"), id)
}

export function rejectDraft(home: string, id: string): boolean {
  if (!DRAFT_ID.test(id)) return false
  const dir = join(home, "drafts", id)
  try {
    if (!lstatSync(dir).isDirectory()) return false
    rmSync(dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

export function approveDraft(
  paths: LearningPaths,
  id: string,
  opts: { maxSkillBytes?: number } = {},
): ApproveResult {
  const draft = loadDraft(paths.draftsRoot, id)
  if (draft === null) return { ok: false, error: `invalid draft ${JSON.stringify(id)}` }

  const maxSkillBytes = opts.maxSkillBytes ?? MAX_SKILL_BYTES
  if (!Number.isInteger(maxSkillBytes) || maxSkillBytes < 1) {
    return { ok: false, error: "maxSkillBytes must be a positive integer" }
  }
  if (Buffer.byteLength(draft.skill, "utf8") > maxSkillBytes) {
    return { ok: false, error: `SKILL.md exceeds maxSkillBytes (${maxSkillBytes})` }
  }

  const targetRoot = skillRootForPaths(paths, draft.meta.tier)
  const target = join(targetRoot, draft.meta.name)
  const hadTarget = entryExists(target)
  let archived: string | undefined

  try {
    mkdirSync(targetRoot, { recursive: true })

    if (hadTarget) {
      const archive = join(paths.draftsRoot, "archive", draft.meta.id, draft.meta.name)
      mkdirSync(dirname(archive), { recursive: true })
      rmSync(archive, { recursive: true, force: true })
      renameSync(target, archive)
      archived = archive
    }

    for (const file of draft.meta.files) {
      const destination = join(target, file)
      mkdirSync(dirname(destination), { recursive: true })
      copyFileSync(join(draft.dir, file), destination)
    }

    rmSync(draft.dir, { recursive: true, force: true })
    return archived === undefined ? { ok: true, target } : { ok: true, target, archived }
  } catch (error) {
    // Best effort: put the old skill back and drop anything half-copied, so a
    // failed approval cannot leave the tier in a mixed state.
    try {
      if (archived !== undefined) {
        if (entryExists(target)) rmSync(target, { recursive: true, force: true })
        if (entryExists(archived)) renameSync(archived, target)
      } else if (!hadTarget && entryExists(target)) {
        rmSync(target, { recursive: true, force: true })
      }
    } catch {
      // The original error is the useful one.
    }
    return { ok: false, error: messageOf(error) }
  }
}

// ---------------------------------------------------------------------------
// Learner agent
// ---------------------------------------------------------------------------

/** Frontmatter description for the reviewer agent file. */
export function reviewerDescription(bot: string): string {
  return `Review ${bot}'s conversation and draft skill files under drafts/ for the owner to review and activate.`
}

/**
 * The reviewer's agent markdown — the one writer (the router uses it on every
 * review; there is no second copy in the prompt modules). No `mode` field:
 * Waseet's project agents are primary sessions. The body is deliberately tiny —
 * the task prompt (`review-prompt.ts`) carries the library and the conversation.
 */
export function reviewerAgentText(bot: string, agentId: string, home: string): string {
  const body = [
    `You are the skill reviewer for ${bot} (${agentId}).`,
    "The task prompt carries the conversation digest and the current skill library.",
    `Review the conversation you are given and write drafts only under ${home}/drafts/ — a ` +
      "draft.json plus SKILL.md, with optional scripts/ and references/.",
    "Never edit an active skill.",
    "Be active: most sessions produce at least one draft; drafting nothing is the exception.",
    "One class-level skill per draft; at most 3 drafts. Keep each SKILL.md under 8 KiB.",
    "If nothing is worth saving, write nothing and end with exactly: Nothing to save.",
    "Otherwise end with one line naming what you drafted: id, action, and tier.",
  ]
  return `---\ndescription: ${JSON.stringify(reviewerDescription(bot))}\n---\n${body.join("\n")}\n`
}

/**
 * The ruleset a review runs under: edits only beneath the bot home's
 * `drafts/`, nothing outside the home. Exported because the same list is used
 * two ways — merged into the reviewer agent's config, and applied to a forked
 * session via `PATCH /api/session/{id}` (session rules ride on top of the
 * agent's, so a fork keeps its own agent and its prompt cache).
 */
export function reviewSessionPermissions(home: string): PermissionRule[] {
  // The engine matches writable paths both location-relative and absolute
  // (verified live: `drafts/*` alone was denied while running as a project
  // agent), so allow both shapes.
  //
  // Shell is allowed because the reviewer's cwd is the bot home: commands run
  // there, while `external_directory` stays denied so it cannot wander
  // outside it. Edits stay drafts-only.
  return [
    { action: "edit", resource: "*", effect: "deny" },
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "edit", resource: "drafts/*", effect: "allow" },
    { action: "edit", resource: join(home, "drafts", "*"), effect: "allow" },
    { action: "shell", resource: "*", effect: "allow" },
  ]
}

function learnerPermissions(home: string): JsonObject[] {
  return reviewSessionPermissions(home) as unknown as JsonObject[]
}

function writeJsonAtomic(path: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 })
  renameSync(temp, path)
}

/**
 * Read a bot's `opencode.json`, let `mutate` edit the document in place, and
 * atomically write it (mode 0600) only when the JSON value really changed.
 * Invalid JSON or a non-object document throws and leaves the file untouched.
 */
export function mergeOpencodeConfig(
  file: string,
  mutate: (document: JsonObject) => boolean,
  options: { force?: boolean } = {},
): boolean {
  let document: JsonObject = {}

  if (entryExists(file)) {
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch (error) {
      throw new Error(`config: cannot read ${file}: ${messageOf(error)}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`config: ${file} is not valid JSON: ${messageOf(error)}`)
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`config: ${file} must contain a JSON object`)
    }
    document = parsed
  }

  const before = JSON.stringify(document)
  if (!mutate(document)) return false
  if (JSON.stringify(document) === before && options.force !== true) return false
  writeJsonAtomic(file, document)
  return true
}

/** Merge the reviewer's permission block into the bot's opencode.json. */
function mergeLearnerPermissions(home: string, agentId: string): boolean {
  const file = join(home, ".opencode", "opencode.json")
  return mergeOpencodeConfig(file, (document) => {
    let agents: JsonObject = {}
    if (document.agents !== undefined) {
      if (!isPlainObject(document.agents)) {
        throw new Error(`config: ${file}: "agents" must be an object`)
      }
      agents = document.agents
    }

    let agent: JsonObject = {}
    const existingAgent = agents[agentId]
    if (existingAgent !== undefined) {
      if (!isPlainObject(existingAgent)) {
        throw new Error(`config: ${file}: "agents.${agentId}" must be an object`)
      }
      agent = existingAgent
    }

    const desired = learnerPermissions(home)
    if (JSON.stringify(agent.permissions) === JSON.stringify(desired)) return false

    agent.permissions = desired
    agents[agentId] = agent
    document.agents = agents
    return true
  })
}

export function ensureLearnerAgent(home: string, bot: string, agentId: string): LearnerAgent {
  if (!BOT_NAME.test(bot)) {
    throw new Error(`learning: invalid bot name ${JSON.stringify(bot)}`)
  }
  if (!BOT_NAME.test(agentId)) {
    throw new Error(`learning: invalid agent id ${JSON.stringify(agentId)}`)
  }

  const agentsDir = join(home, ".opencode", "agents")
  const path = join(agentsDir, `${agentId}.md`)
  const text = reviewerAgentText(bot, agentId, home)

  let existing: string | null = null
  try {
    existing = readFileSync(path, "utf8")
  } catch {
    existing = null
  }

  let changed = false
  if (existing !== text) {
    mkdirSync(agentsDir, { recursive: true })
    writeFileSync(path, text, "utf8")
    changed = true
  }

  const configChanged = mergeLearnerPermissions(home, agentId)
  return { path, changed: changed || configChanged }
}

// ---------------------------------------------------------------------------
// Library view (for the review prompt)
// ---------------------------------------------------------------------------

export interface LibraryEntry {
  id: string
  tier: SkillTier
  description: string
  path: string
  updatedAt: number
}

/**
 * The skills the engine would resolve at this home, nearest tier first:
 * `bot` → `all-bots` → `global`. Reads the description only — the review
 * prompt needs to know what exists, not what it says.
 */
export function listLibrary(paths: LearningPaths): LibraryEntry[] {
  const order: SkillTier[] = ["bot", "all-bots", "global"]
  const seen = new Set<string>()
  const out: LibraryEntry[] = []
  for (const tier of order) {
    const root = skillRootForPaths(paths, tier)
    let names: string[]
    try {
      names = readdirSync(root)
    } catch {
      continue
    }
    for (const name of names) {
      if (name.startsWith(".") || seen.has(name)) continue
      const file = join(root, name, "SKILL.md")
      let text: string
      try {
        text = readFileSync(file, "utf8")
      } catch {
        continue
      }
      seen.add(name)
      const match = /^description:\s*(.+)$/m.exec(text)
      out.push({
        id: name,
        tier,
        description: match === null ? "" : match[1]!.trim().replace(/^["']|["']$/g, "").slice(0, 160),
        path: file,
        updatedAt: statMtime(file),
      })
    }
  }
  return out
}

function statMtime(file: string): number {
  try {
    return lstatSync(file).mtimeMs
  } catch {
    return 0
  }
}
