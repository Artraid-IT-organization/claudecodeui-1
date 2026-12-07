# Deployment Notes

Short checklist to turn this branch into a running production instance on
this host. Not a general CloudCLI install guide - see the main README for
that. This assumes the repo is already checked out at
`/home/claude/claudecodeui`.

## 1. Build

```bash
cd /home/claude/claudecodeui
npm ci
npm run build
```

This produces `dist/` (client) and `dist-server/` (server). The systemd unit
below runs the pre-built server directly - it does not rebuild on start, so
re-run `npm run build` after every code update (and before the first start).

## 2. Install the systemd unit

```bash
sudo cp deploy/claudecodeui.service /etc/systemd/system/claudecodeui.service
sudo systemctl daemon-reload
sudo systemctl enable --now claudecodeui
```

The `MemoryMax`/`CPUQuota` values in that unit file are already sized for
this specific host (3.8GB RAM / 2 CPUs, shared with other bots) - see the
comments in `deploy/claudecodeui.service` for the measured baseline they're
based on. Don't copy them as-is to a different host without re-checking.

The unit binds to `HOST=127.0.0.1` only - nothing outside this machine can
reach it yet.

## 3. Reverse proxy + HTTPS + domain

Out of scope for this repo. Putting a real domain with HTTPS in front of the
loopback-only service above (nginx/caddy + a cert) is a separate, later step,
done outside this repository. `docs/nginx-subpath-template.conf` is a
starting point for the nginx side once that's ready.

## 4. JWT secret

Nothing to do here - already automatic. If `JWT_SECRET` is not set in the
environment, the server generates a random secret on first run and persists
it in `app_config` inside the auth database (`appConfigDb.getOrCreateJwtSecret`,
see `server/modules/database/repositories/app-config.ts`). It survives
restarts because it's stored in the DB, not recomputed. Do not set
`JWT_SECRET` manually from `.env.example` - that file's value is a
placeholder, never a real secret.

## 5. Create the first (and only) user

Registration is closed after the first account is created - this is a
single-user system by design (see `server/modules/auth/auth.service.ts`,
`register()`: a second `POST /api/auth/register` returns
`AUTH_USER_ALREADY_CONFIGURED`). To create that first account:

1. Start the service (steps 1-2 above) and open it in a browser
   (`http://127.0.0.1:3001` directly on the host, or through the reverse
   proxy once step 3 is done).
2. Because no user exists yet, the app shows the registration form instead
   of the login form automatically (`GET /api/auth/status` reports
   `needsSetup: true`). Fill in a username (>=3 chars) and password
   (>=6 chars) and submit.
3. From then on this is the only account. To replace it, the row has to be
   removed from the `users` table in the auth database
   (`~/.cloudcli/auth.db` by default, or `DATABASE_PATH` if set) - there is
   no "reset" button in the UI.

Login itself is rate-limited (5 failed attempts per IP+username per 15
minutes, in-memory - resets on every restart). A wrong password shows a
normal "Invalid username or password" message; it does not need any special
handling.

## 6. Smoke-check after deploying

- `sudo systemctl status claudecodeui` - should be `active (running)`.
- Open the site, log in, open a project, send a message that uses a tool
  (e.g. an Edit). Confirm the response streams in, thinking/diff blocks
  render, and reloading the page and reopening the same session shows the
  same content without duplication.
- `journalctl -u claudecodeui -f` for the live log if anything looks off.


## Usage providers and Codex history

- The account picker uses the existing provider and Devin connection preferences. The account Usage API reads one authorized account at a time and returns a common snapshot. The selected Devin credential is a preference. `sessions.devin_usage_connection_id` records the last credential actually used, including fallback attempts, independently of the transcript lane.
- Codex reads `account/read` and `account/rateLimits/read` from the pinned app-server. `primary` and `secondary` are optional slots. Use `windowDurationMins` to label each slot, `usedPercent` for consumption, and Unix seconds for reset times. Additional buckets and workspace spend controls appear separately. Included usage, payment credits, and earned resets have different availability semantics.
- On 7 December 2026 the production Business workspace returned a single Codex bucket with a 10,080-minute primary window and a null secondary. The main allowance was available and the payment-credit reserve was empty. The account response included two earned reset credits. [Codex app-server protocol](https://developers.openai.com/codex/app-server/)
- The platform owner can redeem a named earned credit after confirming its account, expected balance, and covered windows. The server re-reads the account and credit, sends the specific credit ID with a stable idempotency key, then reads Usage again. If the provider only supplies a count, the UI links to the provider flow. [Codex resets and eligibility](https://help.openai.com/en/articles/20001498-how-resets-work-in-codex)
- The installed Devin CLI reads `exa.seat_management_pb.SeatManagementService/GetUserStatus`. The prior `ApiServerService` route returned HTTP 500 for all four active connections. The seat service also rejects placeholder client versions, so the reader supplies the installed CLI version. The current route confirmed one Pro channel with daily and weekly quota and three Max channels with weekly quota. Channels can share the same provider account. Usage converts remaining quota to consumed quota, respects the provider's visibility flags, and displays the signed USD overage balance separately. These CLI credentials read percentages and reset times. Enterprise ACU totals require a separate enterprise analytics integration. [Devin self-serve plans](https://docs.devin.ai/admin/billing/self-serve.md) and [Devin CLI and Desktop quotas](https://docs.devin.ai/desktop/accounts/quota.md)
- Codex history branches use `thread/turns/list` and `thread/fork` with the completed turn immediately before the selected message. A branch from the first turn starts with empty context. The app stores lineage and the visible prefix in `codex_dialogue_branches`, since Codex paginated forks can persist inherited context outside the new rollout. An edited prompt goes through the usual chat outbox with a stable delivery ID. Turning points without a native turn ID remain readable. Existing file changes, Git history, and external actions stay in place.
- Verify the new build in a separate HOME, database, project, and run directories before changing the production release symlink. For generated turns use an isolated Responses fixture, and for reset integration use an isolated provider fixture. Production smoke checks use read operations only. The new database column and branch table are additive so a code rollback can retain history.

## Agent recovery and file contracts

Run `npm run test:contracts` before promotion. The self-host updater blocks a failed
contract suite, even if a baseline release has failures in unrelated tests.
The check uses temporary homes and verifies terminal replay, unknown outcomes,
message identity, attachments, file paths and optimistic file revisions.

After a restart, Codex uses its detached worker journal and Devin uses the
supervisor's record of the ACP prompt result. A missing terminal record is shown
as an unknown outcome. Startup can replay messages only if dispatch had not
begun. When dispatch may have started, the queue keeps the item with a visible
failure for review and a manual decision. The database columns and states are
compatible with existing release data.

The chat passes decoded file paths and navigation coordinates independently.
Reads, downloads and editor saves use the file-tree resolver. Full paths are
resolved exactly, and a bare name must resolve to a unique candidate.
Editor saves send the revision of the successfully loaded file. A conflicting
revision returns HTTP 409 and leaves the working buffer available to the user.

The repository browser check starts a loopback application with a fresh
database and synthetic Codex and Devin accounts. Run it with
`python scripts/provider-parity/browser.py` after installing Playwright and
building the release. It checks one attached user message after reload,
a non-ASCII file when listing fails, an editor read failure, and an agent
finishing after the web process is replaced. It writes screenshots and an
isolated server log. No real subscription is used.

The optional `CLOUDUI_CODEX_TRANSPORT=app-server` transport runs in the same
detached worker as the SDK mode. It adds active-turn input and native question
and approval prompts. It uses the pinned CLI and the native turn ID. Treat it
as a separate rollout from the default SDK transport and enable it only after
passing its integration checks and reviewing the workspace execution policy.
