// Admin console page (collector/admin/, plan.md §19). Served by the test server; /api/*, Google Identity Services and
// Cloudinary are all routed to canned responses, so nothing touches the network or a Worker.
import { test, expect } from "@playwright/test";

const PAGE = "/collector/admin/index.html";
const DAY = Date.UTC(2026, 11, 10, 12);
const XSS = "<img src=x onerror=window.__pwned=1>";

const FAKE_GSI = `window.google = { accounts: { id: {
  initialize(cfg) { window.__gsi = cfg; },
  renderButton(el) {
    const b = document.createElement("button");
    b.id = "fake-google"; b.textContent = "Sign in with Google";
    b.onclick = () => window.__gsi.callback({ credential: "header.payload.signature" });
    el.append(b);
  },
  disableAutoSelect() { window.__gsiDisabled = true; },
} } };`;

const DATA = {
  "report/overview": [{ visitors: 3, new_visitors: 2, sessions: 5, plays: 12, listening_hours: 1.5, songs_added: 4, uploads: 1, play_errors: 2 }],
  "report/daily": [{ day: "2026-12-09", visitors: 1, sessions: 2, plays: 3, listened_sec: 100 }, { day: "2026-12-10", visitors: 2, sessions: 3, plays: 9, listened_sec: 400 }],
  "report/top": [{ track_id: "majboor", title: XSS, artist: "S", provider: null, play_count: 7, add_count: 0, listened_sec: 900, last_seen_at: DAY }],
  "report/breakdown": [{ value: "BD", visitors: 3, sessions: 5 }],
  "report/people": [{ visitor_id: "visitor-0001", first_seen_at: DAY, last_seen_at: DAY, sessions: 2, ips: 1, country: "BD", city: "Dhaka", browser: "Chrome", os: "Windows 11", device_type: "desktop", listened_sec: 300, songs_added: 1 }],
  "report/visitor": [{ visitor_id: "visitor-0001", first_seen_at: DAY, last_seen_at: DAY, sessions: 2, events: 4, plays: 1, listened_sec: 120, songs_added: 1, play_errors: 0, ips: "1.2.3.4", locations: "Dhaka BD", devices: "Chrome on Windows 11", top_songs: "Majboor (1)" }],
  "report/timeline": [
    { id: 1, session_id: "session-a", seq: 0, received_at: DAY, type: "session_start", session_started_at: DAY, ip: "1.2.3.4", city: "Dhaka", country: "BD", browser: "Chrome", os: "Windows 11", device_type: "desktop", detail: "{}" },
    { id: 2, session_id: "session-a", seq: 1, received_at: DAY + 1000, type: "track_add", title: XSS, track_id: "url-x", session_started_at: DAY, ip: "1.2.3.4", detail: '{"provider":"youtube"}' },
    { id: 3, session_id: "session-b", seq: 0, received_at: DAY - 86400000, type: "session_start", session_started_at: DAY - 86400000, ip: "5.6.7.8", browser: "Safari", os: "iOS", detail: "{}" },
    { id: 4, session_id: "session-b", seq: 1, received_at: DAY - 86300000, type: "play_end", title: "Majboor", track_id: "majboor", listened_sec: 120, reason: "ended", session_started_at: DAY - 86400000, ip: "5.6.7.8", detail: '{"host":"pages"}' },
  ],
  "report/uploads": [{ origin: "admin", at: DAY, public_id: "mixtape/shared/abc", title: "Admin song", artist: "Me", bytes: 2048, mime: "audio/mpeg", uploader: "owner@example.com", shared: 1 }],
  "report/errors": [], "report/fallbacks": [], "report/log": [], "report/song-daily": [], "report/plays": [],
};

async function stub(page, { session = false, refuse = false } = {}) {
  const calls = [];
  let signedIn = session;
  await page.route("https://accounts.google.com/gsi/client", (r) => r.fulfill({ contentType: "text/javascript", body: FAKE_GSI }));
  await page.route("https://api.cloudinary.com/**", (r) => { calls.push({ method: "POST", path: "cloudinary", body: r.request().postData() || "" }); return r.fulfill({ json: { public_id: "mixtape/shared/new1" } }); });
  await page.route("**/api/**", async (r) => {
    const req = r.request(), url = new URL(req.url()), path = url.pathname.replace(/^\/api\//, "");
    calls.push({ method: req.method(), path, search: url.search, body: req.postData() });
    if (path === "auth/config") return r.fulfill({ json: { clientId: "test-client", nonce: "nonce-1", dev: false } });
    if (path === "auth/session") {
      if (refuse) return r.fulfill({ status: 403, json: { error: "This Google account is not an admin." } });
      signedIn = true;
      return r.fulfill({ json: { email: "owner@example.com" } });
    }
    if (path === "auth/logout") { signedIn = false; return r.fulfill({ status: 204, body: "" }); }
    if (!signedIn) return r.fulfill({ status: 401, body: "Unauthorized" });
    if (path === "me") return r.fulfill({ json: { email: "owner@example.com" } });
    if (path === "uploads/cloud") return r.fulfill({ json: { cloudName: "test", resources: [{ public_id: "mixtape/shared/abc", tags: ["mixtape", "mixtape-public"] }] } });
    if (path === "upload-signature") return r.fulfill({ json: { cloudName: "test", apiKey: "key-1", params: { public_id: "mixtape/shared/new1", folder: "mixtape/shared", tags: "mixtape,mixtape-public,mixtape-admin", timestamp: "1", signature: "sig-1" } } });
    if (path === "uploads") return r.fulfill({ status: 201, json: { ok: true } });
    if (path.startsWith("visitors/")) return r.fulfill({ json: { visitor: "visitor-0001", events: 4, sessions: 2, tracks: 0 } });
    if (path.startsWith("uploads/")) return r.fulfill({ json: { ok: true } });
    if (Object.hasOwn(DATA, path)) return r.fulfill({ json: DATA[path] });
    return r.fulfill({ status: 404, body: "Not found" });
  });
  return { calls, expire: () => { signedIn = false; } };
}

const reports = (calls) => calls.filter((c) => c.path.startsWith("report/"));

test("before sign-in only the Google button shows and no data is requested", async ({ page }) => {
  const { calls } = await stub(page);
  await page.goto(PAGE);
  await expect(page.locator("#fake-google")).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();
  for (const id of ["#topbar", "#from", "#signout", "#signin-busy", "#signin-retry"]) await expect(page.locator(id)).toBeHidden();
  expect(await page.evaluate(() => window.__gsi.nonce)).toBe("nonce-1");
  expect(reports(calls)).toEqual([]);
});

test("a refused account sees the not-an-admin message", async ({ page }) => {
  const { calls } = await stub(page, { refuse: true });
  await page.goto(PAGE);
  await page.click("#fake-google");
  await expect(page.locator("#signin-error")).toHaveText("This Google account is not an admin.");
  await expect(page.locator("#app")).toBeHidden();
  expect(reports(calls)).toEqual([]);
});

test("a stale sign-in page explains itself and gets a fresh nonce", async ({ page }) => {
  const { calls } = await stub(page);
  await page.route("**/api/auth/session", (r) => r.fulfill({ status: 403, json: { error: "Sign-in refused (nonce)." } }));
  await page.goto(PAGE);
  await page.click("#fake-google");
  await expect(page.locator("#signin-error")).toHaveText("This page was open too long. Sign in again.");
  await expect(page.locator("#fake-google")).toBeVisible();
  expect(calls.filter((c) => c.path === "auth/config")).toHaveLength(2);
});

test("when Google's script is blocked, Try again loads it", async ({ page }) => {
  await stub(page);
  await page.route("https://accounts.google.com/gsi/client", (r) => r.abort(), { times: 1 });
  await page.goto(PAGE);
  await expect(page.locator("#signin-error")).toContainText("Couldn't load Google sign-in");
  await page.click("#signin-retry");
  await expect(page.locator("#fake-google")).toBeVisible();
  await expect(page.locator("#signin-error")).toBeEmpty();
});

test("sign-in posts the credential, then the overview renders its totals and chart", async ({ page }) => {
  const { calls } = await stub(page);
  await page.goto(PAGE);
  await page.click("#fake-google");
  await expect(page.locator("#me")).toHaveText("owner@example.com");
  const post = calls.find((c) => c.path === "auth/session");
  expect(JSON.parse(post.body)).toEqual({ credential: "header.payload.signature" });
  await expect(page.locator('[data-stat="visitors"] b')).toHaveText("3");
  await expect(page.locator('[data-stat="plays"] b')).toHaveText("12");
  await expect(page.locator("svg.chart polyline")).toHaveCount(2);
  // A title containing markup is shown as text, never run.
  await expect(page.locator("table td", { hasText: XSS }).first()).toBeVisible();
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  const overview = calls.find((c) => c.path === "report/overview");
  expect(overview.search).toMatch(/from=\d{4}-\d\d-\d\d&to=\d{4}-\d\d-\d\d/);
});

test("a visitor's history is grouped by session, and erase asks first", async ({ page }) => {
  const { calls } = await stub(page, { session: true });
  await page.goto(PAGE);
  await page.click('[data-tab="visitors"]');
  await page.locator("tr.click", { hasText: "visitor-0001" }).click();
  await expect(page.locator("#profile")).toContainText("Chrome on Windows 11");
  await expect(page.locator("article.session")).toHaveCount(2);
  await expect(page.locator('article[data-session="session-a"] li')).toHaveCount(2);
  await expect(page.locator('article[data-session="session-a"]')).toContainText(`Added “${XSS}” (youtube)`);
  await expect(page.locator('article[data-session="session-b"]')).toContainText("Played “Majboor” for 2 min 0 s (ended) from pages");
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();

  await page.click("#erase");
  await expect(page.locator("#confirm-text")).toContainText("2 sessions and 4 events");
  await page.click("#confirm-no");
  await expect(page.locator("#confirm")).toBeHidden();
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);

  await page.click("#erase");
  await page.click("#confirm-yes");
  await expect.poll(() => calls.find((c) => c.method === "DELETE")?.path).toBe("visitors/visitor-0001");
});

test("an upload asks for a signature, posts the signed fields unchanged, then records it", async ({ page }) => {
  const { calls } = await stub(page, { session: true });
  await page.goto(`${PAGE}?tab=upload`);
  await page.setInputFiles("#upload-files", "tests/fixtures/tone.wav");
  await expect(page.locator(".up-title")).toHaveValue("tone");
  await page.locator(".up-artist").fill("Owner");
  await page.click("#upload-go");
  await expect(page.locator(".up-status")).toHaveText("Uploaded and shared.");
  const sig = calls.find((c) => c.path === "upload-signature");
  expect(JSON.parse(sig.body)).toEqual({ title: "tone", artist: "Owner" });
  const up = calls.find((c) => c.path === "cloudinary").body;
  for (const [k, v] of [["public_id", "mixtape/shared/new1"], ["tags", "mixtape,mixtape-public,mixtape-admin"], ["signature", "sig-1"], ["api_key", "key-1"], ["timestamp", "1"]]) {
    expect(up).toContain(`name="${k}"\r\n\r\n${v}`);
  }
  const rec = JSON.parse(calls.find((c) => c.path === "uploads" && c.method === "POST").body);
  expect(rec).toMatchObject({ public_id: "mixtape/shared/new1", title: "tone", artist: "Owner", mime: "audio/wav" });
});

test("the uploads tab shares and deletes with confirmation", async ({ page }) => {
  const { calls } = await stub(page, { session: true });
  await page.goto(`${PAGE}?tab=uploads`);
  const row = page.locator("tr", { hasText: "Admin song" });
  await expect(row.locator("button.share")).toHaveText("Stop sharing");
  await expect(row.locator("audio")).toHaveAttribute("src", "https://res.cloudinary.com/test/video/upload/mixtape/shared/abc.mp3");
  await row.locator("button.share").click();
  await page.click("#confirm-yes");
  await expect.poll(() => calls.find((c) => c.path.endsWith("/share"))?.path).toBe("uploads/mixtape%2Fshared%2Fabc/share");
  expect(JSON.parse(calls.find((c) => c.path.endsWith("/share")).body)).toEqual({ shared: false });
  await page.locator("tr", { hasText: "Admin song" }).locator("button.delete").click();
  await page.click("#confirm-yes");
  await expect.poll(() => calls.find((c) => c.method === "DELETE")?.path).toBe("uploads/mixtape%2Fshared%2Fabc");
});

test("an expired session returns to the sign-in button, and sign out posts logout", async ({ page }) => {
  const s = await stub(page, { session: true });
  await page.goto(PAGE);
  await expect(page.locator("#me")).toHaveText("owner@example.com");
  s.expire();
  await page.click('[data-tab="songs"]');
  await expect(page.locator("#fake-google")).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();

  await page.click("#fake-google");
  await expect(page.locator("#me")).toHaveText("owner@example.com");
  await page.click("#signout");
  await expect(page.locator("#fake-google")).toBeVisible();
  expect(s.calls.some((c) => c.path === "auth/logout" && c.method === "POST")).toBe(true);
  expect(await page.evaluate(() => window.__gsiDisabled)).toBe(true);
});

test("date presets drive the range, and empty days are drawn as zero", async ({ page }) => {
  const { calls } = await stub(page, { session: true });
  const points = async () => (await page.locator("svg.chart polyline").first().getAttribute("points")).split(" ").length;
  await page.goto(PAGE);
  await expect(page.locator('[data-days="30"]')).toHaveAttribute("aria-pressed", "true");
  await page.click('[data-days="0"]');
  await expect(page.locator('[data-days="0"]')).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => calls.filter((c) => c.path === "report/overview").at(-1).search).not.toContain("from=");
  await expect.poll(points).toBe(2); // two days of data and no chosen range
  await page.locator("svg.chart").focus();
  await page.keyboard.press("End");
  await expect(page.locator("svg.chart")).toHaveAttribute("aria-label", /2 visitors, 9 plays/);
  await page.fill("#from", "2026-12-01");
  await page.fill("#to", "2026-12-14");
  await expect.poll(points).toBe(14);
});

test("a failed share says why, and a second file pick keeps the first", async ({ page }) => {
  await stub(page, { session: true });
  await page.route("**/api/uploads/*/share", (r) => r.fulfill({ status: 502, body: "Cloudinary said no" }));
  await page.goto(`${PAGE}?tab=uploads`);
  await page.locator("button.share").click();
  await page.click("#confirm-yes");
  await expect(page.locator("#status")).toHaveText("Cloudinary said no");
  await page.click('[data-tab="upload"]');
  await page.setInputFiles("#upload-files", "tests/fixtures/tone.wav");
  await page.setInputFiles("#upload-files", "tests/fixtures/tone.wav");
  await expect(page.locator(".up-row")).toHaveCount(2);
  await page.locator(".up-row button").first().click();
  await expect(page.locator(".up-row")).toHaveCount(1);
});
