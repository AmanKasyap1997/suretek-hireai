#!/usr/bin/env bash
# Docker Compose for this deployment with the right files and .env, e.g.
#   ./deploy/dc.sh ps
#   ./deploy/dc.sh logs api --tail 50
# It adds compose.external-db.yaml when DATABASE_URL is set in .env.
set -euo pipefail
# shellcheck source=deploy/common.sh
source "$(dirname "$0")/common.sh"
dc "$@"
