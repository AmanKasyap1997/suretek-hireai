#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=deploy/common.sh
source "$(dirname "$0")/common.sh"
fail() { echo "Preflight: $1" >&2; exit 1; }
[[ ${DEPLOY_MODE:-docker} =~ ^(docker|pm2)$ ]] || fail 'DEPLOY_MODE must be docker or pm2'
# Images and certificates belong to Docker mode; PM2 mode builds here behind Apache.
docker_only=(ACME_EMAIL IMAGE_TAG)
pm2_mode && docker_only=()
[[ ${BACKUP_DISABLED_ACKNOWLEDGED:-false} =~ ^(true|false)$ ]] || fail 'BACKUP_DISABLED_ACKNOWLEDGED must be true or false'
# Backups need an encryption key and an offsite copy, unless explicitly turned off.
backup_settings=(BACKUP_AGE_RECIPIENT BACKUP_RSYNC_DEST)
backups_disabled && backup_settings=()
required=(DOMAIN "${docker_only[@]}" JWT_SECRET POSTGRES_ADMIN_PASSWORD HIREAI_OWNER_PASSWORD HIREAI_APP_PASSWORD MALWARE_SCANNER CAPTCHA_PROVIDER TURNSTILE_SITE_KEY TURNSTILE_SECRET_KEY EMAIL_ADAPTER SMTP_HOST SMTP_USER SMTP_PASSWORD SMTP_FROM PUBLIC_WEB_BASE_URL CORS_ORIGINS "${backup_settings[@]}" TENANT_ID MAINTENANCE_ACTOR_ID)
for key in "${required[@]}"; do [[ -n ${!key:-} ]] || fail "missing $key"; done
for key in POSTGRES_ADMIN_PASSWORD HIREAI_OWNER_PASSWORD HIREAI_APP_PASSWORD JWT_SECRET; do
  value=${!key}
  [[ ${#value} -ge 32 && $value =~ ^[A-Za-z0-9_-]+$ && ! ${value,,} =~ dev_only|postgres|password|change|replace|placeholder ]] || fail "unsafe $key (use generated URI-safe secrets)"
done
[[ $POSTGRES_ADMIN_PASSWORD != "$HIREAI_OWNER_PASSWORD" && $POSTGRES_ADMIN_PASSWORD != "$HIREAI_APP_PASSWORD" && $HIREAI_OWNER_PASSWORD != "$HIREAI_APP_PASSWORD" ]] || fail 'database passwords must differ'
[[ $DOMAIN =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$ && ! $DOMAIN =~ example\.(com|org|net)$|localhost ]] || fail 'a real DNS domain is required'
pm2_mode || [[ $IMAGE_TAG =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'IMAGE_TAG must be a version tag'
[[ $PUBLIC_WEB_BASE_URL =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$ ]] || fail 'PUBLIC_WEB_BASE_URL must be an HTTPS origin'
IFS=',' read -ra origins <<< "$CORS_ORIGINS"
[[ ${#origins[@]} -gt 0 && $CORS_ORIGINS != *, ]] || fail 'exact CORS origins required'
for origin in "${origins[@]}"; do [[ $origin =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || fail 'CORS requires exact HTTPS origins'; done
[[ $MALWARE_SCANNER == clamav ]] || fail 'ClamAV scanner is required for the pilot'
[[ $CAPTCHA_PROVIDER == turnstile && $TURNSTILE_SECRET_KEY != *placeholder* ]] || fail 'real CAPTCHA is required'
[[ ${#SMTP_PASSWORD} -ge 16 && ! ${SMTP_PASSWORD,,} =~ dev_only|password|change|replace|placeholder ]] || fail 'unsafe SMTP_PASSWORD'
[[ $EMAIL_ADAPTER == smtp && $SMTP_FROM == *@* && $SMTP_HOST != localhost ]] || fail 'real SMTP is required'
if ! backups_disabled; then
  [[ $BACKUP_AGE_RECIPIENT =~ ^age1[0-9a-z]{58}$ ]] || fail 'an age public recipient is required'
  [[ $BACKUP_RSYNC_DEST =~ ^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:/[A-Za-z0-9_./-]+/$ ]] || fail 'BACKUP_RSYNC_DEST must be user@host:/dedicated/path/'
  [[ ${BACKUP_RETENTION_DAYS:-14} =~ ^[1-9][0-9]*$ ]] || fail 'positive backup retention required'
fi
for key in TENANT_ID MAINTENANCE_ACTOR_ID; do [[ ${!key} =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] || fail "invalid $key"; done
[[ ${RESUME_STORAGE:-local} == local ]] || fail 'automated pilot backups require local storage; implement S3 versioned backup before switching'
[[ ${RESUME_STORAGE_ALLOW_LOCAL_IN_PRODUCTION:-} == true ]] || fail 'persistent local storage acknowledgement required'
case ${CADDYFILE:-Caddyfile} in
  Caddyfile)
    [[ ${TRUST_PROXY:-} == 1 ]] || fail 'TRUST_PROXY=1 required'
    [[ -z ${CADDY_HTTP_PORT:-}${CADDY_HTTPS_PORT:-} ]] || fail 'CADDY_HTTP_PORT/CADDY_HTTPS_PORT are only for CADDYFILE=Caddyfile.behind-proxy'
    ;;
  Caddyfile.behind-proxy)
    # The front web server and Caddy are two proxy hops.
    [[ ${TRUST_PROXY:-} == 2 ]] || fail 'TRUST_PROXY=2 required behind another web server'
    # Plain HTTP must stay on this machine: only the front web server may reach it.
    for key in CADDY_HTTP_PORT CADDY_HTTPS_PORT; do
      [[ ${!key:-} =~ ^127\.0\.0\.1:[0-9]{2,5}$ ]] || fail "$key must be 127.0.0.1:PORT behind another web server"
    done
    [[ $CADDY_HTTP_PORT != "$CADDY_HTTPS_PORT" ]] || fail 'CADDY_HTTP_PORT and CADDY_HTTPS_PORT must differ'
    ;;
  *) fail 'CADDYFILE must be Caddyfile or Caddyfile.behind-proxy' ;;
esac
[[ -z ${HEALTHCHECK_PING_URL:-} || $HEALTHCHECK_PING_URL == https://* ]] || fail 'healthcheck ping must use HTTPS'
if external_db; then
  # External PostgreSQL: the app and migrations use the two limited roles that
  # deploy/external-db-init.sh creates with these generated passwords.
  url_hint='use postgresql://user:password@host:port/database and percent-encode the password (@ as %40)'
  parse_pg_url "$DATABASE_URL" || fail "invalid DATABASE_URL: $url_hint"
  [[ $PG_URL_USER == hireai_app && $PG_URL_PASSWORD == "$HIREAI_APP_PASSWORD" ]] || fail 'DATABASE_URL must use hireai_app with HIREAI_APP_PASSWORD'
  [[ $PG_URL_HOST != postgres ]] || fail 'DATABASE_URL points at the bundled database; remove it to use the bundled one'
  app_target="$PG_URL_HOST:$PG_URL_PORT/$PG_URL_DB"
  [[ $PG_URL_DB != postgres && $PG_URL_DB != template* && ! $PG_URL_DB =~ ^hireai_restore_ ]] || fail 'DATABASE_URL needs a dedicated HireAI database'
  parse_pg_url "${DATABASE_MIGRATION_URL:-}" || fail "invalid DATABASE_MIGRATION_URL: $url_hint"
  [[ $PG_URL_USER == hireai_owner && $PG_URL_PASSWORD == "$HIREAI_OWNER_PASSWORD" ]] || fail 'DATABASE_MIGRATION_URL must use hireai_owner with HIREAI_OWNER_PASSWORD'
  [[ "$PG_URL_HOST:$PG_URL_PORT/$PG_URL_DB" == "$app_target" ]] || fail 'DATABASE_URL and DATABASE_MIGRATION_URL must name the same server and database'
  parse_pg_url "${DATABASE_ADMIN_URL:-}" || fail "invalid DATABASE_ADMIN_URL: $url_hint"
  [[ ! $PG_URL_USER =~ ^hireai_(app|owner)$ ]] || fail 'DATABASE_ADMIN_URL must be an administrative role, not hireai_app or hireai_owner'
  [[ "$PG_URL_HOST:$PG_URL_PORT" == "${app_target%/*}" ]] || fail 'DATABASE_ADMIN_URL must name the same server as DATABASE_URL'
  [[ ${PGSSLMODE:-disable} =~ ^(disable|require)$ ]] || fail 'PGSSLMODE must be disable or require'
fi
if pm2_mode; then
  # Docker Compose supplies these in Docker mode; here they come from .env.
  external_db || fail 'DEPLOY_MODE=pm2 needs DATABASE_URL, DATABASE_MIGRATION_URL and DATABASE_ADMIN_URL'
  [[ $DATABASE_URL != *@host.docker.internal* ]] || fail 'DEPLOY_MODE=pm2 runs on this machine: use 127.0.0.1 (not host.docker.internal) in the database URLs'
  [[ ${NODE_ENV:-} == production ]] || fail 'NODE_ENV=production required'
  # Only Apache may reach the API.
  [[ ${HOST:-} == 127.0.0.1 ]] || fail 'HOST=127.0.0.1 required: the API must not listen publicly'
  [[ ${PORT:-3000} =~ ^[0-9]{2,5}$ ]] || fail 'PORT must be a port number'
  [[ ${SWAGGER_ENABLED:-} == false ]] || fail 'SWAGGER_ENABLED=false required'
  [[ ${RESUME_STORAGE_ROOT:-} == "$DATA_DIR/resumes" ]] || fail "RESUME_STORAGE_ROOT=$DATA_DIR/resumes required, so backups include resumes"
  [[ ${TURNSTILE_EXPECTED_HOSTNAME:-} == "$DOMAIN" && ${TURNSTILE_EXPECTED_ACTION:-} == apply ]] || fail "TURNSTILE_EXPECTED_HOSTNAME=$DOMAIN and TURNSTILE_EXPECTED_ACTION=apply required"
  [[ ${PUBLIC_API_BASE_URL:-} == "https://$DOMAIN" ]] || fail "PUBLIC_API_BASE_URL=https://$DOMAIN required (AI phone calls reach the API there)"
  [[ ${CLAMAV_HOST:-127.0.0.1} == 127.0.0.1 || ${CLAMAV_HOST:-} == localhost ]] || fail 'CLAMAV_HOST must be this machine'
fi
echo 'Preflight configuration passed'
