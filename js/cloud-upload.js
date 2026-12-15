// Uploads user files to Cloudinary with an unsigned preset and turns the result into playable URL tracks.
// Only the public cloud name and preset name are used; no API key or secret is ever needed in the browser.
import * as urlTracks from "./url-tracks.js";
import { isMediaFile } from "./local-files.js";
import * as audit from "./audit.js";

let cfg = null;

export function configure(c) {
  cfg = c?.cloudName
    ? { uploadPreset: "mixtape-unsigned", folder: "mixtape", sharedTag: "", allowUploaderShare: false, maxBytes: 100 * 1024 * 1024, ...c }
    : null;
  return cfg;
}
export const isEnabled = () => !!cfg;
export const config = () => cfg;

const ext = (name) => (name.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
const mb = (n) => `${Math.round(n / 1048576)} MB`;

/**
 * Returns an error message or null. Any audio or video file passes; `allowedFormats` in config.json is an optional
 * extra restriction by extension. Server-side limits on the preset remain the real guard.
 */
export function validate(file) {
  if (!cfg) return "Cloud upload is not configured.";
  if (!isMediaFile(file)) return `"${file.name}" is not an audio or video file.`;
  if (cfg.allowedFormats?.length && !cfg.allowedFormats.includes(ext(file.name))) return `"${file.name}" is not a supported format (${cfg.allowedFormats.join(", ")}).`;
  if (file.size > cfg.maxBytes) return `"${file.name}" is larger than the ${mb(cfg.maxBytes)} limit.`;
  return null;
}

const escapeContext = (s) => String(s).replace(/([|=\\])/g, "\\$1");

export function deliveryUrls(publicId, cloudName = cfg?.cloudName) {
  const base = `https://res.cloudinary.com/${cloudName}/video/upload`;
  return {
    src: `${base}/${publicId}.mp3`,
    cover: `${base}/fl_waveform,co_rgb:8aa0ff,b_rgb:171a24,w_600,h_600/${publicId}.png`,
  };
}

/**
 * Bundled songs have a GitHub Pages copy (`src`) and, once the sync step has run, a Cloudinary copy (`cloud.publicId`).
 * Returns the track with `src` set to the primary copy and `mirror` to the other (plan.md §3.4). `primary` is
 * "cloudinary" or "pages" (the default). Without a Cloudinary copy or with cloud upload off, the track is unchanged.
 */
export function withMirror(track, primary = "pages") {
  if (!cfg?.cloudName || !track.cloud?.publicId) return track;
  const cloud = deliveryUrls(track.cloud.publicId).src;
  return primary === "cloudinary" ? { ...track, src: cloud, mirror: track.src } : { ...track, mirror: cloud };
}


/** Maps a Cloudinary upload response to a URL track record. */
export function toRecord(res, { title, artist }) {
  const { src, cover } = deliveryUrls(res.public_id);
  const eager = res.eager?.find((e) => /\.mp3$/i.test(e.secure_url || ""))?.secure_url;
  return {
    id: `cloud-${res.public_id}`, provider: "cloudinary", externalId: res.public_id, canonicalUrl: eager || src,
    title, artist, cover, duration: Math.round(res.duration || 0) || undefined, bytes: res.bytes, original: res.secure_url,
  };
}

// Files above CHUNK are sent in CHUNK-sized pieces with Cloudinary's chunked upload protocol (plan.md §10.3), so a
// dropped connection costs one piece, not the whole file. Cloudinary needs every piece but the last to be >= 5 MB.
export const CHUNK = 20 * 1024 * 1024;
const RETRY_MS = 3000, CHUNK_TRIES = 3;

/** Byte ranges for a file of `size` bytes, with the Content-Range header each piece carries. */
export function chunkRanges(size, chunk = CHUNK) {
  const out = [];
  for (let start = 0; start < size; start += chunk) {
    const end = Math.min(start + chunk, size) - 1;
    out.push({ start, end, header: `bytes ${start}-${end}/${size}` });
  }
  return out;
}

/** The upload's context string. `visitor` (the audit visitor id) is added only when given (plan.md §10.4). */
export function uploadContext({ title, artist, visitor }) {
  let ctx = `caption=${escapeContext(title)}|alt=${escapeContext(artist)}`;
  if (visitor) ctx += `|visitor=${escapeContext(visitor)}`;
  return ctx;
}

function fields({ title, artist, shared, visitor }) {
  const tags = ["mixtape"];
  if (shared && cfg.allowUploaderShare && cfg.sharedTag) tags.push(cfg.sharedTag);
  const f = { upload_preset: cfg.uploadPreset, tags: tags.join(","), context: uploadContext({ title, artist, visitor }) };
  if (cfg.folder) f.folder = cfg.folder;
  return f;
}

/** One request. Rejects with `network: true` for failures worth retrying, `cancelled: true` on abort. */
function send(body, { headers = {}, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error("Cancelled."), { cancelled: true }));
    const fd = new FormData();
    for (const [k, v] of Object.entries(body)) fd.append(k, v);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `https://api.cloudinary.com/v1_1/${cfg.cloudName}/video/upload`);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); } catch { reject(new Error("Unexpected response from the upload service.")); }
        return;
      }
      let msg = `Upload failed (${xhr.status}).`;
      try { msg = JSON.parse(xhr.responseText).error.message || msg; } catch { /* keep default */ }
      reject(Object.assign(new Error(msg), { network: xhr.status >= 500 }));
    };
    xhr.onerror = () => reject(Object.assign(new Error("Network error during upload."), { network: true }));
    xhr.ontimeout = () => reject(Object.assign(new Error("Upload timed out."), { network: true }));
    xhr.onabort = () => reject(Object.assign(new Error("Cancelled."), { cancelled: true }));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(fd);
  });
}

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("Cancelled."), { cancelled: true })); }, { once: true });
});

/** Sends with up to `tries` attempts; only network failures (and 5xx) are retried, never a 4xx. */
async function withRetry(fn, tries, signal) {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); }
    catch (err) {
      if (!err.network || attempt >= tries) throw err;
      await wait(RETRY_MS, signal);
    }
  }
}

const uploadId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export async function upload(file, { title, artist, shared = false, visitor = audit.isEnabled() ? audit.visitorId() : undefined, onProgress, signal } = {}) {
  const body = fields({ title, artist, shared, visitor });
  if (file.size <= CHUNK) return withRetry(() => send({ ...body, file }, { onProgress, signal }), 2, signal);
  const id = uploadId();
  let res;
  for (const { start, end, header } of chunkRanges(file.size)) {
    const piece = file.slice(start, end + 1);
    const progress = (p) => onProgress?.((start + p * piece.size) / file.size);
    res = await withRetry(
      () => send({ ...body, file: piece }, { headers: { "X-Unique-Upload-Id": id, "Content-Range": header }, onProgress: progress, signal }),
      CHUNK_TRIES, signal);
  }
  return res; // the last piece's response describes the whole file
}

/** True when the upload response describes a video stream and an empty audio stream. Responses without stream details pass. */
export const hasNoAudio = (res) =>
  !res.is_audio && !!res.video && Object.keys(res.video).length > 0 && !!res.audio && Object.keys(res.audio).length === 0;

/** Uploads, persists, and returns the playlist track. */
export async function uploadTrack(file, opts) {
  const res = await upload(file, opts);
  // Uploads are played as audio (the .mp3 rendition), so a silent video would only fail later, at play time.
  if (hasNoAudio(res)) throw new Error("This video has no audio track.");
  const track = await urlTracks.save(toRecord(res, opts));
  // File details are for the audit log only; they are not persisted.
  return { ...track, file: { name: file.name, bytes: file.size, mime: file.type, shared: !!(opts?.shared && cfg.allowUploaderShare && cfg.sharedTag) } };
}

/** Owner-curated public playlist: every Cloudinary resource tagged `sharedTag` (needs "Resource list" enabled in the console). */
export async function loadShared() {
  if (!cfg?.sharedTag) return [];
  try {
    const r = await fetch(`https://res.cloudinary.com/${cfg.cloudName}/video/list/${encodeURIComponent(cfg.sharedTag)}.json`, { cache: "no-cache" });
    if (!r.ok) return [];
    const { resources = [] } = await r.json();
    return resources
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
      .map((res) => {
        const ctx = res.context?.custom ?? res.context ?? {};
        const { src, cover } = deliveryUrls(res.public_id);
        return {
          id: `shared-${res.public_id}`, title: ctx.caption || res.public_id.split("/").pop(), artist: ctx.alt || "Shared",
          src, cover, duration: Math.round(res.duration || 0) || undefined, provider: "cloudinary", externalId: res.public_id, source: "shared",
        };
      });
  } catch { return []; }
}
