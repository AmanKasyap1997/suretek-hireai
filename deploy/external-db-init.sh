#!/usr/bin/env bash
# One-time (and repeatable) setup of an external PostgreSQL for HireAI: checks the
# server, then creates or updates the limited roles hireai_owner and hireai_app with
# the generated passwords in .env, and makes hireai_owner own the HireAI database.
# Uses DATABASE_ADMIN_URL; never touches other databases' data.
set -euo pipefail
# shellcheck source=deploy/common.sh
source "$(dirname "$0")/common.sh"
fail() { echo "External database: $1" >&2; exit 1; }
external_db || fail 'set DATABASE_URL in .env first (see deploy/README.md "External PostgreSQL")'
"$DEPLOY_DIR/preflight.sh" >/dev/null
lock_operations
database=$(app_database)
parse_pg_url "$DATABASE_ADMIN_URL"
admin_user=$PG_URL_USER
admin_database=$PG_URL_DB
sql() { db_client "$1" psql -X -v ON_ERROR_STOP=1 -At; }

echo "Checking PostgreSQL at $PG_URL_HOST:$PG_URL_PORT as $admin_user..."
version=$(echo 'SHOW server_version_num' | sql "$admin_database") || fail "cannot connect as $admin_user. Check DATABASE_ADMIN_URL, listen_addresses and pg_hba.conf"
(( version >= 130000 )) || fail "PostgreSQL 13 or newer is required (found $version)"
[[ $(echo 'SELECT rolsuper FROM pg_roles WHERE rolname = current_user' | sql "$admin_database") == t ]] \
  || fail "$admin_user must be a superuser: it creates the roles and reads past row-level security for backups"
[[ $(echo "SELECT count(*) FROM pg_available_extensions WHERE name = 'btree_gist'" | sql "$admin_database") == 1 ]] \
  || fail 'the btree_gist extension is missing (install the postgresql-contrib package)'
if [[ $(echo "SELECT count(*) FROM pg_database WHERE datname = '$database'" | sql "$admin_database") == 1 ]]; then
  # Never take over a database that holds someone else's tables.
  foreign=$(echo "SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tableowner <> 'hireai_owner'" | sql "$database")
  [[ $foreign == 0 ]] || fail "database $database already has $foreign table(s) not owned by hireai_owner. Use an empty database"
fi

echo "Creating or updating roles hireai_owner and hireai_app, and database $database..."
parse_pg_url "$DATABASE_ADMIN_URL"
if pm2_mode; then
  PGHOST=$PG_URL_HOST PGPORT=$PG_URL_PORT PGPASSWORD=$PG_URL_PASSWORD PGSSLMODE=${PGSSLMODE:-disable} \
    POSTGRES_USER=$admin_user POSTGRES_DB=$admin_database HIREAI_DATABASE=$database \
    bash "$ROOT_DIR/database/init/01-create-roles.sh"
  echo 'Done. Next: ./deploy/pm2/deploy.sh'
  exit 0
fi
PGHOST=$PG_URL_HOST PGPORT=$PG_URL_PORT PGPASSWORD=$PG_URL_PASSWORD PGSSLMODE=${PGSSLMODE:-disable} \
  POSTGRES_USER=$admin_user POSTGRES_DB=$admin_database HIREAI_DATABASE=$database \
  dc run --rm --no-deps -T \
  -e PGHOST -e PGPORT -e PGPASSWORD -e PGSSLMODE -e POSTGRES_USER -e POSTGRES_DB \
  -e HIREAI_DATABASE -e HIREAI_OWNER_PASSWORD -e HIREAI_APP_PASSWORD \
  -v "$ROOT_DIR/database/init/01-create-roles.sh:/init/01-create-roles.sh:ro" \
  db-client bash /init/01-create-roles.sh
echo "Done. Next: ./deploy/dc.sh run --rm --no-deps migrate"
