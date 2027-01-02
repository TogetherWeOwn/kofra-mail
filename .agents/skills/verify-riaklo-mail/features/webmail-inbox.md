# Webmail inbox

Webmail inbox lets a signed-in user inspect synthetic conversations, toggle stars, move messages between inbox, archive, and trash, search mail, and confirm changes in a second read-only view.

## Sub-features

- `inbox-load` serves the seeded Inbox view and session metadata on loopback.
- `inbox-star` toggles a thread star with CSRF protection and confirms it in the `Starred` view.
- `inbox-move-delete` archives, moves back to Inbox, deletes to Trash, and restores a thread.
- `inbox-search` filters synthetic mail via the `Search mail` searchbox.

## How to get to it (user POV)

- Open the loopback URL printed by `verify-riaklo-mail.mjs launch` in a browser and click conversations in `Inbox`.
- Send authenticated same-origin requests to `/api/v1/session`, `/api/v1/threads`, and `/api/v1/threads/update`.
- Run the Playwright end-to-end suite (`npm run test:e2e -w @riaklo/mail-web -- tests/mail.spec.ts`).

## Driving it with verify-riaklo-mail

Preconditions:

- Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs launch --run-id web-01 --evidence-dir /tmp/riaklo-proof-web-01`.
- Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs doctor --run-id web-01` and confirm `"ok": true`.

- **Drive inbox star and second-view confirmation.** Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs drive --run-id web-01 --feature webmail-inbox`. Expect JSON with `"confirmedInStarredView": true`, `"restoredToOriginal": true`, and `"inboxThreadCount" >= 1`, plus saved proof files `webmail-inbox.proof.json` and `inbox.html`.
- **Drive browser flows (optional full UI pass).** Run `npm run test:e2e -w @riaklo/mail-web -- tests/mail.spec.ts`. Expect Playwright assertions to pass using accessible names `heading "Inbox"`, `button "Archive"`, `button "Move to Inbox"`, `button "Delete"`, and `searchbox "Search mail"`.
- **Clean up instance.** Run `.agents/skills/verify-riaklo-mail/helpers/verify-riaklo-mail.mjs cleanup --run-id web-01`. Expect `"cleaned": true` and `webmail-inbox/webmail-inbox.proof.json` listed in `preservedFiles`.

## Gotchas

- `apps/web/tests/fixtures/mail-app.mjs` without flags seeds inbound mail only; pass `--flags "--sending --draft-uploads --real-content --file-links"` when verifying sending, draft uploads, or file links.
- State-changing `/api/v1/*` requests require both `origin` matching the loopback URL and `x-csrf-token` from `/api/v1/session`.
- Leaving a stale `mail-app.mjs` process alive leaks a background workerd process; always run `cleanup --run-id <id>`.
