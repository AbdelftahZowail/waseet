#!/usr/bin/env node
/**
 * Shadow virtual-Telegram console.
 *
 * Starts a throwaway gateway with the test channel + console enabled, using the
 * real bot homes (symlinked) and the live engine, but a temp config/data dir and
 * a temp plugin descriptor. The live gateway and its bot MCP registrations are
 * untouched. The console binds 127.0.0.1 only.
 *
 *   npm run build && node scripts/test-console.mjs
 *
 * Ctrl-C stops the shadow gateway and removes the temp root.
 */

import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const SCRATCH = mkdtempSync(join("/tmp/opencode", "waseet-console-"))
const CONFIG_DIR = join(SCRATCH, "config")
const DATA_DIR = join(SCRATCH, "data")
const BOTS = join(SCRATCH, "bots")
const CONFIG = join(CONFIG_DIR, "waseet.json")
const GATEWAY_PORT = 4783
const CONSOLE_PORT = 4782
const DESC = join(SCRATCH, "gateway.json")

mkdirSync(CONFIG_DIR, { recursive: true })
mkdirSync(DATA_DIR, { recursive: true })
symlinkSync(join(ROOT, "bots"), BOTS, "dir")

const live = JSON.parse(readFileSync(join(ROOT, "config", "waseet.json"), "utf8"))
const config = {
  ...live,
  gateway: { host: "127.0.0.1", port: GATEWAY_PORT },
  channels: {
    test: {
      enabled: true,
      defaultBot: "ada",
      allow: ["test-owner"],
      console: { enabled: true, port: CONSOLE_PORT },
      knobs: { editMode: "edit", coalesceMs: 100 },
    },
  },
  mcp: { enabled: false },
}
writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`)

const child = spawn(process.execPath, [join(ROOT, "dist", "core", "gateway.js")], {
  cwd: ROOT,
  env: {
    ...process.env,
    WASEET_CONFIG: CONFIG,
    WASEET_DATA_DIR: DATA_DIR,
    WASEET_GATEWAY_DESCRIPTOR: DESC,
  },
  stdio: ["ignore", "inherit", "inherit"],
})

let stopping = false
function stop(exitCode = 0) {
  if (stopping) return
  stopping = true
  child.kill("SIGTERM")
  setTimeout(() => {
    try {
      child.kill("SIGKILL")
    } catch {
      // already gone
    }
    rmSync(SCRATCH, { recursive: true, force: true })
    process.exit(exitCode)
  }, 1_000)
}

child.on("exit", (code) => {
  rmSync(SCRATCH, { recursive: true, force: true })
  process.exit(code ?? 0)
})
process.once("SIGINT", () => stop(0))
process.once("SIGTERM", () => stop(0))

console.log(`waseet shadow console: http://127.0.0.1:${CONSOLE_PORT}/`)
console.log(`gateway: http://127.0.0.1:${GATEWAY_PORT} · data: ${DATA_DIR}`)
