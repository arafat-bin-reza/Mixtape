// Mixtape audit collector (plan.md Part D): a Cloudflare Worker writing to D1.
// POST /v1/events is public and validated; the /v1/admin/* data routes need the ADMIN_TOKEN secret.
// The views themselves live in queries.js, shared with the admin console Worker (admin-worker.js).
// Pure helpers live in lib.js: a Worker entry module may only export handlers.
import { MAX_BODY, parseBatch, parseUA, toCsv } from "./lib.js";
import { ADMIN_PAGE } from "./admin-page.js";
import { runView, hasView, eraseVisitor } from "./queries.js";

const nul = (v) => v ?? null;
const J = (path) => `json_extract(value, '$.${path}')`;

// Rows travel as one JSON parameter and are expanded with json_each, so a batch costs a handful of
// queries however many events it holds (D1 limits the number of queries per Worker invocation).
async function store(db, { visitorId, events }, { ip, cf, ua, now }) {
  const sessionIds = [...new Set(events.map((e) => e.sessionId))];
  const rows = events.map((e) => {
    const { trackId, listenedSec, reason, library, ...detail } = e.fields;
    if (library) detail.libraryCount = library.length; // the tracks themselves go to the catalogue
    return { s: e.sessionId, q: e.seq, c: e.ts, t: e.type, k: nul(trackId), l: nul(listenedSec), r: nul(reason), d: JSON.stringify(detail) };
  });
  const [, inserted] = await db.batch([
    db.prepare(
      "INSERT INTO sessions (id, visitor_id, started_at, last_seen_at, ip, country, region, city, asn, as_org, user_agent) " +
      "SELECT value, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM json_each(?) WHERE true " +
      "ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at",
    ).bind(visitorId, now, now, ip, nul(cf.country), nul(cf.region), nul(cf.city), nul(cf.asn), nul(cf.asOrganization), nul(ua), JSON.stringify(sessionIds)),
    db.prepare(
      "INSERT OR IGNORE INTO events (session_id, visitor_id, seq, client_ts, received_at, ip, type, track_id, listened_sec, reason, detail) " +
      `SELECT ${J("s")}, ?, ${J("q")}, ${J("c")}, ?, ?, ${J("t")}, ${J("k")}, ${J("l")}, ${J("r")}, ${J("d")} FROM json_each(?) ` +
      "RETURNING session_id, seq",
    ).bind(visitorId, now, ip, JSON.stringify(rows)),
  ]);

  // Follow-up writes only for events that were really inserted, so a retried batch neither double counts nor overwrites device details.
  const fresh = new Set(inserted.results.map((r) => `${r.session_id}:${r.seq}`));
  const follow = [], catalogue = [], listened = [];
  for (const e of events) {
    if (!fresh.has(`${e.sessionId}:${e.seq}`)) continue;
    const f = e.fields;
    if (e.type === "session_start") {
      const d = parseUA(ua || f.userAgent, f);
      follow.push(db.prepare(
        "UPDATE sessions SET browser=?, os=?, device_type=?, device_model=?, screen=?, language=?, time_zone=?, referrer=? WHERE id=? AND visitor_id=?",
      ).bind(d.browser, d.os, d.deviceType, d.deviceModel, nul(f.screen), nul(f.language), nul(f.timeZone), nul(f.referrer), e.sessionId, visitorId));
      for (const t of f.library || []) catalogue.push({ ...t, add: 0, play: 0 }); // already in the visitor's browser
    } else if (e.type === "track_add") catalogue.push({ ...f, add: 1, play: 0 });
    else if (e.type === "play_start") catalogue.push({ ...f, add: 0, play: 1 });
    else if (e.type === "play_end" && f.listenedSec > 0) listened.push({ id: f.trackId, sec: f.listenedSec });
  }
  if (catalogue.length) {
    follow.push(db.prepare(
      "INSERT INTO tracks (track_id, source, provider, kind, url, external_id, title, artist, duration, cover, file_name, bytes, mime, " +
      "first_seen_at, first_visitor_id, first_ip, last_seen_at, add_count, play_count) " +
      `SELECT ${["trackId", "source", "provider", "kind", "url", "externalId", "title", "artist", "duration", "cover", "fileName", "bytes", "mime"].map(J).join(", ")}, ` +
      `?, ?, ?, ?, ${J("add")}, ${J("play")} FROM json_each(?) WHERE true ` +
      "ON CONFLICT(track_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, " +
      "add_count = tracks.add_count + excluded.add_count, play_count = tracks.play_count + excluded.play_count, " +
      "url = COALESCE(tracks.url, excluded.url), title = COALESCE(tracks.title, excluded.title), artist = COALESCE(tracks.artist, excluded.artist), " +
      "duration = COALESCE(tracks.duration, excluded.duration), cover = COALESCE(tracks.cover, excluded.cover), " +
      "file_name = COALESCE(tracks.file_name, excluded.file_name), bytes = COALESCE(tracks.bytes, excluded.bytes), mime = COALESCE(tracks.mime, excluded.mime)",
    ).bind(now, visitorId, ip, now, JSON.stringify(catalogue)));
  }
  if (listened.length) {
    const json = JSON.stringify(listened);
    follow.push(db.prepare(
      `UPDATE tracks SET last_seen_at = ?, listened_sec = listened_sec + (SELECT SUM(${J("sec")}) FROM json_each(?) WHERE ${J("id")} = tracks.track_id) ` +
      `WHERE track_id IN (SELECT ${J("id")} FROM json_each(?))`,
    ).bind(now, json, json));
  }
  if (follow.length) await db.batch(follow);
}

async function ingest(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return new Response("Forbidden", { status: 403 });
  const cors = { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" } });
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors });
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  if (env.RATE) {
    const { success } = await env.RATE.limit({ key: ip });
    if (!success) return new Response("Too many requests", { status: 429, headers: cors });
  }
  if (Number(req.headers.get("Content-Length")) > MAX_BODY) return new Response("Too large", { status: 413, headers: cors });
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > MAX_BODY) return new Response("Too large", { status: 413, headers: cors });
  const batch = parseBatch(new TextDecoder().decode(bytes));
  if (batch.error) return new Response("Bad request", { status: 400, headers: cors });
  // A storage failure must never reach the app: log it and still answer 204.
  try { await store(env.DB, batch, { ip, cf: req.cf || {}, ua: req.headers.get("User-Agent"), now: Date.now() }); }
  catch (err) { console.error("store failed", err?.message || err); }
  return new Response(null, { status: 204, headers: cors });
}

// ---------- Admin ----------

async function sameToken(a, b) {
  const h = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

async function admin(req, env, url) {
  const given = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.ADMIN_TOKEN || !given || !(await sameToken(given, env.ADMIN_TOKEN))) {
    return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  const path = url.pathname.replace(/\/+$/, "");
  const del = /^\/v1\/admin\/visitors\/([A-Za-z0-9_-]{8,64})$/.exec(path);
  if (del) {
    if (req.method !== "DELETE") return new Response("Method not allowed", { status: 405 });
    return Response.json(await eraseVisitor(env.DB, del[1]));
  }
  const name = path.slice("/v1/admin/".length);
  if (!hasView(name)) return new Response("Not found", { status: 404 });
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const r = await runView(env.DB, name, url.searchParams);
  if (r.error) return new Response(r.error, { status: r.status });
  if (url.searchParams.get("format") === "csv") {
    return new Response(toCsv(r.rows), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name.replace("/", "-")}.csv"`, "Cache-Control": "no-store" } });
  }
  return Response.json(r.rows, { headers: { "Cache-Control": "no-store" } });
}

/** The admin page is a static shell with no data in it; every table it shows comes from the token-protected routes above. */
const adminPage = () => new Response(ADMIN_PAGE, {
  headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  },
});

async function purge(env) {
  const days = Number(env.RETENTION_DAYS) || 365;
  const cutoff = Date.now() - days * 86400000;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM events WHERE received_at < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM sessions WHERE last_seen_at < ? AND NOT EXISTS (SELECT 1 FROM events WHERE events.session_id = sessions.id)").bind(cutoff),
    env.DB.prepare("UPDATE tracks SET first_ip = NULL, first_visitor_id = NULL WHERE first_seen_at < ? AND first_ip IS NOT NULL").bind(cutoff),
  ]);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/v1/events") return await ingest(req, env);
      if (url.pathname === "/v1/admin" || url.pathname === "/v1/admin/") {
        return req.method === "GET" ? adminPage() : new Response("Method not allowed", { status: 405 });
      }
      if (url.pathname.startsWith("/v1/admin/")) return await admin(req, env, url);
    } catch (err) {
      console.error(err?.message || err);
      return new Response("Server error", { status: 500 });
    }
    return new Response("Not found", { status: 404 });
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(purge(env));
  },
};
