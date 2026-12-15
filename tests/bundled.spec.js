// Bundled songs have two copies, Cloudinary and GitHub Pages (plan.md Part 1). Nothing here touches the network.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const FIXTURE = readFileSync("tests/fixtures/tone.wav");
const TRACKS = [
  { id: "tone-a", title: "Tone A", artist: "Test", src: "assets/audio/tone-a.wav", duration: 2, source: "repo", sha: "aaa", cloud: { publicId: "mixtape/repo/tone-a-aaa", sha: "aaa" } },
  { id: "tone-b", title: "Tone B", artist: "Test", src: "assets/audio/tone-b.wav", duration: 2, source: "repo", sha: "bbb" },
];
const CDN = "https://res.cloudinary.com/test/video/upload/mixtape/repo/tone-a-aaa.mp3";

async function setup(page, { cdn = "ok", pages = "ok", config = { bundled: { primary: "cloudinary" }, cloudinary: { cloudName: "test" } } } = {}) {
  const hits = { cdn: 0, pages: 0 };
  await page.route("**/config.json", (r) => r.fulfill({ json: config }));
  await page.route("**/data/tracks.json", (r) => r.fulfill({ json: TRACKS }));
  await page.route(CDN, (r) => { hits.cdn++; return cdn === "ok" ? r.fulfill({ body: FIXTURE, contentType: "audio/wav" }) : r.fulfill({ status: 404, body: "" }); });
  // pages: "fail" breaks only Tone A's Pages copy, so the skip lands on a playable Tone B.
  await page.route("**/assets/audio/*.wav", (r) => {
    const broken = pages === "fail" && r.request().url().endsWith("/tone-a.wav");
    if (!broken) hits.pages++;
    return broken ? r.fulfill({ status: 404, body: "" }) : r.fulfill({ body: FIXTURE, contentType: "audio/wav" });
  });
  await page.goto("/");
  await expect(page.locator("#tracks li")).toHaveCount(2);
  return hits;
}

test("a bundled song plays from Cloudinary when that is the primary copy", async ({ page }) => {
  const hits = await setup(page);
  await page.click("#play");
  await expect(page.locator("#play")).toHaveAttribute("aria-label", "Pause");
  await expect(page.locator("#dur")).toHaveText("0:02");
  expect(hits.cdn).toBeGreaterThan(0);
  expect(hits.pages).toBe(0);
});

test("a failing Cloudinary copy falls back to GitHub Pages without marking the track failed", async ({ page }) => {
  const hits = await setup(page, { cdn: "fail" });
  await page.click("#play");
  await expect(page.locator("#dur")).toHaveText("0:02");
  await expect(page.locator("#play")).toHaveAttribute("aria-label", "Pause");
  const first = page.locator("#tracks li").first();
  await expect(first).toHaveAttribute("aria-current", "true");
  await expect(first).not.toHaveClass(/bad/);
  await expect(page.locator("#toast")).not.toHaveClass(/show/);
  expect(hits.cdn).toBeGreaterThan(0);
  expect(hits.pages).toBeGreaterThan(0);
});

test("when both copies fail the track is reported and skipped", async ({ page }) => {
  await setup(page, { cdn: "fail", pages: "fail" });
  await page.click("#play");
  await expect(page.locator("#toast")).toContainText(`"Tone A" can't be played`);
  await expect(page.locator("#tracks li").first()).toHaveClass(/bad/);
  await expect(page.locator("#tracks li").nth(1)).toHaveAttribute("aria-current", "true");
  await expect(page.locator("#dur")).toHaveText("0:02");
});

test("without bundled.primary the GitHub Pages copy plays first", async ({ page }) => {
  const hits = await setup(page, { config: { cloudinary: { cloudName: "test" } } });
  await page.click("#play");
  await expect(page.locator("#dur")).toHaveText("0:02");
  expect(hits.pages).toBeGreaterThan(0);
  expect(hits.cdn).toBe(0);
});
