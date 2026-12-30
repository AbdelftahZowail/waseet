## What and why

<!-- One or two lines: what changes, and the problem it fixes or need it serves. -->

## Worth upstreaming because

<!-- Pick the one that fits:
     - fixes a bug other installs hit (how to reproduce)
     - adds a capability a typical install uses
     - fixes a crash / data loss / security issue
     - corrects wrong docs
     Not: personal preference, install-specific config, a persona or skill for one owner. -->

## Changes

<!-- Bullet the main edits and the files they touch. -->

## Tested

- [ ] `npm run build`
- [ ] Smoke(s) touched pass: <!-- list them -->
- [ ] `node scripts/smoke-runner.mjs` (offline suite) passes

## Sanitized

- [ ] No bot homes, private skills, drafts or media
- [ ] No personal paths (`/home/...`), hostnames, IPs or real chat ids
- [ ] No tokens, config values, phone numbers or emails
- [ ] Fixtures keep generic names and planted test values
- [ ] `git diff main...` grepped for secrets and the hits read
