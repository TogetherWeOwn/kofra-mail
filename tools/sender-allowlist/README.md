# Sender allow-list job

The manual **Sender allow-list** workflow runs on the tip of `main` in the `production` environment and only when the repository variable `MAIL_DEPLOY` is `on`. `dry-run` is the default and reads the directory only. The first production deploy and enabling outbound mail require separate operator approval.

This workflow is the only deployer for `mail-send`, including code-only deploys. In `deploy` mode it renders the checked-in template with the production config generator, then verifies that the deployed `mail-backend` has `Mailbox` and `SendQuota` namespaces before any directory access. It adds `EMAIL` with just the selected addresses, or omits it when the list is empty. Deploys use the shared `mail-production` concurrency group; dry runs use separate groups. A stale dispatch is skipped before credentials are used. To roll back worker code, revert on `main` and start a fresh dispatch; don't re-run a stale job or directly roll back a deployment.

The job reads at most 501 rows per directory table and stops if either table exceeds the 500-row cap. It lowers unlisted active rows, deploys, verifies the latest Workers deployment has exactly one version matching the Wrangler result at 100% traffic, and then promotes eligible pending rows from the deployed list. Promotion tracks the deployed address string, not a particular mailbox: a pending row recreated at the same address and workspace can be promoted if its domain is still eligible. The sender check uses the current directory to determine which mailbox can send. An unchanged rerun still deploys and verifies the selected code, but makes no directory mutations.

The workflow passes the Cloudflare account, API token, and directory database ID through the environment. The token needs D1 read for dry run, and D1 write and Workers deployment permissions for deploy. Successful runs print only counts: `pending` and `active` at the read, `listed`, `lowered`, `promoted`, and `domains`. Wrangler output stays in private runner files. Nothing from those files is printed or uploaded; the temporary files are removed after the attempt.

| Exit code | Meaning |
| --- | --- |
| 2 | Invalid mode, missing/invalid sending config, or backend namespaces could not be verified |
| 3 | Directory credentials, reads, cap, or writes failed |
| 4 | Worker deploy failed or didn't return a valid version |
| 5 | The active deployment couldn't be verified; no rows were promoted |

Test locally with `node --test tools/sender-allowlist/*.test.ts`. Tests use a loopback D1 REST fixture and fake Wrangler; they don't read production credentials or deploy anything.
