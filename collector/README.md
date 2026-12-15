# Mixtape audit collector

Two Cloudflare Workers on one D1 database. Both have their config in this folder, which has its own `package.json`; nothing here is loaded by the site.

- **`mixtape-audit`** (`wrangler.toml`, `src/index.js`) receives the usage log from the Mixtape web app and serves the token-protected admin page and routes (design: Part D of the earlier `plan.md`, in git history).
- **`mixtape-admin`** (`wrangler.admin.toml`, `src/admin-worker.js`, page in `admin/`) is the admin console with Sign in with Google (`../plan.md`, Part 3). It reads the same database, never accepts events, and also uploads, shares and deletes songs in Cloudinary. See [Admin console](#admin-console).

The views both of them read are defined once, in `src/queries.js`.

### mixtape-audit

- `POST /v1/events` is public. It accepts batches only from the origins in `ALLOWED_ORIGINS`, validates and truncates every field, rate-limits per IP, and records the sender's IP and Cloudflare location itself.
- `/v1/admin/*` needs `Authorization: Bearer <ADMIN_TOKEN>`. The token is a Worker secret and is never written to this repository.
- `GET /v1/admin/` is a read-only admin page. The page itself contains no data: it asks for the admin token, keeps it for the browser tab only, and shows the views below as tables with CSV download.
- A daily cron deletes sessions and events older than `RETENTION_DAYS` and clears the IP and visitor id on catalogue rows of that age.

## Deploy

```bash
cd collector
npm install
npx wrangler login                        # opens the browser; approve access
npx wrangler d1 create mixtape-audit      # copy the printed database_id into wrangler.toml
npm run schema:remote                     # creates the tables
npx wrangler secret put ADMIN_TOKEN       # paste a long random string; keep a copy somewhere safe
npm run deploy                            # prints https://mixtape-audit.<subdomain>.workers.dev
```

Then set `audit.endpoint` in `../config.json` to `https://mixtape-audit.<subdomain>.workers.dev/v1/events` and push. The current deployment is `https://mixtape-audit.mixtape-audit-collector.workers.dev`. An empty endpoint turns logging off.

If the site moves to another address, add it to `ALLOWED_ORIGINS` in `wrangler.toml` and deploy again.

## Run locally

```bash
npm run schema:local
npx wrangler dev --port 8787 --var ADMIN_TOKEN:localtest
```

`schema.sql` is safe to run again; run it after pulling changes to it (`npm run schema:local`, and `npm run schema:remote` for the live database).

Requests from `http://localhost:8000` are accepted, so `npm run serve` in the repository root with `audit.endpoint` set to `http://localhost:8787/v1/events` logs to the local database.

## Read the log

In a browser, open `https://mixtape-audit.<subdomain>.workers.dev/v1/admin/` and paste the admin token. The tabs are: Visitors, Activity of one IP or visitor, Links added, Most played, and Who played a track. Clicking an IP address, visitor id or track id opens the matching view for it. For stronger protection, put Cloudflare Access in front of `/v1/admin/*` in the Zero Trust dashboard; the token is still required.

From a terminal:

```bash
TOKEN=...   # the ADMIN_TOKEN value
BASE=https://mixtape-audit.<subdomain>.workers.dev/v1/admin

curl -H "Authorization: Bearer $TOKEN" "$BASE/sessions?from=2026-11-01&to=2026-11-30&format=csv" -o sessions.csv
curl -H "Authorization: Bearer $TOKEN" "$BASE/events?ip=203.0.113.7"
curl -H "Authorization: Bearer $TOKEN" "$BASE/events?visitor=<visitor id>&format=csv"
curl -H "Authorization: Bearer $TOKEN" "$BASE/events?track=<track id>&type=play_start"
curl -H "Authorization: Bearer $TOKEN" "$BASE/tracks?format=csv" -o tracks.csv
curl -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/visitors/<visitor id>"    # erasure request

# The admin page's views, as JSON or CSV
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/visitors?from=2026-11-01&to=2026-11-30&format=csv"
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/activity?ip=203.0.113.7"          # needs ip or visitor
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/links?format=csv"
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/top"
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/plays?track=<track id>"           # needs track

# The console's views (added with the admin console) work with the token too
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/overview?from=2026-11-01&to=2026-11-30"
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/timeline?visitor=<visitor id>&format=csv"
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/log?type=play_error&q=<title text>"
curl -H "Authorization: Bearer $TOKEN" "$BASE/report/fallbacks"                         # which copy of each bundled song played
```

Filters: `from`, `to` (date or milliseconds; a bare `to` date includes that whole day), `ip`, `visitor`, `limit` (default 500, max 5000) everywhere; `track`, `session`, `type` on events; `track`, `provider` on tracks. Every `*_at` column has a readable `*_utc` twin.

Console views: `report/overview`, `report/daily`, `report/breakdown?by=provider|country|device_type|browser`, `report/people` (`sort`, `offset`), `report/visitor` and `report/timeline` (need `visitor`), `report/log` (`type`, `provider`, `track`, free text `q`, and `before=<received_at>,<id>` for the next page), `report/song-daily` (needs `track`), `report/uploads`, `report/errors`, `report/fallbacks`. `report/top` also takes `sort=plays|listened|adds`.

## Admin console

`mixtape-admin` serves a console at its `workers.dev` address: an overview with daily charts and breakdowns, the visitor list, each visitor's full history grouped by session (with CSV download and erase), a searchable activity log, songs with completion rates, every Cloudinary upload (with preview, share and delete), an upload form for the shared playlist, play errors and bundled-song fallbacks, and a log of who used the console. Sign-in is with Google: the Worker checks Google's ID token (signature, issuer, audience, age, nonce, verified email) and that the address is in `ADMIN_EMAILS`, then sets a 12-hour HMAC-signed session cookie. No Cloudflare Access or Zero Trust is involved. The token page above keeps working, unchanged.

### Set up (once)

1. **Google OAuth client.** In the Google Cloud console, signed in with the admin Gmail account: create a project; configure the OAuth consent screen as External with only the default `openid`, `email` and `profile` scopes (no Google review needed); then create an OAuth client id of type "Web application". Its Authorized JavaScript origins are the console address (`https://mixtape-admin.<subdomain>.workers.dev`, known after the first deploy) and `http://localhost:8788` (add `http://localhost` too if Google asks for it). No redirect URI is needed. Paste the client id into `GOOGLE_CLIENT_ID` in `wrangler.admin.toml`; it is public by design.
2. **Secrets** (never written to the repository):

   ```bash
   cd collector
   npx wrangler secret put ADMIN_EMAILS -c wrangler.admin.toml     # the admin Google address(es), comma-separated
   npx wrangler secret put SESSION_SECRET -c wrangler.admin.toml   # 32+ random bytes, e.g. node -e "console.log(crypto.randomBytes(32).toString('hex'))"
   npx wrangler secret put CLOUDINARY_URL -c wrangler.admin.toml   # cloudinary://<api key>:<api secret>@tivkdskh
   ```

3. **Tables:** `npm run schema:remote` (adds `admin_log`, `admin_uploads` and an index; the existing tables are untouched).
4. **Deploy:** `npm run deploy:admin`. Open the printed address and sign in.

Removing an address from `ADMIN_EMAILS` locks it out on its next request; changing `SESSION_SECRET` signs everyone out. Without `CLOUDINARY_URL` the console still reads the log, but the Uploads tab cannot share or delete and Upload songs is unavailable.

**Cloudinary console:** admin uploads appear on the site through the public list for the `mixtape-public` tag, so "Resource list" must be enabled under Settings → Security. Without it uploads are stored but nobody sees them.

### Routes

All under `/api/` on `mixtape-admin`; every route except the three sign-in routes needs the session cookie, and every `POST` or `DELETE` must carry the console's own `Origin`.

| Route | |
|---|---|
| `GET /api/auth/config`, `POST /api/auth/session`, `POST /api/auth/logout` | Sign-in (client id and nonce, ID token check, sign out) |
| `GET /api/me` | The signed-in address |
| `GET /api/report/...`, `/api/sessions`, `/api/events`, `/api/tracks` | The same views as the token routes, with `format=csv` |
| `DELETE /api/visitors/<id>` | Erase a visitor |
| `GET /api/admin/log` | Who used the console (not available with the token) |
| `POST /api/upload-signature`, `POST /api/uploads` | Signed parameters for a direct browser upload to `mixtape/shared/`, then the record of it |
| `GET /api/uploads/cloud` | Uploads that still exist in Cloudinary, with their tags |
| `POST /api/uploads/<public id>/share`, `DELETE /api/uploads/<public id>` | Add or remove the `mixtape-public` tag; delete (with CDN invalidation). Refused outside `mixtape/` and for the bundled songs in `mixtape/repo/` |

### Run locally

```bash
npm run schema:local
npx wrangler dev -c wrangler.admin.toml --port 8788 --var DEV_EMAIL:you@example.com --var ADMIN_EMAILS:you@example.com --var SESSION_SECRET:local-only-secret
```

With `DEV_EMAIL` set, requests from `localhost` or `127.0.0.1` can sign in as that address with the "Sign in (local development)" button, without Google; never set it in `wrangler.admin.toml`. Real Google sign-in works locally too once `http://localhost:8788` is an authorised origin and `GOOGLE_CLIENT_ID` is passed. Both Workers use the same local database in `.wrangler/`; start them one after the other, not at the same moment, or the second one can fail with `SQLITE_BUSY`. Stopping `wrangler dev` from a background job can leave `workerd` running and holding the port; stop it before starting again.

## Saved queries

Run in the D1 console in the Cloudflare dashboard, or with `npx wrangler d1 execute mixtape-audit --remote --command "<sql>"`.

Visitors in a period, with IP, location, device, sessions and listening time:

```sql
SELECT s.visitor_id, s.ip, s.country, s.city, s.browser, s.os, s.device_type, s.device_model,
       COUNT(DISTINCT s.id) AS sessions, ROUND(COALESCE(SUM(e.listened_sec), 0)) AS listened_sec,
       datetime(MIN(s.started_at) / 1000, 'unixepoch') AS first_seen, datetime(MAX(s.last_seen_at) / 1000, 'unixepoch') AS last_seen
FROM sessions s LEFT JOIN events e ON e.session_id = s.id AND e.type = 'play_end'
WHERE s.started_at >= unixepoch('2026-11-01') * 1000 AND s.started_at < unixepoch('2026-12-01') * 1000
GROUP BY s.visitor_id, s.ip ORDER BY last_seen DESC;
```

Everything one IP address (or visitor id) did, in order:

```sql
SELECT datetime(e.received_at / 1000, 'unixepoch') AS at, e.visitor_id, e.type, e.track_id, t.title, t.url, e.listened_sec, e.reason
FROM events e LEFT JOIN tracks t ON t.track_id = e.track_id
WHERE e.ip = '203.0.113.7'            -- or: e.visitor_id = '<visitor id>'
ORDER BY e.received_at, e.seq;
```

All links added, newest first, with who added them and from where:

```sql
SELECT datetime(e.received_at / 1000, 'unixepoch') AS at, t.provider, t.title, t.artist, t.url, t.file_name,
       e.visitor_id, e.ip, s.country, s.city, s.browser, s.os
FROM events e JOIN tracks t ON t.track_id = e.track_id LEFT JOIN sessions s ON s.id = e.session_id
WHERE e.type = 'track_add' ORDER BY e.received_at DESC;
```

Most played tracks:

```sql
SELECT title, artist, provider, url, play_count, add_count, ROUND(listened_sec) AS listened_sec
FROM tracks ORDER BY play_count DESC, listened_sec DESC LIMIT 50;
```

Who played a given track:

```sql
SELECT datetime(e.received_at / 1000, 'unixepoch') AS at, e.visitor_id, e.ip, s.country, s.city, s.device_type, e.listened_sec, e.reason
FROM events e LEFT JOIN sessions s ON s.id = e.session_id
WHERE e.track_id = '<track id>' AND e.type = 'play_end' ORDER BY e.received_at DESC;
```

## Notes

- The log is best effort: content blockers can stop the request, and anyone can post invented events to a public endpoint. The IP column is always the real sender's.
- Retried batches are harmless: `UNIQUE (session_id, seq)` ignores events already stored, and counters only move for newly stored events.
- If D1 rejects a write the Worker still answers `204`, so the app is never affected; the error is in the Worker logs (`npx wrangler tail`).
