#!/usr/bin/env node
/**
 * MCP config smoke — the bot-home opencode.json merge, no engine needed.
 *
 *   npm run build && node scripts/mcp-config-smoke.mjs
 *
 * Uses throwaway bot homes under /tmp/opencode and checks: created config,
 * merge preserving existing agents/permissions/MCP servers, unchanged file not
 * rewritten (mtime + content), invalid JSON left untouched, mcp.enabled=false
 * removing only our entry, mode 0600, and token rotation via {file:...}.
 *
 * Exits non-zero on any failure.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const DIST = join(REPO_ROOT, "dist/core/mcp-config.js")

if (!existsSync(DIST)) {
  console.error(`FAIL  dist not built — missing ${DIST}`)
  console.error("      run: npx tsc -p tsconfig.json")
  process.exit(2)
}

const { syncMcpConfig } = await import(new URL(`file://${DIST}`).href)

let failures = 0
function check(name, ok, detail) {
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `expected ${e}, got ${a}`)
}

const root = mkdtempSync("/tmp/opencode/mcp-config-smoke-")
const URL1 = "http://127.0.0.1:4780/mcp"
const URL2 = "http://127.0.0.1:4791/mcp"
const OLD_TIME = new Date("2026-01-02T03:04:05.000Z")

function newHome(name) {
  const home = join(root, "bots", name)
  mkdirSync(home, { recursive: true })
  return home
}
function configPath(home) {
  return join(home, ".opencode", "opencode.json")
}
function tokenPath(name) {
  const path = join(root, `${name}.token`)
  writeFileSync(path, `token-${name}-v1`, { encoding: "utf8", mode: 0o600 })
  return path
}
function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"))
}
function mode(path) {
  return statSync(path).mode & 0o777
}
function age(path) {
  utimesSync(path, OLD_TIME, OLD_TIME)
  return statSync(path).mtimeMs
}

try {
  // -------------------------------------------------------------------------
  // a) created from missing file, mode 0600, exact V2 shape + file token ref
  // -------------------------------------------------------------------------
  const homeA = newHome("ada")
  const tokenA = tokenPath("ada")
  const first = syncMcpConfig({ home: homeA, enabled: true, url: URL1, tokenPath: tokenA })
  const fileA = configPath(homeA)
  check("a) missing opencode.json is created", existsSync(fileA))
  check("a) first sync reports changed + declared", first.changed === true && first.declared === true && first.error === null, JSON.stringify(first))
  check("a) created file mode 0600", mode(fileA) === 0o600, mode(fileA).toString(8))
  const docA = readJson(fileA)
  eq("a) V2 shape under mcp.servers.waseet", docA.mcp?.servers?.waseet, {
    type: "remote",
    url: URL1,
    oauth: false,
    headers: { Authorization: `Bearer {file:${resolve(tokenA)}}` },
  })
  check("a) token value is not copied into config", !readFileSync(fileA, "utf8").includes("token-ada-v1"))

  // unchanged file: content + mtime stay identical, changed=false
  const textA = readFileSync(fileA, "utf8")
  const mtimeA = age(fileA)
  const again = syncMcpConfig({ home: homeA, enabled: true, url: URL1, tokenPath: tokenA })
  check("a) unchanged sync reports unchanged", again.changed === false && again.declared === true && again.error === null, JSON.stringify(again))
  check("a) unchanged content stays byte-identical", readFileSync(fileA, "utf8") === textA)
  check("a) unchanged mtime is untouched", statSync(fileA).mtimeMs === mtimeA, `${statSync(fileA).mtimeMs} vs ${mtimeA}`)
  check("a) unchanged mode stays 0600", mode(fileA) === 0o600)

  // -------------------------------------------------------------------------
  // b) merged with existing agents / permissions / other MCP servers + keys
  // -------------------------------------------------------------------------
  const homeB = newHome("mona")
  const tokenB = tokenPath("mona")
  const fileB = configPath(homeB)
  mkdirSync(join(homeB, ".opencode"), { recursive: true })
  const existing = {
    $schema: "https://opencode.ai/config.json",
    theme: "waseet-test",
    agents: {
      "waseet-mona-reviewer": {
        permissions: [{ action: "edit", resource: "drafts/*", effect: "allow" }],
      },
    },
    permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    mcp: {
      timeout: { startup: 45000 },
      servers: {
        other: { type: "remote", url: "https://mcp.example.com/mcp" },
      },
    },
  }
  writeFileSync(fileB, `${JSON.stringify(existing, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  const merged = syncMcpConfig({ home: homeB, enabled: true, url: URL1, tokenPath: tokenB })
  const docB = readJson(fileB)
  check("b) merge reports changed", merged.changed === true && merged.error === null, JSON.stringify(merged))
  eq("b) existing agents preserved", docB.agents, existing.agents)
  eq("b) existing top-level permissions preserved", docB.permissions, existing.permissions)
  eq("b) existing theme/$schema preserved", [docB.theme, docB.$schema], [existing.theme, existing.$schema])
  eq("b) existing mcp.timeout preserved", docB.mcp?.timeout, existing.mcp.timeout)
  eq("b) existing mcp server preserved", docB.mcp?.servers?.other, existing.mcp.servers.other)
  eq("b) waseet entry added beside it", docB.mcp?.servers?.waseet?.type, "remote")
  check("b) merged file mode stays 0600", mode(fileB) === 0o600)

  // -------------------------------------------------------------------------
  // c) invalid JSON is left alone (content + mtime) and reported
  // -------------------------------------------------------------------------
  const homeC = newHome("broken")
  const tokenC = tokenPath("broken")
  const fileC = configPath(homeC)
  mkdirSync(join(homeC, ".opencode"), { recursive: true })
  writeFileSync(fileC, '{"agents": { broken', { encoding: "utf8", mode: 0o600 })
  const badText = readFileSync(fileC, "utf8")
  const badMtime = age(fileC)
  const bad = syncMcpConfig({ home: homeC, enabled: true, url: URL1, tokenPath: tokenC })
  check("c) invalid JSON returns error + not declared", bad.error !== null && bad.declared === false && bad.changed === false, JSON.stringify(bad))
  check("c) invalid JSON file content untouched", readFileSync(fileC, "utf8") === badText)
  check("c) invalid JSON mtime untouched", statSync(fileC).mtimeMs === badMtime)
  check("c) invalid JSON error names the problem", String(bad.error).includes("not valid JSON"), String(bad.error))

  // -------------------------------------------------------------------------
  // d) disabled removes only our waseet entry, preserves everything else
  // -------------------------------------------------------------------------
  const off = syncMcpConfig({ home: homeB, enabled: false, url: URL1, tokenPath: tokenB })
  const docOff = readJson(fileB)
  check("d) disable reports changed + not declared", off.changed === true && off.declared === false && off.error === null, JSON.stringify(off))
  check("d) waseet entry removed", docOff.mcp?.servers?.waseet === undefined)
  eq("d) other server still present", docOff.mcp?.servers?.other, existing.mcp.servers.other)
  eq("d) mcp.timeout still present", docOff.mcp?.timeout, existing.mcp.timeout)
  eq("d) agents/permissions still present", [docOff.agents, docOff.permissions], [existing.agents, existing.permissions])
  check("d) disabled file mode still 0600", mode(fileB) === 0o600)

  const offText = readFileSync(fileB, "utf8")
  const offMtime = age(fileB)
  const offAgain = syncMcpConfig({ home: homeB, enabled: false, url: URL1, tokenPath: tokenB })
  check("d) second disable is unchanged", offAgain.changed === false && offAgain.declared === false && offAgain.error === null)
  check("d) second disable leaves content + mtime untouched", readFileSync(fileB, "utf8") === offText && statSync(fileB).mtimeMs === offMtime)

  // disabling a home with no config must not create one
  const homeD = newHome("nofile")
  const offMissing = syncMcpConfig({ home: homeD, enabled: false, url: URL1, tokenPath: tokenB })
  check("d) disable on missing file creates nothing", offMissing.error === null && !existsSync(configPath(homeD)))

  // -------------------------------------------------------------------------
  // e) token rotation + changed port
  // -------------------------------------------------------------------------
  // With {file:...} the token value lives outside config; rotating it must not
  // rewrite config, and the entry must still reference the same token file.
  writeFileSync(tokenA, "token-ada-rotated", { encoding: "utf8", mode: 0o600 })
  const textBeforeRot = readFileSync(fileA, "utf8")
  const mtimeBeforeRot = age(fileA)
  const rotated = syncMcpConfig({ home: homeA, enabled: true, url: URL1, tokenPath: tokenA })
  check("e) token file rotation leaves config unchanged", rotated.changed === false && rotated.error === null, JSON.stringify(rotated))
  check("e) rotated token not copied into config", !readFileSync(fileA, "utf8").includes("token-ada-rotated"))
  check(
    "e) config still references token file after rotation",
    readJson(fileA).mcp.servers.waseet.headers.Authorization === `Bearer {file:${resolve(tokenA)}}`,
  )
  check("e) rotation leaves content + mtime untouched", readFileSync(fileA, "utf8") === textBeforeRot && statSync(fileA).mtimeMs === mtimeBeforeRot)

  // SIGHUP path: token rotated, same declaration is force-saved so the engine reloads it.
  const forced = syncMcpConfig({ home: homeA, enabled: true, url: URL1, tokenPath: tokenA, forceWrite: true })
  check("e) forceWrite re-saves the same declaration", forced.changed === true && forced.error === null && readFileSync(fileA, "utf8") === textBeforeRot, JSON.stringify(forced))
  check("e) forceWrite moves mtime and keeps mode 0600", statSync(fileA).mtimeMs !== mtimeBeforeRot && mode(fileA) === 0o600)

  // changing token path updates the file reference (content changes -> write)
  const tokenA2 = join(root, "ada-rotated.token")
  writeFileSync(tokenA2, "token-ada-v3", { encoding: "utf8", mode: 0o600 })
  const newTokenPath = syncMcpConfig({ home: homeA, enabled: true, url: URL1, tokenPath: tokenA2 })
  check("e) changed token path rewrites the entry", newTokenPath.changed === true && readJson(fileA).mcp.servers.waseet.headers.Authorization === `Bearer {file:${resolve(tokenA2)}}`)

  // changed port updates url, preserves entries
  const newPort = syncMcpConfig({ home: homeA, enabled: true, url: URL2, tokenPath: tokenA2 })
  const docPort = readJson(fileA)
  check("e) changed port rewrites url", newPort.changed === true && docPort.mcp.servers.waseet.url === URL2)
  check("e) changed port keeps token file reference + mode 0600", docPort.mcp.servers.waseet.headers.Authorization === `Bearer {file:${resolve(tokenA2)}}` && mode(fileA) === 0o600)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
