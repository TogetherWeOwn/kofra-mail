# Architecture

> For maintainers. Durable decisions and trust boundaries; the code holds the details.

## Workers

Riaklo Mail runs as Cloudflare Workers:

- `kofra-mail-web` (`apps/web`): the SvelteKit app and `/api/v1`.
- `mail-backend` (`workers/mail-backend`): inbound mail, the mailbox Durable Objects, the D1 directory and the per-minute cron.
- `mail-send` (`workers/mail-send`): outbound delivery from the `send` queue. It has no HTTP route.
- `mail-content` (`workers/mail-content`): the isolated content origin for formatted bodies, attachments and the remote-image proxy.
- `mail-observability` (`workers/mail-observability`): a private collector with no routes. See [01_observability.md](../operations/01_observability.md).

## Data

Per-mailbox data lives in SQLite-backed Durable Objects hosted by `mail-backend`. The D1 database `mail-directory` holds the shared directory. R2 `mail-state` and the queues complete the storage. There is no Postgres or Hyperdrive.

Deployed resource names keep their `kofra-mail` names even though the product is Riaklo Mail. Renaming a Worker script that owns Durable Object data loses that data, so a deployed name changes only through its own cut-over.

## Trust boundaries

- **Content origin.** Message HTML, inline images, remote images and attachment bytes never run or render on the app's origin. They are served from a dedicated, cookie-free registrable domain. The full design is in [content-origin.md](../content-origin.md).
- **API contract.** The web app reaches mailbox data only with [`contracts/mail-api`](../../contracts/mail-api/README.md) operations, over the `Mailbox` Durable Object's `mailApi` RPC, and the conformance suite runs the same cases against the fake and the backend. `apps/web` also imports four `mail-backend` helpers directly; that exception should not grow.
- **Outbound mail.** Only a dispatch can call the provider, and `mail-send` deploys only through the protected sender allow-list workflow. The design is in [m3-outbound-plan.md](../m3-outbound-plan.md).
- **Launch flags.** Production environment variables keep launch features off (`MAIL_*_ENABLED`). Enabling live sending, the sender allow-list or the monthly sending ceiling needs launch approval.
