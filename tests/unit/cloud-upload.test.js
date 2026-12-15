import { test } from "node:test";
import assert from "node:assert/strict";
import { configure, isEnabled, validate, toRecord, deliveryUrls, hasNoAudio, withMirror } from "../../js/cloud-upload.js";

test("withMirror puts the primary copy in src and the other in mirror", () => {
  const t = { id: "majboor", src: "assets/audio/majboor.wav", source: "repo", cloud: { publicId: "mixtape/repo/majboor-abc", sha: "abc" } };
  const cdn = "https://res.cloudinary.com/tivkdskh/video/upload/mixtape/repo/majboor-abc.mp3";
  configure({ cloudName: "tivkdskh" });
  assert.deepEqual(withMirror(t, "cloudinary"), { ...t, src: cdn, mirror: "assets/audio/majboor.wav" });
  assert.deepEqual(withMirror(t, "pages"), { ...t, mirror: cdn });
  assert.deepEqual(withMirror(t), { ...t, mirror: cdn });
  const { cloud, ...noCloud } = t;
  assert.equal(withMirror(noCloud, "cloudinary"), noCloud);
  configure({ cloudName: "" });
  assert.equal(withMirror(t, "cloudinary"), t);
});

test("configure is off without a cloud name", () => {
  configure(undefined);
  assert.equal(isEnabled(), false);
  configure({ cloudName: "" });
  assert.equal(isEnabled(), false);
  assert.match(validate({ name: "a.mp3", size: 1 }), /not configured/);
});

test("validate accepts any audio or video file and enforces size", () => {
  configure({ cloudName: "tivkdskh", maxBytes: 1000 });
  for (const name of ["song.MP3", "voice.amr", "take.aiff", "clip.mkv", "old.AVI"]) assert.equal(validate({ name, size: 999 }), null, name);
  assert.equal(validate({ name: "recording", type: "audio/x-whatever", size: 1 }), null);
  assert.equal(validate({ name: "clip", type: "video/x-matroska", size: 1 }), null);
  assert.match(validate({ name: "notes.txt", size: 1 }), /not an audio or video file/);
  assert.match(validate({ name: "photo.png", type: "image/png", size: 1 }), /not an audio or video file/);
  assert.match(validate({ name: "song.mp3", size: 1001 }), /larger than/);
});

test("allowedFormats is an optional restriction", () => {
  configure({ cloudName: "tivkdskh", allowedFormats: ["mp3"] });
  assert.equal(validate({ name: "song.mp3", size: 1 }), null);
  assert.match(validate({ name: "clip.mkv", size: 1 }), /not a supported format \(mp3\)/);
});

test("hasNoAudio only flags a video whose audio stream is empty", () => {
  assert.equal(hasNoAudio({ public_id: "x" }), false);
  assert.equal(hasNoAudio({ is_audio: true, audio: { codec: "mp3" }, video: {} }), false);
  assert.equal(hasNoAudio({ is_audio: false, audio: { codec: "aac" }, video: { codec: "h264" } }), false);
  assert.equal(hasNoAudio({ is_audio: false, audio: {}, video: { codec: "h264" } }), true);
});

test("delivery urls and record mapping", () => {
  configure({ cloudName: "tivkdskh" });
  const { src, cover } = deliveryUrls("mixtape/abc123");
  assert.equal(src, "https://res.cloudinary.com/tivkdskh/video/upload/mixtape/abc123.mp3");
  assert.match(cover, /^https:\/\/res\.cloudinary\.com\/tivkdskh\/video\/upload\/fl_waveform,.*\/mixtape\/abc123\.png$/);

  const rec = toRecord({ public_id: "mixtape/abc123", duration: 159.4, bytes: 10, secure_url: "https://res.cloudinary.com/tivkdskh/video/upload/v1/mixtape/abc123.mp4" }, { title: "T", artist: "A" });
  assert.equal(rec.id, "cloud-mixtape/abc123");
  assert.equal(rec.provider, "cloudinary");
  assert.equal(rec.canonicalUrl, src);
  assert.equal(rec.duration, 159);

  const eager = toRecord({ public_id: "x", eager: [{ secure_url: "https://res.cloudinary.com/tivkdskh/video/upload/f_mp3/x.mp3" }] }, { title: "T", artist: "A" });
  assert.equal(eager.canonicalUrl, "https://res.cloudinary.com/tivkdskh/video/upload/f_mp3/x.mp3");
  assert.equal(eager.duration, undefined);
});

test("chunkRanges splits a 45 MB file into 20 MB pieces with consecutive Content-Range headers", async () => {
  const { chunkRanges, CHUNK } = await import("../../js/cloud-upload.js");
  const size = 45 * 1024 * 1024;
  const r = chunkRanges(size);
  assert.equal(CHUNK, 20 * 1024 * 1024);
  assert.deepEqual(r.map((c) => c.header), [
    `bytes 0-${CHUNK - 1}/${size}`,
    `bytes ${CHUNK}-${2 * CHUNK - 1}/${size}`,
    `bytes ${2 * CHUNK}-${size - 1}/${size}`,
  ]);
  assert.deepEqual(chunkRanges(10, 4).map((c) => [c.start, c.end]), [[0, 3], [4, 7], [8, 9]]);
  assert.deepEqual(chunkRanges(4, 4).map((c) => c.header), ["bytes 0-3/4"]);
});

test("uploadContext adds the visitor only when one is given and keeps escaping", async () => {
  const { uploadContext } = await import("../../js/cloud-upload.js");
  assert.equal(uploadContext({ title: "a|b", artist: "c=d" }), "caption=a\\|b|alt=c\\=d");
  assert.equal(uploadContext({ title: "T", artist: "A", visitor: "v-123" }), "caption=T|alt=A|visitor=v-123");
  assert.ok(!uploadContext({ title: "T", artist: "A", visitor: undefined }).includes("visitor"));
});
