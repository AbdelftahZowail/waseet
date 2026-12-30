/**
 * Read-only trace of one engine session, for the virtual test channel.
 *
 * The console shows what the user received; the trace shows what the bot did
 * behind it: tool calls, their status/duration and a short input gist, plus the
 * final assistant text. It is deliberately lossy (gists, caps) and never
 * includes reasoning or tool output bodies.
 */

import type { EngineMessage } from "./engine.js"
import type { TraceSnapshot, TraceToolCall } from "../adapters/kit.js"

const MAX_TOOL_CALLS = 80
const MAX_FINAL_TEXT = 4_000
const GIST_LIMIT = 240

interface ToolState {
  status?: unknown
  input?: unknown
  time?: { start?: unknown; end?: unknown }
  error?: unknown
  metadata?: unknown
}

interface ToolPart {
  type?: unknown
  id?: unknown
  name?: unknown
  state?: ToolState
}

const GIST_KEYS = [
  "command",
  "description",
  "query",
  "path",
  "filePath",
  "file_path",
  "url",
  "pattern",
  "prompt",
  "skill",
]

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null
}

function gistOf(input: unknown): string | undefined {
  if (typeof input === "string") return input.length > GIST_LIMIT ? `${input.slice(0, GIST_LIMIT)}…` : input
  if (typeof input !== "object" || input === null) return undefined
  const record = input as Record<string, unknown>
  for (const key of GIST_KEYS) {
    const value = asString(record[key])
    if (value !== null) return value.length > GIST_LIMIT ? `${value.slice(0, GIST_LIMIT)}…` : value
  }
  try {
    const encoded = JSON.stringify(input)
    return encoded.length > GIST_LIMIT ? `${encoded.slice(0, GIST_LIMIT)}…` : encoded
  } catch {
    return undefined
  }
}

function errorOf(value: unknown): string | undefined {
  if (typeof value === "string") return value.slice(0, 300)
  if (typeof value === "object" && value !== null) {
    const message = asString((value as Record<string, unknown>).message)
    if (message !== null) return message.slice(0, 300)
  }
  return undefined
}

function durationOf(state: ToolState): number | undefined {
  const start = state.time?.start
  const end = state.time?.end
  return typeof start === "number" && typeof end === "number" && end >= start ? end - start : undefined
}

function toolCallsOf(messages: readonly EngineMessage[]): TraceToolCall[] {
  const calls: TraceToolCall[] = []
  for (const message of messages) {
    for (const raw of message.content ?? []) {
      const part = raw as ToolPart
      if (part.type !== "tool") continue
      const name = asString(part.name) ?? "tool"
      const state = (part.state ?? {}) as ToolState
      const call: TraceToolCall = {
        id: asString(part.id) ?? undefined,
        name,
        status: asString(state.status) ?? "unknown",
      }
      const durationMs = durationOf(state)
      if (durationMs !== undefined) call.durationMs = durationMs
      const gist = gistOf(state.input)
      if (gist !== undefined) call.inputGist = gist
      const error = errorOf(state.error)
      if (error !== undefined) call.error = error
      calls.push(call)
      if (calls.length >= MAX_TOOL_CALLS) return calls
    }
  }
  return calls
}

function finalTextOf(messages: readonly EngineMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.type !== "assistant") continue
    const text = (message.content ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("\n")
      .trim()
    if (text !== "") return text.length > MAX_FINAL_TEXT ? `${text.slice(0, MAX_FINAL_TEXT)}…` : text
  }
  return undefined
}

/** Build a bounded trace snapshot from a session transcript. */
export function buildTrace(
  sessionID: string,
  messages: readonly EngineMessage[],
  title?: string,
): TraceSnapshot {
  const snapshot: TraceSnapshot = {
    sessionID,
    messageCount: messages.length,
    toolCalls: toolCallsOf(messages),
  }
  if (title !== undefined && title !== "") snapshot.title = title
  const finalText = finalTextOf(messages)
  if (finalText !== undefined) snapshot.finalText = finalText
  return snapshot
}
