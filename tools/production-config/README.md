# Production configuration generator

The checked-in Wrangler files are templates, not deployment configs. Generate
config files locally with Node 24 after installing the locked dependencies:

```sh
node tools/production-config/cli.mjs backend web
```

Add `content` only when its production dependencies are available. `send` is
an independent target for the sender allow-list tool; the generator never adds
an `EMAIL` binding. Each selected target gets a private
`wrangler.production.generated.json` next to its template so relative entry,
asset and migration paths still resolve. The generator refuses to overwrite an
existing output. Nothing is deployed, and no Cloudflare API is called.

- Supply `CLOUDFLARE_D1_DATABASE_ID` for backend, web and send. Supply
  `MAIL_RATE_NAMESPACE_IDS` for web: a JSON object keyed by the seven
  `MAIL_RATE_*` binding names in the web template. Namespace IDs must be positive
  integers and distinct, including `LINK_FLOOD_NAMESPACE_ID` when supplied. The
  Cloudflare [binding docs](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
  require uniqueness within the account; the generator checks only the IDs it
  receives. The [Workers pricing page](https://developers.cloudflare.com/workers/platform/pricing/)
  lists request and CPU pricing, not a separate per-namespace charge.
- Feature flags default to `off`; a supplied flag must be exactly `on` or `off`.
  Sending requires the backend and all three send quotas. Content requires a
  separate HTTPS `MAIL_CONTENT_ORIGIN`; the content Worker also needs the five
  `CONTENT_*` proxy host settings, its read-only S3 endpoint, and a flood
  namespace when enabled. Web omits `MAIL_CONTENT` while content is off. Sending
  cannot enable new file links unless content serving is on.
- A supplied `LINK_HOST` is checked by the link-storage tool's local host
  validator. It requires `LINK_HOSTS`, the separate content origin, and either
  a separate link domain or the explicit shared-domain override. The generator
  warns on every use of that override. Connectivity and credential-role checks
  belong to the separate link-storage tool, not this generator.
- Pass only configuration variables, not Worker secrets or deployment API
  credentials. Output logs contain target names and fixed verdicts, not input
  values. Empty GitHub environment variables are treated as unset.

`workers/mail-backend/wrangler.do-migrations.json` is a sensitive production
config and needs the same general and security review as the Wrangler
configuration. Append each new additive migration to both the backend template
and that baseline in the same PR. CI checks the baseline against the Git base:
existing entries cannot be changed, removed, or reordered. Deploy automation
must also verify the running backend's `migration_tag` against this baseline
before uploading a version. The generator does not query Cloudflare.

`npm test` includes the credential-free acceptance suite.
