/**
 * `waseet whatsapp login` — pair a dedicated number as a linked device.
 *
 * Two routes, both from Hermes' playbook:
 * - `--phone <digits>`: an 8-digit pairing code (read the code on Telegram and
 *   type it into WhatsApp on the bot's phone — no QR scanning needed).
 *   `requestPairingCode()` fails with "Connection Closed" before the socket
 *   emits its first `qr`, so it is triggered from that event and retried.
 * - no `--phone`: print the QR in the terminal (refreshes as WhatsApp rotates it).
 *
 * Credentials land in the session dir (default `data/whatsapp-auth`). The CLI
 * takes the same single-process lock the adapter holds, so login refuses to run
 * while a live gateway owns that session. On `loggedOut` the dir is wiped and
 * pairing restarts once.
 */

import { DisconnectReason, makeWASocket, useMultiFileAuthState } from "baileys"
import type { WASocket } from "baileys"
import qrcode from "qrcode-terminal"
import QRCode from "qrcode"

import { SILENT_LOGGER } from "./logger.js"
import { normalizeWhatsAppId } from "./mapping.js"
import {
  acquireSessionLock,
  resolveBaileysVersion,
  wipeSessionDir,
} from "./session.js"

export interface WhatsAppLoginOptions {
  sessionDir: string
  phone?: string
  timeoutMs?: number
  /** When set, QR mode writes a scannable PNG here (overwritten on rotation). */
  qrPng?: string
  log?: (line: string) => void
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/\s+/g, " ").trim()
}

function disconnectStatus(error: unknown): number | undefined {
  if (error === undefined || error === null) return undefined
  if (typeof error === "object") {
    const record = error as {
      output?: { statusCode?: unknown }
      statusCode?: unknown
      data?: { statusCode?: unknown }
    }
    if (typeof record.output?.statusCode === "number") return record.output.statusCode
    if (typeof record.statusCode === "number") return record.statusCode
    if (typeof record.data?.statusCode === "number") return record.data.statusCode
  }
  return undefined
}

/** Exit code: 0 paired, 1 failed/timeout. */
export async function runWhatsAppLogin(options: WhatsAppLoginOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line))
  const sessionDir = options.sessionDir
  const phone = (options.phone ?? "").replace(/\D/g, "")
  const timeoutMs = options.timeoutMs ?? 300_000

  let lock
  try {
    lock = acquireSessionLock(sessionDir)
  } catch (error) {
    log(errorText(error))
    return 1
  }

  return await new Promise<number>((resolvePromise) => {
    let finished = false
    let sock: WASocket | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let codeTimer: ReturnType<typeof setTimeout> | null = null
    let openTimer: ReturnType<typeof setTimeout> | null = null
    let saveCredsNow: (() => Promise<void>) | null = null
    let restartedAfterLogout = false
    let pairingCode: string | null = null
    let pairingAttempts = 0
    let pairingInFlight = false

    const clearTimer = (timer: ReturnType<typeof setTimeout> | null): null => {
      if (timer !== null) clearTimeout(timer)
      return null
    }

    const finish = (code: number, message?: string): void => {
      if (finished) return
      finished = true
      if (message !== undefined && message !== "") log(message)
      timeoutTimer = clearTimer(timeoutTimer)
      retryTimer = clearTimer(retryTimer)
      codeTimer = clearTimer(codeTimer)
      openTimer = clearTimer(openTimer)
      const active = sock
      sock = null
      if (active !== null) {
        void active.end(undefined).catch(() => {})
      }
      lock.release()
      resolvePromise(code)
    }

    timeoutTimer = setTimeout(() => {
      finish(
        1,
        `whatsapp login: timed out after ${Math.round(timeoutMs / 1000)}s — re-run for a new ` +
          (phone === "" ? "QR code" : "pairing code"),
      )
    }, timeoutMs)
    timeoutTimer.unref?.()

    const resetPairing = (): void => {
      pairingCode = null
      pairingAttempts = 0
      pairingInFlight = false
      codeTimer = clearTimer(codeTimer)
    }

    const requestPairingCode = async (current: WASocket): Promise<void> => {
      if (finished || pairingCode !== null || pairingInFlight || current !== sock) return
      if (pairingAttempts >= 6) return
      pairingAttempts += 1
      pairingInFlight = true
      try {
        const code = await current.requestPairingCode(phone)
        pairingInFlight = false
        if (finished || current !== sock || pairingCode !== null) return
        pairingCode = code
        log(`PAIRING CODE: ${code}`)
        log(
          "On the WhatsApp phone: Linked devices → Link a device → Link with phone number, then enter the code.",
        )
      } catch (error) {
        pairingInFlight = false
        if (finished || current !== sock || pairingCode !== null) return
        const reason = errorText(error)
        // "Connection Closed" happens before the socket is ready; retry that.
        // bad-request / rate-overlimit are server verdicts — retrying only
        // hammers the account, so fail loudly with what WhatsApp said.
        const transient = /connection closed|timed out|reset|socket/i.test(reason)
        if (transient && pairingAttempts < 6) {
          log(`whatsapp login: pairing code request failed (${reason}) — retrying`)
          codeTimer = setTimeout(() => {
            codeTimer = null
            void requestPairingCode(current)
          }, 3_000)
          return
        }
        finish(1, `whatsapp login: pairing code failed — ${reason}`)
      }
    }

    const connect = async (fresh: boolean): Promise<void> => {
      if (finished) return
      if (fresh) {
        wipeSessionDir(sessionDir)
        resetPairing()
      }
      const { state, saveCreds } = await useMultiFileAuthState(sessionDir)
      const version = await resolveBaileysVersion(sessionDir, log)
      if (finished) return
      saveCredsNow = saveCreds

      const current = makeWASocket({
        ...(version === null ? {} : { version }),
        auth: state,
        logger: SILENT_LOGGER,
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        getMessage: async () => ({ conversation: "" }),
      }) as WASocket
      sock = current

      current.ev.on("creds.update", () => {
        void saveCreds().catch(() => {})
      })

      current.ev.on("connection.update", (update) => {
        if (finished || current !== sock) return
        const { connection, lastDisconnect, qr } = update

        if (qr !== undefined && qr !== "") {
          if (phone !== "") {
            if (pairingCode === null && !pairingInFlight && codeTimer === null) {
              void requestPairingCode(current)
            }
          } else if (options.qrPng !== undefined && options.qrPng !== "") {
            const target = options.qrPng
            void QRCode.toFile(target, qr, { width: 720, margin: 4 })
              .then(() => log(`QR updated: ${target}`))
              .catch((error: unknown) => {
                log(`whatsapp login: could not write QR png — ${errorText(error)}`)
              })
          } else {
            log("Scan this QR in WhatsApp → Linked devices → Link a device:\n")
            qrcode.generate(qr, { small: true }, (code) => log(code))
          }
        }

        if (connection === "open") {
          const user = current.user as
            | { id?: unknown; name?: unknown; verifiedName?: unknown }
            | undefined
          const id = normalizeWhatsAppId(user?.id)
          const name =
            typeof user?.name === "string"
              ? user.name
              : typeof user?.verifiedName === "string"
                ? user.verifiedName
                : ""
          log(`paired${id !== "" ? ` as ${id}` : ""}${name !== "" ? ` (${name})` : ""}`)
          const flush = saveCredsNow
          void (async () => {
            try {
              await flush?.()
            } catch {
              // Baileys saved on creds.update already; best effort.
            }
            openTimer = setTimeout(() => finish(0), 500)
          })()
          return
        }

        if (connection === "close") {
          const status = disconnectStatus(lastDisconnect?.error)
          if (status === DisconnectReason.loggedOut) {
            if (!restartedAfterLogout) {
              restartedAfterLogout = true
              log("whatsapp login: session was logged out — restarting pairing with a fresh session")
              sock = null
              void connect(true).catch((error: unknown) => {
                finish(1, `whatsapp login: ${errorText(error)}`)
              })
              return
            }
            finish(1, "whatsapp login: WhatsApp rejected the session (loggedOut)")
            return
          }
          log(`whatsapp login: connection closed (reason ${status ?? "unknown"}) — retrying`)
          retryTimer = setTimeout(() => {
            retryTimer = null
            if (finished) return
            sock = null
            void connect(false).catch((error: unknown) => {
              finish(1, `whatsapp login: ${errorText(error)}`)
            })
          }, status === 515 ? 1_000 : 3_000)
        }
      })
    }

    void connect(false).catch((error: unknown) => {
      finish(1, `whatsapp login: ${errorText(error)}`)
    })
  })
}
