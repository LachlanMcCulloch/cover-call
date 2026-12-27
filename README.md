# Cover Call

A private, multi-user companion to BookOrbit. Pick which of two books you would read first, and gradually order your entire unstarted library. Cover Call runs independently of BookOrbit and stores each reader's queue in SQLite.

## Enable multi-user accounts

Cover Call supports local username/password accounts with administrator and reader roles. Administrators create accounts, reset passwords, disable accounts, and manage the BookOrbit servers available to readers. Each reader connects their own BookOrbit API key and selects their libraries. Queues, votes, pinned positions and history are private to each reader and BookOrbit server.

### Upgrade an existing installation

1. Back up the existing database using the maintenance command below. Keep the existing persistent data directory and any configured `BOOKORBIT_URL`, `BOOKORBIT_API_KEY`, and `BOOKORBIT_LIBRARY_IDS` for the first authenticated startup. If you used the previous setup wizard, the saved `bookorbit.json` connection is imported automatically.
2. Add the following values to `.env` or your Portainer stack environment. Choose a unique initial password of at least 12 characters and generate a random 32-byte secret using `openssl rand -hex 32`.

   ```dotenv
   COVER_CALL_ADMIN_USERNAME=admin
   COVER_CALL_ADMIN_PASSWORD=your-unique-initial-password
   COVER_CALL_SECRET=your-64-character-hexadecimal-secret
   COVER_CALL_SECURE_COOKIE=true
   ```

   Set `COVER_CALL_SECURE_COOKIE=true` for HTTPS access, including when TLS terminates at a reverse proxy. For loopback-only HTTP development use `false`. Use HTTPS whenever readers sign in over the network.
3. Rebuild and restart the application with the existing data volume. The initial administrator receives the existing queue, ranking history and BookOrbit connection automatically.
4. Open Cover Call and sign in with the initial administrator credentials. Remove `COVER_CALL_ADMIN_PASSWORD` from the environment after verifying sign-in. Keep `COVER_CALL_SECRET` unchanged and back it up separately in a protected location. Authentication remains enabled on subsequent restarts.

For a new multi-user installation, set the same administrator variables and leave the three `BOOKORBIT_*` connection settings empty. Sign in, open **Account**, and add a BookOrbit server under **Administration**. The URL must be reachable from the Cover Call backend. Existing installations without the bootstrap configuration continue in the original private single-user mode until you enable accounts.

### Add readers and connect their libraries

1. As an administrator, open **Account → Administration** and add the BookOrbit servers you want to make available. Create each reader's account with a username, temporary password and Reader role. Share the credentials privately.
2. The reader signs in to Cover Call and selects a BookOrbit server. Follow the on-screen instructions to create a dedicated read-only API key in BookOrbit under **Settings → You → API keys**. Select the desired libraries in the API key's scope and leave extra permissions disabled.
3. Paste the key and select **Load libraries**. Choose the libraries to import and save the connection. Cover Call discovers libraries using that reader's key and stores the key encrypted with `COVER_CALL_SECRET`. It does not display saved keys.
4. The reader can change their password, update their key and select a different available server in **Account**. Each server has its own reading queue. Disabling an account revokes its sessions, and disabling a server preserves its saved reading queues while preventing access until it is enabled again.

## Configure BookOrbit for single-user mode or migration

On your **BookOrbit v3.13.0** instance, sign in as the person whose reading queue you want. Under **Settings → You → API keys**, create a dedicated key named `Cover Call`. API keys must be enabled on the server and your user needs the permission to create them.

- Choose **Read only** access.
- Choose **Selected libraries** for the key scope, then select the libraries you want in Cover Call.
- Leave extra permissions and administrator access disabled.

### First-launch wizard

1. Start Cover Call with all three `BOOKORBIT_*` connection variables unset. Open its private web address and find the one-time setup code in its startup logs. For Docker Compose, run `docker compose logs cover-call`; for Portainer, open the Cover Call container's logs.
2. Enter the setup code, the BookOrbit base URL reachable **from Cover Call's backend**, and your dedicated read-only key. Omit `/api/v1` from the URL. Prefer HTTPS for both the setup page and the BookOrbit connection when accessing them across a network.
3. Cover Call retrieves the names of the libraries the key can access. Select the libraries to include and choose **Save and import books**. The app validates access and imports the eligible books before opening your queue.

Cover Call saves the validated connection and selected library IDs in `bookorbit.json` (owner read/write only) alongside the SQLite queue in the persistent data directory. This file contains the API key, so restrict access to the volume and its backups. The key is sent to Cover Call during setup and then used by its backend in BookOrbit's `X-Api-Key` request header. The browser does not retain it in storage. The setup routes are locked once configuration is saved, and subsequent starts load the saved configuration automatically. There are no external analytics, fonts or browser BookOrbit requests. The app blocks upstream redirects to avoid forwarding credentials to another origin.

### Connection settings

Open **Settings** in the navigation after setup. Enter the settings code from Cover Call's logs, update the URL or API key and choose **Test connection**. The app displays connection or authentication errors, or the libraries available to the key. Select the libraries and choose **Save settings** to validate and apply the new connection without restarting. Leave the key blank to keep the current key when the URL stays the same. A changed URL or key requires confirmation that you are connecting to the same BookOrbit instance and reading account. Book IDs are local to an instance, so use a fresh volume for a different server or reading account.

### Existing environment configuration

Deployments that already set `BOOKORBIT_URL`, `BOOKORBIT_API_KEY`, and `BOOKORBIT_LIBRARY_IDS` continue to use those values. All three must be supplied together. A complete environment configuration takes precedence initially and locks the first-launch setup routes. After an administrator saves connection settings in the app, those persisted settings take precedence on future starts. To configure this way, copy `.env.example` to `.env`, restrict access with `chmod 600 .env`, and uncomment and fill in the three values. Library IDs are available from `GET /api/v1/libraries` or your library's URL in BookOrbit.

To migrate an existing environment-configured deployment, back up the queue, open **Settings**, test the existing connection and save your library selection. You can then remove the three connection variables and recreate/restart the container with the same persistent volume. The saved settings and existing queue, votes, skips, held books and current matchup are retained.

To rotate a key, enter the replacement key in **Settings**, confirm it belongs to the same account, test the connection and save. To change the hostname or port of the same server, enter the new URL and key and confirm the instance and account. The queue retains its original source identity for backup and restore.

## Run locally

Requires **Node.js 22.18+ (22.x)** and npm. The included `.nvmrc` selects the tested version for nvm users. The backend uses Node's built-in HTTP server and SQLite. TypeScript is stripped natively by Node. The small browser client compiles to same-origin JavaScript. Development dependencies are TypeScript and Node type definitions only.

```sh
npm ci
npm run build
npm start
```

Open <http://127.0.0.1:8787>. Local startup uses `.env` if present and stores data in `./data/` by default. Environment variables take precedence over `.env`. `DATA_DIR` selects another data directory. A failed sync displays a stale message and the previous successful queue.

## Test drive without credentials

For a local OrbStack preview, use the separate mock Compose project. It binds to loopback, uses a named preview-only volume, and keeps all fixture traffic inside its own container network.

```sh
docker --context orbstack compose -f compose.mock.yaml build
docker --context orbstack compose -f compose.mock.yaml up -d --no-build
```

Open <http://127.0.0.1:8787>. To stop the preview while keeping its demo queue, run `docker --context orbstack compose -f compose.mock.yaml down`. You can then start it again with the same volume. The preview uses port 8787, so stop it before starting the production app on that port.

For a Node.js preview without containers, in one terminal, start the bundled mock server, which listens only on loopback.

```sh
npm run mock
```

In another terminal, build and run the application with explicit mock configuration and an isolated data directory. This uses the mock key even if you have configured a real key in `.env`.

```sh
npm run build
BOOKORBIT_URL=http://127.0.0.1:8790 \
BOOKORBIT_API_KEY=fixture-key-cover-call-not-real \
BOOKORBIT_LIBRARY_IDS=1,2 BOOKORBIT_PAGE_SIZE=3 \
DATA_DIR=./data/mock LISTEN_HOST=127.0.0.1 PORT=8787 npm start
```

The fixture includes ten eligible books across two libraries, original illustrated covers, unavailable covers, a multi-file record, separate records with the same title, unselected libraries, several ineligible reading statuses, non-primary file progress and mixed-format playback. The mock returns the v3.13.0 shape, including the HTTP 201 read-safe list POST and zero-based pages. It requires the expected key and query filters. Its test-only control route lets you change data while using the real app UI.

```sh
# Introduce a new title, then click Refresh in the app.
curl -fsS -X POST http://127.0.0.1:8790/fixture \
  -H 'Content-Type: application/json' -d '{"type":"add"}'
# Mark an existing title finished, then refresh.
curl -fsS -X POST http://127.0.0.1:8790/fixture \
  -H 'Content-Type: application/json' -d '{"type":"finish","id":102}'
# Fail the second page (page index 1). Clear the failure with page:null.
curl -fsS -X POST http://127.0.0.1:8790/fixture \
  -H 'Content-Type: application/json' -d '{"type":"fail","page":1}'
curl -fsS -X POST http://127.0.0.1:8790/fixture \
  -H 'Content-Type: application/json' -d '{"type":"fail","page":null}'
```

Reset the **mock** catalog with `{"type":"reset"}`. To simulate an outage stop the mock, then press Refresh. The mock has its own control route and stays outside the production image.

## How the ranking works

Tap either cover directly to choose a book. The selected cover lifts after the tap is released, and the next pair slides into view after the choice is saved. Queue positions animate when visible and the interface respects reduced-motion preferences.

The queue has a deterministic provisional order by numeric book record ID at first import. A new title is appended, with simultaneous arrivals ordered by ID. Every eligible book has a queue position from the start. The ranked list excludes skipped and removed books, including previously compared books. On desktop, scroll inside the queue to browse without moving the comparison panel.

Select **Quick Five** to make five picks and see a recap. Skips do not count as picks. Use **End round** to finish early or **Another five** to play again.

1. After a consistent opening pair, discovery shuffles provisional books within each unpinned section and favors opponents from different parts of the queue, then gives remaining newcomers a comparison with an established book. The next pair avoids repeating the previous covers when other eligible books are available. When a lower-ranked book is preferred, it moves directly above its opponent, keeping the intervening books in their relative order.
2. After discovery, each draw targets nearby ranks (70%), a wider comparison (20%) or a wildcard across at least half an unpinned section (10%). These are target probabilities. The picker prefers to rest books for three matchups, avoid the last pair’s authors, and rotate between parts of the queue. It relaxes these preferences when choices run low. The first pass ends when no new pair includes a book with fewer than three comparisons. Select **Keep refining** to continue with your saved order. About 65% of extra draws favor two top-20 books, with occasional rematches. **Pause refinement** ends the extra round. Your votes are saved after every choice.
3. Open **•••** on a cover or queue row to **Skip this book** or **Remove from queue**. **Skip both** sets aside both covers. The **Skipped** and **Removed** lists let you restore individual books. **Restore all skipped books** at the end of a round leaves removed books alone. Skipping or removing a held book releases its hold. These actions survive refreshes and never modify BookOrbit. Earlier versions’ pair-only skips still defer just that pair.
4. **Move** lets you set an exact active queue position and holds that book in place. Its position acts as an anchor which automatic choices cannot cross. **Release** allows it to participate again. Other explicit manual edits and library membership changes can affect the displayed ordinal of an anchor.
5. **Undo** reverses the last queue action, including a removal, restoration or change to refinement mode. It restores the prior pair when still eligible. Undo works after a refresh or restart, retaining later arrivals and the latest import eligibility.

In **Settings**, choose **Reset rankings** and enter the settings code and the confirmation word `RESET` to start again. This permanently clears all comparisons, skips, removals, undo history, manual positions and holds, and returns the library to its provisional order. The saved connection and imported library remain available.

SQLite records the queue order, active/archive state, held status, votes, skips, undo history, current pair, and refresh state. Actions are transactional and use a revision number to detect actions submitted against an outdated browser view. Multiple browser tabs share one queue.

A refresh fetches every page of every selected library before updating the local queue in a single transaction. A failed, malformed or internally inconsistent page leaves the saved queue intact. Started/finished/missing/unselected records are archived after a complete successful refresh. If they become eligible again they regain their prior order and comparison history. BookOrbit's offset pagination has no snapshot token, so changes that happen mid-refresh without changing the count or causing duplicate IDs may be undetectable. Refresh again once a scan or large update has settled.

## Deploy to your home server

A Docker-compatible engine and Docker Compose are required. OrbStack is used for local container verification on macOS. Copy this project to the home server. The Dockerfile uses a pinned Node.js 22 image, builds the TypeScript browser client, and runs as a non-root user with no runtime npm packages. The Compose file creates a named volume `cover-call-data` at `/data` for the configuration file, `cover-call.sqlite` and its SQLite WAL files.

```sh
docker compose build
docker compose up -d
docker compose ps
```

Open the app and complete the first-launch wizard using the code from `docker compose logs cover-call`.

The default published address is `127.0.0.1:8787`, accessible on the server only. The container listens inside Docker so the published host address controls access. `APP_ALLOWED_HOSTS` is a comma-separated list of permitted HTTP hostnames/IP addresses (no scheme or port). Keep `127.0.0.1` for the health check. TLS is handled by your existing private proxy if desired.

**LAN access.** On a trusted home LAN, set `BIND_ADDRESS` to the server's actual LAN IP and add that IP or private hostname to `APP_ALLOWED_HOSTS`. For example, if your server uses `192.168.1.50`:

```dotenv
BIND_ADDRESS=192.168.1.50
APP_ALLOWED_HOSTS=localhost,127.0.0.1,192.168.1.50
```

Run `docker compose up -d` again and open `http://192.168.1.50:8787` from your phone on the LAN. Only permit the intended LAN clients through your host firewall.

**Tailscale access.** Either bind specifically to the server's Tailscale IP with the corresponding host in `APP_ALLOWED_HOSTS`, or keep the loopback bind and use an existing private Tailscale Serve / reverse proxy route to `http://127.0.0.1:8787`. Add the private proxy's hostname to `APP_ALLOWED_HOSTS` and have the proxy preserve the original `Host` header. Restrict access using your existing tailnet grants/ACLs. Use the private hostname on iPhone. Keep any proxy route limited to your intended private interface and users. Enable multi-user accounts and use HTTPS for private reader access. In legacy single-user mode, access to the private route grants access to the shared queue. Do not enable public port forwarding or Tailscale Funnel.

To migrate an existing queue from your Mac, create a backup using the commands below. Copy the backup securely to the home server along with the project source, build and start the app, and configure the same BookOrbit base URL and key owner. Stop the new app and restore the backup into its named volume before restarting. Stop the local real-library app after migration to keep one authoritative queue.

After changing `.env`, recreate the container with `docker compose up -d`. To update the app, build and recreate it with `docker compose up -d --build`. The named volume retains state. Administrators of the host/Docker daemon can access the saved configuration and any environment credentials. Keep both private.

## Portainer (Docker Standalone)

Create a Git-backed stack from the Cover Call repository in Portainer. Under **Stacks → Add stack → Git repository**, supply the repository URL, `refs/heads/main`, and the Compose path. Specify the multi-user administrator and secret variables in Portainer's environment variable settings. For migration or single-user mode, also supply the existing BookOrbit URL, read-only API key and selected numeric library IDs. The repository contains the Dockerfile and build context for a host-native image. The default Compose path is `compose.yaml`. For a reverse proxy on an existing Docker network, use `compose.proxy.yaml` and set `COVER_CALL_PROXY_NETWORK` to that network's exact name. This variant publishes no host port. Set `APP_ALLOWED_HOSTS` to include the private proxy hostname and `127.0.0.1`, then route the proxy to `cover-call:8787` on the shared network.

If using the standard Compose path, leave the default loopback bind for a proxy on the Docker host or explicitly bind to its Tailscale/private interface. Configure the matching private hostname or IP and `127.0.0.1` in `APP_ALLOWED_HOSTS`. Keep the stack name `cover-call` to maintain the same named volume on future updates. Check your existing BookOrbit container's networks and port mapping in Portainer to establish which private route your home server uses before choosing one of these paths.

For an Intel/AMD x86-64 system, use the published `ghcr.io/lachlanmcculloch/cover-call:1.7.0` image with `deploy/portainer.image.yaml`. Existing digest-pinned deployments must update the digest to the release manifest. Alternatively, import the release Docker archive under Portainer's **Images → Import** and set `COVER_CALL_IMAGE=cover-call:1.7.0` and `COVER_CALL_PULL_POLICY=never` in the stack environment. For more information, see [Portainer's stack documentation](https://docs.portainer.io/user/docker/stacks/add) and [image import documentation](https://docs.portainer.io/user/docker/images/import).

To migrate a queue onto the Portainer Docker host, copy your SQLite backup securely to the host. Create the stack with the same BookOrbit URL and key owner, stop its app container, and use the restore command in the backup section with the stack's actual persistent volume. A shell on the host or the [Portainer Agent volume browser](https://docs.portainer.io/user/docker/volumes/browse) can transfer the backup. Keep the backup private and out of the Git repository. Verify the restored queue before retiring the Mac instance.

### Troubleshoot BookOrbit connections

Read recent server-side diagnostics with `docker logs --since 10m cover-call` (or the container's **Logs** view in Portainer). Refresh failures include the BookOrbit hostname, API endpoint, HTTP status, or network error codes such as `ENOTFOUND` and `ECONNREFUSED`. Logs never include the API key.

## Backup and restore

Use the included maintenance command for a consistent online SQLite backup, including committed WAL data. Store the backup somewhere private. For a single-user backup, retain a separate protected copy of `bookorbit.json` or the legacy environment settings to recover the connection. Multi-user backups include encrypted BookOrbit keys and accounts in SQLite; retain the encryption secret separately.

```sh
mkdir -p backups
umask 077
docker compose exec -T cover-call node --disable-warning=ExperimentalWarning src/maintenance.ts backup > backups/cover-call.sqlite
```

To restore, stop Cover Call first to prevent any live SQLite connection. An authenticated backup includes the accounts, encrypted keys, server configuration and reading queues, and requires the original `COVER_CALL_SECRET`. Restored users must sign in again. A single-user backup requires the original BookOrbit URL and key owner. The restore command validates database integrity and the applicable configuration before replacing it. Save a backup of your current database first. A legacy backup cannot replace an authenticated database directly.

```sh
docker compose stop cover-call
docker compose run --rm --no-deps -T cover-call node --disable-warning=ExperimentalWarning src/maintenance.ts restore < backups/cover-call.sqlite
docker compose up -d
```

Locally, with the server stopped for restore, use the same commands with `node --env-file-if-exists=.env --disable-warning=ExperimentalWarning src/maintenance.ts backup` or `restore` and the same `DATA_DIR` used by the app. Do not delete the named volume during an ordinary app upgrade.

## BookOrbit v3.13.0 contract

Verified against the `v3.13.0` tag (release commit `c79c0a5`) before implementation. BookOrbit describes its API as evolving, so re-verify the adapter before upgrading the server.

| Contract | Implementation |
| --- | --- |
| Base path and authentication | `/api/v1`; `X-Api-Key` accepted by the JWT auth guard. The key acts as its owner with narrower permissions and library grants. |
| Library discovery | `GET /api/v1/libraries` returns the libraries visible to the key according to its grants. Cover Call extracts the numeric `id` and `name`, then queries only the libraries selected in setup. |
| Paginated listing | `POST /api/v1/libraries/{libraryId}/books` (`@KeyReadSafe`, viewer access, success HTTP 201). `pagination: {page,size}` uses zero-based pages, size 1–200, and response `{items,total,page,size}`. The query disables series and linked-record collapsing. `addedAt` ascending has the server's numeric book ID tie-breaker. Every page must match its advertised count; duplicate book IDs fail the refresh. |
| Status and progress | `readStatus` is a per-user `UserBookStatus` or `null` (no row, treated as unread). `unread` and `want_to_read` with zero progress are eligible. The query combines `readStatus`/`includesAny`, `readProgress`/`isUnread`, and `fileAvailability`/`isPresent` in an AND group. The read-progress rule checks all files and audio-only playback. For mixed audio/text books the adapter also reads `GET /api/v1/books/{id}/audio-progress`, since the tagged query excludes mixed-format playback. The adapter rejects cards with positive reported progress, other reading statuses, missing files, or non-present availability. |
| Record identity | `BookCard.id` is the numeric primary key of a single `books` record. Its `files` array may represent multiple formats, so each ID appears once. IDs are scoped to the existing server. |
| Covers | `hasCover` and `coverVersion` describe cover availability and cache version. `GET /api/v1/books/{id}/cover?size=display` checks the current user's access. Cover Call proxies image bytes for active known IDs only and shows a title/author placeholder on failure. |

Tagged source references are listed below.

- [Release v3.13.0](https://github.com/bookorbit/bookorbit/releases/tag/v3.13.0)
- [Global API prefix](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/main.ts), [authentication header](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/common/guards/jwt-auth.guard.ts), [key ownership and library scoping](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/api-key/api-key.authenticator.ts), [read-safe policy guard](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/common/guards/api-key-policy.guard.ts)
- [Library list query controller](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/library/library.controller.ts), [query validation and pagination](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/pipes/book-query.pipe.ts), [query response and scoped user](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/book.service.ts), [query sort tie-break](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/book-sort-builder.service.ts)
- [BookCard and BooksPage types, record status](https://github.com/bookorbit/bookorbit/blob/v3.13.0/packages/types/src/book.ts), [query rule builders](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/book-query-builder.service.ts), [per-user enrichment](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/book.repository.ts), [assembly of cards](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/utils/assemble-book-cards.ts), [book record schema](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/db/schema/books.ts)
- [Cover and audio progress endpoints](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/book.controller.ts), [cover size parameter](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/cover/dto/cover-medium-query.dto.ts), [upstream read-key e2e tests](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/test/api-key-auth.e2e-spec.ts)

## Verification

```sh
npm run check
npm run build
npm test
npm run test:ui
```

For the local OrbStack container check, build the image, then run the isolated Compose test with its fixture. The test creates a unique project and volume, recreates the app container, and cleans up its test resources.

```sh
docker --context orbstack compose --env-file .env.example build
npm run test:container
```

`test:ui` starts a loopback-only mock and unconfigured app, completes the setup wizard and exercises the queue at a 390 × 844 mobile viewport using Chromium's DevTools protocol and touch input, then restarts the app process with its original data directory. Set `CHROME_PATH` if your browser isn't installed at the macOS Google Chrome or Linux Chromium default path. Optionally set `UI_SCREENSHOT=/tmp/cover-call-phone.png` to save a screenshot. No real library or credentials are required. The tests use an isolated temporary directory and remove it when finished.

### Local verification results

- TypeScript type check and browser build passed with Node.js 22.22.1. The lockfile was verified with a clean offline npm install.
- Six tests cover transactional ranking, duplicate-tab revisions, archive and re-entry, skipped matchups, undo, backup/restore, setup validation failures, configuration persistence, and migration of existing environment-based queues.
- The Chromium phone-viewport test covers first launch, invalid-key recovery, library selection, multi-page import, file deduplication, status/availability filtering, scoped authenticated covers, direct-cover touch votes, stationary mouse and touch press, selection lift, continuous deck transition and skip animations, mobile navigation, reduced-motion behavior, undo, pinned reorder, browser reload, a new arrival, a failed later-page refresh, archive on successful refresh, and actual app-process restart. It checks that the API key is sent only in the setup discovery request body and is absent from browser storage, request headers, static assets, the queue API and logs. Cross-origin mutation and a foreign HTTP Host header are rejected.
- The isolated OrbStack Compose test covers the setup wizard, import, proxied covers, vote, pin, skip, container recreation and named-volume persistence of both the configuration and queue.

The multi-user regression additionally verifies migration, authentication, queue isolation and encrypted keys.

The real-library import and authenticated cover proxy were also verified locally against BookOrbit v3.13.0. On your home server, check its network route to BookOrbit, test on your physical iPhone in Safari, and verify the private proxy/firewall and named-volume permissions. Re-verify the adapter when upgrading BookOrbit.
