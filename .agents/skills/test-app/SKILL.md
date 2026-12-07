---
name: test-app
description: Run Riaklo Mail locally with seeded synthetic mail and verify a change in a real browser.
---

Run the local demo from the repository root after `make setup`:

```sh
npm exec -w @riaklo/mail-web -- svelte-kit sync
(cd apps/web && node tests/fixtures/mail-app.mjs)
```

Open the printed loopback URL. The demo seeds example messages through the inbound path; it has no live mailbox, sending, uploads or Drive. Add `--plain` to run without a content origin.

Walk the changed flow as a user in light and dark mode and at phone width. Stop the demo process you started when done. For a regression the Playwright suite should catch, run `npm run test:e2e -w @riaklo/mail-web -- <spec>` after `npm exec -- playwright install chromium`.

Report what you opened, what you did, and what you saw. Never point the demo at production data or real addresses.
