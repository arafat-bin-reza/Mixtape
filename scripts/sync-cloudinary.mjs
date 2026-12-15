// Uploads the bundled songs (data/tracks.json, source "repo") to Cloudinary so the player has a second copy
// (plan.md §3.1). Run after generate-tracks.mjs, in CI or with `npm run sync:cloud`.
//
// Needs CLOUDINARY_URL=cloudinary://<api key>:<api secret>@<cloud name>, kept only as a GitHub Actions secret
// (or in your shell for a local run). Without it the script prints a notice and exits 0, so the workflow still
// commits tracks.json. Upload failures are reported as workflow warnings, not errors: the track keeps playing
// from GitHub Pages and the next run tries again.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { shortSha } from "./repo-tracks.mjs";

const OUT = "data/tracks.json";
export const FOLDER = "mixtape/repo";
export const TAGS = "mixtape,mixtape-repo"; // never the shared tag, or the song would be listed twice
export const EAGER = "f_mp3,br_192k";

/** Parses cloudinary://key:secret@cloud. Returns null when absent or malformed. */
export function parseCloudinaryUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(value.trim());
    if (u.protocol !== "cloudinary:" || !u.username || !u.password || !u.hostname) return null;
    return { apiKey: decodeURIComponent(u.username), apiSecret: decodeURIComponent(u.password), cloudName: u.hostname };
  } catch { return null; }
}

/** Cloudinary's request signature: parameters sorted by name as k=v joined by &, then the secret, SHA-1 in hex. */
export function sign(params, apiSecret) {
  const text = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== "" && !["file", "api_key", "resource_type", "cloud_name", "signature"].includes(k))
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  return createHash("sha1").update(text + apiSecret).digest("hex");
}

const escapeContext = (s) => String(s).replace(/([|=\\])/g, "\\$1");

/** The signed parameters for one bundled song. */
export function uploadParams(track, sha, timestamp) {
  return {
    public_id: `${FOLDER}/${track.id}-${sha}`,
    tags: TAGS,
    context: `caption=${escapeContext(track.title)}|alt=${escapeContext(track.artist)}`,
    eager: EAGER,
    eager_async: "true",
    overwrite: "false",
    timestamp: String(timestamp),
  };
}

/** Uploads one file. Returns the Cloudinary response, or throws with Cloudinary's message. */
export async function uploadOne({ creds, track, sha, bytes, fetch = globalThis.fetch, now = Date.now() }) {
  const params = uploadParams(track, sha, Math.floor(now / 1000));
  const fd = new FormData();
  for (const [k, v] of Object.entries(params)) fd.append(k, v);
  fd.append("api_key", creds.apiKey);
  fd.append("signature", sign(params, creds.apiSecret));
  fd.append("file", new Blob([bytes]), track.src.split("/").pop());
  const r = await fetch(`https://api.cloudinary.com/v1_1/${creds.cloudName}/video/upload`, { method: "POST", body: fd });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* reported below */ }
  if (!r.ok || !json?.public_id) throw new Error(json?.error?.message || `HTTP ${r.status}`);
  return json;
}

/**
 * Brings every repo track's `cloud` field up to date. Returns { tracks, uploaded, skipped, failed }; `tracks` is a
 * new array, the input is not changed. `readBytes(src)` returns the file's bytes.
 */
export async function syncTracks(tracks, { creds, readBytes, fetch, log = console.log, now } = {}) {
  const out = [], failed = [];
  let uploaded = 0, skipped = 0;
  for (const t of tracks) {
    if (t.source !== "repo") { out.push(t); continue; }
    let bytes;
    try { bytes = await readBytes(t.src); }
    catch (e) { failed.push({ id: t.id, message: `cannot read ${t.src}: ${e.message}` }); out.push(t); continue; }
    const sha = shortSha(bytes);
    if (t.cloud?.sha === sha && t.cloud.publicId) { skipped++; out.push({ ...t, sha }); continue; }
    try {
      const res = await uploadOne({ creds, track: t, sha, bytes, fetch, now });
      out.push({ ...t, sha, cloud: { publicId: res.public_id, sha } });
      uploaded++;
      log(`Uploaded ${t.id} as ${res.public_id}`);
    } catch (e) {
      const { cloud, ...rest } = t; // a stale cloud copy would play the old audio
      out.push({ ...rest, sha });
      failed.push({ id: t.id, message: e.message });
    }
  }
  return { tracks: out, uploaded, skipped, failed };
}

async function main() {
  const creds = parseCloudinaryUrl(process.env.CLOUDINARY_URL);
  if (!creds) {
    console.log("CLOUDINARY_URL is not set (or not cloudinary://key:secret@cloud); skipping the Cloudinary sync.");
    return;
  }
  const tracks = JSON.parse(await readFile(OUT, "utf8"));
  const result = await syncTracks(tracks, { creds, readBytes: (src) => readFile(src) });
  for (const f of result.failed) console.log(`::warning::Cloudinary sync failed for ${f.id}: ${f.message}`);
  if (JSON.stringify(result.tracks) !== JSON.stringify(tracks)) await writeFile(OUT, JSON.stringify(result.tracks, null, 2) + "\n");
  console.log(`Cloudinary sync: ${result.uploaded} uploaded, ${result.skipped} unchanged, ${result.failed.length} failed.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
