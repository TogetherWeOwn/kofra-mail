#!/usr/bin/env bash
set -euo pipefail
case "${MAIL_S3_PHASE:-}" in
  '') phase=s2 ;;
  bootstrap) phase=bootstrap ;;
  verified) phase=verified ;;
  *) printf '%s\n' 'MAIL_S3_PHASE: expected bootstrap, verified, or unset for S2' >&2; exit 1 ;;
esac
printf 'phase=%s\n' "$phase" >> "$GITHUB_OUTPUT"
