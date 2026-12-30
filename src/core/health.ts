/**
 * Health endpoint — the gateway's one always-on HTTP surface.
 *
 * Source of truth: `docs/CONTRACTS.md` §12 (ops: `/health` JSON).
 *
 * `GET /health` answers one JSON document. Everything it reports is injected:
 * the engine block comes from an async provider (the caller owns discovery and
 * auth), the module list from the registry, the store/config blocks from boot.
 * A provider that hangs is cut off at `timeoutMs` and rendered as
 * `{ok:false}`, so health never hangs with it.
 *
 * This class owns no gateway state and no business logic: it binds a port,
 * serialises a snapshot, and closes cleanly.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"

/** One extra HTTP route, mounted next to `/health` (§11 tool RPC). */
export interface HealthRoute {
  method: "GET" | "POST"
  /** Exact path, before the query string (`"/tool/room"`). */
  path: string
  /** Owns its own response; may be async. A throw becomes a 500 JSON answer. */
  handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
}

/** One module line in `/health` (structurally `ModuleListEntry`). */
export interface HealthModuleEntry {
  id: string
  kind: string
  status: string
}

/** The engine block: a live probe result, or `{ok:false}` (+ why). */
export interface HealthEngineBlock {
  ok: boolean
  version?: string
  url?: string
  /** Present only on failure; useful to `waseet doctor` and logs. */
  error?: string
}

export interface HealthMcpBotEntry {
  bot: string
  declared: boolean
  error: string | null
}

export interface HealthMcpBlock {
  bots: HealthMcpBotEntry[]
}

export interface HealthPayload {
  ok: boolean
  pid: number
  startedAt: string
  uptimeSec: number
  engine: HealthEngineBlock
  modules: HealthModuleEntry[]
  store: { ok: boolean; path: string }
  config: { path: string }
  mcp?: HealthMcpBlock
}

export interface HealthOptions {
  /** Gateway boot timestamp (ISO). Defaults to construction time. */
  startedAt?: string
  /** Live engine probe. Must not throw; a throw is rendered as `{ok:false}`. */
  engine?: () => Promise<HealthEngineBlock>
  /** Current module list (registry.list() straight through). */
  modules?: () => HealthModuleEntry[]
  /** Store block; `ok` is the boot result. */
  store?: { ok: boolean; path: string }
  /** Config block (path only — the document itself may hold secrets). */
  config?: { path: string }
  /** Per-bot config-file declaration state; pure in-memory, no engine calls. */
  mcp?: () => HealthMcpBlock
  /** Engine probe budget. §1/§12: 1 s. */
  timeoutMs?: number
  /**
   * Extra routes mounted beside `/health` (the §11 plugin tool RPC). `/health`
   * keeps its exact contract; a matching route is served before the 404.
   */
  routes?: HealthRoute[]
}

const ENGINE_TIMEOUT_MS = 1_000

export class HealthServer {
  readonly host: string
  readonly port: number

  private readonly options: HealthOptions
  private readonly startedAt: string
  private readonly startedAtMs: number
  private server: Server | null = null

  constructor(host = "127.0.0.1", port = 4_780, options: HealthOptions = {}) {
    this.host = host
    this.port = port
    this.options = options
    this.startedAt = options.startedAt ?? new Date().toISOString()
    const parsed = Date.parse(this.startedAt)
    this.startedAtMs = Number.isFinite(parsed) ? parsed : Date.now()
  }

  /**
   * Bind and serve. Resolves with the bound address (port `0` is resolved here),
   * rejects if the port cannot be taken.
   */
  async start(): Promise<{ host: string; port: number }> {
    if (this.server !== null) throw new Error("health: server is already started")

    const server = createServer((req, res) => {
      void this.handle(req, res)
    })
    server.keepAliveTimeout = 5_000

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off("error", onError)
        resolve()
      }
      server.once("error", onError)
      server.once("listening", onListening)
      server.listen(this.port, this.host)
    })

    this.server = server
    const address = server.address()
    const boundPort = typeof address === "object" && address !== null ? address.port : this.port
    return { host: this.host, port: boundPort }
  }

  /** Stop serving. Safe to call twice or before `start()`. */
  async close(): Promise<void> {
    const server = this.server
    if (server === null) return
    this.server = null

    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // `fetch` keeps sockets alive; without this a shutdown can wait for the
      // client's keep-alive timeout instead of happening now.
      server.closeAllConnections()
    })
  }

  /** One snapshot, also usable from tests without a socket. */
  async snapshot(): Promise<HealthPayload> {
    const engine = await this.engineBlock()
    const store = this.options.store ?? { ok: false, path: "" }
    let modules: HealthModuleEntry[] = []
    try {
      modules = this.options.modules?.() ?? []
    } catch {
      modules = []
    }
    let mcp: HealthMcpBlock | undefined
    try {
      mcp = this.options.mcp?.()
    } catch {
      mcp = undefined
    }
    return {
      ok: engine.ok && store.ok,
      pid: process.pid,
      startedAt: this.startedAt,
      uptimeSec: Math.max(0, Math.round((Date.now() - this.startedAtMs) / 1_000)),
      engine,
      modules,
      store,
      config: this.options.config ?? { path: "" },
      ...(mcp !== undefined ? { mcp } : {}),
    }
  }

  // -- internals ------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0] ?? "/"
    try {
      if (path === "/health") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          this.respond(res, 405, { ok: false, error: "method not allowed" })
          return
        }
        const body = JSON.stringify(await this.snapshot())
        res.statusCode = 200
        res.setHeader("content-type", "application/json; charset=utf-8")
        res.setHeader("cache-control", "no-store")
        res.setHeader("content-length", Buffer.byteLength(body))
        if (req.method === "HEAD") res.end()
        else res.end(body)
        return
      }

      const route = this.findRoute(req.method ?? "", path)
      if (route !== undefined) {
        await route.handler(req, res)
        return
      }

      this.respond(res, 404, { ok: false, error: "not found" })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.respond(res, 500, { ok: false, error: message })
    }
  }

  private findRoute(method: string, path: string): HealthRoute | undefined {
    const routes = this.options.routes
    if (routes === undefined) return undefined
    return routes.find((route) => route.path === path && route.method === method)
  }

  private respond(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload)
    res.statusCode = status
    res.setHeader("content-type", "application/json; charset=utf-8")
    res.setHeader("cache-control", "no-store")
    res.setHeader("content-length", Buffer.byteLength(body))
    res.end(body)
  }

  /**
   * Run the injected engine provider under the 1 s budget. A rejection or a
   * timeout is a valid health answer (`{ok:false}`), never an exception.
   */
  private async engineBlock(): Promise<HealthEngineBlock> {
    const provider = this.options.engine
    if (provider === undefined) return { ok: false, error: "no engine provider injected" }

    const timeoutMs = this.options.timeoutMs ?? ENGINE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<HealthEngineBlock>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: `engine probe timed out after ${timeoutMs} ms` }),
        timeoutMs,
      )
      timer.unref()
    })

    const probe = Promise.resolve()
      .then(provider)
      .catch((error: unknown) => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }))

    try {
      return await Promise.race([probe, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
