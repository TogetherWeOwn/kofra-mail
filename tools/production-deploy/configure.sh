#!/usr/bin/env bash
set -euo pipefail
case "${DEPLOY_PHASE:-}" in
  s2) roles=(observability backend web) ;;
  bootstrap|verified) roles=(observability backend content web) ;;
  *) printf '%s\n' 'Invalid deployment phase' >&2; exit 1 ;;
esac
if [[ "${MAIL_SEND_ENABLED:-}" == on ]]; then roles+=(send); fi
node tools/production-config/cli.mjs "${roles[@]}"
node tools/production-deploy/cli.mjs validate
