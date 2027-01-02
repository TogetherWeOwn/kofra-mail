# Link storage recovery

Link storage recovery verifies that interrupting workspace link location changes, multipart link uploads, link object sweeping, or the bucket checks of web create and rotate leaves zero leaked S3 probe objects, open multipart uploads, or starved sweep queues.

## Sub-features

- `link-locations` covers `LinkStorageStore` create, credential rotation, KEK rewrap, and 2-phase delete claim healing.
- `link-uploads-sweep` covers `createLinkUpload`, `putLinkPart`, `completeLinkUpload`, `deleteLinkUpload`, and `sweepLinkObjects` across every write 1..N and double-crash.
- `link-check-cleanup` covers `checkLinkLocation` probe cleanup including ambiguous `CompleteMultipartUpload` failure.
- `link-probe-recovery` covers web create and rotate stopped after every write 1..N, then recovered from `link_probes` by the scheduled job.
- `link-sweep-fairness` verifies actively leased due rows cannot starve unleased due link objects.

## How to get to it (user POV)

- Run `verify-riaklo-mail.mjs drive --run-id links-01 --feature crash-links`.
- Run package unit tests via `npm test` (executes `packages/link-storage/test/*.test.ts`).

## Driving it with verify-riaklo-mail

Preconditions:

- Root and `workers/mail-backend` dependencies are installed.

- **Drive link storage and sweeper crash suite.** Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id links-01 --feature crash-links --evidence-dir /tmp/riaklo-proof-links`. Expect `"exitCode": 0`, `leaked_after_ambiguous_complete=0`, `target_state_after_sweep=deleted`, and `[crash-lab:links-sweeper]` with `counterexamples=0`.
- **Confirm proof artifact.** Check `/tmp/riaklo-proof-links/crash-links/crash-links.stdout.txt` and `crash-links.result.json`.

## Gotchas

- `link-storage-uploads-sweep` creates a `'deleted'` tombstone row whose retention lasts `max(idem_expires, now + 1 day)`; recovery sweeps must advance simulated time past tombstone expiry before comparing `link_objects` counts.
- Web create and rotate save a `link_probes` row before the first bucket write, so the scheduled job removes a killed check's probe. The operator CLI (`tools/link-storage-check/cli.ts`) has no D1 and saves no row. It removes its probe on SIGINT, SIGTERM and SIGHUP. After SIGKILL its next run does, because its probe names are fixed (`crash-link-storage-cli`). See `packages/link-storage/README.md`.
