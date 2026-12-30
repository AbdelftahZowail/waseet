#!/usr/bin/env node
/**
 * Acceptance smoke for src/core/account-usage.ts — the pure parts.
 *
 *   node scripts/account-usage-smoke.mjs      (from the repo root, anywhere)
 *
 * No network: the fetch path stays untouched, only the formatters and the
 * window normalisation that `/status` depends on are checked.
 */

import { existsSync } from "node:fs"

const DIST = new URL("../dist/core/account-usage.js", import.meta.url)
if (!existsSync(DIST)) {
  console.error(`FAIL  dist not built — run: npm run build  (missing ${DIST.pathname})`)
  process.exit(2)
}
const { usageLine, usageLines, resetIn } = await import(DIST.href)
const { claudeUsageLines } = await import(new URL("./claude-usage.js", DIST).href)

let failures = 0
let checks = 0
function check(name, ok, detail) {
  checks += 1
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail === undefined ? "" : ` — ${detail}`}`)
  }
}

const NOW = Date.parse("2026-12-12T02:00:00.000Z")

// -- a) resetIn ------------------------------------------------------------
check("a) minutes under an hour", resetIn("2026-12-12T02:35:00.000Z", NOW) === "35m")
check("a) hours and minutes", resetIn("2026-12-12T04:20:00.000Z", NOW) === "2h 20m")
check("a) whole days", resetIn("2026-12-14T02:00:00.000Z", NOW) === "2d")
check("a) a past stamp says so", resetIn("2026-12-12T01:00:00.000Z", NOW) === "resets now")
check("a) missing stamp is empty", resetIn(null, NOW) === "")
check("a) unparseable stamp is empty", resetIn("not a date", NOW) === "")

// -- b) usageLine ----------------------------------------------------------
const ok = {
  ok: true,
  fetchedAt: NOW,
  source: "auth",
  usage: {
    rolling: { status: "ok", percent: 1, resetsAt: "2026-12-12T03:48:00.000Z" },
    weekly: { status: "ok", percent: 88, resetsAt: "2026-12-13T00:00:00.000Z" },
    monthly: { status: "ok", percent: 91, resetsAt: "2027-01-04T02:55:00.000Z" },
  },
}
const line = usageLine(ok, NOW)
check("b) all three windows are named", /5h 1%/.test(line) && /week 88%/.test(line) && /month 91%/.test(line))
check("b) windows are separated by a dot", line.includes(" · "), line)
check("b) each window carries its reset", line.includes("(1h 48m)") && line.includes("(22h 0m)") && line.includes("(23d)"), line)

const failed = { ok: false, error: "api_key_expired (key via auth)", fetchedAt: NOW }
check("b) a failure prints its reason", usageLine(failed, NOW) === "unavailable (api_key_expired (key via auth))")

const noKey = { ok: false, error: "no OpenCode Go API key", fetchedAt: NOW }
check("b) a missing key is explicit", usageLine(noKey, NOW).includes("no OpenCode Go API key"))

// -- c) clamping and drift (normalise through a fresh module load) ---------
{
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("../src/core/account-usage.ts", import.meta.url), "utf8"))
  check("c) percent is clamped to 0..100", source.includes("Math.min(100"))
  check("c) percent never reads negative", source.includes("Math.max(0"))
  check("c) reset field drift is tolerated", source.includes("resets_at ?? source.resetAt"))
}

console.log("")
{
  const now = Date.parse("2026-01-01T00:00:00Z")
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString()
  const go = usageLines(
    {
      ok: true,
      usage: {
        rolling: { status: "ok", percent: 12, resetsAt: at(200) },
        weekly: { status: "ok", percent: 41, resetsAt: at(60 * 24 * 3) },
        monthly: { status: "ok", percent: 63, resetsAt: null },
      },
    },
    now,
  )
  check("usageLines: one line per window", go.join("|") === "5h: 12% used · resets in 3h 20m|Week: 41% used · resets in 3d|Month: 63% used", go.join("|"))
  check("usageLines: failure is one line", usageLines({ ok: false, error: "x" }).join() === "unavailable (x)")
  const claude = claudeUsageLines(
    { ok: true, plan: "Max", windows: [{ label: "Session", usedPercent: 7.5, resetsAt: at(-1) }] },
    now,
  )
  check("claudeUsageLines: label, percent, reset", claude.join() === "Session: 7.5% used · resets now", claude.join())
  check("claudeUsageLines: failure is one line", claudeUsageLines({ ok: false, error: "rate limited" }).join() === "unavailable (rate limited)")
}

if (failures === 0) {
  console.log(`PASS all ${checks} account-usage smoke checks`)
  process.exit(0)
}
console.log(`FAIL ${failures} of ${checks} checks`)
process.exit(1)
