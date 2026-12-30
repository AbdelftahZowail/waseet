/**
 * Acceptance smoke test for src/core/config.ts and src/core/modules.ts.
 *
 *   node scripts/config-modules-smoke.mjs      (from the repo root, or anywhere)
 *
 * Uses throwaway directories under /tmp/opencode. Prints one PASS/FAIL line per
 * check and exits non-zero if anything fails.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { Config } from "../src/core/config.ts"
import { ModuleRegistry } from "../src/core/modules.ts"

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0

function check(name, ok, detail) {
  if (ok) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `expected ${e}, got ${a}`)
}

async function waitFor(predicate, timeoutMs) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"))
}

const scratch = "/tmp/opencode"
mkdirSync(scratch, { recursive: true })

// ===========================================================================
// a) Config store
// ===========================================================================

const configBase = mkdtempSync(join(scratch, "waseet-config-smoke-"))
const configPath = join(configBase, "config", "waseet.json")
const botPath = join(configBase, "bots", "ada", "bot.json")

check("a) config file starts missing", !existsSync(configPath))

const config = new Config(configPath)

check("a) missing file is created", existsSync(configPath))
const written = readJson(configPath)
eq("a) default gateway", written.gateway, {
  host: "127.0.0.1",
  port: 4780,
  tokenFile: "data/plugin-token",
})
eq("a) default channels/packs/bots", [written.channels, written.packs, written.bots], [{}, {}, {}])
eq("a) default prompt.blocks", written.prompt.blocks, [
  "identity",
  "user",
  "memory",
  "threads",
  "journal-digest",
  "channel-card",
  "room-policy",
  "behavior",
])
eq("a) default prompt.budgets", written.prompt.budgets, {
  memory: 1500,
  journal: 800,
  threads: 500,
})
eq("a) default answerLength is null", written.prompt.answerLength, null)
eq("a) default behavior", written.behavior, { proactive: true })

eq("a) get() reads a deep default", config.get("prompt.budgets.memory"), 1500)
eq("a) get() unknown path is undefined", config.get("prompt.nope.deeper"), undefined)

// watch() must see our own atomic write.
let watchFires = 0
let watchDoc = null
config.watch((doc) => {
  watchFires += 1
  watchDoc = doc
})
config.set("prompt.answerLength", "short")
const watchFired = await waitFor(() => watchFires > 0, 2000)
check("a) watch() fires within ~2s of a change", watchFired, `fired ${watchFires} time(s)`)
eq("a) watcher received the new document", watchDoc?.prompt?.answerLength, "short")
config.unwatch()
eq("a) set() persisted to disk", readJson(configPath).prompt.answerLength, "short")

// Per-bot scope: only the explicitly requested key, never the globals.
eq("a) bot file missing before the scoped write", existsSync(botPath), false)
config.set("replyStyle", "never", { bot: "ada" })
check("a) scoped set creates bots/ada/bot.json", existsSync(botPath))
eq("a) bot file contains ONLY the requested key", readJson(botPath), { replyStyle: "never" })
config.set("replyStyle", "always", { bot: "ada" })
eq("a) second scoped set keeps only that key", readJson(botPath), { replyStyle: "always" })
eq("a) scoped set does not touch the global file", readJson(configPath).replyStyle, undefined)

// Unknown top-level keys written by hand must survive the next set().
const handEdited = readJson(configPath)
handEdited.keepMe = { deep: [1, 2, 3] }
writeFileSync(configPath, `${JSON.stringify(handEdited, null, 2)}\n`)
config.set("prompt.answerLength", "medium")
const afterSet = readJson(configPath)
eq("a) unknown top-level key survives set()", afterSet.keepMe, { deep: [1, 2, 3] })
eq("a) set() still writes its key", afterSet.prompt.answerLength, "medium")

// A fresh Config reads what is there and never rewrites it.
const textBefore = readFileSync(configPath, "utf8")
const second = new Config(configPath)
eq("a) second Config reads existing values", second.get("prompt.answerLength"), "medium")
eq("a) second Config keeps unknown keys", second.get("keepMe.deep"), [1, 2, 3])
eq("a) second Config does not rewrite the file", readFileSync(configPath, "utf8"), textBefore)
eq("a) second Config sees the bot override file untouched", readJson(botPath), {
  replyStyle: "always",
})

// ===========================================================================
// b) Module registry
// ===========================================================================

const modulesBase = mkdtempSync(join(scratch, "waseet-modules-smoke-"))
// .js files in a scratch dir are CommonJS unless a package.json says otherwise.
writeFileSync(join(modulesBase, "package.json"), `${JSON.stringify({ type: "module" })}\n`)

const emptyRoot = join(modulesBase, "empty")
mkdirSync(emptyRoot, { recursive: true })

globalThis.__waseetCalls = []
globalThis.__waseetImports = []

const emptyRegistry = new ModuleRegistry()
emptyRegistry.scan([emptyRoot])
await emptyRegistry.loadAll()
await emptyRegistry.startAll({})
eq("b) empty root lists no modules", emptyRegistry.list(), [])
await emptyRegistry.disposeAll()
eq("b) empty root still lists no modules", emptyRegistry.list(), [])

function writeModule(dir, manifest, files) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "waseet.module.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body)
  }
}

const adaptersRoot = join(modulesBase, "dist", "adapters")

// The required valid fake adapter.
writeModule(
  join(adaptersRoot, "fake"),
  {
    id: "fake",
    kind: "adapter",
    api: 1,
    entry: "./index.js",
    capabilities: { edit: true, maxLen: 4096 },
  },
  {
    "index.js": `
export default class FakeAdapter {
  constructor() { globalThis.__waseetCalls.push(["new", "fake"]) }
  async start(ctx) { globalThis.__waseetCalls.push(["start", "fake", ctx?.marker]) }
  async stop() { globalThis.__waseetCalls.push(["stop", "fake"]) }
}
`,
  },
)

// api 2: wrong-api; its code must never even be imported.
writeModule(
  join(adaptersRoot, "badapi"),
  { id: "badapi", kind: "adapter", api: 2, entry: "./index.js" },
  {
    "index.js": `
globalThis.__waseetImports.push("badapi")
export default class BadApi {
  constructor() { globalThis.__waseetCalls.push(["new", "badapi"]) }
  async start() { globalThis.__waseetCalls.push(["start", "badapi"]) }
  async stop() { globalThis.__waseetCalls.push(["stop", "badapi"]) }
}
`,
  },
)

// Valid manifest, entry imports a file that throws at module scope.
writeModule(
  join(adaptersRoot, "broken"),
  { id: "broken", kind: "pack", api: 1, entry: "./index.js" },
  {
    "index.js": 'import "./explode.js"\nexport default class Broken {}\n',
    "explode.js": 'throw new Error("boom at import time")\n',
  },
)

// Valid manifest, default export is not a class.
writeModule(
  join(adaptersRoot, "shapeless"),
  { id: "shapeless", kind: "pack", api: 1, entry: "./index.js" },
  { "index.js": "export default 42\n" },
)

// Missing id → invalid.
writeModule(
  join(adaptersRoot, "noid"),
  { kind: "adapter", api: 1, entry: "./index.js" },
  { "index.js": "export default class NoId {}\n" },
)

// Valid module whose start() throws.
writeModule(
  join(adaptersRoot, "startfail"),
  { id: "startfail", kind: "pack", api: 1, entry: "./index.js" },
  {
    "index.js": `
export default class StartFail {
  async start() { throw new Error("start exploded") }
  async stop() {}
}
`,
  },
)

// Manifest names .ts; the compiled sibling is index.js (M0 default build).
writeModule(
  join(adaptersRoot, "tsentry"),
  { id: "tsentry", kind: "pack", api: 1, entry: "./index.ts" },
  {
    "index.js": `
export default class TsEntry {
  async start() { globalThis.__waseetCalls.push(["start", "tsentry"]) }
  async stop() { globalThis.__waseetCalls.push(["stop", "tsentry"]) }
}
`,
  },
)

const registry = new ModuleRegistry()
const scanned = registry.scan([join(modulesBase, "dist", "adapters"), join(modulesBase, "dist", "packs")])
check(
  "b) scan finds all seven manifests",
  scanned.length === 7,
  `found ${scanned.map((entry) => entry.id).join(", ")}`,
)

await registry.loadAll()
const loaded = new Map(registry.list().map((entry) => [entry.id, entry]))

eq("b) valid adapter loads ok", loaded.get("fake")?.status, "ok")
eq("b) valid adapter keeps declared capabilities", loaded.get("fake")?.capabilities, {
  edit: true,
  maxLen: 4096,
})
eq("b) .ts manifest entry maps to the sibling .js", loaded.get("tsentry")?.status, "ok")
eq("b) api 2 module is wrong-api", loaded.get("badapi")?.status, "wrong-api")
check(
  "b) wrong-api carries a reason",
  typeof loaded.get("badapi")?.reason === "string" && loaded.get("badapi").reason.length > 0,
  JSON.stringify(loaded.get("badapi")),
)
check(
  "b) api 2 module is never imported",
  !globalThis.__waseetImports.includes("badapi"),
  `imports: ${JSON.stringify(globalThis.__waseetImports)}`,
)
check(
  "b) throwing entry fails without breaking the registry",
  typeof loaded.get("broken")?.status === "string" &&
    (loaded.get("broken").status.startsWith("failed:") || loaded.get("broken").status === "bad-shape"),
  `status: ${loaded.get("broken")?.status}`,
)
eq("b) non-class default export is bad-shape", loaded.get("shapeless")?.status, "bad-shape")
eq("b) missing id is invalid", loaded.get("noid")?.status, "invalid")

globalThis.__waseetCalls = []
await registry.startAll({ marker: 7 })

const startCalls = globalThis.__waseetCalls.map((call) => call.join(":"))
check(
  "b) startAll calls start() on the valid adapter",
  startCalls.includes("start:fake:7"),
  `calls: ${JSON.stringify(startCalls)}`,
)
check(
  "b) startAll calls start() on the .ts-mapped module",
  startCalls.includes("start:tsentry"),
  `calls: ${JSON.stringify(startCalls)}`,
)
check(
  "b) start() is NEVER called for wrong-api",
  !startCalls.some((call) => call.includes("badapi")),
  `calls: ${JSON.stringify(startCalls)}`,
)

const afterStart = new Map(registry.list().map((entry) => [entry.id, entry]))
check(
  "b) a throwing start() fails only that module",
  typeof afterStart.get("startfail")?.status === "string" &&
    afterStart.get("startfail").status.startsWith("failed:"),
  `status: ${afterStart.get("startfail")?.status}`,
)
check(
  "b) failing starter does not disturb the valid module",
  afterStart.get("fake")?.status === "ok",
  `status: ${afterStart.get("fake")?.status}`,
)

// startAll again must not double-start anything.
await registry.startAll({ marker: 8 })
check(
  "b) startAll is idempotent for started modules",
  globalThis.__waseetCalls.filter((call) => call[0] === "start" && call[1] === "fake").length === 1,
  `calls: ${JSON.stringify(globalThis.__waseetCalls)}`,
)

globalThis.__waseetCalls = []
await registry.disposeAll()
const stopCalls = globalThis.__waseetCalls.map((call) => call.join(":"))
eq("b) disposeAll stops every started module in order", stopCalls, ["stop:fake", "stop:tsentry"])
check(
  "b) never-started modules are not stopped",
  !stopCalls.some((call) => call.includes("badapi") || call.includes("startfail")),
  `calls: ${JSON.stringify(stopCalls)}`,
)

await registry.disposeAll()
eq("b) disposeAll is idempotent", globalThis.__waseetCalls.length, stopCalls.length)

// ---------------------------------------------------------------------------
// Cleanup + summary
// ---------------------------------------------------------------------------

rmSync(configBase, { recursive: true, force: true })
rmSync(modulesBase, { recursive: true, force: true })

console.log("")
if (failures === 0) {
  console.log("PASS all config + modules smoke checks")
  process.exit(0)
} else {
  console.log(`FAIL ${failures} check(s) failed`)
  process.exit(1)
}
