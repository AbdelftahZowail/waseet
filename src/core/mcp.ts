/**
 * MCP bridge — the gateway as a location-scoped remote MCP server.
 *
 * Source of truth: `docs/CONTRACTS.md` §11. This replaces the engine plugin as
 * the tool surface: each bot home has one `waseet` server declared in its
 * `.opencode/opencode.json` (see `mcp-config.ts`), and the engine POSTs JSON-RPC
 * here on every turn.
 *
 * Transport facts verified 2026-12-05 (`/tmp/opencode/mcp-scope-probe-report.md`):
 *   - the engine sends plain JSON-RPC over POST; a plain JSON response is fine
 *     (no SSE stream is needed, so GET is a 405);
 *   - `Authorization: Bearer <plugin token>` arrives on every request;
 *   - tool names on the wire are raw (`room_info`, not `waseet/room_info`);
 *   - the calling session rides `params._meta["ai.opencode/sessionID"]`.
 *
 * The wire name is the tool name. `tools/list` advertises the canonical tools
 * the plugin used to add, with the same input schemas (`send_file` only when
 * the gateway's live adapters can upload), and `tools/call` forwards to the
 * router's one shared `toolCall`, so the HTTP aliases and MCP cannot drift.
 */

import { createHash, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Arguments a tool call carries: its own fields plus the calling session. */
export type McpToolInput = { sessionID?: string; [key: string]: unknown }

/** What `Router.toolCall` resolves to. `ok:false` becomes `isError:true`. */
export interface McpToolResult {
  ok: boolean
  [key: string]: unknown
}

export type McpLogLevel = "info" | "warn" | "error"

export type McpLog = (
  level: McpLogLevel,
  msg: string,
  extra?: Record<string, unknown>,
) => void

export interface McpDeps {
  /** The one shared implementation (`Router.toolCall`). */
  toolCall(name: string, input: McpToolInput): Promise<McpToolResult>
  /**
   * The tool catalogue for one calling session (`null` when the request
   * carries none). When omitted, every request gets the full catalogue.
   */
  listTools?(sessionID: string | null): Promise<readonly ToolDefinition[]>
  /** Current plugin token, read per request; `null` means auth cannot pass. */
  token(): string | null
  log?: McpLog
}

type JsonRpcId = string | number | null

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

/** The subset of JSON Schema this surface uses. */
interface ToolInputSchema {
  type: "object"
  properties: Record<string, Record<string, unknown>>
  required: string[]
  additionalProperties: boolean
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: ToolInputSchema
}

// ---------------------------------------------------------------------------
// Tool catalogue — the five tools, schemas mirroring `src/plugin/index.js`
// ---------------------------------------------------------------------------

const TOOLS: readonly ToolDefinition[] = [
  {
    name: "channel_send",
    description:
      "Send a message to the user's chat now, without waiting for their next turn " +
      "(async results, alerts, work finishing). Acts on the user's personal gateway. " +
      "Pass only the text: the gateway picks where in the channel the message goes " +
      "and opens this session there. Set stay true to post in the lane the user used " +
      "most recently without switching lanes or changing any session binding.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Message text to deliver as-is." },
        stay: {
          type: "boolean",
          description:
            "When true, deliver into the lane the user used most recently for this bot, " +
            "with no lane switch, no switch notice and no binding change.",
        },
        channel: {
          type: "string",
          description:
            "Optional chat to deliver into instead of the bot's last used one, as " +
            "\"adapter:chat\" (e.g. \"telegram:123456\"). The lane inside it is still " +
            "picked natively; with stay true nothing is switched or rebound.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "send_file",
    description:
      "Send a file from this bot's workspace into the user's chat — photos show inline, " +
      "audio plays, everything else arrives as a document. Use it whenever the user " +
      "asks for media or a file in chat.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to the bot home; absolute paths must stay inside it.",
        },
        caption: { type: "string", description: "Short caption sent with the file." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "bot_message",
    description:
      "Message another bot over the user's personal gateway bot bus. mode \"tell\" notifies; " +
      "mode \"ask\" owes a reply, so put the question in expecting. mode \"context\" leaves a " +
      "durable note (instruction entry `bus.notes` on that bot's current session) without " +
      "waking it; the note is injected at the next step boundary and persists until superseded " +
      "or the session disconnects. `to: \"*\"` broadcasts any of the three modes to every other bot.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target bot name, e.g. \"ada\"." },
        text: { type: "string", description: "Message body." },
        mode: {
          type: "string",
          enum: ["tell", "ask", "context"],
          description:
            "\"tell\" = no reply owed; \"ask\" = the recipient owes an answer; " +
            "\"context\" = no turn, a durable note entry (persists until superseded/disconnect).",
        },
        expecting: {
          type: "string",
          description: "When mode is \"ask\": the one line you expect back.",
        },
      },
      required: ["to", "text", "mode"],
      additionalProperties: false,
    },
  },
  {
    name: "remember",
    description:
      "Append one durable fact to this bot's own files in the user's personal gateway. " +
      "scope \"memory\" (default) writes MEMORY.md, scope \"journal\" writes JOURNAL.md.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The fact or event to persist, one per call." },
        scope: {
          type: "string",
          enum: ["memory", "journal"],
          description: "\"memory\" = durable fact (default); \"journal\" = dated event log.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "room_info",
    description:
      "Show where this session is talking: room kind, adapter, channel reference, policy and " +
      "the bot name, from the user's personal gateway.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "sessions_list",
    description:
      "List the sessions this bot can switch to (live, newest first) with their ids and titles. " +
      "Use it to find the conversation a user means before calling resume_session.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "resume_session",
    description:
      "Switch this bot's lane (the DM or topic) to another session, so the user's next message " +
      "lands there. Resolve by sessionId, exact/prefix title, or a number from sessions_list.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Session id, e.g. \"ses_…\"." },
        title: { type: "string", description: "Title or prefix of the session to switch to." },
        query: { type: "string", description: "Alias of title." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "gateway_config",
    description:
      "Set one knob on the user's personal gateway config (hot-reloads), or read it by leaving value out. " +
      "path \"model\" is the default model for new sessions, as \"provider/id\"; it never changes running " +
      "sessions. path is dotted, e.g. " +
      "\"typing.enabled\"; value takes any JSON. Global by default; pass bot for that bot's override.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Dotted config path, e.g. \"learning.memoryEvery\"." },
        value: { description: "New value; any JSON type (string, number, boolean, object, array)." },
        bot: { type: "string", description: "Optional bot name: write this bot's override instead of global." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "run_session",
    description:
      "Start a fresh background session for this bot with a prompt, in the bot's home. " +
      "Use it for a long independent job or a prompt that should become its own chat " +
      "conversation; it returns at once with runId and sessionID. When the run finishes, its " +
      "final reply is delivered to the user's chat and replying there continues that session. " +
      "Set deliver \"none\" to run silently. Pass key to make the call idempotent: the same " +
      "key returns the existing run and starts nothing. title should normally be left out: " +
      "when omitted the engine names the session automatically. Not available from group rooms " +
      "or from a session started by run_session.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The prompt to submit to the new session." },
        title: { type: "string", description: "Optional session title." },
        model: { type: "string", description: "Optional model as \"provider/id\"." },
        deliver: {
          type: "string",
          enum: ["chat", "none"],
          description:
            "\"chat\" (default) delivers the final reply to the user's chat; \"none\" stays silent.",
        },
        channel: {
          type: "string",
          description:
            "Optional chat to deliver the final reply into, as \"adapter:chat\" " +
            "(e.g. \"telegram:123456\"). Which lane inside that chat is still picked " +
            "natively. Omitted = the bot's last used chat.",
        },
        key: {
          type: "string",
          description:
            "Idempotency key per bot: repeating it returns the existing run instead of starting another.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "runs_list",
    description:
      "List this bot's recent background runs started with run_session: id, title, status, " +
      "sessionID, timestamps and error. Use it to check whether a run finished or find its " +
      "session. Not available from group rooms.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of runs to return (default 20).",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "usage",
    description:
      "Read the gateway user's current model usage limits live: their Claude subscription (5-hour " +
      "session and weekly % used with reset times and plan) and their OpenCode Go account " +
      "(rolling 5-hour, weekly and monthly % used with resets). Read-only; no arguments.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
]

/**
 * Offered only to sessions of a bot with a Telegram chat, so not part of the
 * default catalogue: the router appends them in `listToolsForSession`.
 */
export const TELEGRAM_TOOLS: readonly ToolDefinition[] = [
  {
    name: "telegram_api",
    description:
      "Call any Telegram Bot API method as this bot; returns Telegram's result or its error. " +
      "An omitted chat_id on send/copy/forward methods means the current chat. " +
      "Messages to other chats reach real people, and admin, delete and payment methods take " +
      "real effect: do any of that only when the user asked for it. " +
      "Update polling, webhook, logout and bot-token methods are blocked. " +
      "To upload a file from the workspace use send_file.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", description: "Bot API method name, e.g. \"sendPoll\"." },
        params: { type: "object", description: "The method's parameters as documented by Telegram." },
      },
      required: ["method"],
      additionalProperties: false,
    },
  },
  {
    name: "telegram_report",
    description:
      "Which Telegram features are missing: what Telegram sent that the gateway ignored, which " +
      "API methods the bot needed without first-class support, and which calls fail. Counts " +
      "for the last 30 days; no message content.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
]

/**
 * The catalogue, optionally without `send_file` for channels that cannot
 * upload. Capability gating lives in the router; this is the pure filter.
 */
export function toolsWithSendFile(include: boolean): readonly ToolDefinition[] {
  return include ? TOOLS : TOOLS.filter((tool) => tool.name !== "send_file")
}

/** Response budget for one POST body; MCP calls are small. */
const MAX_BODY_BYTES = 1_024 * 1_024

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Constant-time token compare; hashing first equalises lengths. */
function safeEqual(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given, "utf8").digest()
  const b = createHash("sha256").update(expected, "utf8").digest()
  return timingSafeEqual(a, b)
}

/** `Authorization: Bearer <token>` → token, or null when absent/malformed. */
function bearer(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw !== "string") return null
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  if (match === null) return null
  const token = (match[1] ?? "").trim()
  return token === "" ? null : token
}

function idOf(request: unknown): JsonRpcId {
  if (!isPlainObject(request)) return null
  const id = request.id
  return typeof id === "string" || typeof id === "number" ? id : null
}

// ---------------------------------------------------------------------------
// McpServer
// ---------------------------------------------------------------------------

export class McpServer {
  private readonly deps: McpDeps

  constructor(deps: McpDeps) {
    this.deps = deps
  }

  /**
   * One HTTP request, completely answered. Mounted as `POST /mcp` (and a `GET`
   * that answers 405). Owns its status codes; never throws to the caller.
   */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "").toUpperCase()
    if (method !== "POST") {
      this.respondError(res, 405, null, -32000, "method not allowed: MCP is POST-only")
      return
    }

    const given = bearer(req.headers.authorization)
    const expected = this.deps.token()
    if (given === null || expected === null || !safeEqual(given, expected)) {
      this.deps.log?.("warn", "mcp request rejected: bad bearer token")
      this.respondError(res, 401, null, -32001, "unauthorized")
      return
    }

    let raw: string
    try {
      raw = await readBody(req)
    } catch (error) {
      this.deps.log?.("warn", "mcp request body rejected", { error: messageOf(error) })
      this.respondError(res, 413, null, -32000, "request body is too large")
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.respondError(res, 200, null, -32700, "parse error")
      return
    }

    if (!isPlainObject(parsed) || typeof parsed.method !== "string") {
      this.respondError(res, 200, idOf(parsed), -32600, "invalid request")
      return
    }

    const request = parsed as JsonRpcRequest
    const id = idOf(request)
    const params = isPlainObject(request.params) ? request.params : {}

    switch (request.method) {
      case "initialize": {
        this.respondResult(res, id, {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "waseet", version: "0.1.0" },
          instructions:
            "Your gateway to the user's chat, reached in Code Mode with search(\"waseet\"). " +
            "Reminders, scheduled jobs and watchers are OpenCode's own tools.automation. For a plain " +
            "reminder use this code action, which needs no model: const r = await " +
            "tools.waseet.channel_send({ text: \"...\", stay: true }); if (!r.ok) throw new Error(r.error); return. " +
            "For work at a set time use a prompt action, and tell it to send its result with " +
            "channel_send. A prompt job runs on the model of the session it targets; to pick one, use " +
            "to: { subagent, model }. tools.automation lists and changes every bot's jobs. " +
            "Anything on this server can start a job through the engine's " +
            "POST /api/experimental/automation/<id>/run. The user sees and controls jobs with /jobs.",
        })
        return
      }

      case "notifications/initialized":
      case "notifications/cancelled": {
        res.statusCode = 204
        res.end()
        return
      }

      case "tools/list": {
        const meta = isPlainObject(params._meta) ? params._meta : {}
        const rawSession = meta["ai.opencode/sessionID"]
        const sessionID =
          typeof rawSession === "string" && rawSession !== "" ? rawSession : null
        let tools: readonly ToolDefinition[] = TOOLS
        if (this.deps.listTools !== undefined) {
          try {
            tools = await this.deps.listTools(sessionID)
          } catch (error) {
            this.deps.log?.("warn", "mcp tools/list failed", { error: messageOf(error) })
            tools = TOOLS
          }
        }
        this.respondResult(res, id, { tools })
        return
      }

      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : ""
        if (name === "") {
          this.respondError(res, 200, id, -32602, "invalid params: tool name is required")
          return
        }

        const args = isPlainObject(params.arguments) ? params.arguments : {}
        const meta = isPlainObject(params._meta) ? params._meta : {}
        const metaSession = meta["ai.opencode/sessionID"]
        const argSession = args.sessionID
        // Prefer the engine's _meta identity, then an explicit argument.
        const sessionID =
          typeof metaSession === "string" && metaSession !== ""
            ? metaSession
            : typeof argSession === "string" && argSession !== ""
              ? argSession
              : undefined
        const input: McpToolInput = {
          ...args,
          ...(sessionID !== undefined ? { sessionID } : {}),
        }
        // The bot comes from the calling session; only gateway_config takes it as an argument.
        if (name !== "gateway_config") delete input.bot

        let result: McpToolResult
        try {
          result = await this.deps.toolCall(name, input)
        } catch (error) {
          result = { ok: false, error: `tool call failed: ${messageOf(error)}` }
        }
        if (!isPlainObject(result)) result = { ok: false, error: "tool returned no result" }

        this.respondResult(res, id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: result.ok !== true,
        })
        return
      }

      default:
        this.respondError(res, 200, id, -32601, `method not found: ${request.method}`)
    }
  }

  /** No-op: this class owns no sockets, timers or subscriptions. */
  dispose(): void {
    // Intentionally empty.
  }

  // -- responses ------------------------------------------------------------

  private respondResult(res: ServerResponse, id: JsonRpcId, result: unknown): void {
    this.respond(res, 200, { jsonrpc: "2.0", id, result })
  }

  private respondError(
    res: ServerResponse,
    status: number,
    id: JsonRpcId,
    code: number,
    message: string,
  ): void {
    this.respond(res, status, { jsonrpc: "2.0", id, error: { code, message } })
  }

  private respond(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload)
    res.statusCode = status
    res.setHeader("content-type", "application/json; charset=utf-8")
    res.setHeader("cache-control", "no-store")
    res.setHeader("content-length", Buffer.byteLength(body))
    res.end(body)
  }
}

// ---------------------------------------------------------------------------
// Body reader
// ---------------------------------------------------------------------------

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error("request body is too large")
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}
