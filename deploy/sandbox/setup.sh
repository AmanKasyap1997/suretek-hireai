#!/usr/bin/env bash
# Sets up the code runner for the coding round (round 3) on this Linux server:
# bubblewrap, an unprivileged user the candidates' code runs as, a root-owned
# copy of Node.js for it, and the one sudo rule HireAI needs.
#
#   sudo bash ./deploy/sandbox/setup.sh --app-user webadmin [--node /path/to/node] [--fix-apparmor]
#
# Safe to run again. It changes nothing in HireAI's .env: it prints the lines to add.
# See deploy/sandbox/README.md.
set -euo pipefail

SANDBOX_USER=hireai-sandbox
BASE_DIR=/opt/hireai-sandbox
SUDOERS_FILE=/etc/sudoers.d/hireai-sandbox
PROFILE=/etc/apparmor.d/bwrap

die() {
  echo "ERROR: $*" >&2
  exit 1
}
step() { echo "==> $*"; }

app_user=${SUDO_USER:-}
node_src=
fix_apparmor=false
while (($#)); do
  case $1 in
    --app-user)
      app_user=${2:?--app-user needs a user name}
      shift 2
      ;;
    --node)
      node_src=${2:?--node needs a path}
      shift 2
      ;;
    --fix-apparmor)
      fix_apparmor=true
      shift
      ;;
    -h | --help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done

[[ $(uname -s) == Linux ]] || die 'The code runner needs Linux.'
[[ $EUID -eq 0 ]] || die 'Run this as root: sudo bash ./deploy/sandbox/setup.sh --app-user USER'
[[ -n $app_user && $app_user != root ]] || die 'Say which user runs HireAI: --app-user webadmin'
id "$app_user" > /dev/null 2>&1 || die "There is no user named $app_user."
[[ $app_user != "$SANDBOX_USER" ]] || die 'The sandbox user must differ from the user that runs HireAI.'

step 'Installing bubblewrap and the tools it needs'
if command -v apt-get > /dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y bubblewrap python3 sudo util-linux coreutils
else
  command -v bwrap > /dev/null 2>&1 || die 'Install bubblewrap (bwrap), python3 and sudo with your package manager, then run this again.'
fi
for tool in bwrap timeout prlimit python3 sudo; do
  command -v "$tool" > /dev/null 2>&1 || die "$tool is missing."
done

step "Creating the user $SANDBOX_USER (no login, no home)"
if id "$SANDBOX_USER" > /dev/null 2>&1; then
  echo "    $SANDBOX_USER already exists"
else
  useradd --system --no-create-home --shell /usr/sbin/nologin --user-group "$SANDBOX_USER"
fi

step "Copying Node.js for candidates' JavaScript to $BASE_DIR/node/node"
if [[ -z $node_src ]]; then
  node_src=$(command -v node || true)
fi
[[ -n $node_src && -x $node_src ]] || die 'Node.js was not found. Pass its path: --node /path/to/node'
node_src=$(readlink -f "$node_src")
install -d -m 0755 -o root -g root "$BASE_DIR" "$BASE_DIR/node"
# A root-owned copy: the user the code runs as can run it but never change it.
install -m 0755 -o root -g root "$node_src" "$BASE_DIR/node/node"
"$BASE_DIR/node/node" --version

step "Letting $app_user run only bubblewrap, timeout and prlimit as $SANDBOX_USER"
bwrap_bin=$(readlink -f "$(command -v bwrap)")
timeout_bin=$(readlink -f "$(command -v timeout)")
prlimit_bin=$(readlink -f "$(command -v prlimit)")
rule=$(mktemp)
trap 'rm -f "$rule"' EXIT
{
  echo "# Written by deploy/sandbox/setup.sh: HireAI runs candidates' code as $SANDBOX_USER."
  echo "$app_user ALL=($SANDBOX_USER) NOPASSWD: $timeout_bin, $prlimit_bin, $bwrap_bin"
} > "$rule"
command -v visudo > /dev/null 2>&1 || die 'visudo is missing, so the sudo rule cannot be checked.'
visudo -cf "$rule" > /dev/null || die 'The generated sudo rule is not valid.'
install -m 0440 -o root -g root "$rule" "$SUDOERS_FILE"

# What the code runner does, as the app user: the same command shape HireAI uses.
probe() {
  sudo -u "$app_user" sudo -n -u "$SANDBOX_USER" -- \
    bwrap --unshare-all --die-with-parent \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --proc /proc --dev /dev --tmpfs /tmp -- /usr/bin/id -u 2>&1
}

step 'Trying it'
if ! out=$(probe); then
  if [[ -d /etc/apparmor.d ]] && grep -qi 'apparmor\|userns\|uid map\|Operation not permitted' <<< "$out"; then
    echo "    Not working yet: $out"
    echo '    This looks like Ubuntu 24.04+, which blocks unprivileged user namespaces by default.'
    if $fix_apparmor; then
      step "Allowing bubblewrap in AppArmor ($PROFILE)"
      cat > "$PROFILE" << 'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
EOF
      apparmor_parser -r "$PROFILE"
      out=$(probe) || die "Still failing after the AppArmor change: $out"
    else
      die "Run this again with --fix-apparmor to allow bubblewrap, or see deploy/sandbox/README.md. ($out)"
    fi
  else
    die "The test run failed: $out"
  fi
fi
expected=$(id -u "$SANDBOX_USER")
[[ $out == "$expected" ]] || die "The test program ran as user $out, not $SANDBOX_USER ($expected)."
echo "    ok: a program in the sandbox ran as $SANDBOX_USER"

cat << EOF

Done. Add these lines to HireAI's .env, then restart the API (pm2 restart hireai-api --update-env):

CODE_SANDBOX=bwrap
CODE_SANDBOX_USER=$SANDBOX_USER
CODE_SANDBOX_NODE=$BASE_DIR/node/node

Then, in the console: Integrations → AI calling → Interview rounds → turn on round 3 and
press "Check the code runner now". HireAI runs its own safety self-test and only runs
candidates' code once it passes.
EOF
