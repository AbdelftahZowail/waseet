#!/usr/bin/env node
/**
 * Run the smoke tests and print one line per script.
 *
 *   node scripts/smoke-runner.mjs            # offline checks (no engine needed)
 *   node scripts/smoke-runner.mjs --all      # + the live-engine checks
 *   node scripts/smoke-runner.mjs kit render # just these
 *
 * Each smoke is its own script under `scripts/`. Offline ones use mock
 * platforms and throwaway directories; the live ones (`--all`) need a running
 * OpenCode engine discovered through `~/.local/state/opencode/service.json`.
 * Build first: `npm run build`.
 */

import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))

const OFFLINE = [
  "account-usage",
  "approvals",
  "bots-cli",
  "bus",
  "config-modules",
  "context",
  "forms",
  "kit",
  "learning-store",
  "markdown",
  "mcp-config",
  "mcp",
  "outbound",
  "prompt",
  "render",
  "restart",
  "review-prompt",
  "runs",
  "setup",
  "skills",
  "store",
  "telegram",
  "telegram-log",
  "telegram-observe",
  "telegram-router",
  "typing",
  "whatsapp",
]

const ENGINE = ["automation", "engine", "isolation", "m0-acceptance", "router", "test"]

function fileFor(name) {
  const candidates = [
    join(ROOT, "scripts", `${name}-smoke.mjs`),
    join(ROOT, "scripts", `${name}.mjs`),
  ]
  return candidates.find((path) => existsSync(path)) ?? null
}

function run(file) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [file], { cwd: ROOT, timeout: 600_000 }, (error, stdout, stderr) => {
      const text = `${stdout}${stderr}`
      const resultLine = text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^(RESULT|PASS all|FAIL \d+ check|Results:)/i.test(line))
        .pop()
      const pass = error === null
      resolve({ pass, label: resultLine ?? (pass ? "passed" : `exit ${error?.code ?? "?"}`), text })
    })
    child.stdout?.on("data", () => {})
  })
}

const args = process.argv.slice(2)
let names
if (args.includes("--all")) names = [...OFFLINE, ...ENGINE]
else if (args.length > 0) names = args
else names = OFFLINE

if (!existsSync(join(ROOT, "dist", "core", "cli.js"))) {
  console.error("dist not built — run: npm run build")
  process.exit(2)
}

let failed = 0
for (const name of names) {
  const file = fileFor(name)
  if (file === null) {
    console.error(`FAIL  ${name}  (no script found)`)
    failed += 1
    continue
  }
  const started = Date.now()
  const result = await run(file)
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`${result.pass ? "PASS" : "FAIL"}  ${name.padEnd(16)} ${seconds}s  ${result.label}`)
  if (!result.pass) {
    failed += 1
    console.log(result.text.split("\n").filter((line) => line.startsWith("FAIL")).slice(0, 8).join("\n"))
  }
}

console.log("")
console.log(failed === 0 ? `all ${names.length} smoke scripts passed` : `${failed} of ${names.length} smoke scripts failed`)
process.exit(failed === 0 ? 0 : 1)
