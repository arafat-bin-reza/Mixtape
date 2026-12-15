# Plan: bundled songs on Cloudinary and GitHub Pages, every upload kept in Cloudinary, and an admin audit page with email sign-in

Three parts that can ship separately, in this order: Part 1 (bundled songs on both hosts), Part 2 (uploads always end up in Cloudinary), Part 3 (audit page). Part 3's Uploads view reads what Part 2 records. Sections are numbered continuously so they can be referenced as §n.

Earlier plans (link playback, Cloudinary uploads, Spotify, the usage audit log, the YouTube audio-only work) are in the git history of this file: `git log -- plan.md`. Section numbers quoted in code comments and in `collector/` refer to those versions.

---

## Part 1. Keep the bundled songs on both GitHub Pages and Cloudinary

### 1. Goal

Every song in `assets/audio/` is stored in two places: GitHub Pages (as today) and Cloudinary. The player streams from one and, if that fails, switches to the other without the visitor noticing and without the track being marked as failed. Adding or replacing a file in `assets/audio/` updates both copies with no manual step.

### 2. Current behaviour

- `scripts/generate-tracks.mjs` scans `assets/audio/`, writes `data/tracks.json` with `src: "assets/audio/<file>"`, and `.github/workflows/generate-tracks.yml` runs it on pushes that touch `assets/audio/**`. Nothing touches the network.
- The two bundled songs are uncompressed WAV: `alvida-alvida.wav` (46 MB) and `majboor.wav` (30 MB). Every play downloads the full WAV from GitHub Pages.
- Repo tracks have no `provider`, so `player.js` plays them with the `html-audio` engine. If the audio element errors, `fail()` calls `onError` in `app.js`, which adds the id to `state.failed` and skips the track. The only fallback today is the resolver one (`unresolved` set): a YouTube track the resolver cannot serve is reloaded through the embed.
- Cloudinary is used only for visitor uploads (`folder: mixtape`, tag `mixtape`) and the owner-curated shared list (tag `mixtape-public`).

### 3. Design

#### 3.1 Upload the bundled songs to Cloudinary from CI

A new script, `scripts/sync-cloudinary.mjs`, runs after `generate-tracks.mjs`, both in the workflow and on request with `npm run sync:cloud`:

1. Read `data/tracks.json`. For each repo track, hash its file (SHA-256, first 12 hex characters).
2. If the track already has `cloud.sha` equal to that hash, skip it.
3. Otherwise upload the file to `https://api.cloudinary.com/v1_1/<cloud>/video/upload` with:
   - `public_id: mixtape/repo/<id>-<sha>`. The hash in the id makes each upload immutable, so a replaced file gets a new URL, browser and CDN caches never serve the old audio, and no overwrite is needed;
   - `tags: mixtape,mixtape-repo`. **Never** `mixtape-public`, or the song would appear a second time through the shared list;
   - `context: caption=<title>|alt=<artist>`;
   - `eager: f_mp3,br_192k` with `eager_async: true`, so the MP3 rendition exists before anyone asks for it. A 46 MB WAV may be too large for Cloudinary to transcode on the first request (step 1 of §6 checks this).
4. Write `cloud: { publicId, sha }` back into the track in `data/tracks.json`.

The script never writes a URL into `tracks.json`; the browser builds it with the existing `deliveryUrls()` in `cloud-upload.js`, so a change of cloud name needs no regeneration.

**Credentials.** The upload is **signed**, with the API key and secret stored as the GitHub Actions secret `CLOUDINARY_URL` (`cloudinary://<key>:<secret>@tivkdskh`). The secret lives only in the repository's Actions settings, never in a file. This is what allows a fixed `public_id`, eager transformations and the `mixtape-repo` tag without loosening the public unsigned preset (§20, decision 2). When the secret is absent (forks, local runs without it), the script prints a notice and exits 0, so the workflow still commits `tracks.json`. The script uses `fetch` and `node:crypto` to sign requests itself; no Cloudinary SDK dependency.

The alternative, uploading with the existing unsigned preset, needs no secret but cannot set the eager MP3 or the tag unless the preset is changed for everyone, and any visitor could then upload into `mixtape/repo`. Not recommended.

#### 3.2 Keep `cloud` across regenerations

`generate-tracks.mjs` gains the same hash and writes `sha` on every track. It carries the previous `cloud` field over only when the previous `cloud.sha` equals the new `sha`; a replaced file therefore loses its `cloud` field until the sync script has uploaded the new version, and plays from GitHub Pages meanwhile. The generator stays offline.

Track shape for repo tracks becomes `{ id, title, artist, src, cover, duration, source: "repo", sha, cloud?: { publicId, sha } }`. The `id` is unchanged, so saved `last` tracks, the audit log and the playlist order are unaffected.

#### 3.3 Workflow

`.github/workflows/generate-tracks.yml`:

- run `node scripts/generate-tracks.mjs`, then `node scripts/sync-cloudinary.mjs` with `CLOUDINARY_URL: ${{ secrets.CLOUDINARY_URL }}`;
- also trigger on `workflow_dispatch`, so the owner can re-sync without touching audio (for example after changing the cloud name);
- commit `data/tracks.json` and `assets/covers` with `[skip ci]` as today.

#### 3.4 Which copy plays, and the fallback

`config.json` gets `"bundled": { "primary": "cloudinary" }` (`"pages"` is the other value; absent means `"pages"`, so the tests, which stub `config.json` to `{}`, keep today's behaviour).

- `app.js` `loadRepoTracks()` maps each repo track to `{ ...track, src: primary, mirror: other }`, where the Cloudinary URL is `deliveryUrls(cloud.publicId).src` (the `.mp3` rendition) and the Pages URL is the existing `src`. A track without `cloud` keeps `src` and gets no `mirror`.
- `player.js` gets a second fallback next to the resolver one: a `mirrored` set of ids. In `fail()`, if the loaded track has a `mirror` and its id is not in `mirrored`, add it, reload the same track with `{ ...t, src: t.mirror }` and the same `autoplay`, and seek back to the last `currentTime` once the duration is known. Only when the mirror also fails does `onError` run, and the track is marked failed as today. The set is cleared when the playlist is reloaded.
- The track object is never mutated (as with the resolver), so `audit.js` keeps logging the same id.
- `ui.js` needs no change. The repo badge stays.

**Primary: Cloudinary (§20, decision 1).** The MP3 rendition is about a tenth of the WAV's size, starts faster, and is served from a CDN with range support; GitHub Pages stays as the fallback and as the copy that always exists. Cost: every repo play uses Cloudinary bandwidth (free plan: 25 credits a month, one credit = 1 GB), where today it uses GitHub Pages' soft 100 GB a month. At about 5 MB per play that is roughly 5,000 plays a month on the free plan before Pages takes over by failure, which it would do only on errors, not on quota warnings. So `config.json` ships with `bundled.primary: "cloudinary"`.

#### 3.5 What the audit log sees

`describe(track)` logs `url: t.src`, which becomes the primary URL. `play_error` is only sent when both copies fail. To see how often the fallback is used, `player.js` sets a new `state.via` (`"cloudinary"` / `"pages"`) and `audit.js` adds `host` to `play_start` and `play_end`. That is a new field, so it is added to the `SHAPES` whitelist in `collector/src/lib.js` at the same time (otherwise the collector silently drops it) and deployed before the site.

### 4. Changes

| File | Change |
|---|---|
| `scripts/sync-cloudinary.mjs` | New: hash, signed upload with eager MP3, write `cloud` into `tracks.json`; no-op without `CLOUDINARY_URL`. |
| `scripts/generate-tracks.mjs` | Write `sha`; keep `cloud` only when the hash is unchanged. |
| `package.json` | `"sync:cloud": "node scripts/sync-cloudinary.mjs"`. |
| `.github/workflows/generate-tracks.yml` | Run the sync step with the secret; add `workflow_dispatch`. |
| `config.json` | `bundled.primary`. |
| `js/app.js` | Build `src` / `mirror` for repo tracks. |
| `js/player.js` | `mirrored` fallback in `fail()`; `state.via`. |
| `js/state.js` | `via: null`. |
| `js/audit.js`, `collector/src/lib.js` | `host` on `play_start` / `play_end`. |
| `README.md`, `CLAUDE.md` | Bundled songs have two copies; the sync step and its secret; track shape gains `sha`, `cloud`, `mirror`. |

### 5. Tests

- Unit (`tests/unit/sync-cloudinary.test.js`): the signature string for a known set of parameters; skip when `cloud.sha` matches; the request body has the `mixtape-repo` tag and never `mixtape-public`; missing `CLOUDINARY_URL` exits cleanly. The upload function takes an injected `fetch`, like the resolver's injected lookup.
- Unit: `generate-tracks` keeps `cloud` for an unchanged hash and drops it for a changed one (factor the merge into an exported function).
- Browser (`tests/smoke.spec.js` or a new `tests/bundled.spec.js`), with `config.json` stubbed to `{ bundled: { primary: "cloudinary" }, cloudinary: { cloudName: "test" } }` and `data/tracks.json` stubbed to a track with `cloud`:
  - `res.cloudinary.com/.../mixtape/repo/...mp3` routed to `tests/fixtures/tone.wav` → it plays from Cloudinary;
  - that route answering 404 → the track still plays (from the Pages URL, routed to the same fixture), is not in the failed list, and no toast appears;
  - both routes failing → the existing "can't be played" toast and skip.
- The existing smoke tests keep passing unchanged with `config.json` stubbed to `{}`.

### 6. Verification

1. **Spike before coding the eager step:** upload `majboor.wav` by hand in the Cloudinary console and request `/video/upload/<id>.mp3`. Note whether the first request works or answers 423 (still processing), how long the eager rendition takes, and its size.
2. `npm run test:unit`, `npm test`.
3. After merging: add the `CLOUDINARY_URL` secret, run the workflow with `workflow_dispatch`, check the commit adds `cloud` to both tracks, and check both resources in the console under `mixtape/repo` with the `mixtape-repo` tag only.
4. On the live site: the network panel shows the `.mp3` from `res.cloudinary.com`; with that host blocked in DevTools the song still plays from `assets/audio/`.

### 7. Out of scope

- Removing the WAVs from the repository or converting them to MP3. With Cloudinary as primary, the Pages copy is only a fallback, so a smaller file there would be reasonable later, but it changes the files the owner committed.
- Deleting old `mixtape/repo/*` versions after a file is replaced. They stay until the owner deletes them in the console; a cleanup step can be added to the sync script later (it already has signed credentials).
- Moving visitor uploads or the shared list to GitHub Pages: not possible from the browser.

---

## Part 2. Keep every uploaded song in Cloudinary

### 8. Goal

A song a visitor adds from their device ends up in Cloudinary, not only in the browser. Device-only storage remains a temporary state for when an upload cannot happen (no network, cloud upload switched off, a failed upload), and the visitor can move those songs to Cloudinary later. The owner can see every upload without opening the Cloudinary console.

### 9. Current behaviour

- With `cloudinary.cloudName` set (it is), choosing, dropping or pasting files opens `#upload-dialog`, and `cloud.uploadTrack()` uploads each one unsigned to `mixtape/` with the tag `mixtape`, then saves a URL-track record (`provider: "cloudinary"`, id `cloud-<public_id>`) in IndexedDB `url-tracks`.
- When an upload fails, the row offers "Keep on this device" (`.keep`), which stores the Blob in IndexedDB `local-tracks`. That song then lives only in that browser, and nothing later offers to upload it. Songs added before cloud upload existed are in the same state.
- The record of which songs a visitor uploaded is only in that visitor's IndexedDB. Clearing site data loses the list; the files stay in Cloudinary, but nothing links them to anyone except the audit log (`track_add` carries `url`, `externalId`, `fileName`, `bytes`, `mime`).
- Removing a cloud track from the playlist deletes only the IndexedDB record; the file stays in Cloudinary (unsigned clients cannot delete).
- `maxBytes` is 100 MB, so Cloudinary's single-request limit is never reached, but a 100 MB upload over a mobile connection is one request that restarts from zero on any drop.

### 10. Design

#### 10.1 Failed uploads: retry before keeping on the device

In the upload dialog, a failed row gets "Try again" next to "Keep on this device". A network failure (`xhr.onerror`, timeout) is retried once automatically after 3 s before the row shows the error. A 4xx from Cloudinary (too large, wrong format, preset refusal) is not retried.

#### 10.2 Move device-only songs to Cloudinary

- `local-files.js` records stay as they are; the playlist row for a `source: "local"` track gets a cloud button (`.up`, `aria-label` "Upload to cloud") next to `.rm` when cloud upload is enabled.
- After the playlist loads, if any device-only tracks exist and cloud upload is enabled, a toast says "N songs are only saved in this browser" with an "Upload them" action that opens `#upload-dialog` pre-filled with those Blobs and their saved titles and artists.
- On success, `ui.js` replaces the track in place: save the URL record, delete the `local-tracks` record, and call `playlist.setTracks` with the new track at the old index. If the replaced track is the current one, keep `position` but do not interrupt playback: the new id differs, so `player.js` would reload it; instead, defer the replacement of the current track until it ends or the visitor moves on. The audit log records this as `track_remove` + `track_add` (the `track_add` has `file` details), which is accurate.

There is no automatic background upload of device songs: it would spend the visitor's data without asking.

#### 10.3 Resumable uploads for large files

Above 20 MB, `cloud.upload()` sends the file in 20 MB chunks with Cloudinary's chunked upload protocol (`X-Unique-Upload-Id` plus `Content-Range` on each request, same unsigned endpoint and preset). A dropped connection retries only the current chunk, up to three times. Progress is reported across chunks as today. Files at or below 20 MB keep the single request.

#### 10.4 Make each upload traceable to an uploader

When auditing is enabled, `cloud.upload()` adds `visitor=<visitor id>` to the upload's `context` (alongside `caption` and `alt`), so the owner can find a visitor's files in the console and erase them on request. With auditing off, nothing is added. The audit log's `track_add` already holds the file name, size, type and URL; Part 3's Uploads view (§17) lists them.

#### 10.5 Owner deletion of an uploaded file

Deleting a Cloudinary resource needs the API secret, so it cannot happen in the browser. The admin console Worker from Part 3 (`mixtape-admin`, §17.1) gets the secret as a Worker secret (`npx wrangler secret put CLOUDINARY_URL -c wrangler.admin.toml`) and a route `DELETE /api/uploads/<public_id>`, reachable only after email sign-in, that calls Cloudinary's destroy API with `resource_type: video` and `invalidate: true`. It refuses any public id outside `mixtape/` and inside `mixtape/repo/` (bundled songs are managed by Part 1). The console's Uploads tab calls it, with a confirmation. The public `mixtape-audit` Worker does not get the secret.

Visitors still cannot delete files from Cloudinary; removing a track from their playlist stays a playlist-only action, and the dialog copy says so.

#### 10.6 Cloudinary console (owner tasks, not code)

- Upload preset `mixtape-unsigned`: confirm `folder = mixtape`, a maximum file size matching `maxBytes`, and "Use filename" off, so a visitor cannot choose a public id inside `mixtape/repo/`. Also confirm that context is allowed on unsigned uploads (needed for §10.4).
- Keep "Resource list" restricted to the `mixtape-public` tag being readable, as today; the `mixtape` and `mixtape-repo` lists must not be public.

### 11. Changes

| File | Change |
|---|---|
| `js/cloud-upload.js` | Chunked upload above 20 MB; one automatic retry on network failure; `visitor` in `context` when auditing is on; `uploadBlob(record)` for moving a device song. |
| `js/ui.js` | "Try again" on failed rows; `.up` row button; the device-songs toast and pre-filled dialog; in-place replacement with deferral for the current track. |
| `index.html`, `css/style.css` | The `.up` button and its icon; dialog copy about removal. |
| `js/local-files.js` | `get(id)` returning the stored Blob and metadata. |
| `collector/src/admin-worker.js` (Part 3) | `DELETE /api/uploads/<public_id>` (signed destroy) behind the email sign-in. |
| `collector/README.md`, `README.md`, `CLAUDE.md` | The `CLOUDINARY_URL` Worker secret; device songs can be moved to the cloud; the new ids `.up`. |

### 12. Tests

- Unit (`tests/unit/cloud-upload.test.js`): chunk boundaries and `Content-Range` headers for a 45 MB file; `context` contains `visitor=` only when auditing is enabled; the context escaping still applies.
- Unit (`tests/unit/collector.test.js`): the public-id guard accepts `mixtape/abc` and refuses `mixtape/repo/x`, `other/x` and path tricks such as `mixtape/../x`.
- Browser (`tests/upload.spec.js`, with `api.cloudinary.com` routed):
  - first request aborted, second succeeds → the track is added as a cloud track and no error shows;
  - a 400 → "Try again" and "Keep on this device" both show; "Try again" with the route now succeeding adds the cloud track;
  - a device-only track (added with cloud upload disabled, then reloaded with it enabled) shows `.up`; clicking it uploads, the row keeps its position, the badge changes from device to cloud, and `local-tracks` no longer holds it;
  - the toast for device-only songs appears once per load and opens the dialog with those files;
  - a large generated Blob produces chunked requests with consecutive `Content-Range` values.

### 13. Verification

`npm run test:unit`, `npm test`. Then by hand against the real account: upload a 30 MB file on a throttled connection and drop the network mid-upload; move a device song to the cloud; check the `visitor` context in the console; delete an upload from the Part 3 page and confirm it is gone from the console and its URL returns 404 after cache invalidation.

### 14. Out of scope

- A server-side playlist per visitor (accounts, cross-device sync). The playlist remains per browser.
- Letting visitors delete their own uploads from Cloudinary. It would need signed requests tied to an identity the site does not have.
- Changing `allowUploaderShare`: shared-list membership stays an owner action in the console.

---

## Part 3. Admin audit page with sign-in by admin email

### 15. Goal

The owner opens an admin console, signs in with their admin email address, and can analyse the usage log (an overview of activity over time, the full history of any visitor, a searchable activity log, uploads, and errors) and upload songs to the shared playlist. Nobody without an allowed email can use it. Who opened the console and what they did there is itself logged. The existing token page keeps working alongside it, unchanged.

### 16. Current behaviour

- The collector Worker (`mixtape-audit`, Cloudflare D1) serves `GET /v1/admin/`, a static page in `collector/src/admin-page.js`. It asks for the shared `ADMIN_TOKEN`, keeps it in `sessionStorage`, and reads the token-protected `/v1/admin/*` routes. Anyone holding the token is an admin; there is no notion of who is signed in and no record of admin access.
- Views are flat tables from the `QUERIES` map in `collector/src/index.js`: raw `sessions`, `events`, `tracks`, and `report/visitors`, `report/activity` (needs an IP or visitor), `report/links`, `report/top`, `report/plays` (needs a track). Filters are a date range, IP, visitor and track; at most 5,000 rows, CSV download, no paging, no charts, no totals.
- `DELETE /v1/admin/visitors/<id>` erases one visitor, from curl only.
- The data available: `sessions` (visitor, IP, location, device, browser, screen, language, time zone, referrer), `events` (`session_start`, `track_add`, `track_remove`, `play_start`, `play_end` with listened seconds and reason, `collection_item`, `play_error`), `tracks` (catalogue with play and add counts and listening time).

### 17. Design

#### 17.1 Two ways in: the existing token, unchanged, and a new email sign-in

**The token stays as it is (§20, decision 3).** The `mixtape-audit` Worker, its `GET /v1/admin/` token page, the `/v1/admin/*` routes and `ADMIN_TOKEN` are not changed in behaviour, and curl scripts keep working exactly as in `collector/README.md`.

**Email sign-in: Sign in with Google, checked by a second Worker (§20, decision 3).** No Cloudflare Zero Trust or Access is used. Only the existing Cloudflare account (Workers and D1) and a free Google OAuth client are needed.

- A new Worker, `mixtape-admin`, deployed from the same `collector/` folder with its own config file `collector/wrangler.admin.toml` and entry `src/admin-worker.js`. It binds the **same D1 database** (`mixtape-audit`), so it reads the same log with no copying. It never accepts events and has no cron. Keeping it separate leaves `mixtape-audit` untouched and keeps the Cloudinary secret and the session secret off the public Worker that collects events.
- The console's static files (§17.3) are public and contain no data, like today's token page. Every `/api/*` route needs a valid admin session, except the three sign-in routes below.

**Sign-in flow.**

1. The page loads Google Identity Services (`https://accounts.google.com/gsi/client`) and fetches `GET /api/auth/config`, which returns the Google client id (public, not a secret) and a fresh nonce. The nonce is also set as a short-lived cookie (`__Host-mixtape-nonce`, 5 minutes, `HttpOnly; Secure; SameSite=Strict`).
2. It renders Google's "Sign in with Google" button with that client id and nonce. Google signs the admin in (its own screen, including two-step verification if the Google account has it) and hands the page an **ID token**, a signed JWT.
3. The page sends it to `POST /api/auth/session`. The Worker accepts it only if all of these hold:
   - the RS256 signature verifies against Google's public keys (`https://www.googleapis.com/oauth2/v3/certs`, cached for as long as Google's `Cache-Control` allows);
   - `iss` is `accounts.google.com` or `https://accounts.google.com`;
   - `aud` equals `GOOGLE_CLIENT_ID`;
   - `exp` is in the future and `iat` is no more than 5 minutes old;
   - `nonce` equals the nonce cookie (stops a token captured elsewhere from being replayed);
   - `email_verified` is `true`;
   - `email` is in `ADMIN_EMAILS` (compared case-insensitively).
4. On success, the Worker clears the nonce cookie and sets the session cookie `__Host-mixtape-admin` = `<payload>.<signature>`, where the payload is `{ email, iat, exp }` (12 hours) and the signature is HMAC-SHA256 with `SESSION_SECRET` (WebCrypto). Cookie attributes: `HttpOnly; Secure; SameSite=Strict; Path=/`. On failure it answers 403 with a short reason, and the page shows "This Google account is not an admin".
5. `POST /api/auth/logout` clears the cookie; the page also calls `google.accounts.id.disableAutoSelect()`.

**Every other `/api/*` request** must carry a session cookie whose signature verifies and whose `exp` has not passed, and the email in it must still be in `ADMIN_EMAILS`. Removing an address from the secret therefore locks it out on its next request, and changing `SESSION_SECRET` signs everyone out. Requests that change something (`POST`, `DELETE`) must also have an `Origin` header equal to the Worker's own origin. Together with `SameSite=Strict`, that stops another site from submitting actions with the admin's cookie.

The verification functions live in `lib.js` (`verifyGoogleIdToken(token, { jwks, clientId, nonce, now })`, `signSession`, `readSession`, `sameOrigin`) so they can be unit-tested with a key pair generated in the test. No JWT library is added; WebCrypto does RS256 and HMAC in Workers and in Node.

**Worker settings** (`wrangler.admin.toml` and secrets):

- `GOOGLE_CLIENT_ID`: plain var (it is public by design).
- `ADMIN_EMAILS`: **Worker secret** (`npx wrangler secret put ADMIN_EMAILS -c wrangler.admin.toml`), comma-separated. A secret rather than a var so the address is not published in this public repository.
- `SESSION_SECRET`: Worker secret, 32 or more random bytes.
- `CLOUDINARY_URL`: Worker secret (§10.5, §17.6).

**Google Cloud setup (owner task, once).** In the Google Cloud console, signed in with the admin Gmail account: create a project; configure the OAuth consent screen as External, with only the default `openid`, `email` and `profile` scopes, which need no Google review; create an OAuth client id of type "Web application" with these Authorized JavaScript origins: the `mixtape-admin` `workers.dev` address and `http://localhost:8788` (plus `http://localhost` if Google requires it for local use). No redirect URI is needed, because the button flow returns the token to the page. Copy the client id into `wrangler.admin.toml`.

**Content Security Policy.** The console sends a CSP that allows scripts and frames from `https://accounts.google.com` and styles from `https://accounts.google.com/gsi/style`. Nothing else is external.

**Shared code.** The `QUERIES` map, the query builder and the visitor erase move from `src/index.js` into a new module `src/queries.js` that both Workers import. For `mixtape-audit` this is a move with no behaviour change. (`src/index.js` and `src/admin-worker.js` may only export Worker handlers, so shared code cannot live in either entry file.) New views are added to `queries.js` and are therefore also reachable with the token under `/v1/admin/report/...`; the token page itself does not show them.

**Not chosen:**
- Cloudflare Access. It needs a Zero Trust organisation set up in the account, which the owner chose to skip.
- An emailed one-time code built in the Worker. Sending mail needs a domain on Cloudflare with Email Routing, which this deployment does not have, or another outside email service.

#### 17.2 Who used the console

New table `admin_log (id, at, email, ip, method, path, query, status)`, one row per request to `mixtape-admin`, including every sign-in attempt (accepted or refused, with the email the ID token named), written after the response is built (`ctx.waitUntil`). It is excluded from the retention purge and shown in an "Admin access" tab. Requests through the old token routes are not logged, as today.

#### 17.3 Page structure

The console is static files served by `mixtape-admin` with Workers static assets (`[assets] directory = "admin"`): `collector/admin/index.html`, `admin.js`, `admin.css`. Its data routes live under `/api/` on the same Worker, so there is no CORS. No framework and no build step, consistent with the site. Every value from the log is written with `textContent`; charts are inline SVG built with `createElementNS`. Times are stored in UTC and shown in the browser's time zone, with UTC in a tooltip. The old `src/admin-page.js` stays as the token page.

Before sign-in the page shows only the "Sign in with Google" button. After sign-in, the header shows the signed-in email (`GET /api/me`), a date range picker (default: last 30 days) that applies to every tab, and "Sign out" (`POST /api/auth/logout`). When the session expires, the next `/api/*` call returns 401 and the page goes back to the sign-in button.

Tabs:

1. **Overview.** Totals for the range: visitors, new visitors, sessions, plays, listening hours, songs added, uploads, play errors. A daily chart of visitors and plays. Top 10 songs by plays and by listening time. Breakdown by provider, country, device type, browser. Each number links to the tab and filter that explains it.
2. **Visitors.** The visitor list (`report/visitors`) with paging and sorting, plus first and last seen, total listening and number of songs added. Clicking a row opens the visitor's history.
3. **Visitor history** (`?visitor=<id>`). Profile: first and last seen, all IPs and locations used, all devices, total sessions and listening time, top songs. Then a timeline grouped by session: each session's start time, device and location, and its events in order (song added, played for N s and why it stopped, errors, Spotify collection items), with track titles. Actions: CSV of the visitor's events; "Erase this visitor" (confirmation dialog naming the number of sessions and events).
4. **Activity log.** Every event, newest first, filterable by type, provider, IP, visitor, track and free text on title or artist; keyset paging (`before=<received_at>,<id>`) instead of one large `LIMIT`, so scrolling back through the whole retention period stays cheap. CSV download of the filtered set.
5. **Songs.** The catalogue (`report/top`) with plays, adds, listening time, and a drill-down per song: who played it (`report/plays`), daily plays chart, completion rate (`play_end` with reason `ended` against all `play_end`).
6. **Uploads.** Every Cloudinary upload: visitors' (`track_add` events with `provider = 'cloudinary'`: when, file name, size, type, title, uploader with a link to their history) and the admin's own (§17.6). Each row has an inline audio preview, "Share with everyone" / "Stop sharing" (adds or removes the `mixtape-public` tag) and "Delete from Cloudinary" (§10.5), both with confirmation.
7. **Upload songs.** §17.6.
8. **Errors.** `play_error` grouped by track and message, with counts, last seen and affected visitors; and, after Part 1, how often bundled songs fell back from one host to the other (`host` on `play_end`).
9. **Admin access.** `admin_log`.

#### 17.4 Queries

New entries in `QUERIES` (in `src/queries.js`), keeping the existing pattern (fixed SQL, whitelisted filters, bound parameters, `LIMIT`):

| Route | What it returns |
|---|---|
| `report/overview` | One row of totals for the range. Built with one `env.DB.batch()` of five or six aggregate statements, so it stays a single round trip. |
| `report/daily` | Per UTC day: visitors, sessions, plays, listened seconds. |
| `report/breakdown?by=provider\|country\|device_type\|browser` | Counts per value; `by` is checked against a whitelist, never interpolated from input. |
| `report/visitor?visitor=` | Profile aggregates for one visitor (needs `visitor`). |
| `report/timeline?visitor=` | Events joined to sessions and tracks, ordered by session then `seq`. |
| `report/uploads` | As in §17.3, tab 6, joined with the `admin_uploads` table (§17.6). |
| `report/errors` | As in §17.3, tab 8. |
| `admin/log` | `admin_log` rows (console only). |

Keyset paging is added to the shared query builder as an optional `before` parameter for views that order by `received_at, id`. New index: `events (type, track_id, received_at)` for the songs and errors views. All views must keep to a handful of D1 queries per request.

#### 17.5 Privacy

This part makes per-person history much easier to read: one click shows everything a visitor did, from where and on which device. The owner decided to keep the visitor notice and the privacy link off (`audit.notice: false`, `audit.privacyLink: false`; §20, decision 4), so visitors are not told about the log on the site. The erase action in tab 3 remains the way to honour a deletion request.

#### 17.6 Uploading songs as the admin

The signed-in admin can upload songs from the console, and they go straight into the shared playlist that every visitor sees.

- The browser uploads the file **directly to Cloudinary**, not through the Worker, so large files do not pass through the Worker. Before each upload, `admin.js` asks `POST /api/upload-signature` for a signature. The Worker builds and signs the parameters with the API secret from `CLOUDINARY_URL`: `folder: mixtape/shared`, `tags: mixtape,mixtape-public,mixtape-admin`, `context: caption=<title>|alt=<artist>`, `timestamp`, and `eager: f_mp3` with `eager_async: true`. It returns them with the API key, never the secret. The browser cannot change a signed parameter without the upload being refused.
- The form takes several files with title and artist for each (prefilled from the file name, like the visitor dialog), shows progress per file, and uses the chunked upload from §10.3 for files above 20 MB.
- After each upload, `admin.js` sends `POST /api/uploads` with the public id, title, artist, size and type. The Worker records it in a new table `admin_uploads (public_id, at, email, title, artist, bytes, mime, shared)`, so the Uploads tab shows who uploaded what. The visitor log is not involved.
- Visitors pick the song up through the existing `loadShared()` (Cloudinary's public list for the `mixtape-public` tag) on their next page load, with no site change. That list must be enabled in the Cloudinary console ("Resource list" under security settings). Without it, `loadShared()` returns an empty list silently, and admin uploads are stored but not shown to anyone.
- The same signed route serves the Uploads tab's share and delete actions: `POST /api/uploads/<public_id>/share` and `DELETE /api/uploads/<public_id>`. Both refuse public ids outside `mixtape/` and inside `mixtape/repo/`.

These are shared songs, not bundled ones. Bundled songs still come only from `assets/audio/` in git (Part 1); turning a console upload into a bundled song is out of scope.

### 18. Changes

| File | Change |
|---|---|
| `collector/src/queries.js` | New: `QUERIES`, the query builder (with keyset paging and the `by` whitelist), visitor erase; moved from `index.js`. |
| `collector/src/index.js` | Import from `queries.js` instead of defining them. No behaviour change. |
| `collector/src/admin-worker.js` | New Worker entry: `/api/auth/config`, `/api/auth/session`, `/api/auth/logout`; session cookie, admin email and `Origin` checks on every other `/api/*` request; the CSP header; `admin_log` writes, `/api/me`, `/api/report/*` and the raw tables, visitor erase, `/api/upload-signature`, `/api/uploads` (record, share, delete). Serves `admin/` as static assets. |
| `collector/src/lib.js` | `verifyGoogleIdToken`, `signSession` / `readSession`, `sameOrigin`, the email allow-list check, Cloudinary request signing, the public-id guard. |
| `collector/admin/` | New console page: `index.html`, `admin.js`, `admin.css`. |
| `collector/wrangler.admin.toml` | New: name `mixtape-admin`, the same D1 binding, `[assets]`, `GOOGLE_CLIENT_ID`. Secrets (`ADMIN_EMAILS`, `SESSION_SECRET`, `CLOUDINARY_URL`) are set with `wrangler secret put`, never in the file. |
| `collector/package.json` | `deploy:admin` (`wrangler deploy -c wrangler.admin.toml`) and `dev:admin`. |
| `collector/schema.sql` | `admin_log` and `admin_uploads` tables; the new events index. Safe to re-run (`IF NOT EXISTS`). |
| `collector/README.md` | Google Cloud OAuth client setup, the three secrets, deploying the console, its routes; the token page section unchanged. |
| `CLAUDE.md` | Collector section: two Workers on one D1; the console, its Google sign-in and session cookie, the `ADMIN_EMAILS` and `SESSION_SECRET` secrets; the `textContent` rule applies to `admin.js` too. |

No change to the site (`js/`, `index.html`) for this part, apart from the `host` field from Part 1.

### 19. Tests and verification

- Unit (`tests/unit/collector.test.js`): `verifyGoogleIdToken` with a key pair generated in the test (valid; wrong `aud`; wrong `iss`; expired; `iat` too old; bad signature; unknown key id; nonce mismatch; `email_verified` false; email not in the list; email case differences); `signSession` / `readSession` (round trip, tampered payload, tampered signature, expired, wrong secret); `sameOrigin`; the Cloudinary signature for a known parameter set; the public-id guard; the keyset helper; the `by` whitelist refusing anything else. The existing token tests pass unchanged.
- Browser (`tests/admin.spec.js`): serve `collector/admin/index.html` through a Playwright route on a fake origin, route `/api/*` and `api.cloudinary.com` to canned responses, and route `accounts.google.com/gsi/client` to a fake `google.accounts.id` whose button calls the page's callback with a dummy credential. Check: before sign-in only the button shows and no `/api/report/*` call is made; the credential is posted to `/api/auth/session`; a 403 there shows "not an admin"; after sign-in the email shows; the overview totals and chart render; clicking a visitor opens their timeline grouped by session; a title containing `<img onerror>` is shown as text; erase asks for confirmation and sends the DELETE; an upload requests a signature, posts the signed fields unchanged to Cloudinary, then records it; a 401 from any data route returns to the sign-in button; "Sign out" posts to `/api/auth/logout`.
- Local: `npx wrangler dev -c wrangler.admin.toml --port 8788 --var DEV_EMAIL:<address>`. With `DEV_EMAIL` set, `POST /api/auth/session` issues a session for that address without a Google token, but only for requests from localhost; it is never set in `wrangler.admin.toml`. Real Google sign-in also works locally once `http://localhost:8788` is an authorised origin on the OAuth client. Then use the local D1 filled by `npm run serve` with the endpoint pointed at `localhost:8787`.
- Live: after deploying both Workers, sign in at the `mixtape-admin` address with the admin Google account (console opens); try another Google account (refused, and the attempt appears in `admin_log`); call `/api/report/overview` without the session cookie (401) and send a `DELETE` with a foreign `Origin` (403); confirm the token page at `mixtape-audit/v1/admin/` still works with the token and that visitors' events still arrive; upload a song from the console and see it in the site's shared list after a reload; check `admin_log` has the visits.

### 20. Decisions (taken 2026-12-09)

1. **Bundled songs primary host (§3.4):** Cloudinary MP3, with GitHub Pages WAV as the fallback.
2. **Cloudinary secret (§3.1, §10.5):** `CLOUDINARY_URL` as a GitHub Actions secret for the bundled-song sync, and as a Worker secret on `mixtape-admin` for signed uploads, sharing and deletes. `mixtape-audit` does not get it.
3. **Sign-in (§17.1):** the existing `ADMIN_TOKEN` page and routes stay exactly as they are. In addition, a new console with Sign in with Google, checked by its own Worker, for reading the audit log and uploading songs (§17.6). No Cloudflare Zero Trust organisation is created; only the existing Cloudflare account and a free Google OAuth client are used.
4. **Visitor notice (§17.5):** stays off.
5. **Admin email:** one address, a Google (Gmail) account, held only in the `ADMIN_EMAILS` Worker secret and not written in this repository.
