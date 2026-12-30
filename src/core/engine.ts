/**
 * EngineClient — the only place the gateway talks to the OpenCode engine.
 *
 * Everything here is one of the endpoints pinned in `docs/CONTRACTS.md` §1 and
 * verified against v2.4.5 in `docs/research/opencode-surface-report.md`.
 * Experimental routes (instructions entries, automations, wait) are wrapped by
 * exactly one function each, so an engine change is a one-file patch.
 *
 * No business logic and no state beyond `{url, password}`: discovery is read
 * from the engine's own registration file, and the engine is never spawned or
 * restarted from here.
 */

import { readFileSync, watch as fsWatch, type FSWatcher } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import type {
  AutomationCreateInput,
  AutomationID,
  AutomationInfo,
  CompactionEndedData,
  CompactionFailedData,
  CompactionStartedData,
  Delivery,
  EngineEvent,
  EngineInfo,
  EventLocation,
  ExecutionFailedData,
  ExecutionInterruptedData,
  FormCancelledData,
  FormCreatedData,
  FormRepliedData,
  InboxEnqueuedData,
  InboxItem,
  MessageID,
  ModelRef,
  PermissionAsk,
  PermissionDecision,
  PermissionRepliedData,
  RawEngineEvent,
  RetryScheduledData,
  SessionID,
  SessionIdleData,
  SessionInfo,
  SessionRefData,
  SessionStatusData,
  TextDeltaData,
  TextEndedData,
  TextStartedData,
  ToolCalledData,
  ToolFailedData,
  ToolInputStartedData,
  ToolProgressData,
  ToolSuccessData,
} from "./types.js"

/** `~/.local/state/opencode/service.json` (or `$XDG_STATE_HOME/...`). */
export function defaultServiceFile(): string {
  const stateHome = process.env.XDG_STATE_HOME
  const base = stateHome && stateHome !== "" ? stateHome : join(homedir(), ".local", "state")
  return join(base, "opencode", "service.json")
}

/** What the registration file gives us. */
export interface EngineDescriptor {
  url: string
  password: string
  pid: number
  id?: string
  version?: string
}

/** The registration file is missing, unreadable, or malformed. */
export class EngineDiscoveryError extends Error {
  readonly serviceFile: string

  constructor(message: string, serviceFile: string) {
    super(message)
    this.name = "EngineDiscoveryError"
    this.serviceFile = serviceFile
  }
}

/** The engine answered with a non-2xx status. */
export class EngineHttpError extends Error {
  readonly status: number
  readonly method: string
  readonly path: string
  readonly body: string

  constructor(message: string, method: string, path: string, status: number, body: string) {
    super(message)
    this.name = "EngineHttpError"
    this.method = method
    this.path = path
    this.status = status
    this.body = body
  }
}

/** `waitForIdle` gave up. */
export class EngineTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EngineTimeoutError"
  }
}

/**
 * `POST /api/session/{id}/command` answered non-2xx. The engine's typed errors
 * (`CommandNotFoundError` 404, `CommandExecutionError` 500) carry a human
 * `message`; that message is this error's message, with the tag kept alongside
 * so a caller can tell "no such command" from "the command blew up".
 */
export class EngineCommandError extends Error {
  readonly command: string
  readonly status: number
  readonly tag: string | null
  readonly body: string

  constructor(
    message: string,
    command: string,
    status: number,
    tag: string | null,
    body: string,
  ) {
    super(message)
    this.name = "EngineCommandError"
    this.command = command
    this.status = status
    this.tag = tag
    this.body = body
  }
}

/** One session/agent rule: `edit drafts/* allow`. Later entries win. */
export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

/** `POST /api/session/{id}/context/usage` — what the live context costs. */
export interface ContextUsage {
  estimatedTotal: number
  compacted: boolean
  compactionCount: number
  window: {
    limit: number
    compactionTrigger: number
    /** The route's model, present even when the session row carries none. */
    model?: { id: string; providerID: string }
  }
}

export interface SessionCreateInput {
  /**
   * Omit it and the engine titles the session from the first message. That is
   * what `/new` relies on: the session is created on the first turn, not when
   * the command is typed, so empty "task" sessions never exist.
   */
  title?: string
  agent?: string
  model?: ModelRef
  location: { directory: string }
  metadata?: Record<string, unknown>
  permissions?: PermissionRule[]
  parentID?: SessionID
}

export interface EngineEventsOptions {
  /** Stop the stream and end the generator. */
  signal?: AbortSignal
}

/**
 * One entry of `GET /api/session/{id}/message` (structurally
 * `Session.Message.Info` from the v2.4.5 schema). Only the fields the gateway
 * reads are named; everything else rides along untouched.
 */
export interface EngineMessage {
  id: MessageID
  type: string
  time?: { created?: number }
  /** Assistant content parts; text parts are `{type:"text", text}`. */
  content?: Array<{ type?: string; text?: string }>
  [key: string]: unknown
}

/** One entry of `GET /api/command` (structurally `Command.Info` in v2.4.5). */
export interface EngineCommandInfo {
  name: string
  description?: string
}

/** Query for `messages()` — mirrors the route's `limit|order|cursor|type`. */
export interface MessageListQuery {
  limit?: number
  order?: "asc" | "desc"
  cursor?: string
  /** `assistant` is what recovery uses: the turn's own words, no user echo. */
  type?: string
}

export interface AutomationListQuery {
  sessionID?: SessionID
  directory?: string
}

/**
 * One attachment riding a prompt. The wire keeps `uri` + `name` only: MIME is
 * carried inside the `data:` URI and sniffed from the bytes by the engine (the
 * live request schema has no `mime` key and is `additionalProperties:false`).
 * `mime` is accepted here as advisory metadata for callers, never serialized.
 */
export interface PromptFileInput {
  uri: string
  name: string
  mime?: string
}

/** A remote MCP server registration as the engine's PUT body carries it. */
export interface McpServerConfig {
  type?: string
  url?: string
  headers?: Record<string, string>
  oauth?: boolean
  [key: string]: unknown
}

/** One entry of `GET /api/mcp` (`{data: McpServerInfo[], location}`). */
export interface McpServerInfo {
  name: string
  status?: { status?: string; error?: string }
  [key: string]: unknown
}

/**
 * The model named as the default in the surface report (appendix A1). Used only
 * as a one-shot retry when a create without a model is rejected — v2.4.5
 * accepts model-less creates, so this path should stay cold.
 */
const DEFAULT_MODEL: ModelRef = { id: "glm-5.2", providerID: "opencode-go" }

/** Reconnect backoff: 250 ms doubling to a 5 s cap. No replay exists to wait for. */
const BACKOFF_START_MS = 250
const BACKOFF_MAX_MS = 5_000

/** `fs.watch` fallback cadence for the registration file. */
const POLL_INTERVAL_MS = 500

/** One row of `GET /api/model`, as far as the gateway uses it. */
export interface EngineModel {
  id: string
  providerID: string
  name: string
  /** Release timestamp in ms (`time.released`), when the engine reports one. */
  released?: number
  enabled?: boolean
  type?: string
}

export class EngineClient {
  readonly serviceFile: string

  private descriptor: EngineDescriptor | null = null

  constructor(options: { serviceFile?: string } = {}) {
    this.serviceFile = options.serviceFile ?? defaultServiceFile()
  }

  // -- discovery ------------------------------------------------------------

  /**
   * Read and validate the engine registration file. Throws
   * `EngineDiscoveryError` with the path, the reason, and what to do about it.
   */
  discover(): EngineDescriptor {
    let raw: string
    try {
      raw = readFileSync(this.serviceFile, "utf8")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown"
      throw new EngineDiscoveryError(
        `engine is not registered: cannot read ${this.serviceFile} (${code}). ` +
          `The engine is started separately (\`opencode serve --service\`); ` +
          `this gateway never spawns or restarts it.`,
        this.serviceFile,
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new EngineDiscoveryError(
        `engine registration file ${this.serviceFile} is not valid JSON`,
        this.serviceFile,
      )
    }

    if (typeof parsed !== "object" || parsed === null) {
      throw new EngineDiscoveryError(
        `engine registration file ${this.serviceFile} is not a JSON object`,
        this.serviceFile,
      )
    }

    const fields = parsed as Record<string, unknown>
    const url = fields.url
    const password = fields.password
    const pid = fields.pid

    if (typeof url !== "string" || url === "") {
      throw new EngineDiscoveryError(
        `engine registration file ${this.serviceFile} has no usable "url"`,
        this.serviceFile,
      )
    }
    if (typeof password !== "string" || password === "") {
      throw new EngineDiscoveryError(
        `engine registration file ${this.serviceFile} has no usable "password"`,
        this.serviceFile,
      )
    }
    try {
      const parsedUrl = new URL(url)
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error("unsupported protocol")
      }
    } catch {
      throw new EngineDiscoveryError(
        `engine registration file ${this.serviceFile} has an unusable "url": ${url}`,
        this.serviceFile,
      )
    }
    if (typeof pid !== "number" || !Number.isFinite(pid)) {
      throw new EngineDiscoveryError(
        `engine registration file ${this.serviceFile} has no usable "pid"`,
        this.serviceFile,
      )
    }

    const descriptor: EngineDescriptor = {
      url,
      password,
      pid,
      ...(typeof fields.id === "string" ? { id: fields.id } : {}),
      ...(typeof fields.version === "string" ? { version: fields.version } : {}),
    }
    this.descriptor = descriptor
    return descriptor
  }

  /**
   * Watch the registration file and report a changed engine (url or pid).
   * Primary mechanism is `fs.watch` on the file's directory (the engine
   * rewrites the file, so the rename event lands on the directory); if that is
   * unavailable or errors out, a 500 ms poll takes over. Returns an unwatch
   * function.
   */
  watch(callback: (next: EngineDescriptor, previous: EngineDescriptor | null) => void): () => void {
    let previous: EngineDescriptor | null = this.tryDiscover()
    let stopped = false
    let watcher: FSWatcher | null = null
    let poller: NodeJS.Timeout | null = null

    const check = (): void => {
      if (stopped) return
      const next = this.tryDiscover()
      if (next === null) return
      if (previous !== null && previous.url === next.url && previous.pid === next.pid) return
      const prior = previous
      previous = next
      callback(next, prior)
    }

    const startPolling = (): void => {
      if (stopped || poller !== null) return
      poller = setInterval(check, POLL_INTERVAL_MS)
      poller.unref()
    }

    try {
      watcher = fsWatch(dirname(this.serviceFile), { persistent: false }, (event, filename) => {
        if (filename !== null && filename !== "service.json") return
        check()
      })
      watcher.on("error", () => {
        watcher?.close()
        watcher = null
        startPolling()
      })
    } catch {
      watcher = null
      startPolling()
    }

    return () => {
      stopped = true
      if (poller !== null) clearInterval(poller)
      poller = null
      watcher?.close()
      watcher = null
    }
  }

  private tryDiscover(): EngineDescriptor | null {
    try {
      return this.discover()
    } catch {
      return null
    }
  }

  // -- transport ------------------------------------------------------------

  private service(): EngineDescriptor {
    return this.descriptor ?? this.discover()
  }

  private authorization(): string {
    const { password } = this.service()
    return `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`
  }

  private async call(
    method: string,
    path: string,
    options: { body?: unknown; query?: URLSearchParams; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const url = new URL(path, this.service().url)
    if (options.query !== undefined) url.search = options.query.toString()

    const headers: Record<string, string> = { authorization: this.authorization() }
    let body: string | undefined
    if (options.body !== undefined) {
      headers["content-type"] = "application/json"
      body = JSON.stringify(options.body)
    }

    return fetch(url, { method, headers, body, signal: options.signal })
  }

  private async failure(res: Response, method: string, path: string, note?: string): Promise<EngineHttpError> {
    let body = ""
    try {
      body = await res.text()
    } catch {
      body = "<unreadable body>"
    }
    const detail = body === "" ? "" : `: ${body.slice(0, 500)}`
    const prefix = note === undefined ? "" : `${note} — `
    return new EngineHttpError(
      `${prefix}${method} ${path} failed with HTTP ${res.status}${detail}`,
      method,
      path,
      res.status,
      body,
    )
  }

  /** Enveloped (`{data}`) JSON response. */
  private async json<T>(
    method: string,
    path: string,
    options: { body?: unknown; query?: URLSearchParams; signal?: AbortSignal } = {},
  ): Promise<T> {
    const res = await this.call(method, path, options)
    if (!res.ok) throw await this.failure(res, method, path)
    const payload = (await res.json()) as { data: T }
    return payload.data
  }

  /** 204 response. */
  private async command(
    method: string,
    path: string,
    options: { body?: unknown; query?: URLSearchParams; signal?: AbortSignal } = {},
  ): Promise<void> {
    const res = await this.call(method, path, options)
    if (!res.ok) throw await this.failure(res, method, path)
  }

  // -- engine ---------------------------------------------------------------

  /** `GET /api/info` — version, pid, urls, capabilities. */
  async info(): Promise<EngineInfo> {
    const res = await this.call("GET", "/api/info")
    if (!res.ok) throw await this.failure(res, "GET", "/api/info")
    return (await res.json()) as EngineInfo
  }

  // -- sessions -------------------------------------------------------------

  /**
   * `POST /api/session` → `SessionInfo`.
   *
   * If a create *without* a model is rejected, retry exactly once with the
   * report's default model; v2.4.5 accepts model-less creates, so this is only
   * a safety net for engines that require one.
   */
  async sessionCreate(input: SessionCreateInput): Promise<SessionInfo> {
    const body: Record<string, unknown> = {
      location: { directory: input.location.directory },
    }
    if (typeof input.title === "string" && input.title.trim() !== "") body.title = input.title
    if (input.agent !== undefined) body.agent = input.agent
    if (input.model !== undefined) body.model = input.model
    if (input.metadata !== undefined) body.metadata = input.metadata
    if (input.permissions !== undefined) body.permissions = input.permissions
    if (input.parentID !== undefined) body.parentID = input.parentID

    try {
      return await this.json<SessionInfo>("POST", "/api/session", { body })
    } catch (error) {
      const retriable =
        input.model === undefined &&
        error instanceof EngineHttpError &&
        error.status >= 400 &&
        error.status < 500
      if (!retriable) throw error
      return await this.json<SessionInfo>("POST", "/api/session", {
        body: { ...body, model: DEFAULT_MODEL },
      })
    }
  }

  /** `GET /api/session/{id}` → `SessionInfo`. */
  async sessionGet(sessionID: SessionID): Promise<SessionInfo> {
    return await this.json<SessionInfo>("GET", sessionPath(sessionID))
  }

  /**
   * `GET /api/session?location[directory]=…` → the sessions at a location,
   * newest first (engine order). Used by `/resume` to list what this lane can
   * switch to; archived sessions are filtered by the caller.
   */
  async sessionList(location: string): Promise<SessionInfo[]> {
    // `GET /api/session` takes a plain `directory` filter; the usual
    // `location[directory]` form is silently ignored here, which returned
    // every session on the machine (verified 2026-12-06).
    const query = new URLSearchParams({ directory: location, limit: "200" })
    const page = await this.json<unknown>("GET", "/api/session", { query })
    return sessionRows(page)
  }

  /**
   * `GET /api/session` with NO directory filter — every session the engine
   * knows, newest first. The route caps a page (50 by default, 200 at most)
   * and pages with `cursor=<token>`; this walks the cursor so callers see the
   * whole list rather than the first page. The cap on the walk is a runaway
   * guard, not a product limit: 10 pages × 200 is far past a real box.
   */
  async sessionListAll(): Promise<SessionInfo[]> {
    const rows = new Map<string, SessionInfo>()
    let cursor: string | null = null
    for (let page = 0; page < 10; page += 1) {
      const query = new URLSearchParams({ limit: "200" })
      if (cursor !== null) query.set("cursor", cursor)
      const res = await this.call("GET", "/api/session", { query })
      if (!res.ok) throw await this.failure(res, "GET", "/api/session")
      const payload = (await res.json()) as {
        data?: unknown
        cursor?: { next?: unknown }
      }
      const pageRows = sessionRows(payload.data)
      for (const row of pageRows) rows.set(row.id, row)
      const next = payload.cursor?.next
      if (pageRows.length === 0 || typeof next !== "string" || next === "") break
      cursor = next
    }
    return [...rows.values()]
  }

  /**
   * `DELETE /api/session/{id}` — permanent. The gateway only calls it to clean
   * up its own review sessions once a review has finished; nothing in the chat
   * surface deletes an owner session.
   */
  async sessionDelete(sessionID: SessionID): Promise<void> {
    await this.command("DELETE", sessionPath(sessionID))
  }

  /**
   * Archive (never delete): `PATCH /api/session/{id}` `{archived:true}` → 204.
   * The same route owns title, metadata and session-scoped permissions.
   */
  /** `POST /api/session/{id}/fork` → the forked session (copy through the last message). */
  async sessionFork(sessionID: SessionID): Promise<SessionInfo> {
    return await this.json<SessionInfo>("POST", `${sessionPath(sessionID)}/fork`, { body: {} })
  }

  /**
   * `PATCH /api/session/{id}` — title, metadata, `archived`, and the
   * session-scoped `permissions` ruleset (applied on top of the agent's own
   * rules, which is how the skill reviewer is fenced to `drafts/` without
   * changing the agent and losing the prompt cache). Only named fields ride.
   */
  async sessionPatch(
    sessionID: SessionID,
    patch: {
      title?: string
      metadata?: Record<string, unknown> | null
      permissions?: PermissionRule[] | null
      archived?: boolean
    },
  ): Promise<void> {
    const body: Record<string, unknown> = {}
    if (patch.title !== undefined) body.title = patch.title
    if (patch.metadata !== undefined) body.metadata = patch.metadata
    if (patch.permissions !== undefined) body.permissions = patch.permissions
    if (patch.archived !== undefined) body.archived = patch.archived
    await this.command("PATCH", sessionPath(sessionID), { body })
  }

  /**
   * `GET /api/experimental/session/{id}/context/usage` — the current context
   * size of a live session. The experimental route is wrapped here so the
   * guard that keeps a review off a near-limit session has one call to make.
   */
  async contextUsage(sessionID: SessionID): Promise<ContextUsage | null> {
    try {
      const usage = await this.json<ContextUsage>(
        "GET",
        `/api/experimental/session/${encodeURIComponent(sessionID)}/context/usage`,
      )
      if (typeof usage.estimatedTotal !== "number") return null
      return usage
    } catch {
      return null
    }
  }

  async sessionArchive(sessionID: SessionID): Promise<void> {
    await this.command("PATCH", sessionPath(sessionID), { body: { archived: true } })
  }

  // -- turns ----------------------------------------------------------------

  /**
   * `POST /api/session/{id}/prompt` — admits a durable inbox item and returns
   * immediately. The returned item is not a run; completion comes from
   * `session.idle` / `session.status` / `waitForIdle`.
   *
   * `files` rides the same request as `{uri, name}` entries: images and text
   * are handed to the model, and a data URI (`data:<mime>;base64,…`) is sent
   * exactly as the engine expects it. `text` is required by the schema but an
   * empty string is legal, so a captionless attachment is still a turn.
   */
  async prompt(
    sessionID: SessionID,
    text: string,
    delivery: Delivery,
    files?: PromptFileInput[],
  ): Promise<InboxItem> {
    const body: {
      text: string
      delivery: Delivery
      files?: Array<{ uri: string; name: string }>
    } = { text, delivery }
    if (files !== undefined && files.length > 0) {
      body.files = files.map((file) => ({ uri: file.uri, name: file.name }))
    }
    return await this.json<InboxItem>("POST", `${sessionPath(sessionID)}/prompt`, { body })
  }

  /** `PATCH /api/session/{id}/inbox/{msgID}` `{delivery}` → 204. */
  async inboxPatch(sessionID: SessionID, messageID: MessageID, delivery: Delivery): Promise<void> {
    await this.command("PATCH", `${sessionPath(sessionID)}/inbox/${encodeURIComponent(messageID)}`, {
      body: { delivery },
    })
  }

  /** `DELETE /api/session/{id}/inbox/{msgID}` → 204. */
  async inboxDelete(sessionID: SessionID, messageID: MessageID): Promise<void> {
    await this.command("DELETE", `${sessionPath(sessionID)}/inbox/${encodeURIComponent(messageID)}`)
  }

  /**
   * `GET /api/session/{id}/inbox` → pending/admitted inbox items. Used at boot
   * to tell whether a queued inbound was already admitted before a crash, so
   * replay does not prompt the same message twice.
   */
  async inboxList(sessionID: SessionID): Promise<InboxItem[]> {
    const page = await this.json<unknown>("GET", `${sessionPath(sessionID)}/inbox`)
    if (Array.isArray(page)) return page as InboxItem[]
    if (page !== null && typeof page === "object") {
      const data = (page as { data?: unknown }).data
      if (Array.isArray(data)) return data as InboxItem[]
    }
    return []
  }

  /**
   * `POST /api/session/{id}/permission/{rid}/reply` with the exact v2 body
   * `{"decision":"once"|"always"|"reject","message":null}`. Any other key
   * (`reply`, …) is a hard 400 and the ask stays pending forever.
   */
  async permissionReply(
    sessionID: SessionID,
    requestID: string,
    decision: PermissionDecision,
    message: string | null = null,
  ): Promise<void> {
    await this.command(
      "POST",
      `${sessionPath(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
      { body: { decision, message } },
    )
  }

  /**
   * `GET /api/session/{id}/permission` → the asks still pending for this
   * session (`{data: Permission.Request[]}`). Anything the SSE stream lost —
   * an ask that arrived while disconnected — is recovered here via REST.
   */
  async permissions(sessionID: SessionID): Promise<PermissionAsk[]> {
    const page = await this.json<PermissionAsk[]>("GET", `${sessionPath(sessionID)}/permission`)
    return Array.isArray(page) ? page : []
  }

  // -- forms (engine v2) ----------------------------------------------------

  /**
   * `POST /api/session/{id}/form/{formID}/reply` `{"answer": {key: value}}` →
   * 204. The answer object is the form's field keys mapped to their values.
   */
  async formReply(
    sessionID: SessionID,
    formID: string,
    answer: Record<string, unknown>,
  ): Promise<void> {
    await this.command(
      "POST",
      `${sessionPath(sessionID)}/form/${encodeURIComponent(formID)}/reply`,
      { body: { answer } },
    )
  }

  /** `POST /api/session/{id}/compact` `{id:null, delivery}` → inbox item. */
  /** `GET /api/model` — models available at a location. */
  async models(location: string): Promise<EngineModel[]> {
    const page = await this.json<unknown>("GET", "/api/model", {
      query: this.locationQuery(location),
    })
    if (!Array.isArray(page)) return []
    const out: EngineModel[] = []
    for (const entry of page) {
      if (typeof entry !== "object" || entry === null) continue
      const fields = entry as Record<string, unknown>
      if (fields.enabled === false) continue
      if (fields.type !== undefined && fields.type !== null && fields.type !== "chat") continue
      const id = typeof fields.modelID === "string" ? fields.modelID : fields.id
      const providerID = fields.providerID
      if (typeof id !== "string" || id === "" || typeof providerID !== "string") continue
      const model: EngineModel = {
        id,
        providerID,
        name:
          typeof fields.name === "string" && fields.name.trim() !== ""
            ? fields.name.trim()
            : `${providerID}/${id}`,
      }
      const time = fields.time
      if (typeof time === "object" && time !== null) {
        const released = (time as Record<string, unknown>).released
        if (typeof released === "number" && Number.isFinite(released)) model.released = released
      }
      if (typeof fields.enabled === "boolean") model.enabled = fields.enabled
      if (typeof fields.type === "string") model.type = fields.type
      out.push(model)
    }
    return out
  }

  /**
   * `GET /api/model/default?location[directory]=…` → the engine's default
   * model for a location (what a session created without a model will run).
   */
  async defaultModel(location: string): Promise<{ id: string; providerID: string } | null> {
    try {
      const entry = await this.json<{ id?: unknown; modelID?: unknown; providerID?: unknown }>(
        "GET",
        "/api/model/default",
        { query: this.locationQuery(location) },
      )
      const id = typeof entry?.modelID === "string" ? entry.modelID : entry?.id
      const providerID = entry?.providerID
      if (typeof id !== "string" || id === "" || typeof providerID !== "string") return null
      return { id, providerID }
    } catch {
      return null
    }
  }

  /** `POST /api/session/{id}/model` — switch the model for one session. */
  async setModel(sessionID: SessionID, model: { providerID: string; id: string }): Promise<void> {
    await this.command("POST", `${sessionPath(sessionID)}/model`, {
      body: { model: { providerID: model.providerID, id: model.id } },
    })
  }

  /**
   * `POST /api/experimental/session/{id}/side` — the engine's own `/btw`: a
   * thread forked from the session's context, already asked the question.
   */
  async sessionSide(sessionID: SessionID, question: string): Promise<SessionInfo> {
    return await this.json<SessionInfo>(
      "POST",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/side`,
      { body: { question } },
    )
  }

  /**
   * `POST /api/session/{id}/generate` — answer from the session's current
   * context without touching its history or the turn that is running.
   */
  async generate(sessionID: SessionID, prompt: string, signal?: AbortSignal): Promise<string> {
    const result = await this.json<{ text?: unknown }>("POST", `${sessionPath(sessionID)}/generate`, {
      body: { prompt },
      ...(signal !== undefined ? { signal } : {}),
    })
    return typeof result?.text === "string" ? result.text.trim() : ""
  }

  async compact(sessionID: SessionID, delivery: Delivery): Promise<InboxItem> {
    return await this.json<InboxItem>("POST", `${sessionPath(sessionID)}/compact`, {
      body: { id: null, delivery },
    })
  }

  /**
   * `POST /api/session/{id}/interrupt?resume=false` — stop the turn that is
   * running in this engine process. `resume` is the **query string**
   * `"true"|"false"` (v2.4.5 schema), never a JSON body.
   *
   * This route is the one observed exception to the `{data}` envelope: v2.4.5
   * answers `{"interrupted":boolean}` at the top level, so it is parsed here
   * instead of through `json()`. Resolves with whether a run was interrupted.
   */
  async interrupt(sessionID: SessionID, resume = false): Promise<boolean> {
    const path = `${sessionPath(sessionID)}/interrupt`
    const query = new URLSearchParams({ resume: resume ? "true" : "false" })
    const res = await this.call("POST", path, { query })
    if (!res.ok) throw await this.failure(res, "POST", path)

    const payload = (await res.json().catch(() => null)) as
      | { interrupted?: unknown; data?: { interrupted?: unknown } }
      | null
    if (payload === null) return false
    const value = payload.interrupted ?? payload.data?.interrupted
    return value === true
  }

  /**
   * `GET /api/session/{id}/message` → the transcript page (`data` array).
   * Boot reconciliation reads the newest assistant text from here: the SSE
   * stream has no replay, so REST is the only way back to a finished turn.
   */
  async messages(
    sessionID: SessionID,
    query: MessageListQuery = {},
  ): Promise<EngineMessage[]> {
    const params = new URLSearchParams()
    if (query.limit !== undefined) params.set("limit", String(query.limit))
    // The route rejects `cursor` combined with `order` (HTTP 400): a cursor
    // already carries its direction, so send one or the other.
    if (query.cursor !== undefined) params.set("cursor", query.cursor)
    else if (query.order !== undefined) params.set("order", query.order)
    if (query.type !== undefined) params.set("type", query.type)

    // The route answers `{data: MessageInfo[], cursor}`; `json()` already
    // unwraps the `data` envelope, so the page itself is the array.
    const page = await this.json<EngineMessage[]>("GET", `${sessionPath(sessionID)}/message`, {
      ...(params.size > 0 ? { query: params } : {}),
    })
    return Array.isArray(page) ? page : []
  }

  /** Every message of a session, paged through the route's cursor until it ends. */
  async messagesAll(
    sessionID: SessionID,
    query: { type?: string } = {},
  ): Promise<EngineMessage[]> {
    const all: EngineMessage[] = []
    let cursor: string | undefined
    for (;;) {
      const page = await this.messagePage(sessionID, { ...query, limit: 200, cursor })
      all.push(...page.data)
      if (page.cursor === undefined) break
      cursor = page.cursor
    }
    return all
  }

  /**
   * One transcript page, keeping the envelope's cursor that `json()` drops.
   * v2.4.5 answers `cursor: {previous, next}`; older builds returned a plain
   * string. Both are accepted, and `next` is the forward continuation for the
   * requested order (so `order:"desc"` walks newest → older).
   */
  async messagePage(
    sessionID: SessionID,
    query: MessageListQuery,
  ): Promise<{ data: EngineMessage[]; cursor: string | undefined; previous: string | undefined }> {
    const params = new URLSearchParams()
    if (query.limit !== undefined) params.set("limit", String(query.limit))
    // The route rejects `cursor` combined with `order` (HTTP 400): a cursor
    // already carries its direction, so send one or the other.
    if (query.cursor !== undefined) params.set("cursor", query.cursor)
    else if (query.order !== undefined) params.set("order", query.order)
    if (query.type !== undefined) params.set("type", query.type)

    const path = `${sessionPath(sessionID)}/message`
    const res = await this.call("GET", path, {
      ...(params.size > 0 ? { query: params } : {}),
    })
    if (!res.ok) throw await this.failure(res, "GET", path)
    const payload = (await res.json()) as { data?: unknown; cursor?: unknown }
    const rawCursor = payload.cursor
    let next: string | undefined
    let previous: string | undefined
    if (typeof rawCursor === "string") {
      next = rawCursor !== "" ? rawCursor : undefined
    } else if (rawCursor !== null && typeof rawCursor === "object") {
      const record = rawCursor as { next?: unknown; previous?: unknown }
      if (typeof record.next === "string" && record.next !== "") next = record.next
      if (typeof record.previous === "string" && record.previous !== "") previous = record.previous
    }
    return {
      data: Array.isArray(payload.data) ? (payload.data as EngineMessage[]) : [],
      cursor: next,
      previous,
    }
  }

  /**
   * `POST /api/experimental/session/{id}/wait` → 204 the moment the agent loop
   * is idle (instant if it already is; resolves on failed runs too).
   */
  async waitForIdle(sessionID: SessionID, timeoutMs: number): Promise<void> {
    const path = `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`
    const signal = AbortSignal.timeout(timeoutMs)
    let res: Response
    try {
      res = await this.call("POST", path, { signal })
    } catch (error) {
      if (signal.aborted) {
        throw new EngineTimeoutError(
          `session ${sessionID} did not go idle within ${timeoutMs} ms`,
        )
      }
      throw error
    }
    if (res.status !== 204) {
      throw await this.failure(res, "POST", path, `expected 204 (idle), got ${res.status}`)
    }
  }

  // -- commands -------------------------------------------------------------

  /**
   * `GET /api/command?location[directory]=…` → the commands registered at
   * `location` (`{data: Command.Info[]}`). Bot homes are locations, so this is
   * location-scoped and needs `locationQuery`; anything unexpected in the
   * payload degrades to "no commands" instead of throwing — the chat command
   * surface must keep working without the engine's list.
   */
  async commands(location: string): Promise<EngineCommandInfo[]> {
    const page = await this.json<unknown>("GET", "/api/command", {
      query: this.locationQuery(location),
    })
    if (!Array.isArray(page)) return []

    const list: EngineCommandInfo[] = []
    for (const entry of page) {
      if (typeof entry !== "object" || entry === null) continue
      const fields = entry as Record<string, unknown>
      const name = fields.name
      if (typeof name !== "string" || name === "") continue
      list.push(
        typeof fields.description === "string"
          ? { name, description: fields.description }
          : { name },
      )
    }
    return list
  }

  /**
   * `POST /api/session/{id}/command` `{name, text}` → 204. The route is
   * session-scoped (no `location`), and like `prompt` it returns before the
   * agent finishes: completion is `waitForIdle` / the execution events.
   *
   * A non-2xx is one of the engine's typed errors (`CommandNotFoundError`,
   * `CommandExecutionError`); both carry a `message`, which becomes this
   * error's message so the chat reply can show the engine's own words.
   */
  async commandExecute(sessionID: SessionID, name: string, text: string): Promise<void> {
    const path = `${sessionPath(sessionID)}/command`
    const res = await this.call("POST", path, { body: { name, text } })
    if (res.ok) return

    let body = ""
    try {
      body = await res.text()
    } catch {
      body = ""
    }
    const failure = parseErrorBody(body)
    const detail = body === "" ? "" : `: ${body.slice(0, 300)}`
    throw new EngineCommandError(
      failure.message ?? `command \`${name}\` failed with HTTP ${res.status}${detail}`,
      name,
      res.status,
      failure.tag,
      body,
    )
  }

  // -- events ---------------------------------------------------------------

  /**
   * Async iterable over `GET /api/event` (+ repeated `types=` filters).
   *
   * Frames are data-only JSON (`{id, created, type, location, data}`); `:`
   * comment lines are heartbeats and are skipped. The stream is re-subscribed
   * with capped backoff whenever it closes. **There is no replay**: events
   * emitted while disconnected are lost, so callers reconcile via REST.
   *
   * Observed on the live v2.4.5 engine (2026-12-05): a finished turn emits
   * `session.execution.succeeded` / `session.step.ended` / `session.usage.updated`
   * — `session.idle` and `session.status` are in the OpenAPI union but never
   * appeared on the wire. Treat `waitForIdle` (204) as the authoritative
   * completion signal and these events as rendering hints.
   */
  async *events(types?: string[], options: EngineEventsOptions = {}): AsyncGenerator<EngineEvent, void, void> {
    const { signal } = options
    let backoff = BACKOFF_START_MS
    /** A subscription has delivered a frame; anything later is a reconnect. */
    let streamEstablished = false
    /** When the previous subscription stopped delivering; null before the first. */
    let lastClosedAt: number | null = null

    while (signal === undefined || !signal.aborted) {
      let failure: unknown = null
      let firstFrame = true

      try {
        for await (const event of this.readEventStream(types, signal)) {
          backoff = BACKOFF_START_MS
          if (firstFrame) {
            firstFrame = false
            if (streamEstablished && lastClosedAt !== null) {
              // Synthetic gap marker, yielded before the first real frame of the
              // new stream: GET /api/event has no replay and no last-event-id,
              // so everything emitted while we were disconnected is gone. This
              // is the one signal that a gap just closed. Never on the initial
              // connection.
              yield {
                type: "stream.reconnected",
                data: { afterMs: Math.max(0, Date.now() - lastClosedAt) },
              }
            }
            streamEstablished = true
          }
          yield event
        }
      } catch (error) {
        // Stream dropped mid-flight. Nothing to replay — fall through, back off,
        // resubscribe.
        failure = error
      }

      lastClosedAt = Date.now()
      if (signal !== undefined && signal.aborted) return
      // A 4xx (bad filter, rotated password) will not heal by retrying forever.
      if (
        failure instanceof EngineHttpError &&
        failure.status >= 400 &&
        failure.status < 500 &&
        failure.status !== 408 &&
        failure.status !== 429
      ) {
        throw failure
      }
      await sleep(backoff, signal)
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)
    }
  }

  private async *readEventStream(
    types: string[] | undefined,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<EngineEvent, void, void> {
    const query = new URLSearchParams()
    for (const type of types ?? []) query.append("types", type)

    const res = await this.call("GET", "/api/event", {
      ...(query.size > 0 ? { query } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
    if (!res.ok) throw await this.failure(res, "GET", "/api/event")
    if (res.body === null) throw new Error("GET /api/event returned no body")

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let pending = ""

    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })

        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "")
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")

          if (line === "") continue
          // `: heartbeat` and any other SSE comment.
          if (line.startsWith(":")) continue
          // This wire has no `event:` or `id:` fields — data lines carry JSON.
          if (!line.startsWith("data:")) continue

          const chunk = line.slice(5).replace(/^ /, "")
          // A payload split across data lines continues with NO separator.
          pending += chunk

          let frame: unknown
          try {
            frame = JSON.parse(pending)
          } catch {
            continue
          }
          pending = ""

          const event = toEngineEvent(frame)
          if (event !== null) yield event
        }
      }
    } finally {
      pending = ""
      buffer = ""
      try {
        await reader.cancel()
      } catch {
        // The stream may already be gone; nothing to do.
      }
    }
  }

  // -- experimental: instruction entries (room card) ------------------------

  /**
   * `GET /api/experimental/session/{id}/instructions/entries` → `{data:[…]}`.
   * Keys are `[a-z0-9][a-z0-9._-]*`; anything malformed in the page is ignored.
   */
  async instructionEntries(
    sessionID: SessionID,
  ): Promise<Array<{ key: string; value: unknown }>> {
    const entries = await this.json<Array<{ key?: unknown; value?: unknown }>>(
      "GET",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries`,
    )
    if (!Array.isArray(entries)) return []
    return entries
      .filter((entry): entry is { key: string; value?: unknown } => typeof entry?.key === "string")
      .map((entry) => ({ key: entry.key, value: entry.value }))
  }

  /**
   * `PUT /api/experimental/session/{id}/instructions/entries/{key}` → 204.
   * The value rides in a `{value}` wrapper (a bare JSON value is a 400). A
   * re-PUT appends a "supersedes" system message, so callers keep updates to
   * genuine state changes.
   */
  async instructionPut(sessionID: SessionID, key: string, value: unknown): Promise<void> {
    await this.command(
      "PUT",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/${encodeURIComponent(key)}`,
      { body: { value } },
    )
  }

  /** `DELETE /api/experimental/session/{id}/instructions/entries/{key}` → 204. */
  async instructionDelete(sessionID: SessionID, key: string): Promise<void> {
    await this.command(
      "DELETE",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/${encodeURIComponent(key)}`,
    )
  }

  // -- experimental: automations -------------------------------------------

  /** `POST /api/experimental/automation` → `Automation.Info`. */
  async automationCreate(input: AutomationCreateInput): Promise<AutomationInfo> {
    return await this.json<AutomationInfo>("POST", "/api/experimental/automation", { body: input })
  }

  /** `GET /api/experimental/automation` → `Automation.Info[]`. */
  async automationList(query: AutomationListQuery = {}): Promise<AutomationInfo[]> {
    const params = new URLSearchParams()
    if (query.sessionID !== undefined) params.set("sessionID", query.sessionID)
    if (query.directory !== undefined) params.set("directory", query.directory)
    return await this.json<AutomationInfo[]>("GET", "/api/experimental/automation", {
      ...(params.size > 0 ? { query: params } : {}),
    })
  }

  /** `DELETE /api/experimental/automation/{id}` → 204. */
  async automationDelete(automationID: AutomationID): Promise<void> {
    await this.command(
      "DELETE",
      `/api/experimental/automation/${encodeURIComponent(automationID)}`,
    )
  }

  /** `POST /api/experimental/automation/{id}/{pause|resume|run}`. */
  async automationDo(automationID: AutomationID, action: "pause" | "resume" | "run"): Promise<void> {
    await this.command("POST", `/api/experimental/automation/${encodeURIComponent(automationID)}/${action}`)
  }

  // -- experimental: location-scoped MCP servers ---------------------------

  /**
   * `location` is a **qs object**, not a path string (verified 2026-12-05):
   * the literal key `location[directory]` must be bracketed and percent-
   * encoded. `?location=/path` is a 400 and `?location.directory=/path` is
   * silently ignored (the engine falls back to its cwd), so both are traps.
   */
  private locationQuery(location: string): URLSearchParams {
    const query = new URLSearchParams()
    query.set("location[directory]", location)
    return query
  }

  /** `GET /api/mcp?location[directory]=…` → the servers visible at `location`. */
  async mcpList(location: string): Promise<McpServerInfo[]> {
    const page = await this.json<McpServerInfo[]>("GET", "/api/mcp", {
      query: this.locationQuery(location),
    })
    return Array.isArray(page) ? page : []
  }

  /** `PUT /api/experimental/mcp/{server}?location[directory]=…` → 204. */
  async mcpPut(location: string, name: string, config: McpServerConfig): Promise<void> {
    await this.command("PUT", mcpPath(name), {
      body: { config },
      query: this.locationQuery(location),
    })
  }

  /** `DELETE /api/experimental/mcp/{server}?location[directory]=…` → 204. */
  async mcpDelete(location: string, name: string): Promise<void> {
    await this.command("DELETE", mcpPath(name), { query: this.locationQuery(location) })
  }

  /** `POST /api/experimental/mcp/{server}/connect?location[directory]=…` → 204. */
  async mcpConnect(location: string, name: string): Promise<void> {
    await this.command("POST", `${mcpPath(name)}/connect`, {
      query: this.locationQuery(location),
    })
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Keep the entries that carry a string id; anything else in a list page is ignored. */
function sessionRows(value: unknown): SessionInfo[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (entry): entry is SessionInfo =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { id?: unknown }).id === "string",
  )
}

function sessionPath(sessionID: SessionID): string {
  return `/api/session/${encodeURIComponent(sessionID)}`
}

function mcpPath(name: string): string {
  return `/api/experimental/mcp/${encodeURIComponent(name)}`
}

/**
 * Pull `message`/`_tag` out of an engine error body (the encoded typed errors
 * are flat objects: `{_tag, command, message}`). Unreadable bodies yield nulls
 * so the caller can fall back to its own message.
 */
function parseErrorBody(body: string): { message: string | null; tag: string | null } {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== "object" || parsed === null) return { message: null, tag: null }
    const fields = parsed as Record<string, unknown>
    return {
      message:
        typeof fields.message === "string" && fields.message !== "" ? fields.message : null,
      tag: typeof fields._tag === "string" ? fields._tag : null,
    }
  } catch {
    return { message: null, tag: null }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout>
    const finish = (): void => {
      signal?.removeEventListener("abort", finish)
      clearTimeout(timer)
      resolve()
    }
    if (signal !== undefined && signal.aborted) {
      resolve()
      return
    }
    timer = setTimeout(finish, ms)
    signal?.addEventListener("abort", finish, { once: true })
  })
}

/**
 * Map one wire frame onto the `EngineEvent` union. Unknown types are preserved
 * as `unhandled` rather than dropped — the stream is the only source of truth.
 */
function toEngineEvent(frame: unknown): EngineEvent | null {
  if (typeof frame !== "object" || frame === null) return null
  const raw = frame as RawEngineEvent
  if (typeof raw.id !== "string" || typeof raw.type !== "string") return null

  const id = raw.id
  const created = raw.created
  const location: EventLocation | undefined = raw.location
  const data = raw.data

  switch (raw.type) {
    case "server.connected":
      return { type: "server.connected", id, created, location, data: data as { stream: string | null } }
    case "session.text.started":
      return { type: "session.text.started", id, created, location, data: data as TextStartedData }
    case "session.text.delta":
      return { type: "session.text.delta", id, created, location, data: data as TextDeltaData }
    case "session.text.ended":
      return { type: "session.text.ended", id, created, location, data: data as TextEndedData }
    // Reasoning streams exactly like text (`started` / `delta` / `ended` with
    // the finished `text`), so "thoughts" is live and needs no transcript
    // polling. Verified against the engine wire.
    case "session.reasoning.started":
      return {
        type: "session.reasoning.started",
        id,
        created,
        location,
        data: data as TextStartedData,
      }
    case "session.reasoning.delta":
      return { type: "session.reasoning.delta", id, created, location, data: data as TextDeltaData }
    case "session.reasoning.ended":
      return { type: "session.reasoning.ended", id, created, location, data: data as TextEndedData }
    case "session.tool.input.started":
      return {
        type: "session.tool.input.started",
        id,
        created,
        location,
        data: data as ToolInputStartedData,
      }
    case "session.tool.called":
      return { type: "session.tool.called", id, created, location, data: data as ToolCalledData }
    case "session.tool.success":
      return { type: "session.tool.success", id, created, location, data: data as ToolSuccessData }
    case "session.tool.failed":
      return { type: "session.tool.failed", id, created, location, data: data as ToolFailedData }
    case "session.tool.progress":
      return {
        type: "session.tool.progress",
        id,
        created,
        location,
        data: data as ToolProgressData,
      }
    case "permission.asked":
      return { type: "permission.asked", id, created, location, data: data as PermissionAsk }
    case "form.created":
      return { type: "form.created", id, created, location, data: data as FormCreatedData }
    case "form.replied":
      return { type: "form.replied", id, created, location, data: data as FormRepliedData }
    case "form.cancelled":
      return { type: "form.cancelled", id, created, location, data: data as FormCancelledData }
    case "permission.replied":
      return {
        type: "permission.replied",
        id,
        created,
        location,
        data: data as PermissionRepliedData,
      }
    case "session.status":
      return { type: "session.status", id, created, location, data: data as SessionStatusData }
    case "session.idle":
      return { type: "session.idle", id, created, location, data: data as SessionIdleData }
    case "session.compaction.started":
      return {
        type: "session.compaction.started",
        id,
        created,
        location,
        data: data as CompactionStartedData,
      }
    case "session.compaction.ended":
      return {
        type: "session.compaction.ended",
        id,
        created,
        location,
        data: data as CompactionEndedData,
      }
    case "session.compaction.failed":
      return {
        type: "session.compaction.failed",
        id,
        created,
        location,
        data: data as CompactionFailedData,
      }
    case "session.retry.scheduled":
      return {
        type: "session.retry.scheduled",
        id,
        created,
        location,
        data: data as RetryScheduledData,
      }
    case "session.execution.started":
      return {
        type: "session.execution.started",
        id,
        created,
        location,
        data: data as SessionRefData,
      }
    case "session.execution.succeeded":
      return {
        type: "session.execution.succeeded",
        id,
        created,
        location,
        data: data as SessionRefData,
      }
    case "session.execution.failed":
      return {
        type: "session.execution.failed",
        id,
        created,
        location,
        data: data as ExecutionFailedData,
      }
    case "session.execution.interrupted":
      return {
        type: "session.execution.interrupted",
        id,
        created,
        location,
        data: data as ExecutionInterruptedData,
      }
    case "session.inbox.enqueued":
      return {
        type: "session.inbox.enqueued",
        id,
        created,
        location,
        data: data as InboxEnqueuedData,
      }
    default:
      return { type: "unhandled", id, created, location, raw }
  }
}
