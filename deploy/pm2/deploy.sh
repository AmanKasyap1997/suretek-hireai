#!/usr/bin/env bash
# Deploys the checked-out version with DEPLOY_MODE=pm2: builds the console and the
# API on this server, backs up, migrates and (re)starts the API under PM2.
# The first run also starts it. The API is down while it builds and migrates
# (usually 1-3 minutes); the console switches over only at the end.
set -euo pipefail
# shellcheck source=deploy/common.sh
source "$(dirname "$0")/../common.sh"
fail() { echo "Deploy: $1" >&2; exit 1; }
pm2_mode || fail 'set DEPLOY_MODE=pm2 in .env (Docker mode uses deploy/deploy.sh)'
"$DEPLOY_DIR/preflight.sh"
lock_operations
tools=(git node npm pm2 psql jq curl)
backups_disabled || tools+=(pg_dump age rsync)
for tool in "${tools[@]}"; do
  command -v "$tool" >/dev/null || fail "$tool is not installed (see deploy/pm2/README.md)"
done
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || fail "Node.js 24 is required, found $(node -v); set HIREAI_NODE_BIN"
cd "$ROOT_DIR"
[[ -z $(git status --porcelain --untracked-files=no) ]] || fail 'tracked files have local changes; deploy a clean checkout of a release tag'
mkdir -p var/log
# PM2 gets no secrets: the API reads .env itself.
pm2_clean() { env -i HOME="$HOME" PATH="$PATH" HIREAI_NODE_BIN="${HIREAI_NODE_BIN:-}" pm2 "$@"; }

api_stopped=false
failed() {
  local status=$?
  trap - EXIT
  if (( status != 0 )); then
    ping_status /fail
    if $api_stopped; then
      echo 'Deployment failed with the API stopped. Fix the cause and run this again, or check out the previous release and run it. Migrations are forward-only: after a migration failure, restore the backup.' >&2
    else
      echo 'Deployment failed; the running version was not changed.' >&2
    fi
  fi
  rm -rf web/dist.next
  exit "$status"
}
trap failed EXIT

echo '1/6 Building the console (the current version keeps running)...'
(
  cd web
  npm ci --include=dev --no-audit --no-fund
  npx tsc --noEmit
  npx vite build --outDir dist.next --emptyOutDir
)
[[ -f web/dist.next/index.html ]] || fail 'console build produced no index.html'

echo '2/6 Backing up...'
"$DEPLOY_DIR/backup.sh"

echo '3/6 Stopping the API and building it...'
if api_running; then stop_api; fi
api_stopped=true
npm ci --include=dev --no-audit --no-fund
# A fresh build, as in the Docker image: no compiled leftovers of removed files.
rm -rf dist
npm run build

echo '4/6 Migrating the database...'
node dist/scripts/migrate.js

echo '5/6 Starting the API...'
pm2_clean startOrRestart "$DEPLOY_DIR/pm2/ecosystem.config.cjs"
wait_api_ready
api_stopped=false
pm2_clean save >/dev/null

echo '6/6 Switching the console to the new build...'
rm -rf web/dist.old
if [[ -d web/dist ]]; then mv web/dist web/dist.old; fi
mv web/dist.next web/dist
rm -rf web/dist.old

curl --proto '=https' --fail --silent --show-error --max-time 15 "https://$DOMAIN/api/v1/health/ready" >/dev/null \
  || fail "the API is running locally but https://$DOMAIN does not reach it; check the Apache site"
ping_status ''
echo "Deployment healthy: https://$DOMAIN/console"
