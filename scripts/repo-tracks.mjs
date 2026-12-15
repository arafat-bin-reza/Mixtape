// Helpers shared by generate-tracks.mjs and sync-cloudinary.mjs (plan.md §3.1, §3.2). No side effects on import,
// so tests/unit/sync-cloudinary.test.js can load them.
import { createHash } from "node:crypto";

/** First 12 hex characters of the SHA-256 of a file's bytes. */
export const shortSha = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 12);

/**
 * Returns the freshly generated track with `sha` set, carrying the previous `cloud` field over only when the file
 * is unchanged. A replaced file loses `cloud` until the sync step uploads the new version.
 */
export function carryCloud(track, sha, saved) {
  const out = { ...track, sha };
  if (saved?.cloud?.publicId && saved.cloud.sha === sha) out.cloud = { publicId: saved.cloud.publicId, sha };
  return out;
}
