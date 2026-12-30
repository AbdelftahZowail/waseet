/**
 * Background runs — `run_session` / `waseet run` / `runs_list`.
 *
 * A run is a fresh top-level engine session in a bot's home, persisted in the
 * `runs` table. Creation and prompt submission happen synchronously; watching
 * the session and delivering its final assistant text happen in the
 * background, through the router's existing reactive send so a reply in the
 * delivered lane continues the run's session.
 *
 * Dependencies are injected by the router: the engine client, the store, the
 * bot-home resolver, the default-model resolver and the reactive delivery
 * callback. Delivery retries are bounded with backoff; successful sends are
 * recorded synchronously before the next tick, so a restart resumes only rows
 * that never reached `delivered` / `done` / `failed`.
 */

import { randomBytes } from "node:crypto"

import type { Config } from "./config.js"
import {
  EngineHttpError,
  EngineTimeoutError,
  type EngineClient,
  type EngineMessage,
} from "./engine.js"
import type { RunRow, Store } from "./store.js"
import type { ModelRef, SessionInfo } from "./types.js"

export type RunsLogLevel = "info" | "warn" | "error"

export type RunsLog = (
  level: RunsLogLevel,
  msg: string,
  extra?: Record<string, unknown>,
) => void

/** "adapter:channelRef" (first colon separates) → its parts; null if malformed. */
export function parseChannelRef(
  value: string,
): { adapter: string; channelRef: string } | null {
  const at = value.indexOf(":")
  if (at <= 0 || at === value.length - 1) return null
  return { adapter: value.slice(0, at), channelRef: value.slice(at + 1) }
}

export interface RunSessionInput {
  bot: string
  prompt: string
  title?: string
  model?: string
  deliver?: string
  /** Chat the result must land in ("adapter:channelRef"); lane is picked natively. */
  channel?: string
  key?: string
}

export interface RunDeliveryResult {
  ok: boolean
  error?: string
}

export interface RunSummary {
  id: string
  bot: string
  title: string | null
  status: RunRow["status"]
  sessionID: string | null
  deliver: RunRow["deliver"]
  channel: string | null
  attempts: number
  error: string | null
  text: string | null
  createdAt: string
  updatedAt: string
  startedAt: string | null
  finishedAt: string | null
  deliveredAt: string | null
}

export interface RunsDeps {
  engine: EngineClient
  store: Store
  config: Config
  log: RunsLog
  botHome(bot: string): string
  defaultModelFor(bot: string): Promise<ModelRef | undefined>
  deliver(
    sessionID: string,
    bot: string,
    text: string,
    channel: string | null,
  ): Promise<RunDeliveryResult>
}

/** How long one engine wait call stays open before simply re-issuing it. */
const WAIT_SLICE_MS = 5 * 60 * 1000
const WAIT_RETRY_START_MS = 1_000
const WAIT_RETRY_MAX_MS = 30_000
const STOP_GRACE_MS = 5_000
const DEFAULT_RETRY_BASE_MS = 5_000
const DEFAULT_MAX_ATTEMPTS = 8

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

function messageText(message: EngineMessage): string {
  if (!Array.isArray(message.content)) return ""
  const parts: string[] = []
  for (const part of message.content) {
    if (part.type === "text" && typeof part.text === "string" && part.text !== "") {
      parts.push(part.text)
    }
  }
  return parts.join("\n").trim()
}

function parseModel(raw: string | undefined): ModelRef | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === "") return undefined
  const slash = trimmed.indexOf("/")
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(`model must be "provider/id" (got ${JSON.stringify(raw)})`)
  }
  return {
    providerID: trimmed.slice(0, slash),
    id: trimmed.slice(slash + 1),
  }
}

function shortText(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export class RunsManager {
  private readonly deps: RunsDeps
  private stopped = false
  private readonly active = new Set<string>()
  private readonly delivering = new Set<string>()
  private readonly timers = new Map<string, NodeJS.Timeout>()

  constructor(deps: RunsDeps) {
    this.deps = deps
  }

  /** Retry settings are config-driven so hosts and smoke tests can tune them. */
  private retryBaseMs(): number {
    const configured = this.deps.config.get("runs.retryBaseMs")
    return typeof configured === "number" && Number.isFinite(configured) && configured >= 0
      ? Math.floor(configured)
      : DEFAULT_RETRY_BASE_MS
  }

  private maxDeliveryAttempts(): number {
    const configured = this.deps.config.get("runs.maxDeliveryAttempts")
    return typeof configured === "number" && Number.isFinite(configured) && configured >= 1
      ? Math.floor(configured)
      : DEFAULT_MAX_ATTEMPTS
  }

  /** Resume unfinished runs after a gateway boot or reload. */
  start(): void {
    this.stopped = false
    const unfinished = this.deps.store.runListUnfinished()
    for (const row of unfinished) {
      if (row.status === "delivering") {
        if (row.result_text === null) {
          this.deps.store.runSetDelivering(
            row.id,
            this.failureNotice(row, "the result was lost before delivery"),
            "the result was lost before delivery",
          )
        }
        void this.attemptDelivery(row.id)
        continue
      }
      if (row.status === "starting") {
        this.recoverStarting(row)
        continue
      }
      void this.watchRun(row.id)
    }
    if (unfinished.length > 0) {
      this.deps.log("info", "runs resumed", { count: unfinished.length })
    }
  }

  /** Stop timers, then give a send already in flight a moment to be recorded. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    const deadline = Date.now() + STOP_GRACE_MS
    while (this.delivering.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  async listRuns(bot: string, limit = 20): Promise<RunSummary[]> {
    const rows = this.deps.store.runList(bot, limit)
    return await Promise.all(rows.map((row) => this.summary(row)))
  }

  private async summary(row: RunRow): Promise<RunSummary> {
    let title = row.title
    if (row.session_id !== null && row.session_id !== "") {
      try {
        const info = await this.deps.engine.sessionGet(row.session_id)
        if (typeof info.title === "string" && info.title.trim() !== "") {
          title = info.title.trim()
        }
      } catch {
        // Session gone or engine unreachable: keep the last stored title.
      }
    }
    return {
      id: row.id,
      bot: row.bot,
      title,
      status: row.status,
      sessionID: row.session_id,
      deliver: row.deliver,
      channel: row.channel,
      attempts: row.attempts,
      error: row.last_error,
      text: row.result_text,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      deliveredAt: row.delivered_at,
    }
  }

  /**
   * Create one run: reserve the row (for idempotency), create the session,
   * submit the prompt, then hand off to the background watcher. A failure
   * before the prompt is admitted removes the row, so the same key can be
   * retried.
   */
  async runSession(
    input: RunSessionInput,
  ): Promise<
    | { ok: true; runId: string; sessionID: string; existing?: true; status?: RunRow["status"] }
    | { ok: false; error: string }
  > {
    const bot = input.bot.trim()
    if (bot === "") return { ok: false, error: "bot is required" }
    if (typeof input.prompt !== "string" || input.prompt === "") {
      return { ok: false, error: "prompt is required" }
    }

    let deliver: RunRow["deliver"]
    if (input.deliver === undefined || input.deliver === "") deliver = "chat"
    else if (input.deliver === "chat" || input.deliver === "none") deliver = input.deliver
    else {
      return { ok: false, error: `deliver must be "chat" or "none"` }
    }

    // A pinned channel must be a chat this bot talks in; the lane inside it is
    // still chosen natively at delivery time.
    let channel: string | null = null
    if (typeof input.channel === "string" && input.channel.trim() !== "") {
      const wanted = input.channel.trim()
      const wantedChannel = parseChannelRef(wanted)
      if (wantedChannel === null) {
        return { ok: false, error: `channel must look like "adapter:chat", got ${JSON.stringify(wanted)}` }
      }
      const lanes = this.deps.store
        .roomListLanes(bot, wantedChannel.adapter, wantedChannel.channelRef)
        .filter((room) => room.bot_name === bot)
      if (lanes.length === 0) {
        return { ok: false, error: `bot ${bot} has no chat ${JSON.stringify(wanted)}` }
      }
      channel = wanted
    }

    let parsedModel: ModelRef | undefined
    try {
      parsedModel = parseModel(input.model)
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }

    const key =
      typeof input.key === "string" && input.key.trim() !== "" ? input.key.trim() : null
    if (key !== null) {
      const existing = this.deps.store.runGetByKey(bot, key)
      if (existing !== null) {
        if (existing.session_id === null || existing.session_id === "") {
          return { ok: false, error: "a run with this key is still starting; try again" }
        }
        return {
          ok: true,
          runId: existing.id,
          sessionID: existing.session_id,
          existing: true,
          status: existing.status,
        }
      }
    }

    const title =
      typeof input.title === "string" && input.title.trim() !== "" ? input.title.trim() : null
    const id = `run_${randomBytes(8).toString("hex")}`
    this.deps.store.runCreate({
      id,
      bot,
      title,
      prompt: input.prompt,
      model: input.model ?? null,
      deliver,
      channel,
      idemKey: key,
    })

    let sessionID: string | null = null
    try {
      let model = parsedModel
      if (model === undefined) {
        try {
          model = await this.deps.defaultModelFor(bot)
        } catch {
          model = undefined
        }
      }
      const created = await this.deps.engine.sessionCreate({
        ...(title === null ? {} : { title }),
        agent: `waseet-${bot}`,
        ...(model === undefined ? {} : { model }),
        location: { directory: this.deps.botHome(bot) },
      })
      sessionID = created.id
      // Before the prompt, so a crash in between resumes watching this session.
      this.deps.store.runMarkRunning(id, sessionID)
      await this.deps.engine.prompt(sessionID, input.prompt, "steer")
    } catch (error) {
      this.deps.store.runDelete(id)
      const stage = sessionID === null ? "creating the session" : "submitting the prompt"
      this.deps.log("warn", "run start failed", {
        bot,
        run: id,
        stage,
        error: messageOf(error),
      })
      return { ok: false, error: `could not start run: ${stage} failed: ${messageOf(error)}` }
    }

    this.deps.log("info", "run started", { bot, run: id, session: sessionID, deliver })
    void this.watchRun(id)
    return { ok: true, runId: id, sessionID }
  }

  private recoverStarting(row: RunRow): void {
    const error = "gateway restarted before the run finished starting"
    if (row.deliver === "none") {
      this.deps.store.runMarkFailed(row.id, error)
      return
    }
    const text = this.failureNotice(row, error)
    this.deps.store.runSetDelivering(row.id, text, error)
    void this.attemptDelivery(row.id)
  }

  private async watchRun(runId: string): Promise<void> {
    if (this.stopped || this.active.has(runId)) return
    const row = this.deps.store.runGet(runId)
    if (row === null || row.status !== "running") return
    const sessionID = row.session_id
    if (sessionID === null || sessionID === "") {
      await this.finishWithError(runId, "run has no session")
      return
    }
    this.active.add(runId)
    try {
      const idle = await this.waitUntilIdle(sessionID)
      if (this.stopped) return
      if (!idle.ok) {
        await this.finishWithError(runId, idle.error)
        return
      }
      const result = await this.collectResult(sessionID)
      if (this.stopped) return
      await this.completeRun(runId, result.text, result.error)
    } catch (error) {
      if (this.stopped) return
      this.deps.log("error", "run watcher failed", {
        run: runId,
        error: messageOf(error),
      })
      await this.finishWithError(runId, messageOf(error))
    } finally {
      this.active.delete(runId)
    }
  }

  private async waitUntilIdle(
    sessionID: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    let backoff = WAIT_RETRY_START_MS
    while (!this.stopped) {
      try {
        await this.deps.engine.waitForIdle(sessionID, WAIT_SLICE_MS)
        return { ok: true }
      } catch (error) {
        if (this.stopped) return { ok: false, error: "stopped" }
        if (error instanceof EngineTimeoutError) {
          // Slice elapsed while the turn kept running: wait again.
          continue
        }
        if (error instanceof EngineHttpError && (error.status === 404 || error.status === 410)) {
          return { ok: false, error: `session disappeared: ${messageOf(error)}` }
        }
        this.deps.log("warn", "run wait failed; retrying", {
          session: sessionID,
          error: messageOf(error),
        })
        await delay(backoff)
        backoff = Math.min(backoff * 2, WAIT_RETRY_MAX_MS)
      }
    }
    return { ok: false, error: "stopped" }
  }

  private async collectResult(
    sessionID: string,
  ): Promise<{ text: string; error: string | null }> {
    let outcomeError: string | null = null
    try {
      const info: SessionInfo = await this.deps.engine.sessionGet(sessionID)
      if (info.outcome === "failed" || info.outcome === "interrupted") {
        outcomeError = `session ${info.outcome}`
      }
    } catch (error) {
      if (error instanceof EngineHttpError && (error.status === 404 || error.status === 410)) {
        return { text: "", error: `session disappeared: ${messageOf(error)}` }
      }
      // Outcome is advisory; the transcript below is the delivery truth.
    }

    let text = ""
    let backoff = WAIT_RETRY_START_MS
    while (!this.stopped) {
      try {
        const messages = await this.deps.engine.messages(sessionID, {
          type: "assistant",
          order: "desc",
          limit: 10,
        })
        for (const message of messages) {
          const candidate = messageText(message)
          if (candidate !== "") {
            text = candidate
            break
          }
        }
        break
      } catch (error) {
        if (error instanceof EngineHttpError && (error.status === 404 || error.status === 410)) {
          return { text: "", error: `session disappeared: ${messageOf(error)}` }
        }
        this.deps.log("warn", "run transcript read failed; retrying", {
          session: sessionID,
          error: messageOf(error),
        })
        await delay(backoff)
        backoff = Math.min(backoff * 2, WAIT_RETRY_MAX_MS)
      }
    }
    if (this.stopped) return { text: "", error: "stopped" }
    if (outcomeError !== null) return { text, error: outcomeError }
    if (text === "") return { text: "", error: "the session ended with no reply" }
    return { text, error: null }
  }

  private failureNotice(row: Pick<RunRow, "title">, error: string): string {
    const label = row.title !== null && row.title !== "" ? ` "${row.title}"` : ""
    return `⚠ background run${label} failed: ${shortText(error)}`
  }

  private async finishWithError(runId: string, error: string): Promise<void> {
    const row = this.deps.store.runGet(runId)
    if (row === null) return
    if (row.deliver === "none") {
      this.deps.store.runMarkFailed(runId, error)
      return
    }
    const text = this.failureNotice(row, error)
    this.deps.store.runSetDelivering(runId, text, error)
    await this.attemptDelivery(runId)
  }

  private async completeRun(
    runId: string,
    text: string,
    error: string | null,
  ): Promise<void> {
    const row = this.deps.store.runGet(runId)
    if (row === null) return
    if (row.deliver === "none") {
      if (error !== null) {
        this.deps.store.runSetDelivering(runId, text, error)
        this.deps.store.runMarkFailed(runId, error)
      } else {
        this.deps.store.runSetDelivering(runId, text, null)
        this.deps.store.runMarkDone(runId)
      }
      return
    }
    const message = error === null ? text : this.failureNotice(row, error)
    this.deps.store.runSetDelivering(runId, message, error)
    await this.attemptDelivery(runId)
  }

  private scheduleDelivery(runId: string, ms: number): void {
    const previous = this.timers.get(runId)
    if (previous !== undefined) clearTimeout(previous)
    const timer = setTimeout(() => {
      this.timers.delete(runId)
      void this.attemptDelivery(runId)
    }, ms)
    timer.unref()
    this.timers.set(runId, timer)
  }

  private async attemptDelivery(runId: string): Promise<void> {
    if (this.stopped || this.delivering.has(runId)) return
    const row = this.deps.store.runGet(runId)
    if (row === null || row.status !== "delivering") return
    const maxAttempts = this.maxDeliveryAttempts()
    if (row.attempts >= maxAttempts) {
      this.deps.store.runMarkFailed(
        runId,
        row.last_error ?? `delivery failed after ${row.attempts} attempts`,
      )
      return
    }
    this.delivering.add(runId)
    try {
      let result: RunDeliveryResult
      try {
        result = await this.deps.deliver(
          row.session_id ?? "",
          row.bot,
          row.result_text ?? "",
          row.channel ?? null,
        )
      } catch (error) {
        result = { ok: false, error: messageOf(error) }
      }
      // Recorded even while stopping: an unmarked send is repeated on the next boot.
      if (result.ok) {
        this.deps.store.runMarkDelivered(runId)
        this.deps.log("info", "run result delivered", { run: runId, bot: row.bot })
        return
      }
      if (this.stopped) return
      const error = result.error ?? "delivery failed"
      const failed = this.deps.store.runRecordAttemptFailure(runId, error)
      const attempts = failed?.attempts ?? row.attempts + 1
      if (attempts >= maxAttempts) {
        this.deps.store.runMarkFailed(
          runId,
          `delivery failed after ${attempts} attempts: ${error}`,
        )
        this.deps.log("warn", "run delivery failed permanently", {
          run: runId,
          bot: row.bot,
          attempts,
          error,
        })
        return
      }
      const backoff = Math.min(
        this.retryBaseMs() * 2 ** Math.max(0, attempts - 1),
        30_000,
      )
      this.deps.log("warn", "run delivery failed; retrying", {
        run: runId,
        bot: row.bot,
        attempts,
        error,
      })
      this.scheduleDelivery(runId, backoff)
    } finally {
      this.delivering.delete(runId)
    }
  }
}
