# Task names match every repo built from this blueprint (fmt, lint, typecheck, test, check,
# check-changed, staged), so CI and AGENTS.md commands do not depend on the language.
SHELL := bash
.DEFAULT_GOAL := check
TEST_ARGS ?=

.PHONY: deps setup fmt fmt-check lint typecheck test build check check-changed staged

# workers/mail-backend is its own npm package with its own lockfile, outside the workspaces.
deps:
	npm ci --ignore-scripts --no-audit --no-fund
	npm ci --prefix workers/mail-backend --ignore-scripts --no-audit --no-fund

setup: deps
	git config core.hooksPath .githooks

fmt:
	cargo fmt --all

fmt-check:
	cargo fmt --all --check

lint:
	cargo clippy --locked --all-targets -- -D warnings

typecheck:
	npm run check
	npm --prefix workers/mail-backend run typecheck
	npm run typecheck -w @riaklo/mail-content

# TEST_ARGS replaces the suite list: `make test TEST_ARGS=path/to/file.test.ts`.
test:
ifeq ($(TEST_ARGS),)
	npm test
	npm --prefix workers/mail-backend test
	npm test -w @riaklo/mail-content
	cargo test --locked
else
	node --test $(TEST_ARGS)
endif

build:
	npm run build

check: fmt-check lint typecheck test

check-changed:
	bash scripts/check-changed.sh

# What the pre-commit hook runs: fast checks only.
staged: fmt-check lint
