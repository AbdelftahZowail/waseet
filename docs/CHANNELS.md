# Channels

Waseet talks to chat platforms through adapters. Each adapter declares the
capabilities it supports (edit, buttons, typing, files, threads, …) and the
gateway adapts its output to what the platform can do.

| Channel | Status | Transport | Notes |
|---|---|---|---|
| **Telegram** | **public beta** | Bot API long polling | Most complete adapter; topic lanes, inline buttons, streaming edits, files, media |
| **WhatsApp** | **alpha** | Baileys linked device (dedicated number) | Unofficial client; expect rough edges and read the caveats |
| **test** | dev only | none (in-process) | Simulated platform with fault knobs (`channels.test.enabled`); for debugging, not for users |

## Telegram — public beta

The supported channel. Uses the Bot API with long polling (no public webhook
needed), so it works behind NAT on a home server or VPS.

- Create a bot with @BotFather and give `setup` its token.
- Private chats, groups and forum topics; topics become separate lanes.
- Streaming previews (message edits), inline keyboards for approvals and
  choices, command menu, typing indicator, 429-aware retry.
- Files in and out (`sendPhoto`/`sendAudio`/`sendVideo`/`sendDocument`), with
  a 20 MB Bot API download cap.
- Pairing: an unpaired DM gets `Not paired. Your ID is <id>`.

Design notes and Bot API feature research: `docs/TELEGRAM-FEATURES.md`,
`docs/TELEGRAM-API-ACCESS.md`.

## WhatsApp — alpha

**Status: alpha.** It works for text, edits and media with a dedicated number,
but it rides an unofficial client and parts of the surface are unverified at
scale. Do not use a number you care about.

- Method: Baileys v7 as a linked device (WhatsApp Web), one dedicated number.
  WhatsApp's terms forbid automation; a number can be limited or banned.
  Mitigation: dedicated number, human-scale traffic, no bulk messaging.
- Pair: `waseet whatsapp login` (QR in terminal, or `--qr-png <file>` for a
  scannable PNG, or `--phone <digits>` for a pairing code).
- Check: `waseet whatsapp status`; reset: `waseet whatsapp logout`.
- Pair senders: `waseet pair whatsapp <digits>@s.whatsapp.net`.
- Group rooms are not supported yet (the router refuses them).
- No native command menu; text, edits, typing, files, media.

Full adapter notes and config: `docs/WHATSAPP.md`.

## The test channel

A real adapter (id `test`) that simulates a chat platform with configurable
latency, drops, duplicates and rate limits, plus a localhost console. It is
inert unless `channels.test.enabled === true` and is meant for reproducing
platform faults — not for talking to a person. See `src/adapters/test/README.md`.

## Adding a channel

Write an adapter against the kit in `src/adapters/kit.ts`: declare `caps`, map
inbound payloads to `Inbound`, render `OutMessage` (with `planOut` +
`fallbackPrompt` degradation), and ship an `*.module.json` manifest under
`src/adapters/<id>/`. The gateway discovers it from `dist/adapters` via its
manifest; a module that fails to load is isolated and logged. The contract is
in `docs/CONTRACTS.md` §2.
