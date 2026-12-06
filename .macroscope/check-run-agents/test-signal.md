---
title: Test Signal
model: gpt-6-1-terra
reasoning: medium
input: incremental
tools:
  - browse_code
  - modify_pr
# An explicit include overrides ignore.md, which skips test files for every other check.
include:
  - "**/*.test.*"
  - "**/*.spec.ts"
  - "**/test/**"
  - "**/tests/**"
  - "**/test-rust/**"
requires:
  - Check
maxBudgetPerRun: 1
maxBudgetPerPR: 5
conclusion: neutral
---

# Test signal review

Review only the tests this pull request adds or grows. Tests it moves, renames, or deletes are not findings. Read `docs/internals/15_testing.md` (`## What to test`) first and hold new tests to it.

A new test earns permanent CI cost only when **both** hold:

1. It catches a realistic regression that type checks, svelte-check, clippy, and existing tests miss.
2. Normal users would hit it and we would drop work to hotfix it — **or** it guards a high-consequence area (content isolation and sanitising, auth and signed URLs, secrets, mail data loss or corruption, the mail API contract, D1 or Durable Object migrations, the deploy gates, or a memory or wasm size budget) or a new module's core behavior.

Flag and ask to delete, trim, fold, or move down a layer:

- **Hostile mail**: a parser, sanitiser or content-origin change needs a case with hostile input.
- **Contract**: an API change needs conformance coverage that runs against the fake and the backend.

Leave `All clear` when nothing above applies.

Post each finding as a brief inline comment on the new test with one concrete fix. Ask only for fewer or smaller tests, never for more coverage.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
