# Mail backend

Run from this directory with Node 24:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run test:memory
```

`test:memory` measures the parser's peak memory on 25 MiB messages, each in its own process, on the index path and the viewing path. To print the peaks without the 64 MiB assertion, run `node --expose-gc test/fixtures/parse-mail-memory.ts <case> [--view] --report-only`.

The Worker does nothing unless `MAIL_BACKEND_ENABLED=on`. The send path, file links, restore and the sweeper each have their own flag. The [outbound plan](../../docs/m3-outbound-plan.md) holds the send path's design, and [link storage](../../packages/link-storage/README.md) holds storage configuration.

## Constraints outside the code

- **Backups.** No storage lifecycle rule may expire anything a live manifest references, or any object under `journal/`. The mailbox deletes superseded backup generations itself, after it confirms a newer manifest.
- **Alerts.** The alert receiver must accept the `mail:*` sources at its bound entrypoint. Verify the SMTP status that Worker exceptions return before you enable live ingress.
- **Recipient lookup** lowercases the local part and strips a `+` tag. It does no Unicode case folding and is not full SMTP address validation.
- **Quota.** `mail-backend` and `mail-send` must resolve the same `account` `SendQuota` object. Never create one per mailbox. Use distinct `MAIL_ENVIRONMENT` names if deployments share an alert endpoint, because the alert idempotency key includes it.
- **File links.** Remove a host from `LINK_HOSTS` only once no link on it can still be live and no unfinished send uses it. Links keep the host they were sent with, so a host with never-expiring links stays listed until those links are revoked. Before turning admission on (`MAIL_FILE_LINKS_ENABLED`), configure the sweeper, verify the link host and provider, and bind and verify a dedicated `MAIL_RATE_LINK_PARTS` limiter with a 60-second period in mail-web. `tools/limiter-verify` does not check that bucket. To stop new uploads, turn off admission and keep `MAIL_FILE_LINK_SWEEP_ENABLED=on` and the write credentials, so existing objects can still be retired.
- **Link storage checks.** The cron also removes what a stopped storage check left in a bucket ([how](../../packages/link-storage/README.md#cleaning-up-after-a-stopped-check)). It ignores the file link flags and needs `LINK_CRED_KEK`.

## Restoring a mailbox

Restore needs `MAIL_BACKEND_ENABLED` and `MAIL_RECOVERY_ENABLED` both `on` and an empty target. The RPC rejects a mailbox that is already `ready`. It restores metadata from the snapshot and deltas, then replays retained completed deliveries past the manifest cursor, in resumable alarm slices. If the manifest is missing and completed deliveries exist, the mailbox enters `missing`. Rebuild it from the retained deliveries with `restoreFromBackup(workspaceId, mailboxId, true)`.

## Operator entrypoints

- `MailAdmin.redriveDelivery(id)` returns a failed inbound delivery to pending with a fresh attempt budget and reset window.
- `MailAdmin.revokeFileLink({ linkId } | { tokenHash })` revokes a reported file link.
- `MailAdmin.rewrapLinkCredentials` and `linkCredentialKeyVersions` drive a KEK rotation ([link storage](../../packages/link-storage/README.md#rotating-the-kek)).
- The sweeper's `rearm()` restores missing alarms for older ledgers.

## Quota configuration

Set `MAIL_SEND_DAILY_QUOTA` to the account's daily recipient quota (the gate takes 80%, rounded down), `MAIL_SEND_MONTHLY_CEILING` to the approved recipient ceiling, and `MAIL_SEND_DAILY_RESET_UTC` to the measured UTC reset as `HH:MM`. The monthly counter rolls at that time on the first. Admission covers the whole recipient batch, so a batch larger than an empty period's ceiling stays delayed until the ceiling is raised.
