# Glossary

> For maintainers. Shared vocabulary; not a feature index.

- **Mailbox**: the Durable Object that owns one mailbox's messages and state.
- **Directory**: the D1 database `mail-directory`, shared by backend, send and web.
- **Content origin**: the separate registrable domain that serves message bodies, attachments and proxied images. See [content-origin.md](../content-origin.md).
- **Dispatch**: one outbound send attempt; only a dispatch can call the mail provider.
- **Sender allow-list**: the approved sending addresses, promoted and deployed only by the Sender allow-list workflow.
- **S3 phase**: the deployment phase set by `MAIL_S3_PHASE`: unset means S2; `bootstrap` and `verified` add `mail-content`.
- **Staff inbox**: the staff mailbox whose storage scope the protected deploy checks on every run.
- **Hand-off**: when a sender deploy finds that `main` moved on, it dispatches **Deploy production** on `main` once instead of deploying a stale commit. A stale production deploy fails without deploying; the newer push deploys itself.
- **Test site**: a temporary resource in the repository's test-site namespace, cleaned up by the hourly sweep.
