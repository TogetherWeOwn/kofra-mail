---
name: verify-riaklo-mail
description: Launch, check, drive, and capture proof artifacts for Riaklo Mail across its local seeded webmail app, Miniflare crash-consistency harness, and TypeScript durable-write recovery gate. Use when verifying mailbox behavior, crash recovery, link storage, or durable-write safety.
---

# Verify Riaklo Mail

Verify Riaklo Mail end to end using isolated synthetic instances. Never point verification at production data, real email addresses, or production secrets.

## Launch

Start an isolated local webmail instance backed by a disposable Miniflare directory, R2 bucket, and Durable Objects with seeded synthetic mail:

```sh
.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs launch --run-id verify-01 --evidence-dir /tmp/riaklo-proof-01
```

What `launch` does:
1. Runs `npm exec -w @riaklo/mail-web -- svelte-kit sync` if `.svelte-kit/tsconfig.json` is absent.
2. Starts `apps/web/tests/fixtures/mail-app.mjs` on a fresh loopback port (`127.0.0.1:0`) with its own temporary Vite/SvelteKit scratch directory and Miniflare SQLite/D1/R2 state (so concurrent runs do not share ports or data dirs).
3. Waits for the printed loopback URL and polls `GET /` until HTTP 200 returns rendered HTML containing the seeded `Inbox` view (usable state, not just an open socket).
4. Records `{ pid, url, gitSha, startedAt, evidenceDir }` in `/tmp/riaklo-verify-<run-id>/state.json`.

Pass `--flags "--sending --draft-uploads"` to enable sending or draft uploads in the local demo.

## Doctor

Before driving any feature or whenever a check behaves unexpectedly, run the read-only health check:

```sh
.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs doctor --run-id verify-01
```

`doctor` verifies:
- Node version is `>= 24`.
- The recorded PID from `/tmp/riaklo-verify-<run-id>/state.json` is alive and owned by this run.
- `GET <url>/` answers HTTP 200 with Riaklo Mail HTML and `GET <url>/api/v1/session` answers HTTP 200 with a valid synthetic demo session.
- `git rev-parse --short HEAD` matches the revision recorded at launch.

Never drive an instance whose PID was not created by the current run.

## Drive

Read [`features/README.md`](./features/README.md) first, then pick the matching feature file:

- **Webmail inbox & actions (live demo + Playwright):**
  - Helper command: `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id verify-01 --feature webmail-inbox`
  - Browser regression spec: `npm run test:e2e -w @riaklo/mail-web -- tests/mail.spec.ts` (uses ARIA roles such as `button` `"Archive"`, `"Move to Inbox"`, `"Delete"`, `searchbox` `"Search mail"`, `heading` `"Inbox"`).
- **Crash-consistency sweeps (real Miniflare DO + D1 + R2 + S3 + Queue):**
  - Helper command: `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id verify-01 --feature crash-delivery`
  - Supported features: `crash-delivery`, `crash-send`, `crash-mailbox`, `crash-restore`, `crash-links`, `crash-all`.
- **Durable-write compiler and CI recovery gate:**
  - Helper command: `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id verify-01 --feature durable-write-gate`

## Evidence

Proof artifacts are written to `--evidence-dir` (default: `/tmp/riaklo-evidence-<run-id>`), outside both the repository and the disposable instance scratch directory.

Proof standards:
- Drive the real user or worker entrypoint (`/`, `/api/v1/*`, `handleEmail`, `handleQueue`, `handleScheduled`, `Mailbox.alarm`, `Sweeper.alarm`), never internal setters.
- Capture both the action performed and the resulting durable state (command, exit code, stdout, stderr, HTTP responses, and multi-store snapshot counts).
- Verify side effects across stores (DO SQLite, D1 `deliveries`/`send_results`/`link_objects`, R2 backup manifest, S3 object count, open multipart uploads, and quota charges).
- Mock only external boundaries already isolated in production (`EMAIL` provider binding, `ALERTS` webhook, S3 HTTP endpoints).
- Never commit proof artifacts under `.github/pr-assets` (CI rejects repository-owned PR assets).

## Cleanup

Stop only the exact instance started by this run and delete its scratch directory while preserving the evidence directory:

```sh
.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs cleanup --run-id verify-01
```

`cleanup` sends `SIGTERM` (and `SIGKILL` fallback after 5s) strictly to the PID recorded in `/tmp/riaklo-verify-<run-id>/state.json`, removes `/tmp/riaklo-verify-<run-id>`, and prints the surviving files in `--evidence-dir`. Never kill processes by name (`pkill`/`killall`).

## Helpers

- [`.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs`](./helpers/verify-riaklo-mail.mjs) (executable Node ESM script):
  - `launch --run-id <id> [--evidence-dir <dir>] [--flags "<mail-app flags>"]`
  - `doctor --run-id <id>`
  - `drive --run-id <id> --feature <webmail-inbox|crash-delivery|crash-send|crash-mailbox|crash-restore|crash-links|crash-all|durable-write-gate> [--evidence-dir <dir>]`
  - `cleanup --run-id <id>`
