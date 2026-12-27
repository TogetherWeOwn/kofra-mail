SHELL := bash
.DEFAULT_GOAL := check
TEST_ARGS ?=

.PHONY: deps setup fmt fmt-check lint typecheck test build check check-changed staged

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

test:
ifeq ($(TEST_ARGS),)
	npm test
	npm --prefix workers/mail-backend test
	npm test -w @riaklo/mail-content
	cargo test --locked
else
	node --test --test-timeout=120000 --test-force-exit --require ./tools/flush-test-output.cjs $(TEST_ARGS)
endif

build:
	npm run build

check: fmt-check lint typecheck test

check-changed:
	bash scripts/check-changed.sh

staged:
	bash scripts/lint-workflows.sh --staged
	$(MAKE) fmt-check lint
