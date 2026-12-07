# Riaklo Mail

Riaklo Mail is a SvelteKit webmail app built for Cloudflare Workers. The local demo seeds example messages through the inbound path and serves them from a mailbox Durable Object over HTTP. It does not connect to a live mailbox. Local data is discarded when the demo process exits.

## Run locally

Use Node.js 24 and npm. From the repository root:

```sh
npm ci --ignore-scripts
npm ci --prefix workers/mail-backend --ignore-scripts
npm exec -w @riaklo/mail-web -- svelte-kit sync
(cd apps/web && node tests/fixtures/mail-app.mjs)
```

Open the printed loopback URL and select “Floor plan revisions.” Images are blocked until you choose **Show images**. The isolated content fixture renders escaped text and one local test image; it does not proxy external requests. Add `--plain` to try the reader with no content origin configured.

The app uses [`contracts/mail-api`](contracts/mail-api/README.md) over `/api/v1`. The local API uses a loopback-only session fixture; the shipped app has no session provider or enabled API. Sending, local uploads, and Drive are not available in the demo. Expired Spam and Trash are hidden from mailbox reads and content downloads; the local API does not reclaim their storage.

## Content isolation

Use a dedicated, credential-free HTTPS site for real content, on a different registrable domain from the app and any storage or account services. The loopback HTTP exception is only for development with distinct loopback hosts. The app checks the frame origin, applies `frame-src`, and grants neither scripts nor same-origin access in the frame. It never receives message HTML as API data. The content service must sanitize HTML, authorize short-lived body URLs, prohibit direct remote image loads with its own CSP, and supply proxy URLs only after explicit opt-in. Those service features are not implemented here.


## Documentation

- [Architecture](./docs/internals/01_architecture.md)
- [Content origin design](./docs/content-origin.md)
- [Mail API contract](./contracts/mail-api/README.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/TogetherWeOwn/kofra-mail/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to TWO Gaming LLC's trademarks, branding, or trade dress, including the **Riaklo Mail** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on Riaklo Mail's source code:

- **Use your own branding.** Replace the Riaklo Mail name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the Riaklo Mail name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by TWO Gaming LLC

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of Riaklo Mail when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
