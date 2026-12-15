// Admin console helpers (plan.md §19): Google ID token checks, session cookies, Origin check, Cloudinary signing,
// the public-id guard, keyset paging and the breakdown whitelist. Keys are generated here; nothing touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  verifyGoogleIdToken, signSession, readSession, sameOrigin, readCookie, parseAdminEmails, isAdminEmail,
  cloudinarySignature, publicIdAllowed, parseBefore, breakdownFor, b64urlEncode, parseCloudinaryUrl,
} from "../../collector/src/lib.js";
import { buildQuery, hasView } from "../../collector/src/queries.js";

const enc = new TextEncoder();
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const SEC = Math.floor(NOW / 1000);
const CLIENT = "client-123.apps.googleusercontent.com";
const admins = parseAdminEmails("Owner@Example.com, second@example.com");

const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "k1", use: "sig", alg: "RS256" };
const jwks = { keys: [jwk] };

async function token(over = {}, { kid = "k1", alg = "RS256", key = privateKey, tamper = false } = {}) {
  const header = b64urlEncode(enc.encode(JSON.stringify({ alg, kid, typ: "JWT" })));
  const claims = { iss: "https://accounts.google.com", aud: CLIENT, sub: "1", email: "owner@example.com", email_verified: true, iat: SEC - 10, exp: SEC + 3600, nonce: "n-1", ...over };
  const body = b64urlEncode(enc.encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${header}.${body}`));
  const t = `${header}.${body}.${b64urlEncode(sig)}`;
  return tamper ? t.replace(body, b64urlEncode(enc.encode(JSON.stringify({ ...claims, email: "evil@example.com" })))) : t;
}
const verify = (t, opts = {}) => verifyGoogleIdToken(t, { jwks, clientId: CLIENT, nonce: "n-1", admins, now: NOW, ...opts });

test("a valid Google ID token for an admin is accepted", async () => {
  assert.deepEqual(await verify(await token()), { ok: true, email: "owner@example.com" });
  assert.equal((await verify(await token({ iss: "accounts.google.com" }))).ok, true);
  assert.equal((await verify(await token({ email_verified: "true" }))).ok, true);
});

test("each failed check refuses the token with its reason", async () => {
  const other = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"]);
  const cases = [
    [await token({ aud: "someone-else" }), "audience"],
    [await token({ iss: "https://evil.example" }), "issuer"],
    [await token({ exp: SEC - 1 }), "expired"],
    [await token({ iat: SEC - 301 }), "issued at"],
    [await token({}, { key: other.privateKey }), "signature"],
    [await token({}, { tamper: true }), "signature"],
    [await token({}, { kid: "unknown" }), "unknown key"],
    [await token({}, { alg: "HS256" }), "alg"],
    [await token({ nonce: "other" }), "nonce"],
    [await token({ email_verified: false }), "email not verified"],
    [await token({ email: "stranger@example.com" }), "not an admin"],
    ["not-a-jwt", "malformed"],
    [undefined, "malformed"],
  ];
  for (const [t, reason] of cases) {
    const r = await verify(t);
    assert.equal(r.ok, false, reason);
    assert.equal(r.reason, reason);
  }
  assert.equal((await verify(await token(), { nonce: null })).reason, "nonce"); // no nonce cookie
  assert.equal((await verify(await token({ email: "stranger@example.com" }))).email, "stranger@example.com"); // logged
});

test("admin emails compare case-insensitively", async () => {
  assert.deepEqual(admins, ["owner@example.com", "second@example.com"]);
  assert.equal(isAdminEmail("OWNER@example.COM", admins), true);
  assert.equal(isAdminEmail("owner@example.com.evil", admins), false);
  assert.equal(isAdminEmail("", admins), false);
  assert.equal(isAdminEmail(undefined, admins), false);
  assert.deepEqual(await verify(await token({ email: "Second@Example.com" })), { ok: true, email: "second@example.com" });
});

test("session cookies round-trip and refuse tampering, expiry and the wrong secret", async () => {
  const c = await signSession("owner@example.com", "s3cret", { now: NOW });
  assert.equal((await readSession(c, "s3cret", { now: NOW + 1000 })).email, "owner@example.com");
  const [body, sig] = c.split(".");
  const forged = b64urlEncode(enc.encode(JSON.stringify({ email: "evil@example.com", iat: SEC, exp: SEC + 3600 })));
  assert.equal(await readSession(`${forged}.${sig}`, "s3cret", { now: NOW }), null);
  assert.equal(await readSession(`${body}.${sig.slice(0, -2)}AA`, "s3cret", { now: NOW }), null);
  assert.equal(await readSession(c, "s3cret", { now: NOW + 12 * 3600 * 1000 + 1000 }), null);
  assert.equal(await readSession(c, "other", { now: NOW }), null);
  assert.equal(await readSession(`${c}.extra`, "s3cret", { now: NOW }), null);
  assert.equal(await readSession(null, "s3cret"), null);
  await assert.rejects(signSession("a@b.c", ""), /SESSION_SECRET/);
});

test("sameOrigin and readCookie", () => {
  assert.equal(sameOrigin("https://admin.example.dev", "https://admin.example.dev/api/x"), true);
  assert.equal(sameOrigin("https://evil.example", "https://admin.example.dev/api/x"), false);
  assert.equal(sameOrigin("http://admin.example.dev", "https://admin.example.dev/api/x"), false);
  assert.equal(sameOrigin(null, "https://admin.example.dev/api/x"), false);
  assert.equal(sameOrigin("null", "https://admin.example.dev/api/x"), false);
  assert.equal(readCookie("a=1; __Host-mixtape-admin=abc.def; b=2", "__Host-mixtape-admin"), "abc.def");
  assert.equal(readCookie("", "x"), null);
});

test("the Cloudinary signature matches the documented algorithm", async () => {
  const params = { timestamp: "1315060510", public_id: "sample_image", eager: "w_400,h_300,c_pad|w_260,h_200,c_crop", file: "x", api_key: "k" };
  const expected = createHash("sha1").update("eager=w_400,h_300,c_pad|w_260,h_200,c_crop&public_id=sample_image&timestamp=1315060510abcd").digest("hex");
  assert.equal(await cloudinarySignature(params, "abcd"), expected);
  assert.deepEqual(parseCloudinaryUrl("cloudinary://k:s@tivkdskh"), { apiKey: "k", apiSecret: "s", cloudName: "tivkdskh" });
});

test("the public-id guard keeps the console inside mixtape/ and away from the bundled songs", () => {
  for (const ok of ["mixtape/abc", "mixtape/shared/0123abcd", "mixtape/a_b-c"]) assert.equal(publicIdAllowed(ok), true, ok);
  for (const bad of ["mixtape/repo/x", "mixtape/repo", "other/x", "mixtape", "mixtape/", "mixtape/../x", "mixtape/./x", "mixtape//x", "/mixtape/x", "mixtape/x.mp3", "mixtape/x?y", 42, null]) {
    assert.equal(publicIdAllowed(bad), false, String(bad));
  }
});

test("keyset cursors and the breakdown whitelist", () => {
  assert.deepEqual(parseBefore("1765713600000,42"), { at: 1765713600000, id: 42 });
  for (const bad of ["", "1,", "a,b", "1;2", "1,2,3"]) assert.equal(parseBefore(bad), null, bad);
  for (const by of ["provider", "country", "device_type", "browser"]) assert.ok(breakdownFor(by), by);
  for (const by of ["city; DROP TABLE events", "constructor", "", undefined]) assert.equal(breakdownFor(by), null, String(by));
});

const q = (o) => new URLSearchParams(o);

test("the query builder binds every input and adds keyset paging, search and sorting", () => {
  const log = buildQuery("report/log", q({ type: "play_end", q: "50%_off", before: "1000,7", limit: "50" }));
  assert.match(log.sql, /e\.type = \?/);
  assert.match(log.sql, /\(e\.received_at < \? OR \(e\.received_at = \? AND e\.id < \?\)\)/);
  assert.match(log.sql, /LIKE \? ESCAPE/);
  assert.ok(!log.sql.includes("50%"));
  assert.deepEqual(log.args.slice(0, 1), ["play_end"]);
  assert.ok(log.args.includes("%50\\%\\_off%"));
  assert.deepEqual(log.args.slice(-4), [1000, 1000, 7, 50]);
  assert.equal(buildQuery("report/log", q({ before: "nope" })).status, 400);

  const people = buildQuery("report/people", q({ sort: "listened", offset: "50" }));
  assert.match(people.sql, /ORDER BY listened_sec DESC/);
  assert.match(people.sql, /LIMIT \? OFFSET \?$/);
  assert.deepEqual(people.args, [500, 50]);
  assert.match(buildQuery("report/people", q({ sort: "1; DROP TABLE x" })).sql, /ORDER BY last_seen_at DESC/);

  // The token views keep their old SQL and requirements.
  assert.match(buildQuery("report/top", q({})).sql, /ORDER BY play_count DESC, listened_sec DESC LIMIT \?$/);
  assert.equal(buildQuery("report/activity", q({})).status, 400);
  assert.equal(buildQuery("report/timeline", q({})).status, 400);
  assert.equal(buildQuery("nope", q({})).status, 404);
  for (const v of ["report/overview", "report/daily", "report/breakdown", "report/visitor", "report/uploads", "report/errors", "sessions"]) assert.ok(hasView(v), v);
  assert.equal(hasView("constructor"), false);
});
