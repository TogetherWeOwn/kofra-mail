# Observability and request lookup

> For maintainers with production access. How to find a request in the collector and how to turn collection on or off.

Mail web responses carry an `X-Request-Id` when they go through the application. API problems and HTML error pages repeat that reference. Cloudflare also returns a `CF-Ray` reference, including for errors served by Cloudflare.

Open **Workers & Pages → mail-observability → Observability** and filter by `requestId`. For a Ray reference, filter by `cfRay` with the data center suffix removed. The event and RPC span share the same request ID.

| Field | Meaning |
| --- | --- |
| `source` | `kofra-mail-web`, `mail-backend` or `mail-send` |
| `operation` | A fixed page, API, inbound email, queue or scheduled operation name |
| `requestId` | A generated UUID for the HTTP request or Worker invocation |
| `version` | The source Worker's Cloudflare version UUID |
| `durationMs` | Time to the web response headers or handler settlement |
| `outcome` | `ok`, `rejected`, `retry`, `failed` or `disabled` |
| `status`, `cfRay` | Web response status and normalized Ray ID when available |

Collection runs through a private RPC entrypoint with no routes, public hostname, storage or outbound bindings. Cloudflare can attach URL paths, email envelopes and storage identifiers to automatic telemetry. Mail processing Workers keep native Logs and Traces disabled and forward only the fields above. The collector records the operation duration as an attribute on its own RPC span. Each queue batch or retry has a fresh reference.

## Turning collection on and off

`MAIL_OBSERVABILITY_ENABLED` defaults to `off`. Set it to `on` in the production environment for a reviewed release. The protected CI deploy configures the collector before the backend and web. Converge the sender via the protected Sender allow-list dispatch after confirming the approved sender list is unchanged. Sender error counts remain available in Analytics Engine independently of collection.

Verify the collector's Logs and Traces settings and confirm native collection is off on all three source Workers. Use a synthetic web request with markers in the path and query, a scheduled backend invocation, and a synthetic sender queue item with live sending disabled. Check the retained events and spans for matching request IDs and zero restricted-field or marker matches. Record only counts and results. The sender probe must require no live sender and leave its allow-list and feature flag unchanged.

To disable collection, unset `MAIL_OBSERVABILITY_ENABLED` and run the protected CI and sender deployments on the reviewed main commit. Verify that the reporting bindings are absent and both Logs and Traces are disabled.
