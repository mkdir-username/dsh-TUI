#!/usr/bin/env bash
# Local pre-commit gate: the agent map must validate, and the commit prints the
# gates that prove the staged change.
#
# Installed per clone by `pnpm hooks:install`, which symlinks this file into
# `.git/hooks/pre-commit`. The global core.hooksPath delegates there, so this
# rides on top of the machine-wide hooks instead of replacing them.
set -uo pipefail

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
[ -f "$root/scripts/agent-map.mjs" ] || exit 0
command -v node >/dev/null 2>&1 || exit 0
cd "$root" || exit 0

if ! output=$(node scripts/agent-map.mjs --validate 2>&1); then
  echo "agent-map: the map does not validate — commit stopped" >&2
  printf '%s\n' "$output" | sed 's/^/  /' >&2
  echo "agent-map: fix docs/agent/map.json, or bypass once with git commit --no-verify" >&2
  exit 1
fi

node scripts/agent-map.mjs --check --staged | sed 's/^/agent-map: /'
exit 0
