# Production deploy

> For maintainers with production access. Merging to `main` is a production release; read this before merging or changing the deploy pipeline.

## How a deploy happens

With the repository variable `MAIL_DEPLOY=on`, every push to `main` whose `Check` passes deploys production through the `deploy-gate` and `deploy` jobs in `.github/workflows/ci.yml`: the D1 directory migrations apply first, then `mail-observability`, `mail-backend` and `kofra-mail-web` deploy, plus `mail-content` in the S3 phases. A failing `Check` means no deploy. The deploy job runs in the `production` environment and the `mail-production` concurrency group, rechecks that the commit is still the tip of `main` before any provider call, and rolls back only the versions it installed if it fails. When `main` has moved on, it hands off once to fresh CI on `main` instead of deploying a stale commit.

`MAIL_S3_PHASE` selects the phase: leave it unset for S2 (setting it to `s2` is rejected), or set `bootstrap` or `verified`. In S2, stage the staff inbox storage scope with access off first; every deploy checks that the staff mailbox stays in its configured scope.

`mail-send` never deploys from CI. The [Sender allow-list workflow](../../.github/workflows/sender-allowlist.yml), dispatched on `main` in `deploy` mode, is its only deployer. It requires a successful `Check` on the exact `main` commit and shares the `mail-production` slot. See [tools/sender-allowlist](../../tools/sender-allowlist/README.md).

The hourly [test-site sweep](../../.github/workflows/test-site-sweep.yml) inventories only resources in the repository's test-site namespace. Enable deletion with `TEST_SITE_SWEEP_APPLY=on` after the protected inventory succeeds.

## Merging

- Keep this repository outside auto-merge. Merge one change at a time. Before merging, wait for any active deploy-capable workflow run on `main` to finish, and check again immediately before the squash merge.
- Complete the release gate first: verify the required checks and reviews for the exact change, run the exact build in staging and pass its smoke checks, and resolve anything that would make recovery unsafe. Record the rollback path.
- For a production data or schema change, take a fresh backup, verify its restore on an isolated copy, and rehearse the rollback there.
- Get independent approval of the release plan and its evidence. After the merge, monitor errors and health for at least 30 minutes, roll back on regression, and record the outcome.

## Approvals

Live sending, real sender allow-list promotion, the monthly sending ceiling, and a Cloudflare billing renewal day other than the first need launch approval. Production environment variables keep launch features off until then.
