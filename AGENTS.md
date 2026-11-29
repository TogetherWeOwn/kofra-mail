# Working on kofra-mail

Read [README.md](README.md) for local setup and the [M3 outbound plan](docs/m3-outbound-plan.md)
before changing outbound mail. Use synthetic mail and test identities. Keep credentials, production
configuration values, private paths, internal identifiers, and personal names and addresses out of
public files, commits, pull requests, comments, and logs.

## Local verification

Use Node.js 24 or later. Install the root and backend dependencies when needed.

```sh
npm ci --ignore-scripts --no-audit --no-fund && npm ci --prefix workers/mail-backend --ignore-scripts --no-audit --no-fund
```

Run focused checks locally and leave full suites to [CI](.github/workflows/ci.yml). Use
`npm run check` for shared packages and web type checks, and
`npm --prefix workers/mail-backend run typecheck` for backend type checks. Stop any background test
servers or other processes you start. The `mail-backend-memory` CI job usually takes about eight
minutes and has a 15-minute timeout. Its result is required by `ci-ok`.

## Pull requests and review

- Open a PR against `main` with a Conventional Commits title. Use the organization PR template and
  record the risk tier and verification evidence in the attestation. Changes to `AGENTS.md` or
  `CLAUDE.md` are at least T1 and require an independent, fresh-context cross-model review.
- Require `ci-ok`, `gitleaks`, CodeQL, and the organization's `pr-standards` to pass on the reviewed
  head. Resolve every review thread, then squash-merge the reviewed head through the release gate
  below.
- If Sol's cyber filter interrupts a defensive MIME, parser, or authentication review once, retry
  that review with Claude Opus 5.5 (`claude-opus-5-5` on `claude-cliproxy`). Use medium effort for
  routine review and high effort for security-critical review. Select models and effort at runtime.

## Production releases

- `MAIL_DEPLOY=on` makes every merge to `main` a production release of `mail-backend` and
  `kofra-mail-web` through CI, plus `mail-content` in the S3 deployment phases. Production
  environment variables keep launch features off. The
  protected [Sender allow-list workflow](.github/workflows/sender-allowlist.yml), explicitly
  dispatched on `main` in deploy mode, is the only path that deploys `mail-send`.
- Keep this repository permanently outside T1/T2 auto-merge. Coordinate a single merge at a time.
  Before merging, wait for any active deploy-capable workflow run on `main` to finish and check
  again immediately before the squash merge.
- Complete the production release gate before merging. Verify required checks and tier reviews for
  the exact change, run the exact build in staging and pass its smoke checks, and resolve anything
  that would make recovery unsafe. Record the rollback path. For a production data or schema
  change, take a fresh backup, verify its restore on an isolated copy, and rehearse the rollback
  there. Get independent approval of the release plan and its evidence. Release through the
  protected workflow, monitor errors and health for at least 30 minutes, roll back on regression,
  and record the outcome.
- Keep live sending and real sender allow-list promotion gated on launch approval and the M3
  enablement prerequisites. Setting the monthly sending ceiling or choosing a Cloudflare billing
  renewal day other than the first also requires approval.
