// Mixtape admin console (plan.md Part 3): a second Worker, mixtape-admin, on the same D1 database as mixtape-audit.
// Serves the static console in collector/admin/ and its data under /api/*, behind Sign in with Google: the Worker
// verifies Google's ID token against ADMIN_EMAILS, then keeps an HMAC-signed session cookie. It never accepts events.
// An entry module may only export handlers, so helpers live in lib.js and queries.js.
import {
  toCsv, verifyGoogleIdToken, signSession, readSession, sameOrigin, readCookie, parseAdminEmails, isAdminEmail,
  parseCloudinaryUrl, cloudinarySignature, publicIdAllowed, SESSION_HOURS,
} from "./lib.js";
import { runView, hasView, eraseVisitor } from "./queries.js";

const SESSION = "__Host-mixtape-admin", NONCE = "__Host-mixtape-nonce";
const SHARED_TAG = "mixtape-public", SHARED_FOLDER = "mixtape/shared";
const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://accounts.google.com/gsi/client",
  "frame-src https://accounts.google.com/gsi/",
  "style-src 'self' https://accounts.google.com/gsi/style",
  // Uploads go straight from the browser to Cloudinary (§17.6) and previews stream from its CDN.
  "connect-src 'self' https://accounts.google.com/gsi/ https://api.cloudinary.com",
  "media-src https://res.cloudinary.com",
  "img-src 'self' data: https://res.cloudinary.com",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "object-src 'none'",
].join("; ");
const SECURITY = {
  // Google's button checks the page's origin through the Referer header and answers 400 without one, so "no-referrer"
  // breaks sign-in. "strict-origin" sends the origin only, never the path or query (which can hold a visitor id).
  "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin",
  "X-Robots-Tag": "noindex", "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
};

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
const text = (msg, status) => new Response(msg, { status, headers: { "Cache-Control": "no-store" } });
const cookie = (name, value, maxAge) => `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Strict`;
const isLocal = (url) => ["localhost", "127.0.0.1"].includes(new URL(url).hostname);

// Google's signing keys, cached for as long as Google's Cache-Control allows.
let jwksCache = { keys: null, until: 0 };
async function googleKeys(now) {
  if (jwksCache.keys && now < jwksCache.until) return jwksCache.keys;
  const r = await fetch(GOOGLE_CERTS);
  if (!r.ok) throw new Error(`Google keys: HTTP ${r.status}`);
  const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("Cache-Control") || "")?.[1] || 3600);
  jwksCache = { keys: await r.json(), until: now + maxAge * 1000 };
  return jwksCache.keys;
}

// ---------- Sign-in ----------

function authConfig(req, env) {
  const nonce = crypto.randomUUID();
  return json(
    { clientId: env.GOOGLE_CLIENT_ID || "", nonce, dev: !!env.DEV_EMAIL && isLocal(req.url) },
    200, { "Set-Cookie": cookie(NONCE, nonce, 300) },
  );
}

async function createSession(req, env, log) {
  const now = Date.now(), admins = parseAdminEmails(env.ADMIN_EMAILS);
  let email;
  if (env.DEV_EMAIL && isLocal(req.url)) {
    email = String(env.DEV_EMAIL).toLowerCase(); // local development only (plan.md §19); never set in wrangler.admin.toml
  } else {
    let body = {};
    try { body = await req.json(); } catch { /* reported below */ }
    const result = await verifyGoogleIdToken(body?.credential, {
      jwks: await googleKeys(now), clientId: env.GOOGLE_CLIENT_ID, nonce: readCookie(req.headers.get("Cookie"), NONCE), admins, now,
    });
    log.email = result.email ?? null;
    if (!result.ok) {
      log.query = result.reason;
      return json({ error: result.reason === "not an admin" ? "This Google account is not an admin." : `Sign-in refused (${result.reason}).` }, 403);
    }
    email = result.email;
  }
  log.email = email;
  const res = json({ email });
  res.headers.append("Set-Cookie", cookie(SESSION, await signSession(email, env.SESSION_SECRET, { now }), SESSION_HOURS * 3600));
  res.headers.append("Set-Cookie", cookie(NONCE, "", 0));
  return res;
}

function logout() {
  return new Response(null, { status: 204, headers: { "Set-Cookie": cookie(SESSION, "", 0), "Cache-Control": "no-store" } });
}

/** The signed-in admin's email, or null. The address must still be in ADMIN_EMAILS. */
async function sessionEmail(req, env) {
  const s = await readSession(readCookie(req.headers.get("Cookie"), SESSION), env.SESSION_SECRET);
  return s && isAdminEmail(s.email, parseAdminEmails(env.ADMIN_EMAILS)) ? s.email : null;
}

// ---------- Cloudinary (signed with CLOUDINARY_URL; §10.5, §17.6) ----------

function cloudCreds(env) {
  const c = parseCloudinaryUrl(env.CLOUDINARY_URL);
  if (!c) throw Object.assign(new Error("CLOUDINARY_URL is not set on mixtape-admin."), { status: 503 });
  return c;
}
const adminApi = (c, path, init = {}) => fetch(`https://api.cloudinary.com/v1_1/${c.cloudName}${path}`, {
  ...init, headers: { Authorization: `Basic ${btoa(`${c.apiKey}:${c.apiSecret}`)}`, ...(init.headers || {}) },
});
async function cloudJson(r) {
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body?.error?.message || `Cloudinary: HTTP ${r.status}`), { status: r.status === 404 ? 404 : 502 });
  return body;
}
const escapeContext = (s) => String(s ?? "").slice(0, 300).replace(/([|=\\])/g, "\\$1");

async function uploadSignature(req, env) {
  const c = cloudCreds(env);
  const { title = "", artist = "" } = await req.json().catch(() => ({}));
  const params = {
    public_id: `${SHARED_FOLDER}/${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    folder: SHARED_FOLDER,
    tags: `mixtape,${SHARED_TAG},mixtape-admin`,
    context: `caption=${escapeContext(title || "Untitled")}|alt=${escapeContext(artist || "Shared")}`,
    eager: "f_mp3",
    eager_async: "true",
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  return json({ cloudName: c.cloudName, apiKey: c.apiKey, params: { ...params, signature: await cloudinarySignature(params, c.apiSecret) } });
}

async function recordUpload(req, env, email) {
  const b = await req.json().catch(() => ({}));
  if (!publicIdAllowed(b.public_id) || !b.public_id.startsWith(`${SHARED_FOLDER}/`)) return text("Bad public id", 400);
  const str = (v) => (typeof v === "string" && v ? v.slice(0, 300) : null);
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  await env.DB.prepare(
    "INSERT INTO admin_uploads (public_id, at, email, title, artist, bytes, mime, shared) VALUES (?, ?, ?, ?, ?, ?, ?, 1) " +
    "ON CONFLICT(public_id) DO UPDATE SET title = excluded.title, artist = excluded.artist",
  ).bind(b.public_id, Date.now(), email, str(b.title), str(b.artist), num(b.bytes), str(b.mime)).run();
  return json({ ok: true }, 201);
}

/** Every upload under mixtape/ that still exists in Cloudinary, with its tags. Bundled songs (mixtape/repo/) are left out. */
async function cloudList(env) {
  const c = cloudCreds(env), out = [];
  let cursor = "";
  for (let page = 0; page < 4; page++) {
    const q = new URLSearchParams({ prefix: "mixtape/", max_results: "500", tags: "true" });
    if (cursor) q.set("next_cursor", cursor);
    const body = await cloudJson(await adminApi(c, `/resources/video/upload?${q}`));
    for (const r of body.resources || []) {
      if (!r.public_id.startsWith("mixtape/repo/")) out.push({ public_id: r.public_id, tags: r.tags || [], bytes: r.bytes, created_at: r.created_at });
    }
    cursor = body.next_cursor;
    if (!cursor) break;
  }
  return json({ cloudName: c.cloudName, resources: out });
}

async function setShared(req, env, id) {
  const c = cloudCreds(env);
  const { shared } = await req.json().catch(() => ({}));
  const path = `/resources/video/upload/${id.split("/").map(encodeURIComponent).join("/")}`;
  const current = await cloudJson(await adminApi(c, path));
  const tags = new Set(current.tags || []);
  shared ? tags.add(SHARED_TAG) : tags.delete(SHARED_TAG);
  await cloudJson(await adminApi(c, path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tags: [...tags].join(",") }),
  }));
  await env.DB.prepare("UPDATE admin_uploads SET shared = ? WHERE public_id = ?").bind(shared ? 1 : 0, id).run();
  return json({ public_id: id, shared: !!shared, tags: [...tags] });
}

async function destroy(env, id) {
  const c = cloudCreds(env);
  const q = new URLSearchParams({ "public_ids[]": id, invalidate: "true" });
  const body = await cloudJson(await adminApi(c, `/resources/video/upload?${q}`, { method: "DELETE" }));
  await env.DB.prepare("DELETE FROM admin_uploads WHERE public_id = ?").bind(id).run();
  return json({ public_id: id, result: body.deleted?.[id] || "unknown" });
}

// ---------- Routing ----------

async function api(req, env, url, log) {
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method;
  // Anything that changes state must come from this origin (with SameSite=Strict, this stops cross-site requests).
  if ((method === "POST" || method === "DELETE") && !sameOrigin(req.headers.get("Origin"), req.url)) return text("Forbidden", 403);

  if (path === "/api/auth/config" && method === "GET") return authConfig(req, env);
  if (path === "/api/auth/session" && method === "POST") return createSession(req, env, log);
  if (path === "/api/auth/logout" && method === "POST") return logout();

  const email = await sessionEmail(req, env);
  if (!email) return text("Unauthorized", 401);
  log.email = email;

  if (path === "/api/me" && method === "GET") return json({ email });
  if (path === "/api/admin/log" && method === "GET") {
    const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit"), 10) || 500, 1), 5000);
    const { results } = await env.DB.prepare("SELECT * FROM admin_log ORDER BY at DESC, id DESC LIMIT ?").bind(limit).all();
    return json(results.map((r) => ({ ...r, at_utc: new Date(r.at).toISOString() })));
  }
  const visitor = /^\/api\/visitors\/([A-Za-z0-9_-]{8,64})$/.exec(path);
  if (visitor && method === "DELETE") return json(await eraseVisitor(env.DB, visitor[1]));
  if (path === "/api/upload-signature" && method === "POST") return uploadSignature(req, env);
  if (path === "/api/uploads" && method === "POST") return recordUpload(req, env, email);
  if (path === "/api/uploads/cloud" && method === "GET") return cloudList(env);
  const up = /^\/api\/uploads\/(.+?)(\/share)?$/.exec(path);
  if (up) {
    const id = decodeURIComponent(up[1]);
    if (!publicIdAllowed(id)) return text("That public id is not managed here.", 400);
    if (up[2] && method === "POST") return setShared(req, env, id);
    if (!up[2] && method === "DELETE") return destroy(env, id);
    return text("Method not allowed", 405);
  }

  const name = path.slice("/api/".length);
  if (hasView(name)) {
    if (method !== "GET") return text("Method not allowed", 405);
    const r = await runView(env.DB, name, url.searchParams);
    if (r.error) return text(r.error, r.status);
    if (url.searchParams.get("format") === "csv") {
      return new Response(toCsv(r.rows), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name.replace("/", "-")}.csv"`, "Cache-Control": "no-store" } });
    }
    return json(r.rows);
  }
  return text("Not found", 404);
}

function writeLog(env, ctx, req, url, log, status) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const query = log.query ?? (url.search ? url.search.slice(1, 500) : null);
  ctx.waitUntil(env.DB.prepare("INSERT INTO admin_log (at, email, ip, method, path, query, status) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(Date.now(), log.email ?? null, ip, req.method, url.pathname.slice(0, 300), query, status).run()
    .catch((e) => console.error("admin_log", e?.message || e)));
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) {
      // The console's static files: public, no data in them. Served with the console's security headers.
      const r = await env.ASSETS.fetch(req);
      const out = new Response(r.body, r);
      for (const [k, v] of Object.entries(SECURITY)) out.headers.set(k, v);
      return out;
    }
    const log = {};
    let res;
    try { res = await api(req, env, url, log); }
    catch (err) {
      console.error(err?.message || err);
      res = text(err?.status ? err.message : "Server error", err?.status || 500);
    }
    writeLog(env, ctx, req, url, log, res.status); // every /api request, sign-in attempts included (§17.2)
    return res;
  },
};
