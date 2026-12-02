# The code runner (coding round)

Round 3 of the interview rounds is a timed coding test. HireAI runs each candidate's code against the job's tests, and that code is **written by strangers**. This page sets up the part of the server that runs it, and says plainly what it does and does not protect.

HireAI never runs a candidate's code unless the code runner passes its own safety self-test (see "How it protects the server"). Until you set it up, round 3 stays off: the console says "Code runner not ready", AI problem drafts are refused, and no candidate is sent a test.

## What you need

- Linux with **user namespaces** (any recent Debian or Ubuntu). It does not work on Windows or macOS; developers can run it in Docker.
- Root (sudo) once, to run the setup. HireAI itself keeps running as its normal user.
- `bubblewrap`, `python3`, `sudo`, `util-linux` (for `prlimit`) and `coreutils` (for `timeout`). The setup script installs them with apt.
- Node.js (the same one HireAI runs on is fine): a copy is made for candidates' JavaScript.
- **Disk for screen recordings.** About **135 MB per hour of test** (300 kbit/s), kept 15 days. With 100 one-hour tests a month, expect up to roughly 7-13 GB of recordings on disk at any time. Check `df -h` first and plan the space. Recordings are kept with the other private files (call recordings and resumes), so they are in the backups too if you run backups.

## Set it up

```sh
cd /srv/hireai
sudo bash ./deploy/sandbox/setup.sh --app-user webadmin
```

Use the user that runs HireAI (`whoami` when you deploy). What it does, each step safe to repeat:

1. Installs the packages above.
2. Creates **`hireai-sandbox`**: a system user with no login, no home folder and no sudo rights. Candidates' code runs as this user, never as `webadmin`.
3. Copies Node.js to `/opt/hireai-sandbox/node/node`, owned by root, so candidate code cannot alter the program it runs on.
4. Adds one sudo rule, `/etc/sudoers.d/hireai-sandbox`, letting the HireAI user run exactly `timeout`, `prlimit` and `bwrap` **as `hireai-sandbox` and nothing else**. No password, no other user, no other program.
5. Starts a harmless program in the sandbox as that user to prove the chain works.

Then add what it prints to `/srv/hireai/.env`:

```sh
CODE_SANDBOX=bwrap
CODE_SANDBOX_USER=hireai-sandbox
CODE_SANDBOX_NODE=/opt/hireai-sandbox/node/node
```

and restart the API: `pm2 restart hireai-api --update-env`.

Optional settings: `CODE_SANDBOX_MAX_PARALLEL` (programs at once, default 2: each uses up to a CPU for a couple of seconds) and `CODING_RECORDING_DAYS` (how long screen recordings are kept, default 15, at most 90).

In the console, **Integrations → AI calling → Interview rounds**: turn on round 3 and press **Check the code runner now**. It should say "Code runner ready" (the self-test takes about ten seconds). The deploy keeps working without any of this; only round 3 needs it.

### Ubuntu 24.04 and newer

These block unprivileged user namespaces by default (AppArmor). The setup notices ("Operation not permitted") and stops. Run it again with `--fix-apparmor`: it adds a small AppArmor profile, `/etc/apparmor.d/bwrap`, that allows only bubblewrap to create them, and loads it.

## How it protects the server

Every program runs like this, under `sudo -u hireai-sandbox`:

| Protection         | How                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No network         | A new network namespace with nothing in it: no internet, no localhost, so the program cannot reach the database or API.                                                                                                                                                                                                                                                                                           |
| No host files      | The sandbox sees a read-only `/usr` (for Python), its own empty `/proc` and `/dev`, a read-only copy of the code, and a 32 MB private `/tmp`. Not `/srv`, `/home`, `/etc`, `.env` or the private data.                                                                                                                                                                                                            |
| No other processes | A new PID namespace: it cannot see or signal HireAI, PostgreSQL or anything else.                                                                                                                                                                                                                                                                                                                                 |
| Nothing persists   | The root is read-only; the program's `/tmp` vanishes when it ends; `--die-with-parent` and a hard `timeout` kill leftovers.                                                                                                                                                                                                                                                                                       |
| Resource limits    | `prlimit`: CPU seconds, memory, file size, open files, and (for the dedicated user) 64 processes, which stops fork bombs. Output is capped at 64 KB.                                                                                                                                                                                                                                                              |
| A different user   | Even in a breakout, the code is `hireai-sandbox`, which owns and can read nothing of HireAI's.                                                                                                                                                                                                                                                                                                                    |
| Fails closed       | The API starts with the sandbox "not verified". **Before any run, and every few hours afterwards,** it executes a self-test: programs that try the network, read host files, write outside `/tmp`, eat memory, loop forever, fork-bomb and flood output, plus a check that they run as the dedicated user. Anything but a clean pass disables round 3. Production also refuses to run code as the API's own user. |

The self-test is the guarantee that this server's setup really works, not just that the package is installed. If it ever fails (a kernel update changed something, say), HireAI stops running candidate code and says why in the console; it never falls back to running unprotected.

## What is not protected: read this

Candidates' code runs **on the same machine as HireAI's database, the other company sites and everything else on this server**. The layers above are strong and widely used (they are what Flatpak and many online judges rely on), but they are software on a shared kernel. A kernel or bubblewrap vulnerability exploited by a determined, skilled candidate could in principle reach the whole server. The risk is small, never zero, and it is bigger here than on a separate machine because the blast radius is the whole server.

To reduce it:

- Keep the server's kernel and `bubblewrap` updated (`sudo apt upgrade`); unattended security updates are enough.
- Leave round 3 off for a role if you would rather not risk it.
- If this becomes a regular part of hiring, move the code runner to its own small virtual machine. HireAI only talks to it through one interface (`CodeSandbox` in `src/modules/talent-acquisition/calling/coding/sandbox.ts`), so that is a contained change.
- Set `CODE_SANDBOX=off` and restart the API to stop all running of candidate code immediately. Sent test links then refuse to start; nothing else is affected.

Also: a candidate's code can use up to `CODE_SANDBOX_MAX_PARALLEL` CPUs for its time limit, so a burst of submissions slows the server for a few seconds while they are graded.

## Checking and troubleshooting

- **Console: Integrations → Interview rounds → Code runner.** The self-test results are listed (expand "Self-test results"). A failed line says which protection did not hold.
- `sudo -u webadmin sudo -n -u hireai-sandbox -- true` should print nothing. "a password is required" means the sudoers rule is missing or names the wrong user; run the setup script again with the right `--app-user`.
- "setting up uid map: Permission denied" or "Operation not permitted": user namespaces are blocked. Ubuntu 24.04+: `--fix-apparmor`. Other systems: `sysctl kernel.unprivileged_userns_clone` must be 1 (Debian) and `user.max_user_namespaces` above 0.
- JavaScript runs but is "Out of memory" at once: `CODE_SANDBOX_NODE` points to a binary the sandbox user cannot read. Use the `/opt/hireai-sandbox/node/node` copy.
- Tests time out on a busy server: raise the job's time limit (Jobs → Coding round) or lower other load.
- To remove it: `sudo rm /etc/sudoers.d/hireai-sandbox`, `sudo userdel hireai-sandbox`, `sudo rm -r /opt/hireai-sandbox`, and set `CODE_SANDBOX=off`.

## Try it on your computer first

The code runner needs Linux, so on Windows or macOS the API runs in a Linux container for this test (a privileged one: **never use this on a server**). Your normal database, `.env` and console are used; one extra container appears, the Linux API. Emails, including the candidate's test link (only ever sent by email), go out with the SMTP settings in your `.env`, to the candidate's real address. To keep them on your computer instead, use `up --catch-mail`: a mail catcher at <http://localhost:8025> receives them and nothing reaches a real address.

What you need: Docker Desktop running, and the "Run locally" steps in the main README done once (`.env`, `npm ci`, `docker compose up -d postgres`, `npm run db:migrate`, `npm run bootstrap:platform`). On Windows use **Git Bash**, not the `bash` that PowerShell finds (that one is WSL's and cannot use Docker Desktop's paths). From PowerShell, run the script as `& "C:\Program Files\Git\bin\bash.exe" deploy/sandbox/local-test.sh up`.

```sh
npm run db:migrate                       # applies migrations 040 and 041
bash deploy/sandbox/local-test.sh up     # builds the API, starts it in Linux with the code runner
cd web && npm run dev                    # the console, at http://localhost:5173/console/
```

Stop any `npm run dev` API first (Ctrl+C in its window): the Linux one uses port 3000, and `up` says so if it is taken. The Linux API uses the `DATABASE_URL` from your `.env`, with `localhost` replaced by your computer, so it reaches your database whether it runs in Docker or is installed on Windows. If it does not start, `bash deploy/sandbox/local-test.sh diagnose` prints the reason. The first `up` takes a few minutes (it installs bubblewrap in the image). Then:

1. Sign in as the organization's HR Admin. **Integrations → AI calling**: turn AI calling on. **Interview rounds**: turn on **Round 3** and save, then press **Check the code runner now**. It must say "Code runner ready".
2. **Jobs → Coding round** on a job. Press **Draft with AI** (needs an AI provider connected under Integrations), or type a small problem yourself (for example "print the sum of two numbers", tests `1 2` → `3`, `10 20` → `30`, with one test shown and the rest hidden), **Save draft**, **Approve**.
3. Open an application of that job that is **Shortlisted** (apply on the careers page and shortlist it, or use one you have). In its **AI call** section, open **Coding test** and press **Email a new test link**. (The real flow sends it after the AI phone call; the call needs Plivo and a public address, so it is tested later on the server.)
4. Open the email in the candidate's inbox (use your own address on the test candidate), or in the mail catcher with `--catch-mail`, and click the link.
5. In **Chrome or Edge**: tick the agreement, press **Share my screen and start**, choose **Entire screen**. Solve the problem, press **Run on the samples**, then **Submit**.
6. Back in the console, the application's **Coding test** shows the score, each test, the code, the activity list and the screen recording. A score at or above the pass mark moves the candidate to **Interview**.

Things worth trying: a wrong answer (below the pass mark: "Continue anyway" appears); `while True: pass` (stopped as too slow); `import socket` then connecting somewhere, or reading `/etc/passwd` (fails: no network, no host files); refreshing the page mid-test (the timer keeps its time); switching tabs and pasting (listed as facts); closing the tab without submitting. For the last one set the deadline back and run the housekeeping job by hand:

```sh
bash deploy/sandbox/local-test.sh scan   # finishes timed-out tests, deletes recordings older than 15 days
```

`bash deploy/sandbox/local-test.sh down` removes the two extra containers (your database stays); `logs` follows the API's log.

## For developers

`test/code-sandbox.spec.ts` runs the real isolation tests where bubblewrap exists. In a container (Windows or macOS):

```sh
docker run --rm --privileged -v "$PWD:/app" -w /app -e CODE_SANDBOX_TEST=1 \
  node:24-bookworm sh -c "apt-get update -qq && apt-get install -y -qq bubblewrap sudo && npx jest test/code-sandbox.spec.ts"
```

Add `-e CODE_SANDBOX_TEST_USER=sbx` (after `useradd --system sbx`) to include the dedicated-user checks. Everything else in the coding round is tested with a fake runner (`test/integration/coding-round.spec.ts`).
