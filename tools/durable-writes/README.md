# Durable Write Inventory and Recovery Gate

This package uses the TypeScript Compiler API (`tools/durable-writes/analyzer.ts`) to enumerate every durable write in the mailbox, sweeper, outbox, and link storage (`workers/mail-backend/src`, `workers/mail-send/src`, `packages/link-storage/src`) and enforce crash-recovery discipline in `npm run check` and CI (`repo-rules.test.cjs`).

## Enforcement Hierarchy

| Mistake class | Concrete example | Enforcer | Level |
|---|---|---|---|
| Post-commit holder release without durable queue | `#112` (`emptyTrash` / `RestorePorts.release` calling `objects.release` outside SQLite tx) | TypeScript AST ban on `RestorePorts.release` and post-commit `objects.release` in `check.ts` | Compiler + CI |
| Missing delivery hold review record | `#98` (removing `generation_holders.review_at`) | SQL DDL verification of `generation_holders.review_at` in `check.ts` + `crash-delivery-98-*` | Compiler + CI + Crash test |
| New multi-step durable write without recovery record | Adding a 2+ write async function across D1/DO/R2/S3/Queue/RPC | `checkDurableWrites()` rejects unregistered writes, `multiStep: false` bypasses, new `tracked_gap` entries, and fake SQL tables/columns | Compiler + CI |
| Ambiguous S3 multipart completion probe leak | `checkLinkLocation` dropping `CompleteMultipartUpload` reply | `completeAttempted` + `HEAD` + versioned `deleteProbe` + `check.test.ts` + `crash-link-storage-check` | Architecture + Test |
| Sweeper lease starvation | `sweepLinkObjects` selecting leased rows ahead of ready rows | `AND (lease_until IS NULL OR lease_until <= ?)` + `crash-link-sweep-starvation` | Architecture + Test |
| Orphaned link route marker after send finish | `SendDriver.finish` leaving `mailbox_link_routes` row | `DELETE FROM mailbox_link_routes WHERE send_id = ?` + `crash-send-with-file-link` | Architecture + Test |

## Commands

```bash
# Typecheck and enforce 100% durable-write inventory + recovery-record gate
npx tsc -p tools/durable-writes/tsconfig.json && node tools/durable-writes/check.ts

# Run unit + regression tests for the gate (including #98, #112, and unguarded-write rejection)
node --test tools/durable-writes/check.test.ts

# Print the full compiler-derived list of durable writes
node tools/durable-writes/analyzer.ts

# Run all 5 Miniflare crash-consistency suites (stops after every write 1..N + double-crash)
cd workers/mail-backend && node --test --test-timeout=240000 --test-force-exit --require ../../tools/flush-test-output.cjs test/crash-*.test.ts
```
