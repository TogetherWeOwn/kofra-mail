# Link storage recovery

Link storage recovery verifies that interrupting workspace link location changes, multipart link uploads, link object sweeping, or bucket capability checks leaves zero leaked S3 probe objects, open multipart uploads, or starved sweep queues.

## Sub-features

- `link-locations` covers `LinkStorageStore` create, credential rotation, KEK rewrap, and 2-phase delete claim healing.
- `link-uploads-sweep` covers `createLinkUpload`, `putLinkPart`, `completeLinkUpload`, `deleteLinkUpload`, and `sweepLinkObjects` across every write 1..N and double-crash.
- `link-check-cleanup` covers `checkLinkLocation` probe cleanup including ambiguous `CompleteMultipartUpload` failure.
- `link-sweep-fairness` verifies actively leased due rows cannot starve unleased due link objects.

## How to get to it (user POV)

- Run `verify-kofra-mail.mjs drive --run-id links-01 --feature crash-links`.
- Run package unit tests via `npm test` (executes `packages/link-storage/test/*.test.ts`).

## Driving it with verify-kofra-mail

Preconditions:

- Root and `workers/mail-backend` dependencies are installed.

- **Drive link storage and sweeper crash suite.** Run `.agents/skills/verify-kofra-mail/helpers/verify-kofra-mail.mjs drive --run-id links-01 --feature crash-links --evidence-dir /tmp/kofra-proof-links`. Expect `"exitCode": 0`, `leaked_after_ambiguous_complete=0`, `target_state_after_sweep=deleted`, and `[crash-lab:links-sweeper]` with `counterexamples=0`.
- **Confirm proof artifact.** Check `/tmp/kofra-proof-links/crash-links/crash-links.stdout.txt` and `crash-links.result.json`.

## Gotchas

- `link-storage-uploads-sweep` creates a `'deleted'` tombstone row whose retention lasts `max(idem_expires, now + 1 day)`; recovery sweeps must advance simulated time past tombstone expiry before comparing `link_objects` counts.
- `checkLinkLocation` runs in stateless operator checks without D1, so an abrupt process crash mid-check still cannot persist a recovery record; only in-process ambiguous S3 errors are cleaned up in `finally`.
