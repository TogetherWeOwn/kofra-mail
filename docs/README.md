# Riaklo Mail docs

- [User guide](./user/README.md)
- [FAQ](./user/faq.md)

---

## Working on Riaklo Mail

Start with the [development runbook](./operations/00_development.md),
[contribution policy](../CONTRIBUTING.md), and [trademark policy](../TRADEMARK.md).

Internal docs preserve architectural decisions, trust boundaries, conventions, and cross-cutting
traps that the source alone does not explain. Most code changes do not need an internal
documentation update. Follow the [documentation rules](../AGENTS.md#documentation) before adding
anything.

### Internals (in reading order)

- [00 · Glossary](./internals/00_glossary.md)
- [01 · Architecture](./internals/01_architecture.md)
- [15 · Testing](./internals/15_testing.md)
- [17 · Scripts](./internals/17_scripts.md)

Design specs: [content origin](./content-origin.md), [M3 outbound plan](./m3-outbound-plan.md), [Rust port plan](./rust-port-plan.md).

### Runbooks

- [00 · Development and local builds](./operations/00_development.md)
- [01 · Observability and request lookup](./operations/01_observability.md)
- [02 · Production deploy](./operations/02_production_deploy.md)
