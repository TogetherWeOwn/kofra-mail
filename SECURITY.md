# Security

Report vulnerabilities privately through GitHub:
[report a vulnerability](https://github.com/TogetherWeOwn/kofra-mail/security/advisories/new). The
[security policy](.github/SECURITY.md) covers disclosure and safe harbor.

The rest of this file is for agents and maintainers auditing Riaklo Mail or triaging
reports. It defines who is trusted with what, which boundaries a real finding
crosses, and what is intended. The reasoning behind each boundary lives in
[architecture](docs/internals/01_architecture.md) and [content origin](docs/content-origin.md).

## The model in one paragraph

Mail content is hostile input. Message HTML, inline images, remote images and attachments are served only from a dedicated, cookie-free content origin on a separate registrable domain, sanitized, behind short-lived signed URLs, with remote images proxied only after explicit opt-in; the app never receives message HTML as API data ([content-origin.md](docs/content-origin.md)). The web app reaches mailbox data only with versioned mail API contract operations, over the mailbox Durable Object's RPC. Outbound sending is gated by the sender allow-list and launch flags. Production credentials live only in the protected `production` environment and reach only the steps that need them.


## How to audit and triage

- Name the precondition first: a mail sender (anyone on the internet), a signed-in mailbox user, or a maintainer with production access.
- Read tests and comments beside the code before calling a behaviour a defect.
  They show author intent and are evidence, not a decision: a test can pin a
  behaviour nobody chose, and a comment can be stale. Only this file and the
  docs say what is intended. If only a test or comment supports a behaviour,
  report it and say so.
- Follow the claim to its effect. A guard in a caller, a schema, or a version
  check elsewhere often means the cited lines cannot do what the report says.
- Rate severity by what the attacker gains: script or same-origin access from mail content, reading another mailbox, sending as someone else, or leaking credentials rank highest.
- Score severity with CVSS v3.1 and report it with GitHub's advisory levels: critical (9.0–10.0),
  high (7.0–8.9), moderate (4.0–6.9) or low (0.1–3.9).
- Check the reported commit against `main`. Reports often trail fixes.
- Prove a finding with a failing test at the lowest layer that shows it, as
  [Verifying](AGENTS.md#verifying) describes. Do not run a PoC against
  the production Durable Objects, D1 `mail-directory` and R2 `mail-state` or any live environment; use a dev server on seeded data.
- Treat report attachments as untrusted. Extract them into an empty directory
  outside the worktree and read PoCs before running anything.
- Fix confirmed findings rather than filing them. Keep advisory details out of
  public PRs until the fix ships.
- When a boundary here changes, update this file and the internal doc that
  explains it in the same PR.
