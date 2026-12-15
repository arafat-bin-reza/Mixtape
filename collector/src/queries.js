// Read views over the audit log, shared by both Workers (plan.md §17.1 "Shared code", §17.4): mixtape-audit serves
// them under /v1/admin/* with the ADMIN_TOKEN, mixtape-admin under /api/* after Google sign-in. Every view is fixed
// SQL with whitelisted filters and bound parameters; nothing from the request reaches the SQL text.
import { parseBefore, breakdownFor } from "./lib.js";

/** Milliseconds from a number or a date. A bare end date covers that whole day. */
export function when(v, end = false) {
  if (v == null || v === "") return null;
  if (/^\d+$/.test(v)) return Number(v);
  const t = Date.parse(v);
  if (isNaN(t)) return null;
  return end && /^\d{4}-\d\d-\d\d$/.test(v) ? t + 86399999 : t;
}

const LIKE = (s) => `%${s.replace(/[\\%_]/g, (c) => "\\" + c)}%`;

/**
 * Table views. `need` lists filters of which at least one is required; `fixed` is a constant condition; `search`
 * columns are matched by ?q= with LIKE; `keyset` enables ?before=<received_at>,<id>; `sorts` maps ?sort= to an
 * ORDER BY clause and replaces /*order*\/ (the first entry is the default); `paged` allows ?offset=.
 */
export const QUERIES = {
  sessions: { sql: "SELECT * FROM sessions /*where*/ ORDER BY started_at DESC", time: "started_at", filters: { ip: "ip", visitor: "visitor_id" } },
  events: {
    sql: "SELECT * FROM events /*where*/ ORDER BY received_at DESC, id DESC", time: "received_at",
    filters: { ip: "ip", visitor: "visitor_id", track: "track_id", session: "session_id", type: "type" },
  },
  tracks: {
    sql: "SELECT * FROM tracks /*where*/ ORDER BY last_seen_at DESC", time: "first_seen_at",
    filters: { track: "track_id", provider: "provider", visitor: "first_visitor_id", ip: "first_ip" },
  },
  "report/visitors": {
    sql: "SELECT s.visitor_id, s.ip, s.country, s.city, s.browser, s.os, s.device_type, s.device_model, s.screen, COUNT(DISTINCT s.id) AS sessions, " +
      "ROUND(COALESCE(SUM(e.listened_sec), 0)) AS listened_sec, MIN(s.started_at) AS first_seen_at, MAX(s.last_seen_at) AS last_seen_at " +
      "FROM sessions s LEFT JOIN events e ON e.session_id = s.id AND e.type = 'play_end' /*where*/ GROUP BY s.visitor_id, s.ip ORDER BY last_seen_at DESC",
    time: "s.started_at", filters: { ip: "s.ip", visitor: "s.visitor_id" },
  },
  "report/activity": {
    sql: "SELECT e.received_at, e.visitor_id, e.ip, e.type, e.track_id, t.title, t.artist, t.url, e.listened_sec, e.reason " +
      "FROM events e LEFT JOIN tracks t ON t.track_id = e.track_id /*where*/ ORDER BY e.received_at DESC, e.seq DESC",
    time: "e.received_at", filters: { ip: "e.ip", visitor: "e.visitor_id" }, need: ["ip", "visitor"],
  },
  "report/links": {
    sql: "SELECT e.received_at, t.provider, t.title, t.artist, t.url, t.file_name, e.track_id, e.visitor_id, e.ip, s.country, s.city, s.browser, s.os, s.device_type " +
      "FROM events e LEFT JOIN tracks t ON t.track_id = e.track_id LEFT JOIN sessions s ON s.id = e.session_id /*where*/ ORDER BY e.received_at DESC",
    time: "e.received_at", filters: { ip: "e.ip", visitor: "e.visitor_id", track: "e.track_id" }, fixed: "e.type = 'track_add'",
  },
  "report/top": {
    sql: "SELECT track_id, title, artist, provider, url, play_count, add_count, ROUND(listened_sec) AS listened_sec, first_seen_at, last_seen_at " +
      "FROM tracks /*where*/ /*order*/",
    time: "last_seen_at", filters: { track: "track_id", provider: "provider" },
    sorts: { plays: "ORDER BY play_count DESC, listened_sec DESC", listened: "ORDER BY listened_sec DESC, play_count DESC", adds: "ORDER BY add_count DESC, play_count DESC" },
  },
  "report/plays": {
    sql: "SELECT e.received_at, e.visitor_id, e.ip, s.country, s.city, s.browser, s.os, s.device_type, e.listened_sec, e.reason " +
      "FROM events e LEFT JOIN sessions s ON s.id = e.session_id /*where*/ ORDER BY e.received_at DESC",
    time: "e.received_at", filters: { track: "e.track_id", ip: "e.ip", visitor: "e.visitor_id" }, need: ["track"], fixed: "e.type = 'play_end'",
  },

  // ---------- Console views (plan.md §17.4) ----------
  "report/people": {
    sql: "SELECT s.visitor_id, MIN(s.started_at) AS first_seen_at, MAX(s.last_seen_at) AS last_seen_at, COUNT(*) AS sessions, " +
      "COUNT(DISTINCT s.ip) AS ips, MAX(s.country) AS country, MAX(s.city) AS city, MAX(s.browser) AS browser, MAX(s.os) AS os, MAX(s.device_type) AS device_type, " +
      "(SELECT ROUND(COALESCE(SUM(listened_sec), 0)) FROM events e WHERE e.visitor_id = s.visitor_id AND e.type = 'play_end') AS listened_sec, " +
      "(SELECT COUNT(*) FROM events e WHERE e.visitor_id = s.visitor_id AND e.type = 'track_add') AS songs_added " +
      "FROM sessions s /*where*/ GROUP BY s.visitor_id /*order*/",
    time: "s.started_at", filters: { ip: "s.ip", visitor: "s.visitor_id", country: "s.country" }, paged: true,
    sorts: {
      last_seen: "ORDER BY last_seen_at DESC", first_seen: "ORDER BY first_seen_at DESC", sessions: "ORDER BY sessions DESC, last_seen_at DESC",
      listened: "ORDER BY listened_sec DESC, last_seen_at DESC", added: "ORDER BY songs_added DESC, last_seen_at DESC",
    },
  },
  "report/timeline": {
    sql: "SELECT e.id, e.session_id, e.seq, e.received_at, e.type, e.track_id, e.listened_sec, e.reason, e.detail, " +
      "COALESCE(t.title, json_extract(e.detail, '$.title')) AS title, COALESCE(t.artist, json_extract(e.detail, '$.artist')) AS artist, t.provider, " +
      "s.started_at AS session_started_at, s.ip, s.country, s.city, s.browser, s.os, s.device_type, s.device_model " +
      "FROM events e JOIN sessions s ON s.id = e.session_id LEFT JOIN tracks t ON t.track_id = e.track_id /*where*/ " +
      "ORDER BY s.started_at DESC, e.session_id, e.seq",
    time: "e.received_at", filters: { visitor: "e.visitor_id" }, need: ["visitor"],
  },
  "report/log": {
    sql: "SELECT e.id, e.received_at, e.visitor_id, e.ip, e.type, e.track_id, COALESCE(t.title, json_extract(e.detail, '$.title')) AS title, " +
      "COALESCE(t.artist, json_extract(e.detail, '$.artist')) AS artist, COALESCE(t.provider, json_extract(e.detail, '$.provider')) AS provider, " +
      "e.listened_sec, e.reason, json_extract(e.detail, '$.message') AS message " +
      "FROM events e LEFT JOIN tracks t ON t.track_id = e.track_id /*where*/ ORDER BY e.received_at DESC, e.id DESC",
    time: "e.received_at",
    filters: { type: "e.type", provider: "COALESCE(t.provider, json_extract(e.detail, '$.provider'))", ip: "e.ip", visitor: "e.visitor_id", track: "e.track_id" },
    search: ["t.title", "t.artist", "json_extract(e.detail, '$.title')"], keyset: { at: "e.received_at", id: "e.id" },
  },
  "report/song-daily": {
    sql: "SELECT strftime('%Y-%m-%d', received_at / 1000, 'unixepoch') AS day, COUNT(*) AS plays, SUM(reason = 'ended') AS ended, " +
      "ROUND(SUM(listened_sec)) AS listened_sec FROM events /*where*/ GROUP BY day ORDER BY day",
    time: "received_at", filters: { track: "track_id" }, need: ["track"], fixed: "type = 'play_end'",
  },
  "report/errors": {
    sql: "SELECT e.track_id, COALESCE(t.title, json_extract(e.detail, '$.title')) AS title, t.artist, t.provider, json_extract(e.detail, '$.message') AS message, " +
      "COUNT(*) AS count, COUNT(DISTINCT e.visitor_id) AS visitors, MAX(e.received_at) AS last_seen_at " +
      "FROM events e LEFT JOIN tracks t ON t.track_id = e.track_id /*where*/ GROUP BY e.track_id, message ORDER BY count DESC, last_seen_at DESC",
    time: "e.received_at", filters: { track: "e.track_id" }, fixed: "e.type = 'play_error'",
  },
  "report/fallbacks": { // which copy of each bundled song played (plan.md §3.5)
    sql: "SELECT e.track_id, t.title, json_extract(e.detail, '$.host') AS host, COUNT(*) AS plays, MAX(e.received_at) AS last_seen_at " +
      "FROM events e LEFT JOIN tracks t ON t.track_id = e.track_id /*where*/ GROUP BY e.track_id, host ORDER BY e.track_id, plays DESC",
    time: "e.received_at", filters: { track: "e.track_id" }, fixed: "e.type = 'play_end' AND json_extract(e.detail, '$.host') IS NOT NULL",
  },
};

/** Readable UTC timestamps beside the millisecond columns. */
function withUtc(results) {
  return results.map((r) => {
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      out[k] = v;
      if (/_(at|ts)$/.test(k) && typeof v === "number") out[k.replace(/_(at|ts)$/, "_utc")] = new Date(v).toISOString();
    }
    return out;
  });
}

const range = (q) => ({ from: when(q.get("from")), to: when(q.get("to"), true) });
const limitOf = (q, def = 500) => Math.min(Math.max(parseInt(q.get("limit"), 10) || def, 1), 5000);

/** Views that need more than one statement; each is a single db.batch() round trip. */
const CUSTOM = {
  "report/overview": async (db, q) => {
    const { from, to } = range(q), a = from ?? 0, b = to ?? 8.64e15;
    const [s, n, e] = await db.batch([
      db.prepare("SELECT COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS sessions FROM sessions WHERE started_at BETWEEN ? AND ?").bind(a, b),
      db.prepare("SELECT COUNT(*) AS new_visitors FROM (SELECT MIN(started_at) AS f FROM sessions GROUP BY visitor_id) WHERE f BETWEEN ? AND ?").bind(a, b),
      db.prepare(
        "SELECT COALESCE(SUM(type = 'play_start'), 0) AS plays, ROUND(COALESCE(SUM(CASE WHEN type = 'play_end' THEN listened_sec END), 0) / 3600.0, 1) AS listening_hours, " +
        "COALESCE(SUM(type = 'track_add'), 0) AS songs_added, COALESCE(SUM(type = 'track_add' AND json_extract(detail, '$.provider') = 'cloudinary'), 0) AS uploads, " +
        "COALESCE(SUM(type = 'play_error'), 0) AS play_errors FROM events WHERE received_at BETWEEN ? AND ?").bind(a, b),
    ]);
    return [{ ...s.results[0], ...n.results[0], ...e.results[0] }];
  },
  "report/daily": async (db, q) => {
    const { from, to } = range(q), a = from ?? 0, b = to ?? 8.64e15;
    const day = (col) => `strftime('%Y-%m-%d', ${col} / 1000, 'unixepoch')`;
    const [s, e] = await db.batch([
      db.prepare(`SELECT ${day("started_at")} AS day, COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS sessions FROM sessions WHERE started_at BETWEEN ? AND ? GROUP BY day`).bind(a, b),
      db.prepare(`SELECT ${day("received_at")} AS day, SUM(type = 'play_start') AS plays, ROUND(COALESCE(SUM(CASE WHEN type = 'play_end' THEN listened_sec END), 0)) AS listened_sec ` +
        "FROM events WHERE received_at BETWEEN ? AND ? AND type IN ('play_start', 'play_end') GROUP BY day").bind(a, b),
    ]);
    const days = new Map();
    for (const r of s.results) days.set(r.day, { day: r.day, visitors: r.visitors, sessions: r.sessions, plays: 0, listened_sec: 0 });
    for (const r of e.results) {
      const d = days.get(r.day) ?? { day: r.day, visitors: 0, sessions: 0 };
      days.set(r.day, Object.assign(d, { plays: r.plays, listened_sec: r.listened_sec }));
    }
    return [...days.values()].sort((x, y) => (x.day < y.day ? -1 : 1));
  },
  "report/breakdown": async (db, q) => {
    const spec = breakdownFor(q.get("by"));
    if (!spec) return { status: 400, error: "by must be one of: provider, country, device_type, browser" };
    const { from, to } = range(q), a = from ?? 0, b = to ?? 8.64e15;
    const where = [`${spec.time} BETWEEN ? AND ?`, ...(spec.fixed ? [spec.fixed] : [])].join(" AND ");
    const { results } = await db.prepare(
      `SELECT COALESCE(${spec.expr}, 'unknown') AS value, ${spec.count} FROM ${spec.from} WHERE ${where} GROUP BY value ORDER BY 2 DESC LIMIT ?`,
    ).bind(a, b, limitOf(q, 50)).all();
    return results;
  },
  "report/visitor": async (db, q) => {
    const v = q.get("visitor");
    if (!v) return { status: 400, error: "Needs one of: visitor" };
    const [s, e, top] = await db.batch([
      db.prepare(
        "SELECT visitor_id, MIN(started_at) AS first_seen_at, MAX(last_seen_at) AS last_seen_at, COUNT(*) AS sessions, " +
        "GROUP_CONCAT(DISTINCT ip) AS ips, GROUP_CONCAT(DISTINCT TRIM(COALESCE(city, '') || ' ' || COALESCE(country, ''))) AS locations, " +
        "GROUP_CONCAT(DISTINCT TRIM(COALESCE(browser, '?') || ' on ' || COALESCE(os, '?') || ' ' || COALESCE(device_model, ''))) AS devices " +
        "FROM sessions WHERE visitor_id = ? GROUP BY visitor_id").bind(v),
      db.prepare(
        "SELECT COUNT(*) AS events, COALESCE(SUM(type = 'play_start'), 0) AS plays, ROUND(COALESCE(SUM(CASE WHEN type = 'play_end' THEN listened_sec END), 0)) AS listened_sec, " +
        "COALESCE(SUM(type = 'track_add'), 0) AS songs_added, COALESCE(SUM(type = 'play_error'), 0) AS play_errors FROM events WHERE visitor_id = ?").bind(v),
      db.prepare(
        "SELECT COALESCE(t.title, e.track_id) AS title, COUNT(*) AS plays FROM events e LEFT JOIN tracks t ON t.track_id = e.track_id " +
        "WHERE e.visitor_id = ? AND e.type = 'play_start' GROUP BY e.track_id ORDER BY plays DESC LIMIT 5").bind(v),
    ]);
    if (!s.results.length) return [];
    return [{ ...s.results[0], ...e.results[0], top_songs: top.results.map((r) => `${r.title} (${r.plays})`).join(" · ") }];
  },
  "report/uploads": async (db, q) => {
    const { from, to } = range(q), a = from ?? 0, b = to ?? 8.64e15;
    const J = (p) => `json_extract(e.detail, '$.${p}')`;
    const { results } = await db.prepare(
      `SELECT 'visitor' AS origin, e.received_at AS at, ${J("externalId")} AS public_id, ${J("title")} AS title, ${J("artist")} AS artist, ` +
      `${J("fileName")} AS file_name, ${J("bytes")} AS bytes, ${J("mime")} AS mime, e.visitor_id AS uploader, NULL AS shared ` +
      `FROM events e WHERE e.type = 'track_add' AND ${J("provider")} = 'cloudinary' AND e.received_at BETWEEN ? AND ? ` +
      "UNION ALL SELECT 'admin', at, public_id, title, artist, NULL, bytes, mime, email, shared FROM admin_uploads WHERE at BETWEEN ? AND ? " +
      "ORDER BY at DESC LIMIT ?",
    ).bind(a, b, a, b, limitOf(q)).all();
    return results;
  },
};

export const VIEW_NAMES = [...Object.keys(QUERIES), ...Object.keys(CUSTOM)];
export const hasView = (name) => Object.hasOwn(QUERIES, name) || Object.hasOwn(CUSTOM, name);

/** Builds the SQL and arguments for a table view. Exported for tests. Returns { sql, args } or { status, error }. */
export function buildQuery(name, q) {
  const view = Object.hasOwn(QUERIES, name) ? QUERIES[name] : null;
  if (!view) return { status: 404, error: "Not found" };
  if (view.need && !view.need.some((p) => q.get(p))) return { status: 400, error: `Needs one of: ${view.need.join(", ")}` };
  const where = view.fixed ? [view.fixed] : [], args = [];
  const { from, to } = range(q);
  if (from != null) { where.push(`${view.time} >= ?`); args.push(from); }
  if (to != null) { where.push(`${view.time} <= ?`); args.push(to); }
  for (const [param, col] of Object.entries(view.filters)) {
    if (q.get(param)) { where.push(`${col} = ?`); args.push(q.get(param)); }
  }
  if (view.search && q.get("q")) {
    where.push(`(${view.search.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
    for (const _ of view.search) args.push(LIKE(q.get("q").slice(0, 200)));
  }
  if (view.keyset && q.get("before")) {
    const k = parseBefore(q.get("before"));
    if (!k) return { status: 400, error: "before must be <received_at>,<id>" };
    where.push(`(${view.keyset.at} < ? OR (${view.keyset.at} = ? AND ${view.keyset.id} < ?))`);
    args.push(k.at, k.at, k.id);
  }
  let sql = view.sql.replace("/*where*/", where.length ? "WHERE " + where.join(" AND ") : "");
  if (view.sorts) {
    const key = q.get("sort");
    const order = key && Object.hasOwn(view.sorts, key) ? view.sorts[key] : Object.values(view.sorts)[0];
    sql = sql.replace("/*order*/", order);
  }
  sql += " LIMIT ?";
  args.push(limitOf(q));
  if (view.paged) {
    sql += " OFFSET ?";
    args.push(Math.min(Math.max(parseInt(q.get("offset"), 10) || 0, 0), 1e6));
  }
  return { sql, args };
}

/** Runs a view. Returns { rows } or { status, error }. */
export async function runView(db, name, q) {
  if (Object.hasOwn(CUSTOM, name)) {
    const r = await CUSTOM[name](db, q);
    return Array.isArray(r) ? { rows: withUtc(r) } : r;
  }
  const built = buildQuery(name, q);
  if (built.error) return built;
  const { results } = await db.prepare(built.sql).bind(...built.args).all();
  return { rows: withUtc(results) };
}

/** Removes one visitor's sessions and events and unlinks them from the catalogue. */
export async function eraseVisitor(db, id) {
  const r = await db.batch([
    db.prepare("DELETE FROM events WHERE visitor_id = ?").bind(id),
    db.prepare("DELETE FROM sessions WHERE visitor_id = ?").bind(id),
    db.prepare("UPDATE tracks SET first_visitor_id = NULL, first_ip = NULL WHERE first_visitor_id = ?").bind(id),
  ]);
  return { visitor: id, events: r[0].meta.changes, sessions: r[1].meta.changes, tracks: r[2].meta.changes };
}
