# Crash recovery

Crash recovery verifies that stopping Riaklo Mail after every durable write `1..N` (and stopping a second time at sampled `(k1, k2)` recovery points) verifies each intended stop fired with zero monitored writes after stop (`monitored_after_stop=0`, reporting unmonitored DO constructor startup alarm writes before gate reset separately as `startup_after_stop`) and converges to the exact state of a never-stopped baseline with zero lost mail, duplicate sends, leaked holds, or orphaned objects.

## Sub-features

- `crash-delivery` stops inbound delivery, `#98` abandoned resend, `#98` late duplicate restore, `#97` no-Message-ID, and internal handoff/NDN after every write `1..N` and sampled double-crashes.
- `crash-send` stops external send (with strict `#115` exact-point validation that fails on `sentCount === 0`), `SendQuota.alarm` quota-gate alerts, D1 `send_results` recovery, file-link send route cleanup, and undo after every write `1..N` and sampled double-crashes.
- `crash-mailbox` stops draft/upload CRUD, star, label/move/settings, `#112` trash purge, `#112` post-restore delete, and EU staff closed-case expiry after every write `1..N` and sampled double-crashes.
- `crash-restore` stops full mailbox restore (`reset`, `fence`, `takeover`, `snapshot`, `deltas`, `deliveries`) and snapshot capture/upload/switch/cleanup after every write `1..N` and sampled double-crashes.
- `harness-crash-lab.test.ts` proves `runSweep` fails on shortened traces with identical snapshots, unrelated exceptions, writes after stop, lost mail (`sentCount === 0`), unexpected `#115` points, and mixed diffs.

## How to get to it (user POV)

- Run the crash suites directly with `npm --prefix workers/mail-backend test` (included in `make test`).
- Run targeted suites via `verify-riaklo-mail.mjs drive --feature <crash-delivery|crash-send|crash-mailbox|crash-restore|crash-all>`.

## Driving it with verify-riaklo-mail

Preconditions:

- Workspace dependencies are installed in both repository root and `workers/mail-backend`.
- `npm --prefix workers/mail-backend run typecheck` exits `0`.

- **Verify delivery and #98 recovery.** Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id crash-01 --feature crash-delivery --evidence-dir /tmp/riaklo-proof-crash`. Expect `"exitCode": 0` and `[crash-lab:delivery]` stdout reporting 0 unexpected counterexamples.
- **Verify send and undo recovery.** Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id crash-01 --feature crash-send --evidence-dir /tmp/riaklo-proof-crash`. Expect `"exitCode": 0` and `[crash-lab:send-undo]` stdout.
- **Verify draft, star, move, and #112 delete recovery.** Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id crash-01 --feature crash-mailbox --evidence-dir /tmp/riaklo-proof-crash`. Expect `"exitCode": 0` and `[crash-lab:mailbox-crud]` stdout.
- **Verify restore and snapshot recovery.** Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id crash-01 --feature crash-restore --evidence-dir /tmp/riaklo-proof-crash`. Expect `"exitCode": 0` and `[crash-lab:restore-snapshot]` stdout.

## Gotchas

- Never pass a test file path to `npm --prefix workers/mail-backend test -- <file>`; its script glob already matches `test/*.test.ts` and runs every file. Use the helper or `cd workers/mail-backend && node --test ...`.
- External attachments are stored as separate `att/` objects only when payload size is `>= 256 KiB` (`EXTERNAL_ATTACHMENT_BYTES`); smaller attachments stay inline and will not exercise `#112` attachment holds.
- Always pass `--test-force-exit` with `--require ../../tools/flush-test-output.cjs` when running Miniflare suites directly.
