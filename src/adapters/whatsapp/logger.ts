/** Minimal Baileys-compatible logger; the adapter logs connection events itself. */
export interface WhatsAppLogger {
  level: string
  child(obj: Record<string, unknown>): WhatsAppLogger
  trace(obj: unknown, msg?: string): void
  debug(obj: unknown, msg?: string): void
  info(obj: unknown, msg?: string): void
  warn(obj: unknown, msg?: string): void
  error(obj: unknown, msg?: string): void
}

export const SILENT_LOGGER: WhatsAppLogger = {
  level: "silent",
  child: () => SILENT_LOGGER,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}
