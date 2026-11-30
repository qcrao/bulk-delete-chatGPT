#!/usr/bin/env bash
# Release regression test for bulk delete (see docs/regression-test.md).
# Usage: scripts/regression-delete.sh [count]   (default 3, minimum 3)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
COUNT="${1:-3}"
if ! [[ "$COUNT" =~ ^[0-9]+$ ]] || [ "$COUNT" -lt 3 ]; then
  echo "count must be a whole number, at least 3" >&2
  exit 2
fi

if ! command -v ego-browser >/dev/null; then
  echo "ego-browser not found; install ego lite first" >&2
  exit 2
fi

# Escape what sed treats specially in a replacement: backslash, & and the # delimiter.
REPO_SED="$(printf '%s' "$REPO" | sed -e 's/[\\&#]/\\&/g')"
sed -e "s#__REPO__#${REPO_SED}#" -e "s#__COUNT__#${COUNT}#" \
  "$REPO/scripts/regression/ego-delete.mjs" | ego-browser nodejs
