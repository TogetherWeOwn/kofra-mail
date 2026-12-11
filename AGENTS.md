# Riaklo Mail

Riaklo Mail is webmail on Cloudflare Workers, part of the Riaklo suite. The repository was renamed from `kofra-mail` (npm scope `@riaklo/mail-*`), but deployed resources keep their `kofra-mail` names. Use synthetic mail and test identities. Keep credentials, production configuration values, private paths, internal identifiers, and personal names and addresses out of public files, commits, pull requests, comments, and logs.

## What makes Riaklo Mail special?

- Mail content never runs on the app's origin.
- Mail data survives every deploy: deployed names stay, migrations only append.
- Launch features stay off until the owner approves them.

## A note from Ricky

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

## Terminology

- Say **user** for someone with a mailbox, **sender** for whoever sent a message, and **operator** for a maintainer with production access.
- Domain terms: [00_glossary.md](docs/internals/00_glossary.md).

## The ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Renaming a deployed resource.** Renaming a Worker script that owns Durable Object data loses that data. `tools/production-config/generate.mjs` and its tests pin the deployed names; never change those pins. The `kofra-mail*` token and key-derivation strings and `urn:kofra-mail:problem:` stay too, as does "Kofra" where Mail talks to Kofra S3 or kofra-api.
3. **Merging is deploying.** Every merge to `main` deploys production with no further approval. The gate is the required `Check`, CodeQL and resolved review threads; no approving review is required. Merge one change at a time. Ship a database change only as a rollback-safe expand/contract migration: the `Rollback-safe migrations` check catches drops, renames and `NOT NULL` without `DEFAULT`, but not data changes such as row deletes, which need review and a written recovery step. Read [02_production_deploy.md](docs/operations/02_production_deploy.md) before merging or touching the deploy pipeline.
4. **Editing a Wrangler template as if it were the deployed config.** The checked-in `wrangler.jsonc` files are templates; `tools/production-config` generates the production configs.
5. **Deploying `mail-send` from CI.** Only the Sender allow-list workflow, dispatched on `main` in deploy mode, deploys `mail-send`. Live sending and real sender promotion wait for launch approval.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling user-facing work done, walk this list and say which entries applied:

- **Contract.** An API change lands in `contracts/mail-api` with a conformance case; read its README first.
- **Storage.** A schema change is a new D1 migration in `workers/mail-backend/migrations` or an appended Durable Object migration.
- **Production config.** A new binding or variable lands in the Wrangler template, `tools/production-config`, and the deploy environment list in `.github/workflows/deploy-production.yml` (or `sender-allowlist.yml` for `mail-send`).
- **Every viewport.** A UI change has a Playwright spec that runs axe; CI runs it in light and dark, desktop and phone.
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, the local demo, and the Rust wasm build. Agent-specific rules:

- **Process lifecycle:** Start dev servers and builds from your own shell so they exit with your session; never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop.
- **Long suites:** `make test` takes about ten minutes, the memory harness about eight, and the Playwright suite runs in four CI shards. Run single files and specs locally and leave the full runs to CI.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `make typecheck` and `make test TEST_ARGS=<the test files you touched>`. The pre-commit hook runs `cargo fmt --check` and clippy; nothing formats or lints TypeScript or Svelte. **Do not run repo-wide or full-matrix checks** unless asked; CI owns the full suite.
- Commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md). Zero new tests is valid, and a single bug fix almost never earns a new standalone test file.
- Give user-facing changes one integrated pass in a real client with `test-app` (primary agent only; subagents do not launch dev servers). Walk the flow as a user, checking layout, visual hierarchy, and ergonomics, and fix anything rough before handing back.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `fix(web): images stay blocked after a reload`. Fill in `.github/pull_request_template.md`.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: watch the PR with your forge tooling and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks.

## Plans and work artifacts

- Do not commit new implementation plans, research notes, or agent scratch files; keep temporary material outside the worktree. The M3 outbound and Rust port docs predate this rule and are design records.
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Internal docs by area

Read the matching doc before changing code in that area.

| Area | Read first |
| ---- | ---------- |
| Architecture | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md) |
| Message rendering, attachments, images | [content-origin.md](docs/content-origin.md) |
| Outbound mail, `mail-send` | [m3-outbound-plan.md](docs/m3-outbound-plan.md) |
| Rust parser, wasm | [rust-port-plan.md](docs/rust-port-plan.md) |
| Mail API | [contracts/mail-api/README.md](contracts/mail-api/README.md) |
| Deploy, production config | [02_production_deploy.md](docs/operations/02_production_deploy.md), [tools/production-config/README.md](tools/production-config/README.md) |
| Testing | [15_testing.md](docs/internals/15_testing.md) |

## Rules and their checks

When a reviewer corrects the same mistake twice, add a check whose error names the fix, list it here, and delete the prose it replaces.

| Rule | Check |
| ---- | ----- |
| A D1 migration on `main` is never edited, renamed or deleted | `Rollback-safe migrations` (`.github/scripts/check-migration-safety.cjs`) |
| Drops, renames and `NOT NULL` without `DEFAULT` ship as expand, then contract | `Rollback-safe migrations` |
| Durable Object migrations only append; deployed names stay | `tools/production-config/generate.mjs` and its tests |
| Committed wasm is what its crate builds | `Rust wasm` and `Rust content wasm` jobs |
| No `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, or `any` in source | `.github/scripts/repo-rules.test.cjs` |
| `apps/web` adds no imports of Worker source | `.github/scripts/repo-rules.test.cjs` |
| Every `*.test.*` file runs | `.github/scripts/repo-rules.test.cjs` |
| A hung test fails by name | `--test-timeout` in each package's `test` script and in `make test` |
| Deploy production never deploys `mail-send` | `tools/production-deploy/deploy.test.mjs` |

## Taste

- Keep the Workers' boundaries. The app reaches mailbox data only with mail API contract operations, and message content renders only on the content origin.
- Inferred types over annotations where the language allows it. Escape hatches around the type system are the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show, in 1–4 lines.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
