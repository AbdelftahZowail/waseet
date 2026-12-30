/**
 * TypingKeeper — keeps a platform "typing…" indicator alive for one turn.
 *
 * Source of truth: `docs/CONTRACTS.md` §2 (degradation: `no typing → noop`).
 * Platforms expire the indicator (Telegram clears the chat action after ~5s),
 * so a long turn must re-send it periodically; the router therefore creates
 * one keeper per active turn and calls `start(room)` when the turn opens and
 * `stop()` when it settles.
 *
 * Contract:
 *   - `enabled: false` or `adapter.caps.typing === false` → strict no-op:
 *     no timers, no adapter calls.
 *   - `start(room)` fires `typing(room, true)` immediately (fire-and-forget),
 *     then re-fires every `intervalMs` (default 4000). Timers are `unref()`d
 *     so a keeper can never hold the process open.
 *   - `stop()` clears the timer and fires `typing(room, false)` exactly once if
 *     a turn had started it; repeated or unmatched `stop()` is a no-op.
 *   - Nothing here throws: a rejecting `typing()` is logged and the interval
 *     keeps running. A throwing logger is swallowed too.
 *
 * One keeper tracks at most one (adapter, room) pair. `start()` with the same
 * room while active keeps the single existing timer; `start()` with a
 * different room stops the old pair (one `off`) and begins the new one.
 */

import type { Adapter, RoomRef } from "../adapters/kit.js"

/** Only `warn` is used today; kept as a named type for the router's logger. */
export type TypingLogLevel = "warn"

export type TypingLog = (
  level: TypingLogLevel,
  msg: string,
  fields?: Record<string, unknown>,
) => void

export interface TypingKeeperOptions {
  /** Defaults to `true`. `false` makes every method a strict no-op. */
  enabled?: boolean
  /** Refresh period in ms. Defaults to 4000 (Telegram expires at ~5s). */
  intervalMs?: number
  /** Structured warning sink. Defaults to a silent no-op. */
  log?: TypingLog
}

/** Telegram clears the typing action after ~5s; stay well inside that. */
export const DEFAULT_TYPING_INTERVAL_MS = 4000

function normalizeInterval(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TYPING_INTERVAL_MS
  const floored = Math.floor(value)
  return floored >= 1 ? floored : DEFAULT_TYPING_INTERVAL_MS
}

function sameRoom(a: RoomRef, b: RoomRef): boolean {
  return (
    a.adapter === b.adapter &&
    a.channelRef === b.channelRef &&
    (a.threadId ?? "") === (b.threadId ?? "") &&
    (a.threadKind ?? "") === (b.threadKind ?? "")
  )
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  try {
    return JSON.stringify(err) ?? String(err)
  } catch {
    return "unprintable error"
  }
}

export class TypingKeeper {
  private readonly adapter: Adapter
  private readonly enabled: boolean
  private readonly intervalMs: number
  private readonly log: TypingLog

  private room: RoomRef | undefined
  private timer: NodeJS.Timeout | undefined
  private active = false

  constructor(adapter: Adapter, opts: TypingKeeperOptions = {}) {
    this.adapter = adapter
    this.enabled = opts.enabled !== false
    this.intervalMs = normalizeInterval(opts.intervalMs)
    this.log = opts.log ?? (() => {})
  }

  /** Begin (or continue) typing for `room`. Never throws. */
  start(room: RoomRef): void {
    try {
      if (!this.enabled) return
      if (this.adapter.caps.typing !== true) return
      if (typeof this.adapter.typing !== "function") return

      if (this.active) {
        // Same room → the keepalive already covers it; exactly one timer.
        if (this.room !== undefined && sameRoom(this.room, room)) return
        // Different room → retire the old pair before starting the new one.
        this.stop()
      }

      // Keep the lane: dropping threadId/threadKind here sent every chat
      // action to the chat's main view even when the turn was in a topic.
      const target: RoomRef = {
        adapter: room.adapter,
        channelRef: room.channelRef,
        kind: room.kind,
      }
      if (room.threadId !== undefined) target.threadId = room.threadId
      if (room.threadKind !== undefined) target.threadKind = room.threadKind
      this.room = target
      this.active = true
      // The first signal must not wait for the interval.
      this.fireFor(target, true)
      this.arm()
    } catch (err) {
      this.warn("typing keeper start failed", true, err)
    }
  }

  /** End typing for the active room. Idempotent; never throws. */
  stop(): void {
    try {
      const room = this.room
      const wasActive = this.active
      this.clearTimer()
      this.active = false
      this.room = undefined
      if (!wasActive || room === undefined) return
      this.fireFor(room, false)
    } catch (err) {
      this.warn("typing keeper stop failed", false, err)
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private arm(): void {
    this.clearTimer()
    const timer = setInterval(() => this.tick(), this.intervalMs)
    // Cosmetic keepalive: never keep the process alive on its own.
    if (typeof timer.unref === "function") timer.unref()
    this.timer = timer
  }

  private tick(): void {
    try {
      if (!this.active) {
        this.clearTimer()
        return
      }
      const room = this.room
      if (room === undefined) return
      this.fireFor(room, true)
    } catch (err) {
      this.warn("typing keepalive failed", true, err)
    }
  }

  private clearTimer(): void {
    if (this.timer === undefined) return
    try {
      clearInterval(this.timer)
    } catch {
      // ignore — the timer reference is dropped regardless
    }
    this.timer = undefined
  }

  /** Fire-and-forget one `typing(room, on)`; a failure is logged, not thrown. */
  private fireFor(room: RoomRef, on: boolean): void {
    const typing = this.adapter.typing
    if (typeof typing !== "function") return
    try {
      void Promise.resolve(typing.call(this.adapter, room, on)).catch((err: unknown) => {
        this.warn(on ? "typing(on) failed" : "typing(off) failed", on, err)
      })
    } catch (err) {
      this.warn(on ? "typing(on) threw" : "typing(off) threw", on, err)
    }
  }

  private warn(msg: string, on: boolean, err: unknown): void {
    try {
      this.log("warn", msg, {
        adapter: this.adapter.id,
        room: this.room?.channelRef ?? null,
        on,
        error: errorText(err),
      })
    } catch {
      // A throwing logger must never break a turn.
    }
  }
}
