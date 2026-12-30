/**
 * What the owner sees of the engine's automations: plain-language lines for
 * `/jobs`. The engine owns every schedule; nothing here stores or runs a job.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"

import type { AutomationInfo, AutomationTrigger } from "./types.js"

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

function clock(at: number, tz: string | undefined, now = Date.now()): string {
  const zone = tz === undefined || tz === "" ? {} : { timeZone: tz }
  try {
    const day = (ms: number): string => new Intl.DateTimeFormat("en-CA", { ...zone, dateStyle: "short" }).format(ms)
    const time = new Intl.DateTimeFormat("en-GB", { ...zone, hour: "2-digit", minute: "2-digit" }).format(at)
    if (day(at) === day(now)) return `today ${time}`
    if (day(at) === day(now + 86_400_000)) return `tomorrow ${time}`
    if (day(at) === day(now - 86_400_000)) return `yesterday ${time}`
    return `${new Intl.DateTimeFormat("en-GB", { ...zone, day: "numeric", month: "short" }).format(at)} ${time}`
  } catch {
    return new Date(at).toISOString().slice(0, 16).replace("T", " ")
  }
}

/** `daily 19:00`, `Mon–Fri 09:00`, `every 5 minutes`, … */
export function scheduleText(trigger: AutomationTrigger): string {
  if (trigger.type === "at") return "once"
  if (trigger.type === "every") return `every ${trigger.every}`
  if (trigger.type === "event") {
    const name = trigger.args?.name
    return `on ${trigger.event}${typeof name === "string" ? ` “${name}”` : ""}`
  }
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\S+)$/.exec(trigger.cron.trim())
  if (m === null) return `cron ${trigger.cron}`
  const time = `${m[2]!.padStart(2, "0")}:${m[1]!.padStart(2, "0")}`
  if (m[3] === "*") return `daily ${time}`
  if (m[3] === "1-5") return `Mon–Fri ${time}`
  if (/^[0-7](,[0-7])*$/.test(m[3]!)) return `${m[3]!.split(",").map((d) => DAYS[Number(d) % 7]).join(", ")} ${time}`
  return `cron ${trigger.cron}`
}

export function botOfJob(job: AutomationInfo): string {
  return basename(job.directory)
}

export function jobLine(job: AutomationInfo, index: number): string {
  const state =
    job.status === "paused"
      ? "paused"
      : job.status === "done"
        ? `done${job.lastRunAt === undefined ? "" : ` ${clock(job.lastRunAt, job.tz)}`}`
        : job.nextDueAt === undefined
          ? "waiting"
          : `next ${clock(job.nextDueAt, job.tz)}`
  const failed = job.lastOutcome === "failed" ? " · ⚠ last run failed" : ""
  return `${index}. ${job.name} — ${botOfJob(job)} · ${scheduleText(job.trigger)} · ${state}${failed}`
}

export function jobDetail(job: AutomationInfo): string {
  const lines = [
    `**${job.name}**`,
    `bot: ${botOfJob(job)}`,
    `when: ${scheduleText(job.trigger)}`,
    `status: ${job.status}`,
  ]
  if (job.status === "active" && job.nextDueAt !== undefined) lines.push(`next: ${clock(job.nextDueAt, job.tz)}`)
  if (job.lastRunAt !== undefined) {
    lines.push(`last run: ${clock(job.lastRunAt, job.tz)} · ${job.lastOutcome ?? "unknown"} · ${job.runCount} so far`)
  }
  const what =
    job.action.type === "prompt" ? job.action.prompt : job.action.type === "shell" ? job.action.command : "a small script"
  const flat = what.replace(/\s+/g, " ").trim()
  lines.push(`does: ${flat.length > 300 ? `${flat.slice(0, 299)}…` : flat}`)
  if (job.lastOutcome === "failed" && job.lastOutput) lines.push(`error: ${job.lastOutput.slice(0, 400)}`)
  return lines.join("\n")
}

/** Live jobs first by next run, paused after; finished ones newest first. */
export function splitJobs(jobs: readonly AutomationInfo[]): { live: AutomationInfo[]; done: AutomationInfo[] } {
  const due = (job: AutomationInfo): number =>
    job.status === "paused" ? Number.MAX_SAFE_INTEGER : (job.nextDueAt ?? Number.MAX_SAFE_INTEGER - 1)
  return {
    live: jobs.filter((job) => job.status !== "done").sort((a, b) => due(a) - due(b)),
    done: jobs.filter((job) => job.status === "done").sort((a, b) => (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0)),
  }
}

/** A job kept in `<home>/jobs/*.json` comes back on reload, so it is not deletable here. */
export function isFileJob(job: AutomationInfo): boolean {
  const dir = join(job.directory, "jobs")
  if (!existsSync(dir)) return false
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .some((name) => {
        try {
          return (JSON.parse(readFileSync(join(dir, name), "utf8")) as { name?: unknown }).name === job.name
        } catch {
          return false
        }
      })
  } catch {
    return false
  }
}
