#!/usr/bin/env bash
set -euo pipefail
case "${DEPLOY_PHASE:-}" in
  s2) roles=(backend web) ;;
  bootstrap|verified) roles=(backend content web) ;;
  *) printf '%s\n' 'Invalid deployment phase' >&2; exit 1 ;;
esac
node tools/production-config/cli.mjs "${roles[@]}"
node tools/production-deploy/cli.mjs validate
