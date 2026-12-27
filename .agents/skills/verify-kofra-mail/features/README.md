# Kofra Mail verification map

This directory is the maintained source for verifying user-facing and crash-recovery behavior of Kofra Mail (Riaklo Mail). Read this index before driving the app, then follow the matching feature recipe.

## Baseline preconditions

- Use Node `>= 24` with workspace dependencies installed (`make setup` or `npm ci` in root and `workers/mail-backend`).
- Launch each run with a distinct `--run-id <id>` so scratch directories (`/tmp/kofra-verify-<id>`) and loopback ports never collide.
- Run `.agents/skills/verify-kofra-mail/helpers/verify-kofra-mail.mjs doctor --run-id <id>` before driving webmail features and require `ok: true`.
- Never point verification at production data, real addresses, or production secrets.
- Never drive an instance that was not started by the current run.

## Driving conventions

- Treat commands in each feature file as literal; preserve quoted names and flags.
- For browser checks, prefer ARIA roles and accessible names over CSS selectors or coordinates.
- Restore mutated synthetic state after webmail mutations, and retain proof artifacts outside the scratch directory.
- Run `cleanup --run-id <id>` after every run, including failed runs, and confirm proof artifacts survive cleanup.

## Proof and skip reporting

- Capture both the action and the resulting durable state, not only a final status code.
- Webmail mutation proofs must confirm the changed state through a second read-only view (for example `GET /api/v1/threads?view=starred` after starring from `inbox`).
- Crash-consistency proofs must compare every stopped-and-recovered run against a never-stopped baseline across DO SQLite, D1, R2, S3, quota, and email sinks.
- Report any skipped entry point with the attempted command and the unmet precondition; never report a skipped path as verified.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the observable behavior, followed by four H2 sections in order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user or operator entry point.
3. `Driving it with verify-kofra-mail` starts with `Preconditions:` and pairs each action with an exact command and observable result.
4. `Gotchas` lists traps that can invalidate a verification run.

## Features

- [Webmail inbox](./webmail-inbox.md) covers seeded inbox load, reading, starring, archiving, deleting, and Playwright verification.
- [Crash recovery](./crash-recovery.md) covers stopping after every durable write and double-crashes across delivery, send, undo, draft, star, move, delete, restore, snapshot, sweeper, and outbox.
- [Link storage recovery](./link-storage-recovery.md) covers link storage locations, link uploads, link sweep, and probe checks.
- [Durable write gate](./durable-write-gate.md) covers the TypeScript compiler and CI gate that makes unguarded multi-step writes impossible to add.
