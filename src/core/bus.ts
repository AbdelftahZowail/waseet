/**
 * Bot bus — unguarded bot-to-bot messaging (`docs/CONTRACTS.md` §8).
 *
 *   tell    — notify the other bot; no reply is owed.
 *   ask     — the recipient sees what is expected of it (`reply owed: …`).
 *   context — leave a note for the recipient; no turn starts. Notes become a
 *             durable instruction entry on the target session (key `bus.notes`,
 *             injected at the next step boundary) and persist until superseded
 *             or the session disconnects. With no lane/session they stay queued
 *             and are delivered when one is born.
 *
 * The envelope (`chainId`, hop count) is runtime-owned: a hop is derived only
 * from the sender's own active chain, and text inside a message never becomes
 * envelope state. A recorded chain stays valid for the lifetime of the
 * process. Nothing here rate-limits, dedupes or caps a send; the only refusals
 * are validity checks — an unknown recipient, or a tell/ask target with no
 * session at all.
 *
 * The module takes injected interfaces — `getBot`, `getCurrentBinding`,
 * `prompt`, `noteAdd`/`noteFlush` — instead of importing the store or the
 * engine client. The router wires those in; tests use in-memory fakes.
 */

import { randomBytes } from "node:crypto"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BusMode = "tell" | "ask" | "context"

/** Prompt delivery for the target engine session; the bus always steers. */
export type BusDelivery = "steer" | "queue"

/** Minimal bot shape the bus needs from `getBot`. */
export interface BusBot {
  name: string
}

/** Minimal binding shape the bus needs from `getCurrentBinding`. */
export interface BusBinding {
  session_id: string
}

/**
 * The only outside world the bus touches. The router supplies these; nothing
 * here knows about SQLite, HTTP or the engine client.
 */
export interface BusDeps {
  /** `null` / `undefined` means the bot does not exist. */
  getBot(name: string): BusBot | null | undefined
  /** `null` / `undefined` means the bot has no live session right now. */
  getCurrentBinding(botName: string): BusBinding | null | undefined
  /**
   * Deliver `text` into the target session. The return value is ignored; a
   * rejection propagates to the caller, because an undelivered accepted
   * message is the router's to surface, never something to swallow quietly.
   */
  prompt(sessionID: string, text: string, delivery: BusDelivery): unknown
  /**
   * Store a note for the target bot instead of starting a turn. Context-only
   * mode never wakes the recipient; the note stays queued until a session
   * exists or a flush writes it into the durable entry.
   */
  noteAdd?(toBot: string, from: string, text: string): void
  /**
   * Write the bot's currently queued notes into the target session's durable
   * `bus.notes` instruction entry and consume the queue. Failures are logged by
   * the router and never propagate as a failed turn.
   */
  noteFlush?(toBot: string, sessionID: string): unknown
}

export interface DeliverArgs {
  /** `null` means owner-initiated (a human/operator session). */
  fromBot: string | null
  /** The sender's own session — the only source of a parent chain. */
  fromSession?: string
  toBot: string
  text: string
  mode: BusMode
  /** Only meaningful for `ask`: what the sender expects back. */
  expecting?: string
}

export type DeliverResult =
  | { ok: true; chainId: string; hop: number }
  | { ok: false; error: string }

/** Runtime-owned envelope recorded against a target session. */
export interface ActiveChain {
  chainId: string
  hop: number
}

export interface ComposeBusPromptArgs {
  from: string
  chainId: string
  hop: number
  mode: BusMode
  expecting?: string
  text: string
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** 6 random bytes = 12 lowercase hex characters. */
const CHAIN_ID_BYTES = 6

// ---------------------------------------------------------------------------
// Prompt composition
// ---------------------------------------------------------------------------

/** The exact wire text a target bot receives. */
export function composeBusPrompt(args: ComposeBusPromptArgs): string {
  const expected =
    args.expecting !== undefined && args.expecting !== "" ? args.expecting : "(unstated)"
  const modeLine =
    args.mode === "tell"
      ? "mode: tell — no reply owed"
      : args.mode === "context"
        ? "mode: context — no reply, no turn"
        : `mode: ask — reply owed: ${expected}`
  return [
    `[bot-message] from: ${args.from}`,
    `chain: ${args.chainId} hop ${args.hop}`,
    modeLine,
    "",
    args.text,
  ].join("\n")
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function fail(error: string): DeliverResult {
  return { ok: false, error }
}

function newChainId(): string {
  return randomBytes(CHAIN_ID_BYTES).toString("hex")
}

// ---------------------------------------------------------------------------
// Bus
// ---------------------------------------------------------------------------

export class BotBus {
  private readonly deps: BusDeps
  /** Runtime-owned envelopes, keyed by the session they were delivered to. */
  private readonly chains = new Map<string, ActiveChain>()

  constructor(deps: BusDeps) {
    this.deps = deps
  }

  /** The active chain recorded for a session, or `null` when there is none. */
  currentChain(sessionID: string): ActiveChain | null {
    const chain = this.chains.get(sessionID)
    return chain === undefined ? null : { ...chain }
  }

  async deliver(args: DeliverArgs): Promise<DeliverResult> {
    const { fromBot, fromSession, toBot, mode } = args
    const from = fromBot ?? "owner"

    // The recipient must exist.
    if (this.deps.getBot(toBot) == null) {
      return fail("no such bot")
    }

    // Resolve the target session once: current lane binding, then anchor.
    // Tell/ask need one; a context note is still queued when none exists yet.
    const binding = this.deps.getCurrentBinding(toBot)
    const bound =
      binding != null && typeof binding.session_id === "string" && binding.session_id !== ""
        ? binding
        : null
    if (mode !== "context" && bound === null) {
      return fail("bot has no session")
    }

    // Hops. Only the sender's own active chain can continue a chain; with no
    // active chain, this message starts a fresh one at hop 0.
    let chainId: string
    let hop: number
    const parent =
      fromSession !== undefined && fromSession !== ""
        ? this.chains.get(fromSession)
        : undefined
    if (parent !== undefined) {
      chainId = parent.chainId
      hop = parent.hop + 1
    } else {
      chainId = newChainId()
      hop = 0
    }

    // The text is passed through exactly as given.
    const text = args.text

    if (mode === "context") {
      if (this.deps.noteAdd === undefined) return fail("context notes unavailable")
      this.deps.noteAdd(toBot, from, text)
      // Flush into the durable entry when a session exists; otherwise the note
      // stays queued and the router flushes it at session birth.
      if (bound !== null && this.deps.noteFlush !== undefined) {
        await this.deps.noteFlush(toBot, bound.session_id)
      }
      return { ok: true, chainId, hop }
    }
    const target = bound as BusBinding

    // The target session now carries the runtime-owned envelope.
    this.chains.set(target.session_id, { chainId, hop })

    await this.deps.prompt(
      target.session_id,
      composeBusPrompt({
        from,
        chainId,
        hop,
        mode,
        expecting: args.expecting,
        text,
      }),
      "steer",
    )

    return { ok: true, chainId, hop }
  }
}
