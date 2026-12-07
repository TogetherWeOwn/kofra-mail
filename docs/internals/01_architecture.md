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

Per-mailbox data lives in SQLite-backed Durable Objects (`Mailbox`, `Sweeper`, `SendQuota`) hosted by `mail-backend`. The D1 database `mail-directory` holds the shared directory; its migrations live in `workers/mail-backend/migrations`. R2 `mail-state` and the `mail-deliver` and `send` queues (each with a dead-letter queue) complete the storage. There is no Postgres or Hyperdrive.

Deployed resource names keep their `kofra-mail` names even though the product is Riaklo Mail. Renaming a Worker script that owns Durable Object data loses that data, so a deployed name changes only through its own cut-over.

Durable Object migrations are append-only: `workers/mail-backend/wrangler.do-migrations.json` is the reviewed baseline, and a test compares it against the pull request's base commit.

## Trust boundaries

- **Content origin.** Message HTML, inline images, remote images and attachment bytes never run or render on the app's origin. They are served from a dedicated, cookie-free registrable domain. The full design is in [content-origin.md](../content-origin.md).
- **API contract.** The web app and backend speak only through [`contracts/mail-api`](../../contracts/mail-api/README.md); the fake, the backend and the browser client all implement the same `MailService`.
- **Outbound mail.** Only a dispatch can call the provider, and `mail-send` deploys only through the protected sender allow-list workflow. The design is in [m3-outbound-plan.md](../m3-outbound-plan.md).
- **Launch flags.** Production environment variables keep launch features off (`MAIL_*_ENABLED`). Enabling live sending, the sender allow-list or the monthly sending ceiling needs launch approval.
