# Sender allow-list job

The manual **Sender allow-list** workflow is the only deployer of `mail-send`, code-only deploys included. It runs on a `production-*` tag at the tip of `main` in the `production` environment, only while the repository variable `MAIL_DEPLOY` is `on`. `dry-run` is the default and only reads the directory. The first production deploy and enabling outbound mail each need separate operator approval.

`deploy` mode needs a succeeded CI run for the exact `main` SHA and does not wait for pending CI: dispatch again after CI succeeds. It deploys only `mail-send`, with `EMAIL` limited to the listed addresses, and stops unless `mail-backend` already serves the same commit: run **Deploy production** first. If `main` moves on, the job stops; promoting senders then needs a fresh, approved dispatch. [Release the sender](../../docs/operations/02_production_deploy.md#release-the-sender) has the order while sending is on. To roll back sender code, revert on `main` and dispatch again. Never re-run a stale job or roll back a deployment directly.

To enable sending: keep user access closed and run **Deploy production**. Set `MAIL_BACKEND_ENABLED=on`, `MAIL_SEND_ENABLED=on` and the three `MAIL_SEND_*` quota variables, and dispatch this workflow. After it succeeds, run **Deploy production** again on the same commit, and wait for it to succeed before opening access. Setting a variable deploys nothing.

Promotion tracks the deployed address string, not a mailbox: a pending row recreated at the same address and workspace is promoted if its domain is still eligible.

The token needs D1 read for a dry run, plus D1 write and Workers deploy for `deploy`. A run prints counts only.

| Exit code | Meaning |
| --- | --- |
| 2 | Invalid mode, missing or invalid sending config, or backend namespaces not verified |
| 3 | Directory credentials, reads, cap or writes failed |
| 4 | Worker deploy failed or returned no valid version |
| 5 | The active deployment could not be verified; no rows were promoted |
| 6 | `mail-backend` does not serve this commit; nothing was changed |
