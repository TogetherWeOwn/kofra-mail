#!/usr/bin/env bash
set -euo pipefail
if [ "${MAIL_DEPLOY:-}" = on ]; then
  printf '%s\n' 'deploy=true' >> "$GITHUB_OUTPUT"
else
  printf '%s\n' 'deploy=false' >> "$GITHUB_OUTPUT"
  printf '%s\n' 'Production deploy skipped: repository MAIL_DEPLOY is not on.' >> "$GITHUB_STEP_SUMMARY"
fi
