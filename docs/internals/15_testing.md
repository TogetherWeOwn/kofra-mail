# Testing

> For maintainers. What to test and how.

## What to test

Keep a test when it pins a trust boundary (content isolation, sanitising, signed URLs, access), the mail API contract, storage and migration safety, a memory or size budget, or the deploy pipeline's gates. Proof that a one-off bug is fixed does not need a permanent test.

## Where tests live

- Unit tests: `node --test` files next to the code (`*.test.ts`, `*.test.mjs`), run by `make test`.
- Contract conformance: `contracts/mail-api`, run against the fake and the backend in local workerd.
- Browser: Playwright and axe in `apps/web/tests`, four projects (light and dark, desktop and phone).
- Memory: `workers/mail-backend/test/memory`, each 25 MiB case in its own process.
- Rust: `cargo test`, plus `test:rust`, which runs the wasm against the TypeScript parsers.

Use synthetic mail and test identities only.
