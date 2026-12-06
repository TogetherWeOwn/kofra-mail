# Scripts

> For maintainers.

Repository tooling lives in `tools/` (production config, deploy CLI, sender allow-list, checks) and `scripts/` (worktree setup, changed-file checks). Run tools from the repository root with Node 24. A tool that touches production requires the owner's approval and must print only pass or fail results, never values.
