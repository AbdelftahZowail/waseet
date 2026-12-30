# Contributing

Thanks for taking a look. Waseet is early and moving fast — issues and pull
requests are welcome.

## Development

```bash
npm install
npm run build        # tsc + copy module manifests into dist/
node scripts/kit-smoke.mjs          # one smoke test, any of them
```

Each behaviour has an offline smoke script in `scripts/*-smoke.mjs` (throwaway
SQLite/store under `/tmp/opencode`, mock platforms, fake engines). Run the
relevant ones before opening a PR; a few (`engine-smoke`, `router-smoke`,
`test-smoke`) drive a real local OpenCode engine via `service.json`.

- **Code style:** TypeScript ESM, Node 22, no runtime framework. Comments
  explain *why* and cite the contract they implement. Files that are pure
  modules should stay pure (no I/O at import time).
- **Contracts come first:** `docs/CONTRACTS.md` describes the behaviour the
  code is built against. If you change a guaranteed behaviour, update the
  contract in the same PR.
- **Modules** (adapters and packs) stay isolated: a module that fails to load
  logs and is skipped — it never takes the gateway down. Ship an
  `*.module.json` manifest next to your module.
- **Config over code:** anything host- or user-specific belongs in
  `config/waseet.json` or `bots/<name>/bot.json`, not in source.

## Issues

Bug reports and feature ideas both work. Include `waseet doctor` output (strip
tokens) and the relevant gateway log lines; a minimal config plus what you
said to the bot helps a lot.

## Security

Please report vulnerabilities privately via GitHub's security advisories on
this repository rather than a public issue.
