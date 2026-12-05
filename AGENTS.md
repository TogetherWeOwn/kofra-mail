# Working on Riaklo Mail (`riaklo-mail`)

Read [README.md](README.md) for local setup and the [M3 outbound plan](docs/m3-outbound-plan.md)
before changing outbound mail. Use synthetic mail and test identities. Keep credentials, production
configuration values, private paths, internal identifiers, and personal names and addresses out of
public files, commits, pull requests, comments, and logs.

Riaklo Mail belongs to the Riaklo suite (repo renamed from `kofra-mail` on 2026-12-05; npm scope `@riaklo/mail-*`). Production resource names keep their deployed names, because renaming a Worker script that owns Durable Object data loses that data: the Worker `kofra-mail-web`, the Durable Object classes and migrations, D1 `mail-directory`, R2 `mail-state`, queues, the Analytics dataset `kofra_mail_send_errors`, the `kofra-mail*` token and credential domain strings, the `urn:kofra-mail:problem:` error type and the `kofra-mail-web` log `source`. "Kofra" stays where Mail talks to Kofra S3 or kofra-api. Change a deployed name only through its own cut-over row.

## Production facts

Ground truth for measuring, optimizing or changing infra in this repo. Read this before any climb, cost/perf work or deploy change. Each fact cites the file and line on `main` it comes from; `t3-prodfacts` (server, hourly + before every climb/codepass) fails when a cited snippet no longer matches. If you change a cited config, update the fact in the same PR.

- **Hosting/runtime:** Cloudflare Workers run mail-backend, mail-send, mail-content, the SvelteKit app kofra-mail-web and the private mail-observability collector. [`workers/mail-backend/wrangler.jsonc:3`] `"name": "mail-backend"` [`workers/mail-send/wrangler.jsonc:3`] `"name": "mail-send"` [`workers/mail-content/wrangler.jsonc:4`] `"name": "mail-content"` [`apps/web/wrangler.jsonc:3`] `"name": "kofra-mail-web"` [`workers/mail-observability/wrangler.jsonc:2`] `"name": "mail-observability"`
- **Config source:** checked-in wrangler.jsonc files are templates; production configs are generated (tools/production-config) and refuse placeholders; *.local.jsonc are local emulation only. [`tools/production-config/generate.mjs:90`] `unresolved placeholder` [`workers/mail-backend/wrangler.local.jsonc:2`] `Local emulation only.`
- **Databases:** D1 mail-directory (binding DIRECTORY, migrations in workers/mail-backend/migrations) shared by backend, send and web; per-mailbox data lives in SQLite-backed Durable Objects. No Postgres/Hyperdrive. [`workers/mail-backend/wrangler.jsonc:23`] `"database_name": "mail-directory"` [`workers/mail-backend/wrangler.jsonc:34`] `"new_sqlite_classes": ["Mailbox", "Sweeper"]` [`workers/mail-backend/wrangler.jsonc`] !`hyperdrive`
- **Durable Objects:** Mailbox, Sweeper, SendQuota are hosted by mail-backend; mail-send binds Mailbox and SendQuota, web binds only Mailbox (both by script_name); nothing else binds Sweeper. [`workers/mail-backend/wrangler.jsonc:31`] `{ "name": "SEND_QUOTA", "class_name": "SendQuota" }` [`workers/mail-send/wrangler.jsonc:16`] `{ "name": "SEND_QUOTA", "class_name": "SendQuota", "script_name": "mail-backend" }` [`apps/web/wrangler.jsonc:24`] `"script_name": "mail-backend"`
- **R2 and queues:** R2 mail-state; queues mail-deliver (+dlq) consumed by backend, send (+dlq) consumed by mail-send. [`workers/mail-backend/wrangler.jsonc:26`] `"bucket_name": "mail-state"` [`workers/mail-backend/wrangler.jsonc:43`] `"dead_letter_queue": "mail-deliver-dlq"` [`workers/mail-send/wrangler.jsonc:27`] `"dead_letter_queue": "send-dlq"`
- **Service bindings:** mail-content binds kofra-api `CredentialEpoch` and mail-backend `ContentLookup`; web binds mail-content `ContentMint` and mail-backend `LinkUsage`; backend/send bind an alerts service whose template name `mail-alerts` is a placeholder the production generator must replace. kofra-api main exports only the `Console` entrypoint, so `CredentialEpoch` is not served yet (observed 2026-11-30: kofra-api origin/main workers/kofra-api/entry.mjs). [`workers/mail-content/wrangler.jsonc:13`] `"entrypoint": "CredentialEpoch"` [`apps/web/wrangler.jsonc:27`] `"entrypoint": "ContentMint"` [`workers/mail-backend/wrangler.jsonc:27`] `"service": "mail-alerts"` [`tools/production-config/generate.mjs:19`] `const ALERTS_PLACEHOLDER = 'mail-alerts';`
- **Costs:** per-minute backend cron, DO requests/duration, queue ops per delivery, D1 directory rows and R2 ops; launch features are off in the templates. [`workers/mail-backend/wrangler.jsonc:47`] `"triggers": { "crons": ["* * * * *"] }` [`workers/mail-backend/wrangler.jsonc:9`] `"MAIL_BACKEND_ENABLED": "off"`
- **Deploy path:** every push to main whose CI (`ci-ok`) passes deploys the collector, backend and web (and content in S3 phases) via ci.yml when repo var MAIL_DEPLOY=on, after D1 migrations apply; a red CI means no deploy. [`tools/production-config/check-deploy-gate.sh:3`] `MAIL_DEPLOY:-}" = on` [`.github/workflows/ci.yml:204`] `needs.ci-ok.result == 'success'` [`.github/workflows/ci.yml:297`] `node tools/production-deploy/cli.mjs apply` [`tools/production-deploy/deploy.mjs:76`] `'d1', 'migrations', 'apply', 'DIRECTORY', '--remote'`
- **Staff inbox:** the protected deploy checks that the staff mailbox stays in its configured storage scope, even with access off. In S2, stage the storage scope with access off first. Activation verifies the active backend has that scope, checks the web mapping and Access redirect, then provisions aliases and assignments in the same D1 batch as the placement check. [`tools/production-deploy/deploy.mjs:138`] `await ports.provisionStaffDirectory();`
- **mail-send deploy:** only via the Sender allow-list workflow, dispatched on main in deploy mode. [`.github/workflows/sender-allowlist.yml:11`] `- deploy` [`.github/workflows/sender-allowlist.yml:20`] `if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'`
- **Test-site cleanup:** the hourly workflow inventories only resources in the repository's test-site namespace. Enable deletion with `TEST_SITE_SWEEP_APPLY=on` after the protected inventory succeeds. [`.github/workflows/test-site-sweep.yml:39`] `args=(--project kofra-mail)` [`.github/workflows/test-site-sweep.yml:40`] `args+=(--apply)`
- **Environments:** single GitHub environment production; MAIL_S3_PHASE selects the phase: leave it unset for S2 (setting it to `s2` is rejected), or set bootstrap/verified. [`.github/workflows/ci.yml:205`] `environment: production` [`tools/production-deploy/check-s3-phase.sh:4`] `'') phase=s2 ;;` [`tools/production-deploy/check-s3-phase.sh:7`] `expected bootstrap, verified, or unset for S2`

## Local verification

Use Node.js 24 or later. Install the root and backend dependencies when needed.

```sh
npm ci --ignore-scripts --no-audit --no-fund && npm ci --prefix workers/mail-backend --ignore-scripts --no-audit --no-fund
```

Run focused checks locally and leave full suites to [CI](.github/workflows/ci.yml). Use
`npm run check` for shared packages and web type checks, and
`npm --prefix workers/mail-backend run typecheck` for backend type checks. Stop any background test
servers or other processes you start. The `mail-backend-memory` CI job usually takes about eight
minutes and has a 15-minute timeout. Its result is required by `ci-ok`.

## Pull requests and review

- Open a PR against `main` with a Conventional Commits title. Use the organization PR template and
  record the risk tier and verification evidence in the attestation. Changes to `AGENTS.md` or
  `CLAUDE.md` are at least T1 and require an independent, fresh-context cross-model review.
- Require `ci-ok`, `gitleaks`, CodeQL, and the organization's `pr-standards` to pass on the reviewed
  head. Resolve every review thread, then squash-merge the reviewed head through the release gate
  below.
- If Sol's cyber filter interrupts a defensive MIME, parser, or authentication review once, retry
  that review with Claude Opus 5.5 (`claude-opus-5-5` on `claude-cliproxy`). Use medium effort for
  routine review and high effort for security-critical review. Select models and effort at runtime.

## Production releases

- `MAIL_DEPLOY=on` makes every merge to `main` a production release of `mail-observability`,
  `mail-backend` and `kofra-mail-web` through CI, plus `mail-content` in the S3 deployment phases. Production
  environment variables keep launch features off. The
  protected [Sender allow-list workflow](.github/workflows/sender-allowlist.yml), explicitly
  dispatched on `main` in deploy mode, is the only path that deploys `mail-send`.
- Keep this repository permanently outside T1/T2 auto-merge. Coordinate a single merge at a time.
  Before merging, wait for any active deploy-capable workflow run on `main` to finish and check
  again immediately before the squash merge.
- Complete the production release gate before merging. Verify required checks and tier reviews for
  the exact change, run the exact build in staging and pass its smoke checks, and resolve anything
  that would make recovery unsafe. Record the rollback path. For a production data or schema
  change, take a fresh backup, verify its restore on an isolated copy, and rehearse the rollback
  there. Get independent approval of the release plan and its evidence. Release through the
  protected workflow, monitor errors and health for at least 30 minutes, roll back on regression,
  and record the outcome.
- Keep live sending and real sender allow-list promotion gated on launch approval and the M3
  enablement prerequisites. Setting the monthly sending ceiling or choosing a Cloudflare billing
  renewal day other than the first also requires approval.
