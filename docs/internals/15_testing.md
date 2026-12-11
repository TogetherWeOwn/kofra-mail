# Testing

> For maintainers. What to test.

## What to test

Keep a test when it pins a trust boundary (content isolation, sanitising, signed URLs, access), the mail API contract, storage and migration safety, a memory or size budget, or the deploy pipeline's gates. Proof that a one-off bug is fixed does not need a permanent test.

A test file runs only if a glob in a test script names its directory: the root `package.json`, or the `mail-backend` or `mail-content` package. A new test elsewhere silently never runs.
