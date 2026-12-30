/**
 * Module registry — folder scan, manifest check, dynamic load, lifecycle.
 *
 * Source of truth: `docs/CONTRACTS.md` §2 and `docs/BUILD-PLAN.md` §4.4.
 *
 * A module is a folder containing `waseet.module.json`:
 *   {id, kind: "adapter"|"pack", api: 1, entry, capabilities?, config?}
 *
 * The registry never throws for a bad module: each one carries its own status
 * (`wrong-api`, `invalid`, `bad-shape`, `failed:<reason>`) and every other
 * module keeps working. Zero modules is the M0 default and is not an error.
 *
 * Manifests may name a `.ts` entry (`./index.ts`); compiled folders carry the
 * sibling `.js`, so the loader maps the extension before importing.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export type ModuleKind = "adapter" | "pack"

/**
 * `new` = discovered and manifest-valid, not yet imported (`loadAll` moves it
 * to `ok`/`bad-shape`/`failed:`). The other values are terminal for a scan.
 */
export type ModuleStatus =
  | "new"
  | "ok"
  | "wrong-api"
  | "invalid"
  | "bad-shape"
  | `failed:${string}`

export interface ModuleManifest {
  id: string
  kind: ModuleKind
  api: number
  entry: string
  capabilities?: Record<string, unknown>
  config?: Record<string, unknown>
}

/** One entry of `list()` — what `waseet doctor` and `/health` consume. */
export interface ModuleListEntry {
  id: string
  kind: ModuleKind
  status: ModuleStatus
  capabilities?: Record<string, unknown>
  /** Human-readable why for any non-`ok` status. */
  reason?: string
}

/** The shape an entry's default export must satisfy. */
export interface ModuleInstance {
  start(ctx?: unknown): unknown
  stop(): unknown
}

interface ModuleRecord {
  id: string
  kind: ModuleKind
  status: ModuleStatus
  dir: string
  capabilities?: Record<string, unknown>
  config?: Record<string, unknown>
  entry?: string
  entryPath?: string
  reason?: string
  instance?: ModuleInstance
  started: boolean
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, " ").trim()
}

function failedStatus(reason: string): ModuleStatus {
  return `failed:${reason}`
}

/** `./index.ts` in a compiled folder means `./index.js` next to it. */
function entryPathFor(dir: string, entry: string): string {
  const file = resolve(dir, entry)
  return file.endsWith(".ts") ? `${file.slice(0, -3)}.js` : file
}

// ---------------------------------------------------------------------------
// ModuleRegistry
// ---------------------------------------------------------------------------

export class ModuleRegistry {
  private readonly modules = new Map<string, ModuleRecord>()

  /**
   * Scan each root for direct subfolders containing `waseet.module.json`.
   * Replaces any previous scan: call `disposeAll()` first if the current
   * modules may be running. Missing roots are skipped, never an error.
   *
   * Returns the current `list()` for convenience.
   */
  scan(roots: string[]): ModuleListEntry[] {
    this.modules.clear()

    for (const root of roots) {
      const rootDir = resolve(root)
      let names: string[]
      try {
        names = readdirSync(rootDir)
      } catch {
        continue // root does not exist (zero-module M0 default)
      }
      names.sort()

      for (const name of names) {
        const dir = join(rootDir, name)
        let isDirectory = false
        try {
          isDirectory = statSync(dir).isDirectory()
        } catch {
          continue
        }
        if (!isDirectory) continue

        const manifestPath = join(dir, "waseet.module.json")
        if (!existsSync(manifestPath)) continue

        const record = this.readManifest(dir, name, manifestPath)
        this.modules.set(dir, record)
      }
    }

    return this.list()
  }

  /**
   * Dynamic-import every manifest-valid module, check the default export is a
   * class with `start`/`stop`, and instantiate it. Import/constructor/throw
   * failures mark only that module; the rest still load.
   */
  async loadAll(): Promise<ModuleListEntry[]> {
    for (const record of this.modules.values()) {
      if (record.status !== "new") continue

      if (record.entryPath === undefined) {
        record.status = "invalid"
        record.reason = "missing entry"
        continue
      }

      let imported: Record<string, unknown>
      try {
        imported = (await import(pathToFileURL(record.entryPath).href)) as Record<string, unknown>
      } catch (error) {
        const reason = messageOf(error)
        record.status = failedStatus(`import: ${reason}`)
        record.reason = reason
        continue
      }

      const constructor = imported.default
      if (typeof constructor !== "function") {
        record.status = "bad-shape"
        record.reason = "default export is not a class/constructor"
        continue
      }

      let instance: unknown
      try {
        instance = new (constructor as new () => unknown)()
      } catch (error) {
        const reason = messageOf(error)
        record.status = failedStatus(`constructor: ${reason}`)
        record.reason = reason
        continue
      }

      const prototype = (constructor as { prototype?: unknown }).prototype
      const instanceRecord = instance as Record<string, unknown>
      const protoRecord = isPlainObject(prototype) ? prototype : undefined
      const has = (method: string): boolean =>
        typeof instanceRecord[method] === "function" ||
        (protoRecord !== undefined && typeof protoRecord[method] === "function")

      if (!has("start") || !has("stop")) {
        record.status = "bad-shape"
        record.reason = `instance lacks ${!has("start") ? "start" : "stop"}()`
        continue
      }

      record.instance = instance as ModuleInstance
      record.status = "ok"
    }

    return this.list()
  }

  /**
   * `start(ctx)` every `ok` module. A throwing start marks that module
   * `failed:<reason>`; the others are still started.
   */
  async startAll(ctx: unknown): Promise<void> {
    for (const record of this.modules.values()) {
      if (record.status !== "ok" || record.instance === undefined || record.started) continue
      try {
        await record.instance.start(ctx)
        record.started = true
      } catch (error) {
        const reason = messageOf(error)
        record.status = failedStatus(reason)
        record.reason = reason
        record.started = false
      }
    }
  }

  /** Register/summary view for doctor and `/health`. */
  /** Live, started module instances by id (adapters and packs). */
  instances(): Array<{ id: string; kind: ModuleKind; instance: unknown }> {
    const out: Array<{ id: string; kind: ModuleKind; instance: unknown }> = []
    for (const record of this.modules.values()) {
      if (record.started && record.instance !== undefined) {
        out.push({ id: record.id, kind: record.kind, instance: record.instance })
      }
    }
    return out
  }

  list(): ModuleListEntry[] {
    const entries: ModuleListEntry[] = []
    for (const record of this.modules.values()) {
      const entry: ModuleListEntry = {
        id: record.id,
        kind: record.kind,
        status: record.status,
      }
      if (record.capabilities !== undefined) entry.capabilities = record.capabilities
      if (record.reason !== undefined) entry.reason = record.reason
      entries.push(entry)
    }
    return entries
  }

  /**
   * `stop()` every started module, swallowing and logging individual errors
   * so one bad stop cannot block the rest of shutdown.
   */
  async disposeAll(): Promise<void> {
    for (const record of this.modules.values()) {
      if (!record.started || record.instance === undefined) continue
      try {
        await record.instance.stop()
      } catch (error) {
        console.error(`[modules] ${record.id}.stop() failed: ${messageOf(error)}`)
      }
      record.started = false
    }
  }

  // -- internals ------------------------------------------------------------

  private readManifest(dir: string, dirName: string, manifestPath: string): ModuleRecord {
    const record: ModuleRecord = {
      id: dirName,
      kind: "adapter",
      status: "invalid",
      dir,
      started: false,
    }

    let text: string
    try {
      text = readFileSync(manifestPath, "utf8")
    } catch (error) {
      record.reason = `manifest unreadable: ${messageOf(error)}`
      return record
    }

    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      record.reason = `manifest is not valid JSON: ${messageOf(error)}`
      return record
    }

    if (!isPlainObject(raw)) {
      record.reason = "manifest must be a JSON object"
      return record
    }

    const id = typeof raw.id === "string" ? raw.id.trim() : ""
    if (id.length > 0) record.id = id

    const kind = raw.kind === "adapter" || raw.kind === "pack" ? raw.kind : undefined
    if (kind !== undefined) record.kind = kind

    if (id.length === 0) {
      record.reason = "missing id"
      return record
    }
    if (kind === undefined) {
      record.reason = 'kind must be "adapter" or "pack"'
      return record
    }
    if (typeof raw.entry !== "string" || raw.entry.length === 0) {
      record.reason = "missing entry"
      return record
    }
    if (raw.api !== 1) {
      record.status = "wrong-api"
      record.reason = `api ${JSON.stringify(raw.api)} (gateway supports api 1)`
      return record
    }

    if (isPlainObject(raw.capabilities)) record.capabilities = raw.capabilities
    if (isPlainObject(raw.config)) record.config = raw.config
    record.entry = raw.entry
    record.entryPath = entryPathFor(dir, raw.entry)
    record.status = "new"
    return record
  }
}
