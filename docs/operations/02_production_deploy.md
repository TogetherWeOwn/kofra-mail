# Production deploy

> For maintainers with production access. Merging to `main` releases nothing; a production release is a manual run. Read this before you start one or change the deploy pipeline.

## How a deploy happens

Once the `Check` of the head of `main` is green, tag that commit and start a deploy on the tag:

```sh
tag=production-$(date -u +%Y%m%d-%H%M%S)
gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$tag" -f sha="$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha)"
gh workflow run deploy-production.yml --ref "$tag"
```

The `production` environment gives its secrets only to a run on a `production-*` tag, and only the release app and organization owners can make or move one. So a run on `main`, also an old one that starts late, gets none of them.

No push, schedule or other event starts [`.github/workflows/deploy-production.yml`](../../.github/workflows/deploy-production.yml). There is no approval and no staging run. `.github/scripts/release-gate.sh` runs before the job reads a secret and stops the run when `main` has moved on or its `Check` has not passed. Tag the new head and start again then; a rerun keeps the old commit. The workflow runs the D1 directory migrations first, then deploys `mail-observability`, `mail-backend` and `kofra-mail-web` (plus `mail-content` in the S3 phases), verifies the result, and posts a `deploy / production` commit status. The job runs in the `production` environment, whose only protection is that it admits `production-*` tags alone, in the `mail-production` concurrency group (`cancel-in-progress: false` protects the running job; GitHub keeps only one pending run per group, see below). It refuses to deploy a commit that is no longer the tip of `main`, and it rolls back only the versions it installed if it fails.

A run that is queued behind a running deploy waits in a single pending slot, and a newer run in the group replaces the pending one. A sender deploy queued behind a pending production deploy can therefore replace it, and the replaced deploy never runs. Start **Deploy production** again then, on a tag of the head of `main`.

The deploy does not wait for CI: it stops when `Check` on the commit has not passed yet. No approving review is required. A deploy that finds the live release already at the commit uploads nothing, so a new run of **Deploy production** on the same tag redeploys after a variable or secret change.

`MAIL_S3_PHASE` selects the phase: leave it unset for S2 (setting it to `s2` is rejected), or set `bootstrap` or `verified`. In S2, stage the staff inbox storage scope with access off first; every deploy checks that the staff mailbox stays in its configured scope.

### Database changes

A deploy cannot be undone by redeploying the previous commit once a migration has run, so a migration only adds. In one release add the new table or column (with a `DEFAULT` if it is `NOT NULL`). While a release can still be rolled back, keep writing both the old and the new representation (backfill existing rows) until rollback to the old code is no longer needed; only then stop writing the old one. The old table or column then stays unused: the deploy refuses every migration file that contains the word `DROP` or `RENAME`, also in a comment, and a `-- rollback-safe:` comment does not change that. Replace a rename: add the new name and move the code to it.

The `Rollback-safe migrations` job in CI compares a pull request with `main` and only warns, because `main` can be ahead of production. It reports a changed, renamed or removed migration, a dropped or renamed table or column that code outside `migrations/` and docs still names, and a `NOT NULL` column without a default. A reviewed exception for a `NOT NULL` column takes a `-- rollback-safe: <reason>` comment on the statement. The check does not see data changes such as `DELETE` or `UPDATE` of existing rows, so those need review and a written recovery step before merging.

A deploy ships every merge since the live release. So before it changes anything, `scripts/shared-check live-base` asks two questions. Cloudflare says which commit `mail-backend` and `kofra-mail-web` serve, also after a rollback by hand, and D1 says which migrations it has. The same check then runs on the pending migrations, with the serving code and with the new code, and here a finding stops the deploy. It also stops when a pending `CREATE ... IF NOT EXISTS` would be skipped because the name is taken, or when production gives no clear answer. `mail-observability` and `mail-content` have no database, so it does not ask about them.

The check runs from this checkout and uses its first-parent history of `main`. Each database-bound Worker must serve one version at 100% and that version must point to a commit in the checkout. The D1 ledger must be an exact prefix of the migrations at HEAD. A missing ledger is accepted only when the database has no application schema objects. After a Worker rollback, D1 can still contain migrations from newer commits. The check verifies the applied files against history and scans only the suffix D1 has yet to apply.

The `mail-production` concurrency group serializes participating GitHub Actions jobs. The live-base check reads the serving Workers, D1 ledger, and schema before the apply step. Apply rechecks the tip of `main`, checks the ledger prefix before running pending migrations, and checks for a complete ledger afterward. Before each Worker upload, apply compares the active version with the snapshot taken at the start of apply. A manual Worker deploy or rollback between live-base and that snapshot can become the new baseline without a migration compatibility check against its serving commit. D1 migrations and earlier Worker uploads may have already run when apply detects a later Worker change. A manual D1 schema change can leave the ledger unchanged. A guarded statement can then skip an object while the migration still adds its name to the ledger.

Coordinate production changes with other operators before starting a release. Wait for any manual Worker deploy or rollback and any direct D1 migration or schema change to finish before starting the workflow. Hold those operations until the workflow finishes, including any rollback. If an out-of-band change overlaps a release, reconcile the active Worker versions, D1 schema, and migration ledger before retrying.

**Take out or change a merged migration.** This works while production does not have it:

1. In one pull request, change the file, or delete it and renumber every later migration so that the numbers have no gap. With `0002_drop.sql` and `0003_history.sql` waiting, delete the first and rename the second to `0002_history.sql`.
2. CI warns that these files already ran in production. It only knows `main`, so that can be wrong. Merge when `Check` is green.
3. Start a deploy. It stops before it changes anything if production already has one of these migrations.

A migration that production has stays as it is, with its name and its text. Put the file back and add a new migration.

**When the check stops the deploy**, production is unchanged. Read the error of the step:

- A pending migration is not safe: change it or take it out as above, then start a new deploy.
- A Worker serves a version that no deploy marked with its commit: somebody uploaded it by hand. Roll back to a version from a deploy, then start a new one. Each deploy marks its versions with the commit, as the variable `RELEASE_SHA` and as the version tag.
- An applied migration had more than one text on `main`: D1 records only names, and an earlier deploy stopped between its migrations and the upload. Compare the production schema and data with each version of the file (`git log -p -- FILE`). Then add `--applied FILE=BLOB` before the `--` separator in the workflow step in a pull request, with the blob from `git rev-parse COMMIT:FILE`.

### Rolling back

Watch errors and health after each deploy. To undo a bad release, merge a revert and deploy it, or fix forward. A failed deploy already rolls itself back, but automatic rollback does not restore a backend whose Durable Object migration tag advanced: Durable Object migrations cannot be undone. In that case read the rollback log, then deploy a fix or a revert.

Drive saves roll back in a fixed order. A Mail release from before derived Drive save keys cannot replay a save whose reply was lost, and it misreads the save records later releases write. First merge and deploy a change that removes the `DRIVE` service binding from `apps/web/wrangler.jsonc`. The Save to Drive button goes away, and saves answer 501 without reading those records. Then merge and deploy the revert. To go forward, deploy the fixed release while the binding is still off, then add the binding back in a deploy of its own. A save younger than `idempotencyRetentionSeconds` whose reply was lost then returns its one file ([Mail API contract](../../contracts/mail-api/README.md)). If that deploy fails, its automatic rollback returns to a release that reads these records.

Fix the backend's duplicate check forward, and keep its stored keys and `mailbox_copy_*` tables. A release from before the `mailbox_copy_*` tables drops a new message that repeats the Message-ID and body of an earlier one, even if its subject differs. It also shows a resend again when a later release stored the first copy, even after the user deleted that copy for good. If it restores a mailbox, notes can link deleted mail to its deliveries until the fixed release opens that mailbox. The queue keeps delivering after a rollback. So pause it with `wrangler queues pause-delivery mail-deliver` before you merge a revert, or as soon as an automatic rollback returns to such a release. Confirm the deployed `mail-backend` version, deploy the fixed release, then run `wrangler queues resume-delivery mail-deliver`. A replay does not bring back a message that the older release dropped, because its delivery already has a receipt. Its raw object stays for 35 days. A receipt without a message is not proof of a loss, because resends and deleted mail leave one too. Compare the raw object of each such delivery with the stored messages.

### Previews

Instead of a staging environment, add the `preview` label to a same-repository pull request to deploy its web Worker to a throwaway `*.workers.dev` test site named `ts-kofra-mail-pr<N>-web` ([`mail-preview.yml`](../../.github/workflows/mail-preview.yml)). Removing the label or closing the pull request deletes it ([`mail-preview-cleanup.yml`](../../.github/workflows/mail-preview-cleanup.yml), with a daily retry). The hourly test-site sweep reads the `CLOUDFLARE_ACCOUNT_ID` account, so it backstops previews only if `PREVIEW_CLOUDFLARE_ACCOUNT_ID` names that same account. Previews never touch a production domain, route, database or queue. The preview job runs the pull request's own code with account credentials, so the `preview` environment's `PREVIEW_CLOUDFLARE_API_TOKEN` must be scoped to test sites only, never the production token.

`mail-send` never deploys from CI. The [Sender allow-list workflow](../../.github/workflows/sender-allowlist.yml), dispatched on a `production-*` tag in `deploy` mode, is its only deployer. It requires a successful `Check` on the exact `main` commit, needs the repository variable `MAIL_DEPLOY=on` (a switch for this workflow only), and shares the `mail-production` slot. See [tools/sender-allowlist](../../tools/sender-allowlist/README.md).

### Release the sender

The sender workflow deploys `mail-send` and nothing else. `mail-send` bundles code from `workers/mail-backend`, so the two releases check each other:

- The sender deploy stops unless `mail-backend` serves the same commit.
- With `MAIL_SEND_ENABLED=on`, **Deploy production** checks the live sender's commit, bundled files, Wrangler template and generated configuration before changing production. A live sender released before the generated config mark was added must be released again before enabling sending.

While sending is off, start **Deploy production** and then the sender workflow, both on the same tag. When starting or resuming sending with changed sender code or configuration, release in this order. Due sends are held while sending is off.

1. Set `MAIL_SEND_ENABLED=off` and run **Deploy production**.
2. Set `MAIL_SEND_ENABLED=on` and run the sender workflow in `deploy` mode.
3. Run **Deploy production** again. It turns sending back on.

Merge nothing between these steps: every deploy needs the head of `main`.

### Check a test site

The hourly [test-site sweep](../../.github/workflows/test-site-sweep.yml) checks Worker custom domains and inventories Workers, D1 databases, R2 buckets and queues. It groups resources by site under `ts-kofra-mail-`. Keep R2 in the inventory. A web preview has no bucket, but `mail-backend` rejects mail without its `MAIL_STATE` binding, so a backend test site needs its own bucket.

The scheduled sweep runs on `main` in the `test-sites` environment, which admits only `main` and holds no production credential. It uses its own read-only token, that environment's `TEST_SITE_SWEEP_CLOUDFLARE_API_TOKEN`. Create it on the `CLOUDFLARE_ACCOUNT_ID` account with only Workers Scripts Read, D1 Metadata Read, Workers R2 Storage Metadata Read and Queues Metadata Read. Do not grant Workers R2 Storage Read, because it can also read the stored mail in `mail-state`. Never store the deploy token under this name.

If the sweep stops with `Add TEST_SITE_SWEEP_CLOUDFLARE_API_TOKEN`, the secret is missing. If it stops with `GET <listing> failed (HTTP 403, code 10000)`, check that listing's permission and the token's account. The listings run in the order Worker domains, Workers, D1, R2, queues, so a later one can still fail. The sweep has recovered only when a scheduled run on `main` exits 0 and prints `summary:`. This token cannot delete anything. Keep `TEST_SITE_SWEEP_APPLY` unset. Turning deletion on needs its own token decision and safety review.

For a read-only inventory, substitute the site key in `python3 .github/scripts/test_site_sweep.py --project kofra-mail --only ts-kofra-mail-<key>`. A selector that includes a role must match an existing resource. Omit `--apply` and keep `TEST_SITE_SWEEP_APPLY` unset pending a separate deletion safety review.

To check that every listing can be read in full, run `python3 .github/scripts/test_site_sweep.py --project kofra-mail --inventory-check` with `CLOUDFLARE_ACCOUNT_ID` and a read-only `CLOUDFLARE_API_TOKEN`. The check sends only GET requests, refuses `--apply` and prints totals without resource names or IDs. It exits 0 when every listing completes, 1 when a listing fails or contradicts itself, and 2 when a test Worker has a custom domain.

A count alone cannot verify teardown. A provider can omit a Worker from a successful listing even while that Worker still exists. To verify a hosted site, keep the following evidence private.

1. Record the account and every expected resource type and ID from provisioning. Confirm the inventory and direct checks use that same account.
2. Before teardown, reconcile each expected ID with the listing and a direct read by ID. Investigate missing, unexpected or mismatched resources even if the counts agree.
3. After teardown, repeat the inventory and check every recorded ID directly, including IDs missing from the listing. Require a confirmed absence for each resource. A denied or ambiguous lookup leaves teardown unverified.

The deletion count includes only confirmed successes. A 404 can mean the resource was already absent. It leaves the deletion unconfirmed, as does an unexpected status or an ambiguous reply. A failed run can leave a site partly changed. Reconcile each ID before retrying.

A denied inventory request, inconsistent listing or unverifiable pull request state stops the sweep before cleanup. It reads one page beyond each D1 and queue listing. That page must be empty and agree with earlier replies. Queues can reset both totals to zero there if the previous pages already accounted for every row and page. Without evidence of a gap, a missing row can look like a shorter listing, including on a single reply, a final page or a first page with no reported page size.

## Merging

- Keep this repository outside auto-merge. A deploy ships everything merged since the last one, so keep a change that needs its own release apart from others.
- Before merging, confirm the required checks and the reviews for the exact change. For a production data or schema change, make sure the migration is rollback-safe and write down how to undo it.
- After the deploy, monitor errors and health. On a regression, deploy a revert or a fix.

## Approvals

Live sending, real sender allow-list promotion, the monthly sending ceiling, and a Cloudflare billing renewal day other than the first need launch approval. Production environment variables keep launch features off until then.

A tool that touches production prints only pass or fail results, never values.
