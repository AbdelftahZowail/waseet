/**
 * Acceptance smoke test for `waseet skills` (src/core/cli.ts).
 *
 *   node scripts/skills-smoke.mjs      (from the repo root, or anywhere)
 *
 * No engine, no network: builds a throwaway bots tree with a shared store, an
 * ancestor source and two bot homes, then reads the CLI's own output. Proves
 * the tier map in docs/SKILLS.md: bot-only stays bot-only, the shared store is
 * visible everywhere, and the same ID resolves to the nearest source.
 */

import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

let failures = 0
function check(name, ok, detail) {
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

const root = mkdtempSync(join(tmpdir(), "waseet-skills-smoke-"))
const botsDir = join(root, "bots")
const sharedRoot = join(root, "config", "opencode", "skills")

const writeSkill = (sourceRoot, id, body = "probe") => {
  const dir = join(sourceRoot, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: smoke ${id}.\n---\n\n${body}\n`)
}

const run = (args) =>
  execFileSync(process.execPath, [join(process.cwd(), "dist/core/cli.js"), "skills", ...args], {
    encoding: "utf8",
    env: { ...process.env, WASEET_BOTS_DIR: botsDir, XDG_CONFIG_HOME: join(root, "config") },
  })

try {
  for (const bot of ["alpha", "beta"]) {
    mkdirSync(join(botsDir, bot), { recursive: true })
    writeFileSync(join(botsDir, bot, "bot.json"), "{}\n")
  }

  // Shared store: one skill, one that a bot will shadow, one flat markdown file.
  writeSkill(sharedRoot, "shared-only")
  writeSkill(sharedRoot, "dup", "shared copy")
  writeFileSync(join(sharedRoot, "flat.md"), "---\ndescription: flat skill.\n---\n\nflat\n")
  // A grouping directory: the ID comes from the directory holding SKILL.md.
  writeSkill(join(sharedRoot, "team"), "grouped")
  // Hidden and node_modules entries are never skills.
  writeSkill(join(sharedRoot, ".hidden"), "hidden-skill")
  writeSkill(join(sharedRoot, "node_modules"), "dep-skill")

  // The bots directory itself: every bot's common ancestor, nothing else's.
  writeSkill(join(botsDir, ".opencode", "skills"), "all-bots-only")

  // Bot-local: private to alpha, and it overrides the shared `dup`.
  writeSkill(join(botsDir, "alpha", ".opencode", "skills"), "alpha-only")
  writeSkill(join(botsDir, "alpha", ".opencode", "skills"), "dup", "bot copy")

  const alpha = run(["alpha"])
  const beta = run(["beta"])
  const both = run([])

  check("bot-local skill is listed for its bot", alpha.includes("alpha-only"), alpha)
  check("bot-local skill is invisible to another bot", !beta.includes("alpha-only"))
  check("shared skill reaches every bot", alpha.includes("shared-only") && beta.includes("shared-only"))
  check("the all-bots tier reaches every bot", beta.includes("all-bots-only"), beta)
  check("the all-bots tier is labelled", /all-bots\s+all-bots-only/.test(alpha), alpha)
  check("a flat .md at the source root is a skill", alpha.includes("flat"))
  check("a grouped SKILL.md takes its directory name", alpha.includes("grouped"))
  check("hidden directories are skipped", !alpha.includes("hidden-skill"))
  check("node_modules is skipped", !alpha.includes("dep-skill"))

  check(
    "the nearest source wins a global ID",
    /bot\s+dup\b/.test(alpha) && !/global\s+dup\b/.test(alpha),
    alpha,
  )
  check("a shadowed copy is reported", /SHADOWED dup .*global copy hidden by bot/.test(alpha), alpha)
  check("the other bot keeps the global copy", /global\s+dup\b/.test(beta), beta)
  check("no bots argument lists every bot", both.includes("bot alpha") && both.includes("bot beta"))
  check("tier counts are printed", /global 4 · all-bots 1 · bot 2/.test(alpha), alpha.split("\n")[1])

  let unknown = 0
  try {
    run(["nope"])
  } catch (error) {
    unknown = error.status ?? 1
  }
  check("an unknown bot exits non-zero", unknown === 1, String(unknown))
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log("")
if (failures === 0) {
  console.log("PASS all skills smoke checks")
  process.exit(0)
}
console.log(`FAIL ${failures} check(s) failed`)
process.exit(1)
