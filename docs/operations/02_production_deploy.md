# Production deploy

> For maintainers with production access. Merging to `main` is a production release; read this before merging or changing the deploy pipeline.

## How a deploy happens

Every merge to `main` deploys production through [`.github/workflows/deploy-production.yml`](../../.github/workflows/deploy-production.yml). There is no switch, approval, staging run or wait: the push starts the workflow, which runs the D1 directory migrations first, then deploys `mail-observability`, `mail-backend` and `kofra-mail-web` (plus `mail-content` in the S3 phases), verifies the result, and posts a `deploy / production` commit status. The job runs in the `production` environment, whose only protection is a `main`-only branch policy, in the `mail-production` concurrency group (`cancel-in-progress: false` protects the running job; GitHub keeps only one pending run per group, see below). It refuses to deploy a commit that is no longer the tip of `main`, and it rolls back only the versions it installed if it fails.

A run that is queued behind a running deploy waits in a single pending slot, and a newer run in the group replaces the pending one. A sender deploy queued behind a pending production deploy can therefore replace it, and the replaced push never deploys. Recovery: a stale sender hand-off dispatches **Deploy production** on `main`, and you can run `workflow_dispatch` of **Deploy production** on `main` by hand at any time to redeploy main's tip.

The deploy does not wait for CI. The required checks gate the merge, not the deploy; no approving review is required. A deploy that finds the live release already at the commit uploads nothing, so a `workflow_dispatch` of **Deploy production** on `main` redeploys after a variable or secret change.

`MAIL_S3_PHASE` selects the phase: leave it unset for S2 (setting it to `s2` is rejected), or set `bootstrap` or `verified`. In S2, stage the staff inbox storage scope with access off first; every deploy checks that the staff mailbox stays in its configured scope.

### Database changes

A deploy cannot be undone by redeploying the previous commit once a migration has run, so migrations are expand/contract. In one release add the new table or column (with a `DEFAULT` if it is `NOT NULL`) and stop writing the old one; drop or rename the old one in a later release, once no code at the live release names it. While a release can still be rolled back, keep writing both the old and the new representation (backfill existing rows) until rollback to the old code is no longer needed; only then stop writing the old one.

The `Rollback-safe migrations` job in `Check` fails a pull request that drops or renames a table or column that code outside `migrations/` and docs still names, or that adds a `NOT NULL` column without a default. A reviewed exception takes a `-- rollback-safe: <reason>` comment on the statement. The checker detects only those cases: table or column drops, renames, and `NOT NULL` without `DEFAULT`. It does not see data changes such as `DELETE` or `UPDATE` of existing rows, so those need review and a written recovery step before merging.

### Rolling back

Watch errors and health after each deploy. To undo a bad release, merge a revert (it deploys like any change) or fix forward. A failed deploy already rolls itself back, but automatic rollback does not restore a backend whose Durable Object migration tag advanced: Durable Object migrations cannot be undone. In that case read the rollback log, then fix forward or merge a revert.

Drive saves roll back in a fixed order. A Mail release from before derived Drive save keys cannot replay a save whose reply was lost, and it misreads the save records later releases write. First merge and deploy a change that removes the `DRIVE` service binding from `apps/web/wrangler.jsonc`. The Save to Drive button goes away, and saves answer 501 without reading those records. Then merge the revert. To go forward, deploy the fixed release while the binding is still off, then add the binding back in a deploy of its own. A save younger than `idempotencyRetentionSeconds` whose reply was lost then returns its one file ([Mail API contract](../../contracts/mail-api/README.md)). If that deploy fails, its automatic rollback returns to a release that reads these records.

Fix the backend's duplicate check forward, and keep its stored keys and `mailbox_copy_*` tables. A release from before the `mailbox_copy_*` tables drops a new message that repeats the Message-ID and body of an earlier one, even if its subject differs. It also shows a resend again when a later release stored the first copy, even after the user deleted that copy for good. If it restores a mailbox, notes can link deleted mail to its deliveries until the fixed release opens that mailbox. The queue keeps delivering after a rollback. So pause it with `wrangler queues pause-delivery mail-deliver` before you merge a revert, or as soon as an automatic rollback returns to such a release. Confirm the deployed `mail-backend` version, deploy the fixed release, then run `wrangler queues resume-delivery mail-deliver`. A replay does not bring back a message that the older release dropped, because its delivery already has a receipt. Its raw object stays for 35 days. A receipt without a message is not proof of a loss, because resends and deleted mail leave one too. Compare the raw object of each such delivery with the stored messages.

### Previews

Instead of a staging environment, add the `preview` label to a same-repository pull request to deploy its web Worker to a throwaway `*.workers.dev` test site named `ts-kofra-mail-pr<N>-web` ([`mail-preview.yml`](../../.github/workflows/mail-preview.yml)). Removing the label or closing the pull request deletes it ([`mail-preview-cleanup.yml`](../../.github/workflows/mail-preview-cleanup.yml), with a daily retry). The hourly test-site sweep reads the `CLOUDFLARE_ACCOUNT_ID` account, so it backstops previews only if `PREVIEW_CLOUDFLARE_ACCOUNT_ID` names that same account. Previews never touch a production domain, route, database or queue. The preview job runs the pull request's own code with account credentials, so the `preview` environment's `PREVIEW_CLOUDFLARE_API_TOKEN` must be scoped to test sites only, never the production token.

`mail-send` never deploys from CI. The [Sender allow-list workflow](../../.github/workflows/sender-allowlist.yml), dispatched on `main` in `deploy` mode, is its only deployer. It requires a successful `Check` on the exact `main` commit, needs the repository variable `MAIL_DEPLOY=on` (a switch for this workflow only), and shares the `mail-production` slot. See [tools/sender-allowlist](../../tools/sender-allowlist/README.md).

### Check a test site

The hourly [test-site sweep](../../.github/workflows/test-site-sweep.yml) checks Worker custom domains and inventories Workers, D1 databases, R2 buckets and queues. It groups resources by site under `ts-kofra-mail-`. Keep R2 in the inventory. A web preview has no bucket, but `mail-backend` rejects mail without its `MAIL_STATE` binding, so a backend test site needs its own bucket.

The scheduled sweep uses the `production` environment's `CLOUDFLARE_API_TOKEN`, which also deploys and must keep its deploy access. Deploys succeed without R2 access. If the sweep stops with `GET r2/buckets failed (HTTP 403, code 10000)`, add only Workers R2 Storage Metadata Read on the `CLOUDFLARE_ACCOUNT_ID` account. Cloudflare [documents it for listing buckets](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/list/). Do not grant Workers R2 Storage Read, because it can also read the stored mail in `mail-state`. The sweep reads queues after R2, so it can still stop there. It has recovered only when a scheduled run on `main` exits 0 and prints `summary:`.

For a read-only inventory, substitute the site key in `python3 .github/scripts/test_site_sweep.py --project kofra-mail --only ts-kofra-mail-<key>`. A selector that includes a role must match an existing resource. Omit `--apply` and keep `TEST_SITE_SWEEP_APPLY` unset pending a separate deletion safety review.

To check that every listing can be read in full, run `python3 .github/scripts/test_site_sweep.py --project kofra-mail --inventory-check` with `CLOUDFLARE_ACCOUNT_ID` and a read-only `CLOUDFLARE_API_TOKEN`. The check sends only GET requests, refuses `--apply` and prints totals without resource names or IDs. It exits 0 when every listing completes, 1 when a listing fails or contradicts itself, and 2 when a test Worker has a custom domain.

A count alone cannot verify teardown. A provider can omit a Worker from a successful listing even while that Worker still exists. To verify a hosted site, keep the following evidence private.

1. Record the account and every expected resource type and ID from provisioning. Confirm the inventory and direct checks use that same account.
2. Before teardown, reconcile each expected ID with the listing and a direct read by ID. Investigate missing, unexpected or mismatched resources even if the counts agree.
3. After teardown, repeat the inventory and check every recorded ID directly, including IDs missing from the listing. Require a confirmed absence for each resource. A denied or ambiguous lookup leaves teardown unverified.

The deletion count includes only confirmed successes. A 404 can mean the resource was already absent. It leaves the deletion unconfirmed, as does an unexpected status or an ambiguous reply. A failed run can leave a site partly changed. Reconcile each ID before retrying.

A denied inventory request, inconsistent listing or unverifiable pull request state stops the sweep before cleanup. It reads one page beyond each D1 and queue listing. That page must be empty and agree with earlier replies. Queues can reset both totals to zero there if the previous pages already accounted for every row and page. Without evidence of a gap, a missing row can look like a shorter listing, including on a single reply, a final page or a first page with no reported page size.

## Merging

- Keep this repository outside auto-merge. Merge one change at a time: each merge deploys production, and the deploy queues behind the run in progress (one pending run per group; see above).
- Before merging, confirm the required checks and the reviews for the exact change. For a production data or schema change, make sure the migration is rollback-safe and write down how to undo it.
- After the merge, monitor errors and health. On a regression, merge a revert or fix forward.

## Approvals

Live sending, real sender allow-list promotion, the monthly sending ceiling, and a Cloudflare billing renewal day other than the first need launch approval. Production environment variables keep launch features off until then.

A tool that touches production prints only pass or fail results, never values.
