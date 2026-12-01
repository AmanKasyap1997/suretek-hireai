#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=deploy/common.sh
source "$(dirname "$0")/common.sh"
trap 'status=$?; if (( status != 0 )); then ping_status /fail; fi' EXIT
lock_operations
# Every organization, each acting as its earliest active administrator. Prints
# totals; exits non-zero (and pings /fail) if any organization's run failed.
case ${1:-} in
  scan) command=documents:scan ;;
  retention) command=retention ;;
  *) echo 'Usage: maintenance.sh scan|retention' >&2; exit 1 ;;
esac
if pm2_mode; then
  # The compiled scripts behind those npm commands (see package.json).
  case $command in
    documents:scan) script=dist/scripts/documents-scan.js ;;
    retention) script=dist/scripts/retention.js ;;
  esac
  cd "$ROOT_DIR"
  node "$script" --all-organizations
else
  dc run --rm --no-deps api npm run "$command" -- --all-organizations
fi
