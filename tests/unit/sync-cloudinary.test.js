import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseCloudinaryUrl, sign, uploadParams, syncTracks } from "../../scripts/sync-cloudinary.mjs";
import { shortSha, carryCloud } from "../../scripts/repo-tracks.mjs";

const creds = { apiKey: "123", apiSecret: "abcd", cloudName: "demo" };
const bytes = Buffer.from("fake audio");
const sha = shortSha(bytes);
const repo = (over) => ({ id: "majboor", title: "Majboor", artist: "A|B", src: "assets/audio/majboor.wav", source: "repo", ...over });

test("parseCloudinaryUrl reads key, secret and cloud, and refuses anything else", () => {
  assert.deepEqual(parseCloudinaryUrl("cloudinary://123:ab%2Fcd@demo"), { apiKey: "123", apiSecret: "ab/cd", cloudName: "demo" });
  for (const bad of [undefined, "", "https://123:abc@demo", "cloudinary://123@demo", "nonsense"]) assert.equal(parseCloudinaryUrl(bad), null, String(bad));
});

test("sign follows Cloudinary's rules: sorted, excluded keys dropped, secret appended, SHA-1", () => {
  const params = { timestamp: "1315060510", public_id: "sample_image", eager: "w_400,h_300,c_pad|w_260,h_200,c_crop", file: "x", api_key: "k", resource_type: "video" };
  // The worked example from Cloudinary's signature documentation.
  const expected = createHash("sha1").update("eager=w_400,h_300,c_pad|w_260,h_200,c_crop&public_id=sample_image&timestamp=1315060510abcd").digest("hex");
  assert.equal(sign(params, "abcd"), expected);
});

test("uploadParams uses an immutable public id, the repo tag and never the shared tag", () => {
  const p = uploadParams(repo(), sha, 1000);
  assert.equal(p.public_id, `mixtape/repo/majboor-${sha}`);
  assert.equal(p.tags, "mixtape,mixtape-repo");
  assert.ok(!p.tags.includes("mixtape-public"));
  assert.equal(p.context, "caption=Majboor|alt=A\\|B");
  assert.equal(p.eager, "f_mp3,br_192k");
  assert.equal(p.eager_async, "true");
  assert.equal(p.timestamp, "1000");
});

test("syncTracks uploads changed files, skips unchanged ones and leaves other tracks alone", async () => {
  const calls = [];
  const fetch = async (url, { body }) => {
    calls.push({ url, body });
    return new Response(JSON.stringify({ public_id: body.get("public_id") }), { status: 200 });
  };
  const tracks = [
    repo(),
    repo({ id: "same", cloud: { publicId: `mixtape/repo/same-${sha}`, sha } }),
    { id: "url-x", source: "url" },
  ];
  const r = await syncTracks(tracks, { creds, readBytes: async () => bytes, fetch, log: () => {} });
  assert.equal(r.uploaded, 1);
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.failed, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.cloudinary.com/v1_1/demo/video/upload");
  const body = calls[0].body;
  assert.equal(body.get("tags"), "mixtape,mixtape-repo");
  assert.equal(body.get("api_key"), "123");
  assert.match(body.get("signature"), /^[0-9a-f]{40}$/);
  assert.equal(body.get("api_secret"), null);
  assert.ok(body.get("file") instanceof Blob);
  assert.deepEqual(r.tracks[0].cloud, { publicId: `mixtape/repo/majboor-${sha}`, sha });
  assert.equal(r.tracks[1].cloud.publicId, `mixtape/repo/same-${sha}`);
  assert.deepEqual(r.tracks[2], { id: "url-x", source: "url" });
  assert.equal(tracks[0].cloud, undefined, "input not mutated");
});

test("syncTracks reports a failed upload and drops a stale cloud copy", async () => {
  const fetch = async () => new Response(JSON.stringify({ error: { message: "Invalid Signature" } }), { status: 401 });
  const r = await syncTracks([repo({ cloud: { publicId: "mixtape/repo/majboor-old", sha: "old" } })], { creds, readBytes: async () => bytes, fetch });
  assert.equal(r.uploaded, 0);
  assert.deepEqual(r.failed, [{ id: "majboor", message: "Invalid Signature" }]);
  assert.equal(r.tracks[0].cloud, undefined);
  assert.equal(r.tracks[0].sha, sha);
});

test("the script exits cleanly without CLOUDINARY_URL", async () => {
  const { execFile } = await import("node:child_process");
  const env = { ...process.env };
  delete env.CLOUDINARY_URL;
  const out = await new Promise((resolve, reject) =>
    execFile(process.execPath, ["scripts/sync-cloudinary.mjs"], { env }, (err, stdout) => (err ? reject(err) : resolve(stdout))));
  assert.match(out, /skipping the Cloudinary sync/);
});

test("carryCloud keeps the cloud copy only for an unchanged file", () => {
  const saved = { id: "majboor", cloud: { publicId: "mixtape/repo/majboor-aaa", sha: "aaa" } };
  assert.deepEqual(carryCloud({ id: "majboor" }, "aaa", saved), { id: "majboor", sha: "aaa", cloud: { publicId: "mixtape/repo/majboor-aaa", sha: "aaa" } });
  assert.deepEqual(carryCloud({ id: "majboor" }, "bbb", saved), { id: "majboor", sha: "bbb" });
  assert.deepEqual(carryCloud({ id: "new" }, "ccc", undefined), { id: "new", sha: "ccc" });
});
