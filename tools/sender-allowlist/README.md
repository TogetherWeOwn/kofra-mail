# Sender allow-list job

The manual **Sender allow-list** workflow is the only deployer of `mail-send`, code-only deploys included. It runs on the tip of `main` in the `production` environment, only while the repository variable `MAIL_DEPLOY` is `on`. `dry-run` is the default and only reads the directory. The first production deploy and enabling outbound mail each need separate operator approval.

`deploy` mode needs a succeeded CI run for the exact `main` SHA and does not wait for pending CI: dispatch again after CI succeeds. It converges the backend first, then deploys the sender with `EMAIL` limited to the listed addresses. If `main` moves on, the job hands only the backend to **Deploy production**; promoting senders then needs a fresh, approved dispatch. To roll back sender code, revert on `main` and dispatch again. Never re-run a stale job or roll back a deployment directly.

To enable sending: keep user access closed, set `MAIL_BACKEND_ENABLED=on`, `MAIL_SEND_ENABLED=on` and the three `MAIL_SEND_*` quota variables, dispatch, and wait for the backend and the sender to both succeed before opening access. Setting a variable deploys nothing.

Promotion tracks the deployed address string, not a mailbox: a pending row recreated at the same address and workspace is promoted if its domain is still eligible.

The token needs D1 read for a dry run, plus D1 write and Workers deploy for `deploy`. A run prints counts only.

| Exit code | Meaning |
| --- | --- |
| 2 | Invalid mode, missing or invalid sending config, or backend namespaces not verified |
| 3 | Directory credentials, reads, cap or writes failed |
| 4 | Worker deploy failed or returned no valid version |
| 5 | The active deployment could not be verified; no rows were promoted |
