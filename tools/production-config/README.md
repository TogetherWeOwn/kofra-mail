# Production configuration generator

The checked-in Wrangler files are templates, not deployment configs. Generate the production configs locally with Node 24 after installing the locked dependencies:

```sh
node tools/production-config/cli.mjs backend web
```

Targets are `backend`, `send`, `web`, `content` and `observability`. Each gets a private `wrangler.production.generated.json` next to its template. Nothing is deployed and no Cloudflare API is called. Inputs are configuration variables only; the generator refuses Worker secrets, placeholders and inconsistent flags, and its error names the problem.

`workers/mail-backend/wrangler.do-migrations.json` is production config: give it the same general and security review as a Wrangler file.
