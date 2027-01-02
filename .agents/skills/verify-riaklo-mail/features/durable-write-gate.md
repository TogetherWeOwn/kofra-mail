# Durable write gate

The durable write gate uses the TypeScript compiler AST and TypeChecker to enumerate statically detected durable writes across `workers/mail-backend/src`, `workers/mail-send/src`, and `packages/link-storage/src` (`apps/web` is outside `TARGET_DIRS`; Cloudflare `KVNamespace` writes and generic service-binding `Fetcher.fetch` posts outside `AlertBinding` are not modeled in `analyzer.ts`; `tools/durable-writes/README.md` lists every known limit), and checks `tools/durable-writes/inventory.ts` for registration, `multiStep` classification, store coverage, schema table/column existence, closed `tracked_gap` allowlist, and valid `CRASH_TEST_IDS`.

## Sub-features

- `inventory-completeness` fails when any statically detected durable write function is added or removed without updating `tools/durable-writes/inventory.ts`.
- `recovery-record-schema` parses SQL DDL in `migrations/*.sql`, `mailbox-schema.ts`, `sweep-ledger.ts`, and `send-quota.ts` and fails if a declared recovery table or column does not exist (catches reverting `#98` `review_at` or `#112` `mailbox_pending_releases`). It checks existence statically, not semantic recovery linkage.
- `closed-gap-allowlist` rejects any new `tracked_gap` entry so unguarded multi-step writes cannot be added.
- `structural-release-ban` rejects `RestorePorts.release` and direct post-commit `objects.release` calls (`#112`).

## How to get to it (user POV)

- Runs automatically in `make typecheck` (`npm run check`), CI `lint` (`node --test .github/scripts/repo-rules.test.cjs`), and `npm test` (`tools/durable-writes/check.test.ts`).
- Run directly via `verify-riaklo-mail.mjs drive --run-id gate-01 --feature durable-write-gate`.

## Driving it with verify-riaklo-mail

Preconditions:

- Root and `workers/mail-backend` dependencies are installed.

- **Run compiler check and mutation tests.** Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id gate-01 --feature durable-write-gate --evidence-dir /tmp/riaklo-proof-gate`. Expect `"exitCode": 0` for `durable-write-typecheck`, `durable-write-check` (`[durable-writes] OK`), and `durable-write-tests` (including synthetic unguarded multi-step write, `#98` revert, and `#112` revert rejection tests).
- **Run CI repo-rules check.** Run `node --test .github/scripts/repo-rules.test.cjs`. Expect all repo rules including the durable-write gate to pass.

## Gotchas

- Never silence a failure by adding an entry to `ALLOWLISTED_GAP_IDS` or marking a multi-step async function `multiStep: false`; persist a durable recovery record in SQLite/D1 before external I/O and add a real crash test in `workers/mail-backend/test/crash-*.test.ts`.
- Every `crashTest` ID in `tools/durable-writes/inventory.ts` must appear in `CRASH_TEST_IDS` and have a matching `test('<id>: ...')` block.
