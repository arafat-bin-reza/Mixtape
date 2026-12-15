# Music Player

A browser music player with a playlist. Plain HTML, CSS and JavaScript; no build step.

- Plays the demo tracks in this repository.
- **Add files** uploads your audio or video to Mixtape's cloud storage (Cloudinary) and plays it back as audio by URL. Any audio or video format is accepted in the browser; a video is played as audio only, and one with no soundtrack is refused. Cloudinary decides whether it can read a particular format. A fork can limit uploads to given extensions with an optional `allowedFormats` array in `config.json`. A dropped connection is retried once automatically, files over 20 MB are sent in pieces so a drop only resends one piece, and a failed upload can be tried again or kept on your device only. Songs kept only on a device get an upload button in the playlist, and on each visit Mixtape offers to move them to the cloud.
- **Add link** (or just paste a link on the page) plays a direct audio/video URL, or a SoundCloud, YouTube, Vimeo or Spotify track, as audio. Spotify plays through Spotify's own embedded player: you hear the full track if you are logged in to Spotify in that browser, otherwise a 30-second preview, and its volume is set inside the Spotify player. A Spotify album, playlist, podcast or artist link becomes one playlist row that plays through the whole collection; the Now Playing panel names the current item, and Mixtape moves to the next row when the collection ends. Facebook, Instagram and TikTok links and `spotify.link` short links are not supported.
- **YouTube as audio only.** With `playback.hideVideo` set in `config.json` (it currently is), the YouTube player is covered by the track's artwork; it is shown again only if playback has not started after 4 seconds, so you can tap it. With `playback.muteAds` (also set), Mixtape mutes the player while it appears to be showing an ad and offers a "Show player" link so you can press YouTube's Skip button. Ads cannot be skipped or blocked from the page, and the ad detection is a heuristic that has not been checked against live ads. Both options depart from the YouTube API terms, which require a visible player and no interference with ads; remove the `playback` block to get the standard visible player.
- **YouTube without the embed (optional, private use).** If `playback.resolver` points at a running copy of the server in `resolver/`, YouTube links are played as plain audio from that server, with no embedded player, video or ads; a track the server cannot provide falls back to the embed. It is not set in this repository's `config.json`. It extracts streams with `yt-dlp`, which YouTube's terms prohibit; read `resolver/README.md` before using it.

**Live:** `https://arafat-bin-reza.github.io/Mixtape/`

## Run locally

```bash
npm run serve            # http://localhost:8000  (Node static server with range support)
```

The app must be served over HTTP; opening `index.html` from disk will not work.

## Add a song to the repository playlist

1. Put the file in `assets/audio/` (lowercase name, no spaces, e.g. `my-song.mp3`).
2. Push to `main`. The GitHub Action regenerates `data/tracks.json` from the file's tags.
   To do it by hand: `npm install && npm run generate`.

Each bundled song is kept in two places: GitHub Pages and Cloudinary. After generating `tracks.json`, the same workflow runs `scripts/sync-cloudinary.mjs`, which uploads new or changed files to `mixtape/repo/<id>-<hash>` with an MP3 rendition and records the copy as `cloud` in `tracks.json`. It needs the repository secret `CLOUDINARY_URL` (`cloudinary://<api key>:<api secret>@tivkdskh`, under Settings → Secrets and variables → Actions); without it the step does nothing. To re-sync without changing audio, run the workflow by hand (Actions → Generate tracks.json → Run workflow), or locally with `CLOUDINARY_URL=... npm run sync:cloud`. `bundled.primary` in `config.json` picks the copy that plays first (`"cloudinary"`, as now, or `"pages"`); if it fails, the player switches to the other copy and carries on from the same point.

Keep repo audio small (a few demo tracks). Larger libraries can be hosted elsewhere and referenced by `https://` URL in `data/tracks.json` (the host must allow range requests).

## Cloud uploads (Cloudinary)

`config.json` holds only public values: the cloud name and an **unsigned upload preset**. No API key or secret is used by the site; never commit one. To run a fork without Cloudinary, set `cloudName` to `""` and Add files will store on the device only.

Owner setup for the upload preset is in `plan.md` §10.6. The public playlist (tracks tagged `mixtape-public`) only appears if "Resource list" is enabled in the Cloudinary console.

Uploads are kept in Cloudinary even if you remove them from your playlist; only the owner can delete them, from the admin console (`collector/README.md`).

If you believe something uploaded here infringes your rights, open an issue on this repository and it will be removed.

## Privacy

- **Usage log.** When `audit.endpoint` is set in `config.json`, Mixtape keeps a usage log that only the site owner can read: each visit's IP address, approximate location (from Cloudflare) and browser/device details; the links and files a visitor adds (file names and details, never the audio of device-only files), and, on files uploaded to Cloudinary, the visitor id as part of the file's description; and what is played, for how long, and whether it finished. The Privacy link at the bottom of the page explains this and shows the visitor id. A notice saying the same is shown on the first visit unless `audit.notice` is `false` in `config.json` (it currently is). The Privacy link itself is hidden when `audit.privacyLink` is `false` (it currently is), so on the live site neither is shown.
- **Where and how long.** The log is stored in a Cloudflare D1 database behind the Worker in `collector/`. Sessions and events are deleted after 365 days. The catalogue of links is kept, with the IP address and visitor id removed at the same age.
- **Deletion.** Open an issue on this repository and quote the visitor id from the Privacy panel; the owner removes that visitor's records.
- **Other services.** Uploaded files are stored by Cloudinary and can be played by anyone who has the URL. YouTube, SoundCloud, Vimeo and Spotify players load from those services under their own policies. Settings and the personal playlist stay in the browser.

To run a fork without the usage log, leave `audit.endpoint` empty. Collector deployment, the owner's admin pages (the token page and the console with Google sign-in) and the queries for reading the log are in `collector/README.md`.

## Keyboard shortcuts

Space play/pause · ←/→ seek 5 s · ↑/↓ volume · N next · P previous · M mute · Ctrl/Cmd+V paste a link

## Deploy

Settings → Pages → Deploy from a branch → `main` / root.

## Tests

```bash
npm install
npx playwright install chromium   # once
npm test                          # unit tests (node --test) then Playwright
npm run test:unit                 # unit tests only
npx playwright test -g "YouTube"  # one browser test by title
```

Browser tests stub `config.json`, Cloudinary, the audit collector and the YouTube SDK, so they never touch the network.

## Credits

The demo tracks in `assets/audio/` are OST recordings; see `business_document.md` for licensing notes.
