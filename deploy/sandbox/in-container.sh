#!/usr/bin/env bash
# Runs inside the local-test container (deploy/sandbox/compose.local-test.yaml):
# your .env's DATABASE_URL names "localhost", which inside a container is the
# container itself, so it is pointed at your computer (host.docker.internal)
# instead, wherever your database runs: in Docker, or installed on Windows. The
# port, password and everything else stay as your .env has them. Then runs the command.
set -euo pipefail
if [[ -n ${DATABASE_URL:-} ]]; then
  DATABASE_URL=$(sed -E 's#@(localhost|127\.0\.0\.1)([:/?]|$)#@host.docker.internal\2#' <<< "$DATABASE_URL")
  export DATABASE_URL
fi
exec "$@"
