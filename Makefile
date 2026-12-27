SHELL := bash
.DEFAULT_GOAL := check
TEST_ARGS ?=

# test-backend runs one part of the backend test files, such as TEST_SHARD=1/3. Empty runs them all.
TEST_SHARD ?=

.PHONY: deps setup fmt fmt-check lint typecheck test test-workspace test-backend build check check-changed staged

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

ifeq ($(TEST_ARGS),)
test: test-workspace test-backend
else
test:
	node --test --test-timeout=120000 --test-force-exit --require ./tools/flush-test-output.cjs $(TEST_ARGS)
endif

test-workspace:
	npm test
	npm test -w @riaklo/mail-content
	cargo test --locked

test-backend:
	TEST_SHARD=$(TEST_SHARD) npm --prefix workers/mail-backend test

build:
	npm run build

check: fmt-check lint typecheck test

check-changed:
	bash scripts/check-changed.sh

staged:
	bash scripts/lint-workflows.sh --staged
	$(MAKE) fmt-check lint
