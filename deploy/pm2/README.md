# Deploying with PM2 and Apache (no Docker)

`DEPLOY_MODE=pm2` runs HireAI the way the server's other sites run:

- the console is built into `web/dist` and **Apache** serves it at `/console`;
- the API is built into `dist/` and runs under **PM2** on `127.0.0.1` only;
- Apache forwards `/api/` to it, including the WebSockets that carry AI-call audio;
- the server's own **PostgreSQL** and **ClamAV** are used.

Everything here was tested end to end on Debian 12 with Apache 2.4, PostgreSQL 15, Node.js 24 and PM2 6: first deploy and update, backup and restore drill, maintenance jobs, and HTTPS, header, limit and WebSocket checks. The Docker runbook ([../README.md](../README.md)) remains the alternative. The scripts (`preflight.sh`, `backup.sh`, `restore.sh`, `maintenance.sh`, `external-db-init.sh`, `deploy.sh`) work in both modes and read the mode from `.env`.

## What you need on the server

| Need                                | Check                                         | Notes                                                                                                                                                                                                                |
| ----------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js **24**                      | `node -v`                                     | If the server's `node` is another version (other sites), install 24 with [nvm](https://github.com/nvm-sh/nvm) for the HireAI user and set `HIREAI_NODE_BIN` in `.env` to its `bin` folder. Only HireAI then uses it. |
| PM2                                 | `pm2 -v`                                      | If PM2 already runs other sites as this user, HireAI joins the same PM2. Otherwise `npm install -g pm2`, then once: `pm2 startup` and run the command it prints.                                                     |
| PostgreSQL **13+** with a superuser | `sudo -u postgres psql -c 'SELECT version()'` | Same server. Its `pg_dump` and `psql` are used for backups, and must not be older than the server.                                                                                                                   |
| Apache **2.4.47+**                  | `apache2 -v`                                  | `sudo a2enmod ssl proxy proxy_http proxy_wstunnel headers rewrite alias`                                                                                                                                             |
| ClamAV daemon on TCP                | see below                                     | Production refuses to accept resumes without a virus scanner.                                                                                                                                                        |
| `git jq curl age rsync`             |                                               | `sudo apt install -y git jq curl age rsync`                                                                                                                                                                          |

ClamAV (about 1-1.5 GB RAM):

```sh
sudo apt install -y clamav-daemon clamav-freshclam netcat-openbsd
sudo systemctl stop clamav-freshclam && sudo freshclam && sudo systemctl start clamav-freshclam
printf 'TCPSocket 3310\nTCPAddr 127.0.0.1\n' | sudo tee -a /etc/clamav/clamd.conf
sudo systemctl restart clamav-daemon
printf 'PING' | nc -q1 127.0.0.1 3310   # PONG
```

## First deployment

Run everything as the user that owns `/srv/hireai`, except the `sudo` lines.

1. **Check out a release** at `/srv/hireai` (never inside `/var/www`): `git fetch --tags && git checkout vX.Y.Z`.
2. **Settings:**
   - Run `./deploy/generate-secrets.sh` and then `chmod 600 .env`.
   - Fill in the blank values, and add everything in [env.pm2.example](env.pm2.example).
   - Copy `HIREAI_APP_PASSWORD` and `HIREAI_OWNER_PASSWORD` into the two database URLs.
   - Percent-encode the admin password (`@` as `%40`).
   - Keep a safe copy of `INTEGRATION_ENCRYPTION_KEY`: if it is lost or changed, every connected integration must be reconnected.
3. **Folders:** `install -d -m 700 var && install -d -m 750 data data/resumes`.
4. **Check:** `./deploy/preflight.sh`.
5. **Database roles:**
   - Run `./deploy/external-db-init.sh`. It checks PostgreSQL, then creates the limited roles `hireai_app` and `hireai_owner` and gives `hireai_owner` the (empty) HireAI database.
   - The API refuses to start as a superuser, a BYPASSRLS role or a table owner, because row-level security keeps organizations apart.
6. **Deploy:** `./deploy/deploy.sh`. It builds the console, backs up, builds the API, migrates, starts it under PM2 (`pm2 save` included) and switches the console.
7. **First admin.** As the HireAI user:

   ```sh
   cd /srv/hireai
   BOOTSTRAP_TENANT_ID=$(cat /proc/sys/kernel/random/uuid) BOOTSTRAP_TENANT_SLUG=platform \
   BOOTSTRAP_TENANT_NAME='…' BOOTSTRAP_ADMIN_NAME='…' BOOTSTRAP_ADMIN_EMAIL='…' \
   BOOTSTRAP_ADMIN_PASSWORD='…' node dist/scripts/bootstrap-platform.js
   ```

   Then create organizations in the console. The scan and retention jobs cover every organization automatically (each as its earliest active HR Admin), so nothing more is needed on the server when organizations are added.

8. **Apache site:**
   - Start from [apache-hireai.conf.example](apache-hireai.conf.example): replace the domain, and keep your Certbot certificate lines.
   - Run `sudo apache2ctl configtest && sudo systemctl reload apache2`.
   - It serves only `web/dist`: every other path, including `.env` and `data/`, is a 404.
   - It copies HireAI's security headers (CSP, including the Turnstile exception for careers pages; HSTS; no framing) and its request-size limits.
9. **Scheduled jobs:**
   - What they do: virus scan every 5 minutes, retention at 02:30, backup at 01:30.
   - Install the files:

     ```sh
     sudo cp deploy/systemd/hireai-*.timer deploy/pm2/systemd/hireai-*.service /etc/systemd/system/
     sudo sed -i "s/^User=deploy/User=$USER/; s/^Group=deploy/Group=$USER/" /etc/systemd/system/hireai-*.service
     sudo systemctl daemon-reload
     sudo systemctl enable --now hireai-scan.timer hireai-retention.timer hireai-backup.timer
     ```

## The coding round (optional)

Round 3 of the interview rounds is a timed coding test that **runs candidates' code on this server**. It stays off until you set up the code runner and understand what that means:

```sh
sudo bash ./deploy/sandbox/setup.sh --app-user "$USER"
```

then add the three `CODE_SANDBOX*` lines it prints to `.env` and `pm2 restart hireai-api --update-env`. Read [../sandbox/README.md](../sandbox/README.md) first: it explains the protections, what they do not cover (the code shares this machine's kernel), and the disk space screen recordings need (about 135 MB per test-hour, kept 15 days). The scan timer from the previous step also finishes tests that ran out of time and deletes old recordings.

## Updates

```sh
cd /srv/hireai && git fetch --tags && git checkout vX.Y.Z && ./deploy/deploy.sh
```

- **While it runs:** the console keeps working while its new version builds. The API is down while it is built and migrated, usually 1-3 minutes.
- **If it fails:**
  - The script says whether the running version was untouched.
  - If the API was stopped, fix the cause and run it again, or check out the previous tag and run it.
  - Migrations are forward-only: after a failed migration, restore the backup it made first ([../README.md](../README.md#restore-drill-and-disaster-recovery); `restore.sh` works in this mode too).
- **Clean checkout:** it refuses to run with local changes to tracked files.

## Running without backups

If your organization decides not to keep backups, set `BACKUP_DISABLED_ACKNOWLEDGED=true` in `.env` and leave `BACKUP_AGE_RECIPIENT` and `BACKUP_RSYNC_DEST` empty. Then:

- preflight no longer asks for the backup settings;
- `deploy.sh` and `backup.sh` say that nothing was backed up, and continue;
- the backup timer does nothing, so you can leave it out.

Nothing is backed up, not even right before an update migrates the database. A failed update, a deleted organization or a lost disk then cannot be undone. Setting it back to `false` (with the two backup settings) turns backups on again.

## Operating

| Task             | Command                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------- |
| Status / restart | `pm2 status`, `pm2 restart hireai-api`                                                       |
| Logs             | `pm2 logs hireai-api` or `var/log/api*.log`. Use `pm2 install pm2-logrotate` to rotate them. |
| Readiness        | `curl -s http://127.0.0.1:3000/api/v1/health/ready`                                          |
| Manual backup    | `./deploy/backup.sh` (briefly stops the API)                                                 |
| Jobs             | `systemctl list-timers 'hireai-*'`, `journalctl -u hireai-backup.service`                    |

Keep exactly one `hireai-api` process: live AI calls keep state in memory, so never use cluster mode or several instances. PM2's saved process list holds no secrets; the API reads `.env` itself.
