#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

current=$(git config --get core.hooksPath || true)
if [[ -n "$current" && "$current" != '.githooks' ]]; then
  echo 'A different Git hooks path is configured. Add .githooks/pre-push to that hook setup before changing it.' >&2
  exit 1
fi
if [[ -z "$current" ]]; then
  default_hooks=$(git rev-parse --git-path hooks)
  for hook in "$default_hooks"/*; do
    if [[ -x "$hook" && -f "$hook" && "$hook" != *.sample ]]; then
      echo 'Existing Git hooks are installed. Integrate .githooks/pre-push with them instead of replacing them.' >&2
      exit 1
    fi
  done
fi
if [[ ! -x .githooks/pre-push ]]; then
  echo 'The pre-push hook must be executable. Run chmod +x .githooks/pre-push first.' >&2
  exit 1
fi
git config --local core.hooksPath .githooks
echo 'Installed the Personal OS pre-push hook for this checkout.'
