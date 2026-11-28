#!/usr/bin/env bash
set -euo pipefail

# Re-runs keep the original dispatch SHA, which may no longer be safe to deploy.
# Only proven staleness can hand off a slot. A failed read or wrong checkout
# is not proof that a new release should be dispatched.
mode=${1:-}
reject() { printf '%s\n' 'Cannot verify this checkout is current main; start a fresh dispatch.' >&2; }
if ! latest=$(GIT_TERMINAL_PROMPT=0 git -c credential.helper= ls-remote --exit-code origin refs/heads/main 2>/dev/null | cut -f1) \
  || [[ ! "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ || ! "$latest" =~ ^[0-9a-f]{40}$ || "$(git rev-parse HEAD 2>/dev/null)" != "$GITHUB_SHA" ]]; then
  reject
  if [[ "$mode" == --classify || "$mode" == --output ]]; then exit 2; fi
  exit 1
fi
if [[ "$latest" != "$GITHUB_SHA" ]]; then
  reject
  if [[ "$mode" == --output ]]; then
    printf '%s\n' 'handoff=true' >> "$GITHUB_OUTPUT"
    exit 0
  fi
  exit 1
fi
# Dry runs also need the success output, but must fail rather than hand off.
if [[ "$mode" == --output || "$mode" == --require-current-output ]]; then
  printf '%s\n' 'current=true' >> "$GITHUB_OUTPUT"
fi
