// Pure helpers for the collector: validation, User-Agent matching, CSV. No Workers APIs, so they run under node --test.

const ID = /^[A-Za-z0-9_-]{8,64}$/;
export const MAX_BODY = 64 * 1024, MAX_EVENTS = 50;

const S = (n) => (v) => (typeof v === "string" && v ? v.slice(0, n) : undefined);
const N = (v) => (typeof v === "number" && isFinite(v) ? v : undefined);
const B = (v) => (typeof v === "boolean" ? v : undefined);
const TID = S(200);
const TRACK = {
  trackId: TID, source: S(16), provider: S(16), kind: S(16), url: S(2000), externalId: S(300), title: S(300), artist: S(300),
  duration: N, cover: S(2000), fileName: S(300), bytes: N, mime: S(100), shared: B,
};
export const MAX_LIBRARY = 150;
const shape = (spec, e) => {
  const out = {};
  for (const [k, fn] of Object.entries(spec)) {
    const v = fn(e[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
};
/** The library snapshot in session_start: the personal tracks already in the visitor's browser. */
const LIBRARY = (v) => (Array.isArray(v) ? v.slice(0, MAX_LIBRARY).filter((t) => t && typeof t === "object").map((t) => shape(TRACK, t)).filter((t) => t.trackId) : undefined);
const SHAPES = {
  session_start: {
    userAgent: S(500), platform: S(50), platformVersion: S(50), model: S(100), mobile: B, brands: S(300), screen: S(40), viewport: S(40),
    language: S(35), timeZone: S(64), referrer: S(500), standalone: B, repo: N, shared: N, personal: N, library: LIBRARY, libraryTruncated: B,
  },
  track_add: TRACK,
  track_remove: { trackId: TID },
  play_start: { ...TRACK, preview: B, shuffle: B, repeat: S(8), host: S(16) },
  play_end: { trackId: TID, listenedSec: N, positionSec: N, durationSec: N, reason: S(16), preview: B, host: S(16) },
  collection_item: { trackId: TID, itemUri: S(200), title: S(300) },
  play_error: { trackId: TID, url: S(2000), message: S(500) },
};

/** Validates one event and returns it with only known, length-limited fields, or null. */
export function clean(e) {
  const spec = e && typeof e === "object" && Object.hasOwn(SHAPES, e.type) ? SHAPES[e.type] : null;
  if (!spec || !ID.test(e.sessionId) || !Number.isInteger(e.seq) || e.seq < 0 || N(e.ts) === undefined) return null;
  const fields = shape(spec, e);
  if (e.type !== "session_start" && !fields.trackId) return null;
  return { sessionId: e.sessionId, seq: e.seq, ts: e.ts, type: e.type, fields };
}

/** Parses a request body. Returns { visitorId, events } or { error }. Invalid events are dropped, not fatal. */
export function parseBatch(text) {
  let b;
  try { b = JSON.parse(text); } catch { return { error: "json" }; }
  if (!b || typeof b !== "object" || !ID.test(b.visitorId) || !Array.isArray(b.events)) return { error: "shape" };
  if (!b.events.length || b.events.length > MAX_EVENTS) return { error: "count" };
  const events = b.events.map(clean).filter(Boolean);
  return events.length ? { visitorId: b.visitorId, events } : { error: "events" };
}

/** Small User-Agent matcher so the admin views are readable without a dependency. */
export function parseUA(ua = "", hints = {}) {
  const has = (re) => re.test(ua);
  const browser =
    has(/Edg(e|A|iOS)?\//) ? "Edge" : has(/OPR\/|Opera/) ? "Opera" : has(/SamsungBrowser\//) ? "Samsung Internet" :
    has(/Firefox\/|FxiOS\//) ? "Firefox" : has(/Chrome\/|CriOS\//) ? "Chrome" : has(/Safari\//) ? "Safari" : "Other";
  const os =
    has(/Windows/) ? "Windows" : has(/Android/) ? "Android" : has(/iPhone|iPad|iPod/) ? "iOS" : has(/CrOS/) ? "ChromeOS" :
    has(/Mac OS X|Macintosh/) ? "macOS" : has(/Linux/) ? "Linux" : hints.platform || "Other";
  const tablet = has(/iPad|Tablet/) || (has(/Android/) && !has(/Mobile/));
  const deviceType = tablet ? "tablet" : hints.mobile === true || has(/Mobi|iPhone|iPod|Android/) ? "mobile" : "desktop";
  // Client Hints give a usable version for Android and macOS; on Windows the number only separates 11 (13 and up) from 10.
  const v = hints.platformVersion;
  const named = !v ? os : os === "Windows" ? `Windows ${parseInt(v, 10) >= 13 ? 11 : 10}` : os === "Android" || os === "macOS" ? `${os} ${v}` : os;
  return { browser, os: named, deviceType, deviceModel: hints.model || null };
}

/** CSV with quoting; cells that a spreadsheet would run as a formula are prefixed with an apostrophe. */
export function toCsv(rows) {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const cell = (v) => {
    if (v === null || v === undefined) return "";
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s) && typeof v !== "number") s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}


// ---------- Admin console (mixtape-admin, plan.md §17) ----------
// WebCrypto only, so these run in Workers and under node --test alike. No JWT library.

const enc = new TextEncoder();
export function b64urlEncode(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64urlDecode(str) {
  const s = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
const json64 = (str) => JSON.parse(new TextDecoder().decode(b64urlDecode(str)));

/** ADMIN_EMAILS secret ("a@x.com, b@y.com") to a lower-cased list. */
export const parseAdminEmails = (v) => String(v || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
export const isAdminEmail = (email, admins) => typeof email === "string" && !!email && admins.includes(email.trim().toLowerCase());

const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
export const ID_TOKEN_MAX_AGE = 300; // seconds

/**
 * Verifies a Google ID token (RS256 JWT) as plan.md §17.1 step 3 lists. `jwks` is Google's key set ({ keys: [...] }),
 * `admins` a list from parseAdminEmails. Returns { ok: true, email } or { ok: false, reason, email? }; the email of a
 * refused but well-formed token is returned so the attempt can be logged.
 */
export async function verifyGoogleIdToken(token, { jwks, clientId, nonce, admins, now = Date.now() }) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  let header, payload;
  try { header = json64(parts[0]); payload = json64(parts[1]); } catch { return { ok: false, reason: "malformed" }; }
  const email = typeof payload?.email === "string" ? payload.email : undefined;
  const fail = (reason) => ({ ok: false, reason, email });
  if (header?.alg !== "RS256") return fail("alg");
  const jwk = (jwks?.keys || []).find((k) => k.kid === header.kid);
  if (!jwk) return fail("unknown key");
  let valid = false;
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  } catch { valid = false; }
  if (!valid) return fail("signature");
  const sec = Math.floor(now / 1000);
  if (!GOOGLE_ISSUERS.includes(payload.iss)) return fail("issuer");
  if (!clientId || payload.aud !== clientId) return fail("audience");
  if (typeof payload.exp !== "number" || payload.exp <= sec) return fail("expired");
  if (typeof payload.iat !== "number" || payload.iat < sec - ID_TOKEN_MAX_AGE || payload.iat > sec + 60) return fail("issued at");
  if (!nonce || payload.nonce !== nonce) return fail("nonce");
  if (payload.email_verified !== true && payload.email_verified !== "true") return fail("email not verified");
  if (!isAdminEmail(email, admins || [])) return fail("not an admin");
  return { ok: true, email: email.toLowerCase() };
}

const hmacKey = (secret) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
export const SESSION_HOURS = 12;

/** Session cookie value: base64url(JSON { email, iat, exp }) "." base64url(HMAC-SHA256). Times in seconds. */
export async function signSession(email, secret, { now = Date.now(), hours = SESSION_HOURS } = {}) {
  if (!secret) throw new Error("SESSION_SECRET is not set");
  const iat = Math.floor(now / 1000);
  const body = b64urlEncode(enc.encode(JSON.stringify({ email, iat, exp: iat + hours * 3600 })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body));
  return `${body}.${b64urlEncode(sig)}`;
}

/** The session payload if the signature verifies and it has not expired, else null. Constant-time via subtle.verify. */
export async function readSession(value, secret, { now = Date.now() } = {}) {
  if (!secret || typeof value !== "string") return null;
  const [body, sig, extra] = value.split(".");
  if (!body || !sig || extra !== undefined) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret), b64urlDecode(sig), enc.encode(body)))) return null;
    const p = json64(body);
    if (typeof p?.email !== "string" || typeof p.exp !== "number" || p.exp <= Math.floor(now / 1000)) return null;
    return p;
  } catch { return null; }
}

/** True when an Origin header names the same origin as the request URL. A missing Origin is refused. */
export function sameOrigin(origin, requestUrl) {
  if (!origin) return false;
  try { return origin === new URL(requestUrl).origin; } catch { return false; }
}

export function readCookie(header, name) {
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** cloudinary://key:secret@cloud, or null. */
export function parseCloudinaryUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(String(value).trim());
    if (u.protocol !== "cloudinary:" || !u.username || !u.password || !u.hostname) return null;
    return { apiKey: decodeURIComponent(u.username), apiSecret: decodeURIComponent(u.password), cloudName: u.hostname };
  } catch { return null; }
}

/** Cloudinary request signature: params sorted, k=v joined with &, secret appended, SHA-1 hex. */
export async function cloudinarySignature(params, apiSecret) {
  const text = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== "" && !["file", "api_key", "resource_type", "cloud_name", "signature"].includes(k))
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  const digest = await crypto.subtle.digest("SHA-1", enc.encode(text + apiSecret));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Public ids the console may share or delete: inside mixtape/, never the bundled songs in mixtape/repo/, and only
 * plain segments (no dots, so no "..", no empty segments).
 */
export const publicIdAllowed = (id) => typeof id === "string" && id.length <= 300 && /^mixtape(\/[A-Za-z0-9_-]+)+$/.test(id) && !/^mixtape\/repo(\/|$)/.test(id);

/** Keyset cursor "<received_at>,<id>" for views ordered by received_at DESC, id DESC. */
export function parseBefore(v) {
  const m = /^(\d{1,16}),(\d{1,16})$/.exec(String(v || ""));
  return m ? { at: Number(m[1]), id: Number(m[2]) } : null;
}

/** report/breakdown?by= whitelist: the value names a fixed SQL expression; input never reaches the SQL text. */
export const BREAKDOWN = {
  provider: { from: "events", expr: "COALESCE(json_extract(detail, '$.provider'), json_extract(detail, '$.source'))", time: "received_at", fixed: "type = 'play_start'", count: "COUNT(*) AS plays, COUNT(DISTINCT visitor_id) AS visitors" },
  country: { from: "sessions", expr: "country", time: "started_at", count: "COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS sessions" },
  device_type: { from: "sessions", expr: "device_type", time: "started_at", count: "COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS sessions" },
  browser: { from: "sessions", expr: "browser", time: "started_at", count: "COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS sessions" },
};
export const breakdownFor = (by) => (Object.hasOwn(BREAKDOWN, by) ? BREAKDOWN[by] : null);
