---
title: Riaklo Mail Conventions
model: gpt-6-1-sol
reasoning: low
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "apps/**"
  - "packages/**"
  - "contracts/**"
  - "workers/**"
  - "crates/**"
  - "tools/**"
exclude:
  - "**/*.test.*"
  - "**/tests/**"
  - "**/test/**"
requires:
  - Check
maxBudgetPerRun: 5
maxBudgetPerPR: 25
conclusion: neutral
showToolCalls: true
---

# Riaklo Mail conventions review

- Deployed resource names (Workers, Durable Object classes, D1, R2, queues, datasets, token domains) keep their `kofra-mail` names.
- Message HTML never reaches the app origin or API data; content is served only from the content origin.
- Durable Object and D1 migrations are append-only.
- Logs, errors and test data hold no real addresses, credentials or production identifiers.
- A Rust parser change ships with the rebuilt wasm.
