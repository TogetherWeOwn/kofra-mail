# Durable Write Inventory and Recovery Gate

This package uses the TypeScript Compiler API (`tools/durable-writes/analyzer.ts`) to enumerate statically detected durable write sites across `workers/mail-backend/src`, `workers/mail-send/src`, and `packages/link-storage/src`, and checks `tools/durable-writes/inventory.ts` in `npm run check` and CI (`repo-rules.test.cjs`).

## What the Static Gate Checks vs What Runtime Crash Sweeps Verify

- **Static analyzer (`analyzer.ts`)**: detects durable write call sites across `do_sql`, `do_kv`, `do_sync_kv` (`storage.kv`), `do_alarm`, `r2`, `d1`, `s3`, `queue`, `sweeper_rpc`, `quota_rpc`, `mailbox_rpc`, `email`, and `alerts` within `TARGET_DIRS`, including object-property SQL literals, SQL that callers pass to a helper for D1 or the Durable Object's `sql.exec` (`takePages`), structural `D1Database` / `D1PreparedStatement` properties, local and mapped prepared-statement arrays (`for ... of stmts`, `Promise.all(stmts.map(s => s.run()))`, `Promise.all(ids.map(...run()))`), loop writes, and `.then()` promise chains, while preserving single atomic `db.batch(items.map(...))` as `multiStep: false`. Class arrow properties, getters, setters, static blocks and code outside a named function each count as a function. Writes through one transaction object are one step, but an R2, D1, S3, queue or RPC write inside the transaction is a separate step. `sql.exec` with SQL that the analyzer cannot read counts as a write.
- **Static gate (`check.ts`)**: validates that every statically detected function is listed in `inventory.ts`, every detected `multiStep` function is marked `multiStep: true`, every detected store is declared, every `durable_record` references an existing `table.column` in parsed SQL DDL, `ALLOWLISTED_GAP_IDS` accepts no new `tracked_gap` entries, every `crashTests` entry exists in `CRASH_TEST_IDS` and `workers/mail-backend/test/crash-*.test.ts`, and `#112` structural bans (`RestorePorts.release`, post-commit `objects.release`) hold.
- **Runtime crash sweeps (`workers/mail-backend/test/crash-*.test.ts`)**: run real operations in Miniflare, trace every durable write `1..N`, stop after every single write `k = 1..N`, verify each intended stop fired at the corresponding write with zero **monitored** writes after stop (`monitored_after_stop=0`) and zero unrelated exceptions before resetting the gate, restart, recover, and compare the full normalized multi-store state against the never-stopped baseline. Double crashes sample `(k1, k2)` pairs (`k1` in `[1, ceil(N/2), N]`, `k2` across 2 to 3 spread recovery writes) and verify both stops plus the recovery probe stop. Unmonitored Durable Object constructor startup alarm writes (`Mailbox.adoptArmedAlarm` calling `ctx.storage.setAlarm` when `workerd` reconstructs an aborted DO before gate reset) are tracked separately as `startup_after_stop` (`10` across `892` stops on the 24-test suite; production startup behavior is unchanged and blocking them did not change crash outcomes).
- **Function-to-test mapping audit**: core mailbox, delivery, send, undo, draft, star, move, delete, restore, snapshot, sweeper, link-storage, `revokeFileLink` / `Mailbox.operatorRevokeLink` (`crash-link-operator-revoke`), and `SendQuota.alarm` / `queueAlert` (`crash-send-quota-alarm`) paths are executed directly in crash sweeps. Rare operator, alert, and fault-only helpers (`MailAdmin.rearmSweeper`, `ContentLookup.chargeFileLink`, `file-links.ts#reportLink`, `mailbox-links.ts#chargeLink`, `MailAlerts.*` error-path inserts, `SendStalls.*` / `SendDispatcher.resultAlerts` / `Mailbox.flushSendEvent` / `Mailbox.sendOperatorEvent` alert paths, and `Outbox.redrive` / `recordFailure` / `reject`) are mapped to their subsystem crash suite for static ownership and covered by unit tests rather than invoked on happy-path sweeps.

## Enforcement Hierarchy

| Mistake class | Concrete example | Enforcer | Level |
|---|---|---|---|
| Post-commit holder release without durable queue | `#112` (`emptyTrash` / `RestorePorts.release` calling `objects.release` outside SQLite tx) | TypeScript AST ban on `RestorePorts.release` and post-commit `objects.release` in `check.ts` | Compiler + CI |
| Missing delivery hold review record | `#98` (removing `generation_holders.review_at`, or losing late-duplicate `releases` on delta restore) | SQL DDL check for `generation_holders.review_at` in `check.ts` + `crash-delivery-98-abandoned-resend` + `crash-delivery-98-late-duplicate-restore` | Compiler + CI + Crash test |
| New multi-step durable write without recovery record | Adding a 2+ write async or `.then()`-chained function across D1/DO/R2/S3/Queue/RPC | `checkDurableWrites()` rejects unregistered writes, `multiStep: false` bypasses, new `tracked_gap` entries, and missing SQL tables/columns | Compiler + CI |
| Lost outgoing mail or unverified crash stop | Marking a send accepted before `email.send()`, or a shortened trial missing stop `k` | `validateExternalSendReport` (exact `#115` points and full state diff, fails on `sentCount === 0`) + `assertStopIntegrity` (`missedStops === 0`, monitored `writesAfterStop === 0`, `stopMismatches === 0`, `unexpectedExceptions === 0`) | Crash test + Harness self-test |
| Ambiguous S3 multipart completion probe leak | `checkLinkLocation` dropping `CompleteMultipartUpload` reply | `crash-link-storage-check` (lost-reply check; see `#117` integration note below for process-kill recovery) | Architecture + Test |
| Sweeper lease starvation | `sweepLinkObjects` selecting leased rows ahead of ready rows | `AND (lease_until IS NULL OR lease_until <= ?)` + `crash-link-sweep-starvation` | Architecture + Test |
| Orphaned link route marker after send finish | `SendDriver.finish` leaving `mailbox_link_routes` row | `DELETE FROM mailbox_link_routes WHERE send_id = ?` + `crash-send-with-file-link` | Architecture + Test |

## Known Static Gate Limits

1. **New writes inside an already-registered function**: adding a durable write inside a function already registered as `multiStep: true` using already-declared `stores` passes `check.ts` statically. Runtime crash sweeps catch missing recovery if the path is exercised.
2. **Unrelated valid schema columns or test IDs**: `check.ts` proves that a declared `table.column` exists in parsed SQL DDL and that each listed test ID exists in `CRASH_TEST_IDS`. It cannot statically prove that the declared column recovers that exact write or that the named test executed that function at runtime.
3. **`apps/web` is outside `TARGET_DIRS`**: `analyzer.ts` scans `workers/mail-backend/src`, `workers/mail-send/src`, and `packages/link-storage/src`. Durable writes in `apps/web` (for example D1 routes or `#117`'s web probe journal) are not scanned by this gate.
4. **Cloudflare KV namespaces (`KVNamespace`)**: `analyzer.ts` models Durable Object `ctx.storage` KV (`do_kv`), not standalone `KVNamespace` bindings (`KVNamespace.put` / `delete`). None exist in `TARGET_DIRS` today; adding one would not be detected until modeled in `analyzer.ts`.
5. **Service-binding requests and posts (`Fetcher.fetch` outside `AlertBinding`)**: `analyzer.ts` models `AlertBinding.fetch` (`alerts`) and S3 requests (`s3`), not arbitrary mutating `Fetcher.fetch` service-binding POST/PUT/DELETE calls or general outbound HTTP mutations.
6. **Dynamic SQL or opaque wrappers**: D1 SQL assembled from runtime inputs outside local constants, object literals, and statically passed string parameters can miss static detection when it runs through `.all()`, `.first()` or `.raw()` (`.run()` and `sql.exec` count as writes). SQL whose verb is a runtime value inside a template (`${verb} INTO ...`) is missed for both. So are bespoke wrapper types that hide store signatures, such as a `{ put(key, value) }` parameter that receives an R2 bucket, unless modeled in `analyzer.ts`.
7. **Indirect method calls**: only `receiver.method(...)` is matched. `bucket['put'](...)`, `const { put } = bucket`, `bucket.put.bind(bucket)` and `bucket.put.call(bucket, ...)` are not seen.
8. **Durable Object writes split by an `await` in helpers**: an async function whose only writes are un-awaited calls to synchronous helpers (`run(sql, a); await other(); run(sql, b)`) is not listed. The helper itself is. Two direct `sql.exec` or `storage.kv` writes with an `await` between them are caught. Listing the helper form today would add 10 existing functions, such as `MailboxApi.withKey` and `Sweeper.register`, each of which needs its own recovery review.

## Integration Notes

- **`#117` (`packages/link-storage/src/check.ts` and web D1 probe journal)**: `#117` owns `packages/link-storage/src/check.ts` (`eng/own0949-kofra-mail-117`) and web D1/scheduled probe recovery. `crash-link-storage-check` proves recovery after a lost `CompleteMultipartUpload` reply only; recovery after an abrupt process kill requires `#117`'s D1 probe journal and scheduled cleanup as separate evidence. Land only `#117`'s `check.ts` hunk at integration.
- **`#99` (`MailboxIndex.readBackgrounds`)**: PR `#99` adds `MailboxIndex.readBackgrounds` writing `mailbox_api_display` via `do_sql` in `workers/mail-backend/src/mailbox-index.ts`. Register `workers/mail-backend/src/mailbox-index.ts#MailboxIndex.readBackgrounds` in `tools/durable-writes/inventory.ts` when integrating with `#99`.
- **`#114` (`Mailbox.oweCleanup` / `Mailbox.cleanBackup`)**: Standalone `#118` keeps `#114` tracked gaps (`Mailbox.backupSlice`, `Mailbox.checkBackupAlerts`) and the exact `r2OrphanBackupCount: 1` exception in `crash-snapshot`. When integrating with `#114`, register `Mailbox.oweCleanup` and `Mailbox.cleanBackup`, retire the `#114` tracked gaps, and remove the `r2OrphanBackupCount` exception.

## Commands

```bash
# Typecheck and enforce static durable-write inventory + recovery-record gate
npx tsc -p tools/durable-writes/tsconfig.json && node tools/durable-writes/check.ts

# Run unit + negative regression tests for the gate (#98, #112, object-property D1 DELETE, two D1 writes, chained R2->D1, paged UPDATE RETURNING, mapped D1 runs vs single batch, the #155 write shapes)
node --test tools/durable-writes/check.test.ts

# Print the full compiler-derived list of statically detected durable writes
node tools/durable-writes/analyzer.ts

# Run harness self-tests (missed stops, unrelated exceptions, monitored vs constructor startup writes after stop, #115 validator)
cd workers/mail-backend && node --test --test-timeout=120000 --test-force-exit --require ../../tools/flush-test-output.cjs test/harness-crash-lab.test.ts

# Run all 5 Miniflare crash-consistency suites (stops after every write 1..N + sampled double-crashes)
cd workers/mail-backend && node --test --test-timeout=240000 --test-force-exit --require ../../tools/flush-test-output.cjs test/crash-*.test.ts
```
