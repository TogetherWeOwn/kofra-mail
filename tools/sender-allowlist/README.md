# Sender allow-list job

The manual **Sender allow-list** workflow runs on the tip of `main` in the `production` environment and only when the repository variable `MAIL_DEPLOY` is `on`. `dry-run` is the default and reads the directory only. The first production deploy and enabling outbound mail require separate operator approval.

This workflow is the only deployer for `mail-send`, including code-only deploys. In `deploy` mode it requires the latest `ci.yml` run for the exact main SHA and that run's latest attempt to have succeeded, with a successful `Check` from that attempt, before joining the shared `mail-production` slot. It does not wait for pending CI; start a fresh dispatch after CI succeeds. It converges the backend Workers first, then renders the sender config and verifies production `Mailbox` and `SendQuota` namespaces before sender-directory access. It adds `EMAIL` with just the selected addresses, or omits it for an empty list. Dry runs use separate groups and fail if the SHA becomes stale before counts are read. A confirmed stale deploy hands off only the backend, by dispatching **Deploy production** on `main` once (the job holds `actions: write` for that); sender promotion requires a fresh, explicitly approved dispatch. To roll back sender code, revert on `main` and start a fresh dispatch; don't re-run a stale job or directly roll back a deployment.

Before dispatching to enable sending, keep user access closed and set the desired production variables `MAIL_BACKEND_ENABLED=on`, `MAIL_SEND_ENABLED=on`, `MAIL_SEND_DAILY_QUOTA`, `MAIL_SEND_MONTHLY_CEILING`, and `MAIL_SEND_DAILY_RESET_UTC`. Setting desired flags does not deploy a Worker. The approved sender dispatch applies the desired backend first, then deploys and verifies the sender. Wait for both to succeed before opening access.

The job reads at most 501 rows per directory table and stops if either table exceeds the 500-row cap. It lowers unlisted active rows in one statement, deploys, verifies the latest Workers deployment has exactly one version matching the Wrangler result at 100% traffic, and then promotes eligible pending rows from the deployed list in one atomic statement. Promotion tracks the deployed address string, not a particular mailbox: a pending row recreated at the same address and workspace can be promoted if its domain is still eligible. The sender check uses the current directory to determine which mailbox can send. An unchanged rerun still deploys and verifies the selected code, but makes no directory mutations.

The workflow passes the Cloudflare account, API token, and directory database ID through the environment. The token needs D1 read for dry run, and D1 write and Workers deployment permissions for deploy. Successful runs print only counts: `pending` and `active` at the read, `listed`, `lowered`, `promoted`, and `domains`. Wrangler output stays in private runner files. Nothing from those files is printed or uploaded; the temporary files are removed after the attempt.

| Exit code | Meaning |
| --- | --- |
| 2 | Invalid mode, missing/invalid sending config, or backend namespaces could not be verified |
| 3 | Directory credentials, reads, cap, or writes failed |
| 4 | Worker deploy failed or didn't return a valid version |
| 5 | The active deployment couldn't be verified; no rows were promoted |

Test locally with `node --test tools/sender-allowlist/*.test.ts`. Tests use a loopback D1 REST fixture and fake Wrangler; they don't read production credentials or deploy anything.
