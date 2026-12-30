/**
 * Engine-plane shared types — OpenCode v2.4.5.
 *
 * Source of truth: `docs/CONTRACTS.md` §1 and
 * `docs/research/opencode-surface-report.md` (live-verified request/response
 * shapes and the SSE event union; cross-checked against the live OpenAPI copy
 * in `docs/research/openapi-v2.4.5.json`).
 *
 * Only shapes the engine actually emits or accepts are modelled. Optional
 * fields are optional because the engine omits them, not out of politeness.
 */

/** `ses_…` */
export type SessionID = string
/** `msg_…` */
export type MessageID = string
/** `prq_…` */
export type RequestID = string
/** `aut_…` */
export type AutomationID = string

/** Prompt / compaction delivery. `queue` waits for idle, `steer` joins the run. */
export type Delivery = "steer" | "queue"

/** The field on a permission reply is `decision` — `reply` is v1 and 400s. */
export type PermissionDecision = "once" | "always" | "reject"

/** `Session.StructuredError` */
export interface StructuredError {
  type: string
  message: string
  status?: number
  response?: { body: string }
  retryAfterMs?: number
}

/** `TokenUsage.Info` */
export interface TokenUsage {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

/** `Model.Ref` */
export interface ModelRef {
  id: string
  providerID: string
  variant?: string
}

/** `Location.PublicRef` */
export interface LocationRef {
  directory: string
}

/** `Permission.Rule` — ordered rules, last match wins. */
export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

/** `Permission.Ruleset` */
export type PermissionRuleset = PermissionRule[]

/** `Session.Info.time` */
export interface SessionTime {
  created: number
  updated: number
  busy?: number
  idle?: number
  viewed?: number
  archived?: number
}

/** `Session.Info` — the `data` of `POST /api/session`, `GET /api/session/{id}`. */
export interface SessionInfo {
  id: SessionID
  parentID?: SessionID
  projectID: string
  cost: number
  tokens: TokenUsage
  time: SessionTime
  location: LocationRef
  agent?: string
  model?: ModelRef
  outcome?: "succeeded" | "failed" | "interrupted"
  title?: string
  subpath?: string
  metadata?: Record<string, unknown>
  permissions?: PermissionRuleset
  /** Boundary value is engine-defined; we never construct one. */
  fork?: { sessionID: SessionID; boundary: unknown }
  revert?: { messageID: MessageID; partID?: string; snapshot?: string; files?: string[] }
}

/** Inbox item types (`Session.Inbox.Item`). */
export type InboxItemType = "user" | "synthetic" | "compaction" | "move"

/** `{start,end,text}` mention span used by files/agents/skills. */
export interface InboxMention {
  start: number
  end: number
  text: string
}

/** `Session.Inbox.UserPayload` (quoted files only; no file bodies on the way in). */
export interface InboxFile {
  data?: string
  mime?: string
  source?: { type: "uri"; uri: string } | { type: "inline" }
  name?: string
  description?: string
  mention?: InboxMention
}

export interface InboxPayload {
  text?: string
  files?: InboxFile[]
  agents?: { name: string; mention?: InboxMention }[]
  skills?: { id: string; mention?: InboxMention }[]
  metadata?: Record<string, unknown>
}

/**
 * `Session.Inbox.User` — what `POST /api/session/{id}/prompt` returns: the
 * *admitted inbox item*, not a run.
 */
export interface InboxItem {
  id: MessageID
  sessionID: SessionID
  time: { created: number }
  type: InboxItemType
  payload: InboxPayload
  delivery: Delivery
}

/** `Permission.Source` (tool-originated ask). */
export interface PermissionSource {
  type: "tool"
  messageID: MessageID
  id: string
}

/** `Permission.Request` — also the `data` of `permission.asked`. */
export interface PermissionAsk {
  id: RequestID
  sessionID: SessionID
  action: string
  resources: string[]
  save?: string[]
  metadata?: Record<string, unknown>
  source?: PermissionSource
  message?: string
}

// ---------------------------------------------------------------------------
// Automations (`/api/experimental/automation`)
// ---------------------------------------------------------------------------

/** `Automation.Trigger` — `at` / `every` / `cron` / MCP `event`. */
export type AutomationTrigger =
  | { type: "at"; at: string; tz?: string }
  | { type: "every"; every: string; tz?: string }
  | { type: "cron"; cron: string; tz?: string }
  | { type: "event"; server: string; event: string; args?: Record<string, unknown> }

/** `Automation.Target` — an existing session, or a permitted subagent. */
export type AutomationTarget = { session: SessionID } | { subagent: string }

/** `Automation.ActionInput` — what the create call accepts (`to` optional). */
export type AutomationActionInput =
  | { type: "prompt"; prompt: string; to?: AutomationTarget }
  | { type: "code"; code: string; args?: unknown }
  | { type: "shell"; command: string }

/** `Automation.Action` — what the engine returns (`to` always present on prompt). */
export type AutomationAction =
  | { type: "prompt"; prompt: string; to: AutomationTarget }
  | { type: "code"; code: string; args?: unknown }
  | { type: "shell"; command: string }

/** `Automation.CreatePayload`. `name`, `trigger`, `action` are required. */
export interface AutomationCreateInput {
  name: string
  trigger: AutomationTrigger
  action: AutomationActionInput
  sessionID?: SessionID
  directory?: string
  expires?: string
}

export type AutomationStatus = "active" | "paused" | "done"
export type AutomationOutcome = "fired" | "late" | "skipped" | "disabled" | "failed" | "expired"

/** `Automation.Info`. */
export interface AutomationInfo {
  id: AutomationID
  name: string
  projectID: string
  sessionID?: SessionID
  directory: string
  trigger: AutomationTrigger
  tz: string
  action: AutomationAction
  /** Unix ms when the automation expires, if it does. */
  expires?: number
  status: AutomationStatus
  nextDueAt?: number
  runCount: number
  lastRunAt?: number
  lastOutcome?: AutomationOutcome
  lastOutput?: string
  state?: unknown
  time: { created: number; updated: number }
}

/** `GET /api/info` (live, un-enveloped). */
export interface EngineInfo {
  version: string
  pid: number
  hostname: string
  urls: string[]
  paths: { tmp: string }
  capabilities: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// SSE event union
// ---------------------------------------------------------------------------

export interface EventLocation {
  directory: string
  workspaceID?: string
}

/**
 * One raw data frame off `GET /api/event`:
 * `{id, created?, type, location?, data, durable?}`. `server.connected` has no
 * `created`; `text.delta` / `idle` / `permission.*` / `usage.updated` are not
 * durable and carry no `durable` record.
 */
export interface RawEngineEvent {
  id: string
  created?: number
  type: string
  location?: EventLocation
  data: unknown
  durable?: { aggregateID: string; seq: number; version: number }
}

/** Envelope shared by every event; `type` is the discriminator. */
export type EventOf<TType extends string, TData> = {
  type: TType
  id: string
  created?: number
  location?: EventLocation
  data: TData
}

/** `server.connected` — first frame of every subscription, no `created`. */
export type ServerConnectedData = { stream: string | null }

export interface TextStartedData {
  sessionID: SessionID
  assistantMessageID: MessageID
  ordinal: number
}

export interface TextDeltaData extends TextStartedData {
  delta: string
}

export interface TextEndedData extends TextStartedData {
  text: string
}

/** `Tool.Content` */
export type ToolContent =
  | { type: "text"; text: string }
  | { type: "file"; mime: string; url: string; filename?: string }

export interface ToolInputStartedData {
  sessionID: SessionID
  assistantMessageID: MessageID
  id: string
  name: string
}

export interface ToolCalledData {
  sessionID: SessionID
  assistantMessageID: MessageID
  id: string
  input: Record<string, unknown>
  executed: boolean
}

export interface ToolSuccessData {
  sessionID: SessionID
  assistantMessageID: MessageID
  id: string
  content: ToolContent[]
  metadata?: Record<string, unknown>
  executed: boolean
}

export interface ToolFailedData {
  sessionID: SessionID
  assistantMessageID: MessageID
  id: string
  error: StructuredError
  content?: ToolContent[]
  executed: boolean
}

/**
 * `session.tool.progress` — engine v2's per-call progress hint. Not every
 * provider path emits it (the renderer also polls the transcript metadata), so
 * every field beyond the ids is optional. `output` is a short tail, never the
 * full tool result.
 */
/**
 * `session.tool.progress` data — verified against the live engine's
 * `/openapi.json`: `{sessionID, assistantMessageID, id, metadata}`. There is no
 * root `status`/`output`/`message`; any such hints live in `metadata`.
 */
export interface ToolProgressData {
  sessionID: SessionID
  assistantMessageID?: MessageID
  id: string
  metadata?: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Forms (`/api/session/{id}/form`, engine v2)
// ---------------------------------------------------------------------------

/** Field types the form route declares. */
export type FormFieldType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "single"
  | "multiselect"
  | "external"

/** One selectable option of a choice field. */
export interface FormOption {
  value: string
  label?: string
}

/** One field of a form. Unknown extras ride along untouched. */
export interface FormField {
  key: string
  title?: string
  description?: string
  type: FormFieldType
  required?: boolean
  options?: FormOption[]
}

/**
 * `Form.Info` — the form the engine wants answered. Shape verified against the
 * live engine's `/openapi.json` (`Form.Info`: id, sessionID, title, metadata,
 * fields). There is no form-level description or timestamp.
 */
export interface FormInfo {
  id: string
  sessionID: SessionID
  title: string
  metadata?: Record<string, unknown>
  fields: FormField[]
}

/** `form.created` data — `{form: Form.Info}` (sessionID lives inside the form). */
export interface FormCreatedData {
  form: FormInfo
}

/** `form.replied` data — `{id, sessionID, answer}`. */
export interface FormRepliedData {
  id: string
  sessionID: SessionID
  answer?: Record<string, unknown>
}

/** `form.cancelled` data — `{id, sessionID}`. */
export interface FormCancelledData {
  id: string
  sessionID: SessionID
}

/** `SessionStatus` — the `status` field of `session.status`. */
export interface SessionRetryAction {
  reason: string
  provider: string
  title: string
  message: string
  label: string
  link?: string
}

export type SessionStatus =
  | { type: "idle" }
  | { type: "busy" }
  | {
      type: "retry"
      attempt: number
      message: string
      next: number
      action?: SessionRetryAction
    }

export interface SessionStatusData {
  sessionID: SessionID
  status: SessionStatus
}

export interface SessionIdleData {
  sessionID: SessionID
}

export type CompactionReason = "auto" | "manual"

export interface CompactionStartedData {
  sessionID: SessionID
  reason: CompactionReason
  inputID?: MessageID
}

export interface CompactionEndedData {
  sessionID: SessionID
  reason: CompactionReason
  text: string
  model?: ModelRef
  cost?: number
  tokens?: TokenUsage
}

export interface CompactionFailedData {
  sessionID: SessionID
  reason: CompactionReason
  error: StructuredError
  inputID?: MessageID
  cost?: number
  tokens?: TokenUsage
}

export interface RetryScheduledData {
  sessionID: SessionID
  assistantMessageID: MessageID
  attempt: number
  at: number
  error: StructuredError
}

export interface ExecutionFailedData {
  sessionID: SessionID
  error: StructuredError
}

export interface ExecutionInterruptedData {
  sessionID: SessionID
  reason: "user" | "shutdown" | "superseded" | "inactivity"
}

export interface SessionRefData {
  sessionID: SessionID
}

export interface PermissionRepliedData {
  sessionID: SessionID
  requestID: RequestID
  reply: PermissionDecision
}

export interface InboxEnqueuedData {
  sessionID: SessionID
  inboxID: MessageID
  item: InboxItem
}

/**
 * `stream.reconnected` — **synthetic**, never on the wire. `events()` emits it
 * once a previously-live subscription has been re-established, before the first
 * real frame of the new stream, so consumers can reconcile the gap (the engine
 * has no replay). `afterMs` is the time between the old stream closing and the
 * new one delivering its first frame. It is never emitted for the initial
 * connection, and it carries no envelope (`id` / `created` / `location`).
 */
export interface StreamReconnectedData {
  afterMs: number
}

/**
 * `EngineEvent` — the discriminated union the gateway consumes. Events outside
 * this set arrive as the `unhandled` variant with the raw frame intact, so
 * nothing is silently dropped and nothing is invented. `stream.reconnected` is
 * the one synthetic member: it is produced by `EngineClient.events()` itself.
 */
export type EngineEvent =
  | EventOf<"server.connected", ServerConnectedData>
  | EventOf<"session.text.started", TextStartedData>
  | EventOf<"session.text.delta", TextDeltaData>
  | EventOf<"session.text.ended", TextEndedData>
  | EventOf<"session.reasoning.started", TextStartedData>
  | EventOf<"session.reasoning.delta", TextDeltaData>
  | EventOf<"session.reasoning.ended", TextEndedData>
  | EventOf<"session.tool.input.started", ToolInputStartedData>
  | EventOf<"session.tool.called", ToolCalledData>
  | EventOf<"session.tool.success", ToolSuccessData>
  | EventOf<"session.tool.failed", ToolFailedData>
  | EventOf<"session.tool.progress", ToolProgressData>
  | EventOf<"permission.asked", PermissionAsk>
  | EventOf<"permission.replied", PermissionRepliedData>
  | EventOf<"form.created", FormCreatedData>
  | EventOf<"form.replied", FormRepliedData>
  | EventOf<"form.cancelled", FormCancelledData>
  | EventOf<"session.status", SessionStatusData>
  | EventOf<"session.idle", SessionIdleData>
  | EventOf<"session.compaction.started", CompactionStartedData>
  | EventOf<"session.compaction.ended", CompactionEndedData>
  | EventOf<"session.compaction.failed", CompactionFailedData>
  | EventOf<"session.retry.scheduled", RetryScheduledData>
  | EventOf<"session.execution.started", SessionRefData>
  | EventOf<"session.execution.succeeded", SessionRefData>
  | EventOf<"session.execution.failed", ExecutionFailedData>
  | EventOf<"session.execution.interrupted", ExecutionInterruptedData>
  | EventOf<"session.inbox.enqueued", InboxEnqueuedData>
  | { type: "stream.reconnected"; data: StreamReconnectedData }
  | { type: "unhandled"; id: string; created?: number; location?: EventLocation; raw: RawEngineEvent }
