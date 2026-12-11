#!/usr/bin/env bash
set -euo pipefail
file="$1"
budget="$2"
size=$(stat -c %s "$file")
echo "wasm size: ${size} bytes (budget ${budget})"
if [ "$size" -gt "$budget" ]; then
  echo "wasm is over its size budget" >&2
  exit 1
fi
