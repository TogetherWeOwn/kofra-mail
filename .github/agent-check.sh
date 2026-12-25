#!/usr/bin/env bash
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_root"
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE

case "${#}:${1:-}" in
  1:workflow-tests) ;;
  *)
    echo "usage: agent-check.sh workflow-tests" >&2
    exit 64
    ;;
esac

created_git=0
cleanup() {
  if [ "$created_git" -eq 1 ]; then
    created_git=0
    rm -rf "$repo_root/.git"
  fi
}
trap cleanup EXIT
trap 'cleanup; trap - TERM; kill -TERM $$' TERM
trap 'cleanup; trap - INT; kill -INT $$' INT

if [ -e .git ] || [ -L .git ]; then
  lock_path="$(git rev-parse --git-path agent-check.lock)" || exit 126
else
  if [ -n "${XDG_CACHE_HOME:-}" ]; then
    lock_dir="$XDG_CACHE_HOME/kofra-mail-agent-check"
  elif [ -n "${HOME:-}" ]; then
    lock_dir="$HOME/.cache/kofra-mail-agent-check"
  else
    lock_dir="${TMPDIR:-/tmp}/kofra-mail-agent-check-$(id -u)"
  fi
  mkdir -p "$lock_dir" || exit 126
  chmod 700 "$lock_dir" || exit 126
  if command -v sha256sum >/dev/null 2>&1; then
    lock_key="$(printf '%s\n' "$repo_root" | sha256sum | awk '{print $1}')" || exit 126
  else
    lock_key="$(printf '%s\n' "$repo_root" | cksum | awk '{print $1 "-" $2}')" || exit 126
  fi
  lock_path="$lock_dir/$lock_key.lock"
fi
[ -n "$lock_path" ] || exit 126
exec 9>>"$lock_path" || exit 126
flock 9 || exit 126

if [ ! -e .git ] && [ ! -L .git ]; then
  created_git=1
  git -c init.defaultBranch=main -c core.hooksPath=/dev/null init -q 9>&- || exit 126
  git add -- . 9>&- || exit 126
fi

npm ci --ignore-scripts --no-audit --no-fund 9>&- || exit 126
node --test .github/scripts/*.test.cjs 9>&-
