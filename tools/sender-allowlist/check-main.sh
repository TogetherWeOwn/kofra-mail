#!/usr/bin/env bash
set -euo pipefail

# Re-runs keep the original dispatch SHA, which may no longer be safe to deploy.
# Exits 1 when main has moved on and 2 when that cannot be checked.
reject() { printf '%s\n' 'Cannot verify this checkout is current main; start a fresh dispatch.' >&2; }
if ! latest=$(GIT_TERMINAL_PROMPT=0 git -c credential.helper= ls-remote --exit-code origin refs/heads/main 2>/dev/null | cut -f1) \
  || [[ ! "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ || ! "$latest" =~ ^[0-9a-f]{40}$ || "$(git rev-parse HEAD 2>/dev/null)" != "$GITHUB_SHA" ]]; then
  reject
  exit 2
fi
if [[ "$latest" != "$GITHUB_SHA" ]]; then
  reject
  exit 1
fi
