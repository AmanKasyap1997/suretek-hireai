#!/usr/bin/env bash
# Try the coding round (round 3) on your own computer (Windows, macOS or Linux).
# Needs Docker. Run it from Git Bash, macOS or Linux terminal:
#
#   bash deploy/sandbox/local-test.sh up      start the Linux API with the code runner (emails use your .env's SMTP)
#   bash deploy/sandbox/local-test.sh up --catch-mail   the same, but emails go to a local mail catcher instead
#   bash deploy/sandbox/local-test.sh scan    run the housekeeping job (finishes timed-out tests, deletes old recordings)
#   bash deploy/sandbox/local-test.sh logs    follow the API's log
#   bash deploy/sandbox/local-test.sh diagnose  say why the API cannot start
#   bash deploy/sandbox/local-test.sh down    stop it (your database stays)
#
# See deploy/sandbox/README.md ("Try it on your computer"). LOCAL TEST ONLY.
set -euo pipefail
cd "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../.."

die() {
  echo "ERROR: $*" >&2
  exit 1
}
ENV_FILE=${LOCAL_TEST_ENV_FILE:-.env}
# Remembers that the last "up" chose the mail catcher, for the other commands.
CATCHER_MARK=work/local-mail/in-use
# The same settings file for the containers and for the values Compose substitutes.
compose() {
  local files=(-f compose.yaml -f deploy/sandbox/compose.local-test.yaml)
  if [[ -f $CATCHER_MARK ]]; then files+=(-f deploy/sandbox/compose.local-test.mail.yaml); fi
  docker compose --env-file "$ENV_FILE" "${files[@]}" --profile coding-test "$@"
}
setting() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '\r"'"'" || true; }

case ${1:-} in
  up)
    catch_mail=false
    if [[ ${2:-} == --catch-mail ]]; then catch_mail=true; fi
    # On Windows, PowerShell's "bash" is WSL's, which cannot use Docker Desktop's paths.
    if grep -qi microsoft /proc/version 2> /dev/null; then
      die 'This is the WSL bash. Run the script with Git Bash instead: open "Git Bash", or from PowerShell: & "C:\Program Files\Git\bin\bash.exe" deploy/sandbox/local-test.sh up'
    fi
    command -v docker > /dev/null 2>&1 || die 'Docker was not found. Install Docker Desktop.'
    docker version > /dev/null 2>&1 || die 'Docker is not running. Start Docker Desktop and wait until it is ready.'
    [[ -f $ENV_FILE ]] || die 'There is no .env: follow "Run locally" in README.md first.'
    mkdir -p work/local-mail
    if $catch_mail; then
      # Disposable TLS certificate for the mail catcher (the API insists on TLS),
      # made inside Docker so nothing depends on this computer's openssl settings.
      if [[ ! -f work/local-mail/cert.pem ]]; then
        # pwd -W: the Windows form of the path, which Docker Desktop understands (Git Bash).
        here=$(pwd -W 2> /dev/null || pwd)
        MSYS_NO_PATHCONV=1 docker run --rm -v "$here/work/local-mail:/out" node:24-bookworm sh -c \
          "openssl req -x509 -newkey rsa:2048 -nodes -keyout /out/key.pem -out /out/cert.pem -days 30 -subj /CN=mail -addext subjectAltName=DNS:mail,DNS:localhost,IP:127.0.0.1 > /dev/null 2>&1 && chmod 644 /out/key.pem /out/cert.pem" > /dev/null || die 'The mail certificate could not be made.'
      fi
      touch "$CATCHER_MARK"
    else
      [[ $(setting EMAIL_ADAPTER) == smtp && -n $(setting SMTP_HOST) ]] ||
        die 'Your .env has no SMTP settings (EMAIL_ADAPTER=smtp, SMTP_HOST...), so the test link could not be emailed. Add them, or run: up --catch-mail'
      # Back from the mail catcher: remove it.
      if [[ -f $CATCHER_MARK ]]; then
        compose rm -sf mail > /dev/null 2>&1 || true
        rm -f "$CATCHER_MARK"
      fi
    fi
    # Port 3000 is the API's: a regular npm run dev would keep the Linux one out.
    if (echo > /dev/tcp/127.0.0.1/3000) 2> /dev/null && [[ -z $(compose ps -q --status running coding-api 2> /dev/null) ]]; then
      die 'Something is already using port 3000, probably the API started with npm run dev. Stop it (Ctrl+C in its window) and run this again.'
    fi
    echo '==> Building the API (npm run build)'
    npm run build
    echo '==> Starting the Linux API (the first time installs bubblewrap: a few minutes)'
    services=(coding-api)
    if $catch_mail; then services+=(mail); fi
    if ! compose up -d --build --wait --remove-orphans "${services[@]}"; then
      echo
      echo 'The Linux API did not start. Why:'
      compose run --rm --no-deps --entrypoint bash coding-api deploy/sandbox/in-container.sh node deploy/sandbox/diagnose.cjs || true
      die 'See the reason above. The command "logs" of this script shows the rest.'
    fi
    echo
    echo 'Ready.'
    echo "  API      http://localhost:3000/api/v1  (a Linux container: this is what runs candidates' code)"
    if $catch_mail; then
      echo '  Emails   http://localhost:8025  (caught here; nothing is sent to real addresses)'
    else
      echo "  Emails   sent with the SMTP settings in your .env, to the candidate's real email address"
    fi
    echo '  Console  cd web && npm run dev, then open http://localhost:5173/console/'
    ;;
  scan)
    compose exec coding-api runuser -u node -- bash deploy/sandbox/in-container.sh node dist/scripts/documents-scan.js --all-organizations || true
    echo
    echo 'The coding part ran first: timed-out tests are finished and old recordings deleted.'
    echo 'Here "failedOrganizations" is expected: the virus-scan part needs ClamAV, which a laptop setup does not have.'
    exit 0
    ;;
  diagnose)
    compose run --rm --no-deps --entrypoint bash coding-api deploy/sandbox/in-container.sh node deploy/sandbox/diagnose.cjs
    ;;
  logs)
    compose logs -f --tail 100 coding-api
    ;;
  down)
    if [[ -f $CATCHER_MARK ]]; then compose rm -sf coding-api mail; else compose rm -sf coding-api; fi
    ;;
  *)
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
