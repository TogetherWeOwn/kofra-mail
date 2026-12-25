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

if [ -n "${XDG_CACHE_HOME:-}" ]; then
  lock_dir="$XDG_CACHE_HOME/kofra-mail-agent-check"
elif [ -n "${HOME:-}" ]; then
  lock_dir="$HOME/.cache/kofra-mail-agent-check"
else
  lock_dir="${TMPDIR:-/tmp}/kofra-mail-agent-check-$(id -u)"
fi
mkdir -p "$lock_dir" || exit 126
[ -d "$lock_dir" ] && [ ! -L "$lock_dir" ] || exit 126
chmod 700 "$lock_dir" || exit 126
if command -v sha256sum >/dev/null 2>&1; then
  lock_key="$(printf '%s\n' "$repo_root" | sha256sum | awk '{print $1}')" || exit 126
else
  lock_key="$(printf '%s\n' "$repo_root" | cksum | awk '{print $1 "-" $2}')" || exit 126
fi
lock_path="$lock_dir/$lock_key.lock"
[ -n "$lock_path" ] && [ ! -L "$lock_path" ] || exit 126
exec 9>>"$lock_path" || exit 126
flock 9 || exit 126

export_copy=""
cleanup() {
  if [ -n "$export_copy" ]; then
    rm -rf "$export_copy"
    export_copy=""
  fi
}
trap cleanup EXIT
trap 'cleanup; trap - TERM; kill -TERM $$' TERM
trap 'cleanup; trap - INT; kill -INT $$' INT

run_dir="$repo_root"
if [ ! -e .git ] && [ ! -L .git ]; then
  export_copy="$(mktemp -d "${TMPDIR:-/tmp}/kofra-mail-agent-check.XXXXXX")" || exit 126
  chmod 700 "$export_copy" || exit 126
  raw_list="$export_copy/.agent-check-raw"
  file_list="$export_copy/.agent-check-files"
  : > "$raw_list" || exit 126
  : > "$file_list" || exit 126

  for rel in package.json package-lock.json .gitignore .gitattributes .coderabbit.config.ts action.yml action.yaml Dockerfile; do
    if [ -f "$rel" ] && [ ! -L "$rel" ]; then
      printf '%s\0' "$rel" >> "$raw_list" || exit 126
    fi
  done

  if [ -d .github ] && [ ! -L .github ]; then
    for rel in .github/agent-check.sh .github/zizmor.yml .github/zizmor.yaml .github/actionlint.yml .github/actionlint.yaml .github/dependabot.yml .github/dependabot.yaml .github/TRIAGE_EXEMPTIONS.td .github/VOUCHED.td; do
      if [ -f "$rel" ] && [ ! -L "$rel" ]; then
        printf '%s\0' "$rel" >> "$raw_list" || exit 126
      fi
    done
    if [ -d .github/workflows ] && [ ! -L .github/workflows ]; then
      find .github/workflows -maxdepth 1 -type f ! -name '.*' \( -name '*.yml' -o -name '*.yaml' \) -print0 >> "$raw_list" || exit 126
    fi
    find .github \
      \( -type d \( -name .git -o -name node_modules -o -name __pycache__ -o -name .t3 -o -name .wrangler \) -prune \) \
      -o \( -type f \( -name action.yml -o -name action.yaml -o -name Dockerfile \) -print0 \) \
      >> "$raw_list" || exit 126
    if [ -d .github/scripts ] && [ ! -L .github/scripts ]; then
      find .github/scripts \
        \( -type d \( -name .git -o -name node_modules -o -name __pycache__ -o -name .t3 -o -name .wrangler \) -prune \) \
        -o \( -type f ! -name '.*' \( -name '*.cjs' -o -name '*.mjs' -o -name '*.js' -o -name '*.ts' -o -path '*/tests/test_*.py' \) -print0 \) \
        >> "$raw_list" || exit 126
    fi
  fi

  if [ -d scripts ] && [ ! -L scripts ] && [ -f scripts/lint-workflows.sh ] && [ ! -L scripts/lint-workflows.sh ]; then
    printf '%s\0' scripts/lint-workflows.sh >> "$raw_list" || exit 126
  fi

  src_dirs=()
  for d in apps contracts crates packages tools workers scripts .agents/skills; do
    if [ -d "$d" ] && [ ! -L "$d" ] && [ ! -L "${d%%/*}" ]; then
      src_dirs+=("$d")
    fi
  done
  if [ "${#src_dirs[@]}" -gt 0 ]; then
    find "${src_dirs[@]}" \
      \( -type d \( -name .git -o -name node_modules -o -name target -o -name dist -o -name build -o -name .svelte-kit -o -name .wrangler -o -name .t3 -o -name __pycache__ -o -name playwright-report -o -name test-results -o -name .logs -o -name .plans -o -name .idea \) -prune \) \
      -o \( -type f ! -name '.*' \( -name package.json -o -name '*.ts' -o -name '*.svelte' -o -name '*.js' -o -name '*.mjs' -o -name '*.cjs' -o -name action.yml -o -name action.yaml -o -name Dockerfile -o -path '*/tests/test_*.py' -o -path workers/mail-backend/tsconfig.json -o -path 'workers/mail-backend/migrations/*.sql' \) -print0 \) \
      >> "$raw_list" || exit 126
  fi

  while IFS= read -r -d '' rel; do
    if [ ! -f "$rel" ] || [ -L "$rel" ]; then
      continue
    fi
    dest="$export_copy/$rel"
    if [ -e "$dest" ]; then
      continue
    fi
    mkdir -p "$(dirname "$dest")" || exit 126
    cp -p "$rel" "$dest" || exit 126
    printf '%s\0' "$rel" >> "$file_list" || exit 126
  done < "$raw_list"

  git -C "$export_copy" -c init.defaultBranch=main -c core.hooksPath=/dev/null init -q 9>&- || exit 126
  if [ -s "$file_list" ]; then
    xargs -0 git -C "$export_copy" -c core.excludesFile=/dev/null add -- < "$file_list" 9>&- || exit 126
  fi

  # The rules in .github/scripts search every tracked file with these names, so one missing from the copy would go unchecked.
  git --git-dir="$export_copy/.git" --work-tree="$repo_root" ls-files -z --others --exclude-per-directory=.gitignore -- \
    '*.ts' '*.svelte' '*.js' '*.mjs' '*.cjs' '*/tests/test_*.py' package.json '*/package.json' '.github/workflows/*.y*ml' \
    'apps/web/src/*.mts' 'apps/web/src/*.tsx' ':(glob)**/action.yml' ':(glob)**/action.yaml' \
    > "$raw_list" 9>&- || exit 126
  unchecked=()
  while IFS= read -r -d '' rel; do
    if [ -L "$rel" ]; then
      # git grep skips symlinks. The rules that list files by name do not.
      case "$rel" in
        *.test.ts | *.test.mjs | *.test.cjs | *.py | *package.json | *.y*ml) ;;
        *) continue ;;
      esac
    fi
    unchecked+=("$rel")
  done < "$raw_list"
  if [ "${#unchecked[@]}" -gt 0 ]; then
    echo "agent-check: this export has source files that only a git checkout can check:" >&2
    printf '  %q\n' "${unchecked[@]}" >&2
    exit 1
  fi

  rm -f "$raw_list" "$file_list" || exit 126
  run_dir="$export_copy"
fi

cd "$run_dir"
npm ci --ignore-scripts --no-audit --no-fund 9>&- || exit 126
node --test .github/scripts/*.test.cjs 9>&-
