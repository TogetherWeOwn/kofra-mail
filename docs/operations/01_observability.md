# Observability and request lookup

> For maintainers with production access. How to find a request in the collector and how to turn collection on or off.

Mail web responses carry an `X-Request-Id` when they go through the application. API problems and HTML error pages repeat that reference. Cloudflare also returns a `CF-Ray` reference, including for errors served by Cloudflare.

Open **Workers & Pages → mail-observability → Observability** and filter by `requestId`. For a Ray reference, filter by `cfRay` with the data center suffix removed. The event and RPC span share the same request ID.

The event fields are the `MailObservation` type in [observability.ts](../../packages/mail-core/src/observability.ts).

Collection runs through a private RPC entrypoint with no routes, public hostname, storage or outbound bindings. Cloudflare can attach URL paths, email envelopes and storage identifiers to automatic telemetry. Mail processing Workers keep native Logs and Traces disabled and forward only the fields above. The collector records the operation duration as an attribute on its own RPC span. Each queue batch or retry has a fresh reference.

## Workers Issues

The production templates enable [Workers Issues](https://developers.cloudflare.com/workers/observability/issues/) on web, backend, sender and the private collector. Leave `MAIL_OBSERVABILITY_ENABLED` unset for Issues alone. The collector then receives no forwarded events.

Cloudflare groups occurrences per Worker. [Issue details](https://developers.cloudflare.com/workers/observability/issues/investigate/) can include the invocation, request path, version, exception message and stack. Detection includes uncaught errors, failed invocations, returned 5xx responses and error logs (including logged errors or stacks). There is no documented switch to redact paths. In [the synthetic check on #258](https://github.com/TogetherWeOwn/riaklo-mail/issues/258), the path survived, the query did not, and three repeated failures produced one issue and one report. Recheck that behavior on release.

### Entry points

The [production web entry](../../apps/web/production_worker.js) exports only `fetch`. Matching static assets are served first. The [path check](../../apps/web/src/lib/server/production-fetch.ts) precedes SvelteKit and its asset fallback. Every method, including HEAD and unsupported methods, passes the same check.

| Web surface | Production paths |
| --- | --- |
| App and framework | `/`, `/__data.json`, `/__route.js`, `/_app/routes/__route.js` |
| Staff reads (GET) | `/api/v1/session`, `/api/v1/views`, `/api/v1/threads`, `/api/v1/thread?threadId=…`, `/api/v1/labels`, `/api/staff/attachment?messageId=…&part=…` |
| Staff writes | POST `/api/v1/threads/update` and `/api/v1/labels`, PATCH or DELETE `/api/v1/label?labelId=…` |
| All other paths | 404 before dispatch, including asset misses, old staff URLs and the loopback API's parameterized routes. Reload open staff tabs after release. |

Missing bindings on valid operations still return 503. An exception escaping the adapter becomes `mail_web_fetch_failed`. Keep IDs out of paths when adding a route, and test the deployed entry as well as the handler.

The [backend entry](../../workers/mail-backend/src/entry.ts) has no HTTP route. These are its incoming events and RPCs. The `send` queue is outbound here.

| Surface | Events or methods |
| --- | --- |
| Default Worker | Inbound email, queue batches for `mail-deliver` and `mail-deliver-dlq` (also unexpected queue failures), scheduled reconciliation every minute |
| Mailbox | Alarm, `claimSend`, `markSend`, `authorizeDispatch`, `sendRequest`, `recordResult`, `delaySend`, `abandonClaim`, `recordSendEvent`, `recordStoredResults`, `linkObjectDisposition`, `fileLinkTarget`, `chargeFileLink`, `operatorRevokeLink`, `mailApi`, `contentRecord`, `mailContent`, `deliver`, `setLabel`, `setSetting`, `setFlags`, `restoreFromBackup` |
| Sweeper | Alarm, `register`, `hold`, `holdProvisional`, `confirm`, `release`, `releaseTombstoned`, `registerSend`, `releaseSend`, `rearm` |
| SendQuota | Alarm, `reserve`, `confirm`, `release`, `resetAt` |
| MailAdmin | `redriveDelivery`, `rearmSweeper`, `rewrapLinkCredentials`, `revokeFileLink`, `linkCredentialKeyVersions` |
| ContentLookup | `mailboxOwner`, `messageRecord` and its returned `reportViewRefusal` callback, `linkReadCredential`, `fileLink`, `chargeFileLink`, `reportViewRefusal`, `reportFileLink` |
| LinkUsage | `inUse` |

[Stored JSON decoding](../../workers/mail-backend/src/failures.ts) drops parser text, stack and cause at the read. Escaping errors become fresh fixed codes. This includes constructors, mailbox alarm adoption and deferred upload release. Barrier wakeups and partial failures log only categories or counts. Keep retry decisions inside the boundary and never log the original exception.

### Release and reversal

1. Establish a safe rollback version first. Land and [deploy](02_production_deploy.md) the path and exception protections with web and backend Issues still off. Then land and deploy the activation change. Each release needs its own green main tip. Two commits in one deployment leave the old unsafe version as the automatic rollback target. Follow the [sender release order](02_production_deploy.md#release-the-sender) if shared code changes its bundle.
2. Check both served versions and the Issues setting on all four Workers. Verify unchanged Logs, Traces, tails and collector forwarding. Leave sending and the allow-list unchanged.
3. With synthetic fixtures only, repeat a new failure three times per Worker. Check one grouped issue and one new report per distinct failure with the expected version and occurrence count. Inspect request details, messages, stacks and the delivered report for any marker, mail, address or customer ID. Record only counts and results on #258. Never damage live records or remove production bindings to trigger an error.
4. To disable web and backend Issues, revert only activation (both settings and generator expectations), deploy and verify both settings are off before restoring older code. Manual and automatic version rollbacks leave Issues settings in place.

## Turning collection on and off

`MAIL_OBSERVABILITY_ENABLED` defaults to `off`. Set it to `on` in the production environment for a reviewed release. The protected CI deploy configures the collector before the backend and web. Converge the sender via the protected Sender allow-list dispatch after confirming the approved sender list is unchanged. Sender error counts remain available in Analytics Engine independently of collection.

Verify the collector's Logs and Traces settings and confirm native collection is off on all three source Workers. Use a synthetic web request with markers in the path and query, a scheduled backend invocation, and a synthetic sender queue item with live sending disabled. Check the retained events and spans for matching request IDs and zero restricted-field or marker matches. Record only counts and results. The sender probe must require no live sender and leave its allow-list and feature flag unchanged.

To disable collection, unset `MAIL_OBSERVABILITY_ENABLED` and run the protected CI and sender deployments on the reviewed main commit. Verify that the reporting bindings are absent and both Logs and Traces are disabled.
