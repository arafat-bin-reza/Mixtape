import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const repoCount = JSON.parse(readFileSync("data/tracks.json", "utf8")).length;
const FIXTURE = "tests/fixtures/tone.wav";
const CONFIG = { cloudinary: { cloudName: "tivkdskh", uploadPreset: "mixtape-unsigned", folder: "mixtape", sharedTag: "mixtape-public", maxBytes: 1048576 } };
const UPLOAD_URL = "https://api.cloudinary.com/v1_1/tivkdskh/video/upload";

function stubCloudinary(page, { fail, silent } = {}) {
  const uploads = [];
  page.route("**/config.json", (r) => r.fulfill({ json: CONFIG }));
  page.route("https://res.cloudinary.com/tivkdskh/video/list/**", (r) => r.fulfill({ status: 401, body: "" }));
  page.route(UPLOAD_URL, async (r) => {
    uploads.push(r.request());
    if (fail) return r.fulfill({ status: 400, json: { error: { message: "Upload preset not found" } } });
    if (silent) return r.fulfill({ json: { public_id: "mixtape/silent1", duration: 2, bytes: 32044, is_audio: false, audio: {}, video: { codec: "h264" } } });
    r.fulfill({ json: { public_id: "mixtape/abc123", duration: 2, bytes: 32044, secure_url: "https://res.cloudinary.com/tivkdskh/video/upload/v1/mixtape/abc123.wav" } });
  });
  // Serve the "transcoded" rendition and waveform from local fixtures.
  page.route("https://res.cloudinary.com/tivkdskh/video/upload/**", (r) => {
    const url = r.request().url();
    if (url.endsWith(".mp3")) return r.fulfill({ body: readFileSync(FIXTURE), contentType: "audio/wav" });
    r.fulfill({ status: 404, body: "" });
  });
  return uploads;
}

test("files upload to Cloudinary and become playable cloud tracks", async ({ page }) => {
  const uploads = stubCloudinary(page);
  await page.goto("/");
  await page.setInputFiles("#file", FIXTURE);

  const dialog = page.locator("#upload-dialog");
  await expect(dialog).toHaveAttribute("open", "");
  await expect(dialog.locator(".consent")).toContainText("uploaded to Mixtape's cloud storage");
  await expect(dialog.locator(".u-title")).toHaveValue("tone");
  await dialog.locator(".u-artist").fill("Cloud Artist");
  await page.click("#upload-start");
  await expect(page.locator("#upload-start")).toHaveText("Close");
  await expect(dialog.locator(".status")).toHaveText("Uploaded.");
  await page.click("#upload-start");
  await expect(dialog).not.toHaveAttribute("open", "");

  expect(uploads).toHaveLength(1);
  const body = uploads[0].postData() || "";
  expect(body).toContain('name="upload_preset"\r\n\r\nmixtape-unsigned');
  expect(body).toContain('name="folder"\r\n\r\nmixtape');
  expect(body).toContain("caption=tone|alt=Cloud Artist");
  expect(body).not.toContain("api_key");

  const row = page.locator("#tracks li").last();
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(row.locator(".badge")).toHaveText("Cloud");
  await row.locator(".row").click();
  await expect(page.locator("#play")).toHaveAttribute("aria-label", "Pause");
  await expect(page.locator("#dur")).toHaveText("0:02");

  await page.reload();
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(page.locator("#tracks li").last().locator(".badge")).toHaveText("Cloud");
});

test("a video in any container uploads and plays as audio", async ({ page }) => {
  const uploads = stubCloudinary(page);
  await page.goto("/");
  await page.setInputFiles("#file", { name: "clip.mkv", mimeType: "video/x-matroska", buffer: readFileSync(FIXTURE) });
  const dialog = page.locator("#upload-dialog");
  await expect(dialog.locator(".consent")).toContainText("played as audio only");
  await expect(dialog.locator(".u-title")).toHaveValue("clip");
  await expect(dialog.locator(".keep")).toBeHidden();
  await page.click("#upload-start");
  await expect(dialog.locator(".status")).toHaveText("Uploaded.");
  await page.click("#upload-start");
  expect(uploads).toHaveLength(1);

  const row = page.locator("#tracks li").last();
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(row.locator(".badge")).toHaveText("Cloud");
  const played = page.waitForRequest((r) => r.url().endsWith("/mixtape/abc123.mp3"));
  await row.locator(".row").click();
  await played;
  await expect(page.locator("#play")).toHaveAttribute("aria-label", "Pause");
  await expect(page.locator("#cover")).toHaveAttribute("data-embed", "");
});

test("a video with no audio track is refused after upload", async ({ page }) => {
  stubCloudinary(page, { silent: true });
  await page.goto("/");
  await page.setInputFiles("#file", { name: "silent.mp4", mimeType: "video/mp4", buffer: readFileSync(FIXTURE) });
  await page.click("#upload-start");
  const dialog = page.locator("#upload-dialog");
  await expect(dialog.locator(".status")).toContainText("no audio track");
  await expect(dialog.locator(".keep")).toBeVisible();
  await page.click("#upload-start");
  await expect(page.locator("#tracks li")).toHaveCount(repoCount);
});

test("files that are neither audio nor video are rejected before any request is sent", async ({ page }) => {
  const uploads = stubCloudinary(page);
  await page.goto("/");
  await page.setInputFiles("#file", { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  const dialog = page.locator("#upload-dialog");
  await expect(dialog.locator(".status")).toContainText("not an audio or video file");
  await expect(page.locator("#upload-start")).toBeDisabled();
  expect(uploads).toHaveLength(0);
});

test("oversize files are rejected before any request is sent", async ({ page }) => {
  const uploads = stubCloudinary(page);
  await page.route("**/config.json", (r) => r.fulfill({ json: { cloudinary: { ...CONFIG.cloudinary, maxBytes: 100 } } }));
  await page.goto("/");
  await page.setInputFiles("#file", FIXTURE);
  const dialog = page.locator("#upload-dialog");
  await expect(dialog.locator(".status")).toContainText("larger than");
  await expect(page.locator("#upload-start")).toBeDisabled();
  await expect(dialog.locator(".keep")).toBeVisible();
  expect(uploads).toHaveLength(0);
});

test("a failed upload offers to keep the file on this device", async ({ page }) => {
  stubCloudinary(page, { fail: true });
  await page.goto("/");
  await page.setInputFiles("#file", FIXTURE);
  await page.click("#upload-start");
  const dialog = page.locator("#upload-dialog");
  await expect(dialog.locator(".status")).toContainText("Upload preset not found");
  await dialog.locator(".keep").click();
  await expect(dialog.locator(".status")).toContainText("Kept on this device only");
  await page.click("#upload-start");
  const row = page.locator("#tracks li").last();
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(row.locator(".badge")).toHaveCount(0);
  await expect(row.locator(".rm")).toBeVisible();
});

test("without cloud config, Add files stores on the device only", async ({ page }) => {
  let requests = 0;
  await page.route("**/config.json", (r) => r.fulfill({ json: {} }));
  await page.route("https://api.cloudinary.com/**", (r) => { requests++; r.abort(); });
  await page.goto("/");
  await page.setInputFiles("#file", FIXTURE);
  await expect(page.locator("#upload-dialog")).not.toHaveAttribute("open", "");
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(page.locator("#tracks li").last().locator(".badge")).toHaveCount(0);
  expect(requests).toBe(0);
});

// ---------- Part 2: retries, chunked uploads, moving device-only songs (plan.md §10) ----------

const UPLOADED = { public_id: "mixtape/abc123", duration: 2, bytes: 32044, secure_url: "https://res.cloudinary.com/tivkdskh/video/upload/v1/mixtape/abc123.wav" };

/** Like stubCloudinary, but `answer(request, n)` decides each upload response (n counts from 1). */
async function stubUploads(page, answer, config = CONFIG) {
  const uploads = [];
  await page.route("**/config.json", (r) => r.fulfill({ json: typeof config === "function" ? config() : config }));
  await page.route("https://res.cloudinary.com/tivkdskh/video/list/**", (r) => r.fulfill({ status: 401, body: "" }));
  await page.route("https://res.cloudinary.com/tivkdskh/video/upload/**", (r) =>
    r.request().url().endsWith(".mp3") ? r.fulfill({ body: readFileSync(FIXTURE), contentType: "audio/wav" }) : r.fulfill({ status: 404, body: "" }));
  await page.route(UPLOAD_URL, (r) => { uploads.push(r.request()); return answer(r, uploads.length); });
  return uploads;
}

test("a dropped upload is retried once automatically", async ({ page }) => {
  const uploads = await stubUploads(page, (r, n) => (n === 1 ? r.abort("connectionreset") : r.fulfill({ json: UPLOADED })));
  await page.goto("/");
  await page.setInputFiles("#file", FIXTURE);
  await page.click("#upload-start");
  const dialog = page.locator("#upload-dialog");
  await expect(dialog.locator(".status")).toHaveText("Uploaded.", { timeout: 10000 });
  await expect(dialog.locator(".retry")).toBeHidden();
  expect(uploads).toHaveLength(2);
  await page.click("#upload-start");
  await expect(page.locator("#tracks li").last().locator(".badge")).toHaveText("Cloud");
});

test("a refused upload is not retried automatically, and Try again uploads it", async ({ page }) => {
  let refuse = true;
  const uploads = await stubUploads(page, (r) => (refuse ? r.fulfill({ status: 400, json: { error: { message: "Upload preset not found" } } }) : r.fulfill({ json: UPLOADED })));
  await page.goto("/");
  await page.setInputFiles("#file", FIXTURE);
  await page.click("#upload-start");
  const dialog = page.locator("#upload-dialog");
  await expect(dialog.locator(".status")).toContainText("Upload preset not found");
  await expect(dialog.locator(".retry")).toBeVisible();
  await expect(dialog.locator(".keep")).toBeVisible();
  expect(uploads).toHaveLength(1);

  refuse = false;
  await dialog.locator(".retry").click();
  await expect(dialog.locator(".status")).toHaveText("Uploaded.");
  await expect(dialog.locator(".retry")).toBeHidden();
  expect(uploads).toHaveLength(2);
  await page.click("#upload-start");
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(page.locator("#tracks li").last().locator(".badge")).toHaveText("Cloud");
});

test("a large file is sent in chunks with consecutive Content-Range headers", async ({ page }) => {
  const size = 21 * 1024 * 1024; // 20 MB + 1 MB: two pieces
  const uploads = await stubUploads(page, (r, n) => r.fulfill({ json: n === 1 ? { done: false } : UPLOADED }),
    { cloudinary: { ...CONFIG.cloudinary, maxBytes: 100 * 1024 * 1024 } });
  await page.goto("/");
  await page.setInputFiles("#file", { name: "big.mp3", mimeType: "audio/mpeg", buffer: Buffer.alloc(size) });
  await page.click("#upload-start");
  await expect(page.locator("#upload-dialog .status")).toHaveText("Uploaded.", { timeout: 20000 });
  expect(uploads).toHaveLength(2);
  const h = uploads.map((u) => u.headers());
  expect(h.map((x) => x["content-range"])).toEqual([`bytes 0-${20 * 1024 * 1024 - 1}/${size}`, `bytes ${20 * 1024 * 1024}-${size - 1}/${size}`]);
  expect(h[0]["x-unique-upload-id"]).toBeTruthy();
  expect(h[1]["x-unique-upload-id"]).toBe(h[0]["x-unique-upload-id"]);
});

test("a device-only song can be moved to the cloud and keeps its place", async ({ page }) => {
  let config = {};
  const uploads = await stubUploads(page, (r) => r.fulfill({ json: UPLOADED }), () => config);
  await page.goto("/");
  await page.setInputFiles("#file", FIXTURE); // cloud upload off: stored in this browser only
  const row = page.locator("#tracks li").last();
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(row.locator(".up")).toHaveCount(0);

  config = CONFIG;
  await page.reload();
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  // The once-per-load offer.
  await expect(page.locator("#toast")).toContainText("1 song is only saved in this browser");
  await expect(page.locator("#toast-action")).toHaveText("Upload them");
  await expect(row.locator(".up")).toHaveAttribute("aria-label", "Upload to cloud");
  await expect(row.locator(".badge")).toHaveCount(0);

  await row.locator(".up").click();
  const dialog = page.locator("#upload-dialog");
  await expect(dialog).toHaveAttribute("open", "");
  await expect(dialog.locator(".u-title")).toHaveValue("tone");
  await page.click("#upload-start");
  await expect(dialog.locator(".status")).toHaveText("Uploaded.");
  await page.click("#upload-start");
  expect(uploads).toHaveLength(1);

  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(row.locator(".badge")).toHaveText("Cloud");
  await expect(row.locator(".up")).toHaveCount(0);
  const stored = await page.evaluate(() => new Promise((res) => {
    const r = indexedDB.open("music-player");
    r.onsuccess = () => { const q = r.result.transaction("local-tracks").objectStore("local-tracks").count(); q.onsuccess = () => res(q.result); };
  }));
  expect(stored).toBe(0);

  await page.reload();
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 1);
  await expect(page.locator("#tracks li").last().locator(".badge")).toHaveText("Cloud");
  await expect(page.locator("#toast-action")).toHaveCount(0);
});

test("the device-songs offer opens the upload dialog with those songs", async ({ page }) => {
  let config = {};
  await stubUploads(page, (r) => r.fulfill({ json: UPLOADED }), () => config);
  await page.goto("/");
  await page.setInputFiles("#file", [{ name: "tone.wav", mimeType: "audio/wav", buffer: readFileSync(FIXTURE) }, { name: "Artist - Other.wav", mimeType: "audio/wav", buffer: readFileSync(FIXTURE) }]);
  await expect(page.locator("#tracks li")).toHaveCount(repoCount + 2);
  config = CONFIG;
  await page.reload();
  await expect(page.locator("#toast")).toContainText("2 songs are only saved in this browser");
  await page.click("#toast-action");
  const dialog = page.locator("#upload-dialog");
  await expect(dialog).toHaveAttribute("open", "");
  await expect(dialog.locator(".u-title")).toHaveCount(2);
  await expect(dialog.locator(".u-title").nth(1)).toHaveValue("Other");
  await expect(dialog.locator(".u-artist").nth(1)).toHaveValue("Artist");
});
