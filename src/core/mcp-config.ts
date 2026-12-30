/**
 * Bot-home MCP config — declares the gateway's `waseet` remote server in
 * `<home>/.opencode/opencode.json`, the project config the engine reads when
 * a location boots or its config changes.
 *
 * The engine keeps runtime MCP registrations inside per-location services and
 * drops them when it evicts an idle location; a config-file entry survives
 * that and is reconnected on the next boot. The file is git-ignored (mode
 * 0600) and merged through the one shared helper in learning.ts.
 */

import { join, resolve } from "node:path"
import { mergeOpencodeConfig } from "./learning.js"

const SERVER_NAME = "waseet"

type JsonObject = Record<string, unknown>

export interface McpConfigOptions {
  home: string
  enabled: boolean
  url: string
  tokenPath: string
  /** Re-save even when the JSON value is unchanged (token file rotated). */
  forceWrite?: boolean
}

export interface McpConfigResult {
  declared: boolean
  changed: boolean
  error: string | null
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/**
 * Ensure `<home>/.opencode/opencode.json` declares (or, when disabled, does
 * not declare) the `waseet` server. Other keys and other MCP servers are kept.
 */
export function syncMcpConfig(options: McpConfigOptions): McpConfigResult {
  const file = join(options.home, ".opencode", "opencode.json")
  try {
    const changed = mergeOpencodeConfig(file, (document) => {
      if (!options.enabled) {
        const mcp = document.mcp
        if (mcp === undefined) return false
        if (!isPlainObject(mcp)) {
          throw new Error(`config: ${file}: "mcp" must be an object`)
        }
        const servers = mcp.servers
        if (servers === undefined) return false
        if (!isPlainObject(servers)) {
          throw new Error(`config: ${file}: "mcp.servers" must be an object`)
        }
        if (!hasOwn(servers, SERVER_NAME)) return false
        delete servers[SERVER_NAME]
        return true
      }

      let mcp: JsonObject
      if (document.mcp === undefined) {
        mcp = {}
        document.mcp = mcp
      } else if (isPlainObject(document.mcp)) {
        mcp = document.mcp
      } else {
        throw new Error(`config: ${file}: "mcp" must be an object`)
      }

      let servers: JsonObject
      if (mcp.servers === undefined) {
        servers = {}
        mcp.servers = servers
      } else if (isPlainObject(mcp.servers)) {
        servers = mcp.servers
      } else {
        throw new Error(`config: ${file}: "mcp.servers" must be an object`)
      }

      let entry: JsonObject
      if (servers[SERVER_NAME] === undefined) {
        entry = {}
        servers[SERVER_NAME] = entry
      } else if (isPlainObject(servers[SERVER_NAME])) {
        entry = servers[SERVER_NAME]
      } else {
        throw new Error(`config: ${file}: "mcp.servers.${SERVER_NAME}" must be an object`)
      }

      let headers: JsonObject
      if (entry.headers === undefined) {
        headers = {}
      } else if (isPlainObject(entry.headers)) {
        headers = entry.headers
      } else {
        throw new Error(
          `config: ${file}: "mcp.servers.${SERVER_NAME}.headers" must be an object`,
        )
      }

      const tokenFile = resolve(options.tokenPath)
      entry.type = "remote"
      entry.url = options.url
      entry.oauth = false
      headers.Authorization = `Bearer {file:${tokenFile}}`
      entry.headers = headers
      return true
    }, { force: options.forceWrite === true })
    return { declared: options.enabled, changed, error: null }
  } catch (error) {
    return { declared: false, changed: false, error: messageOf(error) }
  }
}
