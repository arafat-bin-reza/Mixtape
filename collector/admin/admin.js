// Mixtape admin console (plan.md §17.3). No framework, no build step.
// Everything in the log is visitor-supplied: values are only ever written with textContent or as attribute values,
// never as HTML. Charts are SVG built with createElementNS.

const $ = (id) => document.getElementById(id);
const SVG = "http://www.w3.org/2000/svg";
const SHARED_TAG = "mixtape-public";
const CHUNK = 20 * 1024 * 1024;
const PAGE = 50;

/** el("td", { class: "num", title: "x" }, "text", child) — strings become text nodes. */
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e[k] = v;
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}
function svg(tag, attrs = {}, ...kids) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  for (const k of kids) e.append(k instanceof Node ? k : String(k));
  return e;
}

let statusTimer;
function status(msg) {
  $("status").textContent = msg;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => ($("status").textContent = ""), 5000);
}

// ---------- API ----------

class Unauthorized extends Error {}

async function api(path, { method = "GET", body } = {}) {
  const r = await fetch(`/api/${path}`, {
    method, credentials: "same-origin",
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) { showSignIn(); throw new Unauthorized("Signed out"); }
  if (!r.ok) throw new Error((await r.text().catch(() => "")) || `HTTP ${r.status}`);
  return r.status === 204 ? null : r.json();
}

/** Query string with the header's date range plus extra parameters (empty values dropped). */
function qs(extra = {}, { range = true } = {}) {
  const p = new URLSearchParams();
  if (range) {
    if ($("from").value) p.set("from", $("from").value);
    if ($("to").value) p.set("to", $("to").value);
  }
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== "") p.set(k, v);
  return p.toString();
}

// ---------- Formatting ----------

const fmtTime = (ms) => (typeof ms === "number" ? new Date(ms).toLocaleString() : "");
const utc = (ms) => (typeof ms === "number" ? new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC") : "");
function fmtDur(sec) {
  sec = Math.round(Number(sec) || 0);
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return `${Math.floor(sec / 60)} min ${sec % 60} s`;
  return `${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min`;
}
const fmtBytes = (n) => (typeof n !== "number" ? "" : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const timeCell = (ms) => el("td", { title: utc(ms) }, fmtTime(ms));
const detailOf = (row) => { try { return JSON.parse(row.detail || "{}") || {}; } catch { return {}; } };

/**
 * cols: [{ key, label, fmt?(value,row) -> string|Node, num? }]. Without cols, every column except *_utc is shown.
 * Keys ending in _at are shown as local times with UTC in a tooltip.
 */
function table(rows, cols, { onRow, empty = "Nothing in this range." } = {}) {
  if (!rows.length) return el("p", { class: "empty" }, empty);
  cols ??= Object.keys(rows[0]).filter((k) => !k.endsWith("_utc") && k !== "detail").map((key) => ({ key }));
  const head = el("tr", {}, cols.map((c) => el("th", {}, c.label ?? c.key.replace(/_/g, " "))));
  const body = rows.map((r) => {
    const tr = el("tr", { class: onRow ? "click" : null, tabindex: onRow ? 0 : null }, cols.map((c) => {
      const v = r[c.key];
      if (c.fmt) { const out = c.fmt(v, r); return out instanceof Node && out.tagName === "TD" ? out : el("td", { class: c.num ? "num" : null }, out ?? ""); }
      if (/_at$/.test(c.key) && typeof v === "number") return timeCell(v);
      return el("td", { class: c.num || typeof v === "number" ? "num" : null, title: typeof v === "string" && v.length > 40 ? v : null }, v ?? "");
    }));
    if (onRow) { tr.onclick = () => onRow(r); tr.onkeydown = (e) => { if (e.key === "Enter") onRow(r); }; }
    return tr;
  });
  return el("div", { class: "wrap" }, el("table", {}, el("thead", {}, head), el("tbody", {}, body)));
}

/** Daily line chart. series: [{ key, label, color }]. */
function chart(rows, series) {
  if (!rows.length) return el("p", { class: "empty" }, "No activity in this range.");
  const W = 800, H = 220, L = 40, R = 10, T = 10, B = 24;
  const max = Math.max(1, ...rows.flatMap((r) => series.map((s) => Number(r[s.key]) || 0)));
  const x = (i) => L + (rows.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (rows.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const g = svg("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Daily ${series.map((s) => s.label).join(" and ")}` });
  for (const v of [0, max / 2, max]) {
    g.append(svg("line", { class: "grid", x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    g.append(svg("text", { x: L - 4, y: y(v) + 3, "text-anchor": "end" }, String(Math.round(v))));
  }
  g.append(svg("text", { x: L, y: H - 6 }, rows[0].day));
  if (rows.length > 1) g.append(svg("text", { x: W - R, y: H - 6, "text-anchor": "end" }, rows[rows.length - 1].day));
  for (const s of series) {
    const pts = rows.map((r, i) => `${x(i)},${y(Number(r[s.key]) || 0)}`).join(" ");
    g.append(svg("polyline", { points: pts, fill: "none", stroke: s.color, "stroke-width": 2 }));
    rows.forEach((r, i) => {
      const dot = svg("circle", { cx: x(i), cy: y(Number(r[s.key]) || 0), r: 2.5, fill: s.color });
      dot.append(svg("title", {}, `${r.day}: ${r[s.key] ?? 0} ${s.label}`));
      g.append(dot);
    });
  }
  const legend = el("div", { class: "legend" }, series.map((s) => { const i = el("i"); i.style.background = s.color; return el("span", {}, i, s.label); }));
  return el("div", {}, g, legend);
}

// ---------- Navigation ----------

let tab = "overview", params = {};

function go(name, p = {}, push = true) {
  tab = name; params = p;
  if (push) history.pushState(null, "", `?${new URLSearchParams({ tab: name, ...p })}`);
  render();
}

function fromUrl() {
  const q = new URLSearchParams(location.search);
  tab = q.get("visitor") ? "visitor" : q.get("tab") || "overview";
  params = Object.fromEntries([...q].filter(([k]) => k !== "tab"));
}

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  for (const b of document.querySelectorAll("#tabs button")) {
    const current = b.dataset.tab === tab || (tab === "visitor" && b.dataset.tab === "visitors");
    current ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current");
  }
  const view = $("view");
  view.replaceChildren(el("p", { class: "loading" }, "Loading…"));
  const out = el("div");
  try {
    await (TABS[tab] || TABS.overview)(out);
    if (seq === renderSeq) view.replaceChildren(out);
  } catch (err) {
    if (err instanceof Unauthorized || seq !== renderSeq) return;
    view.replaceChildren(el("p", { class: "err" }, err.message || String(err)));
  }
}

// ---------- Tabs ----------

const TABS = {};

TABS.overview = async (out) => {
  const [[t = {}], daily, top, longest, ...breakdowns] = await Promise.all([
    api(`report/overview?${qs()}`),
    api(`report/daily?${qs()}`),
    api(`report/top?${qs({ sort: "plays", limit: 10 })}`),
    api(`report/top?${qs({ sort: "listened", limit: 10 })}`),
    ...["provider", "country", "device_type", "browser"].map((by) => api(`report/breakdown?${qs({ by })}`)),
  ]);
  const tile = (value, label, target, p) => el("button", { type: "button", class: "tile", "data-stat": label, onclick: () => go(target, p) }, el("b", {}, value ?? 0), el("span", {}, label));
  out.append(
    el("div", { class: "tiles", id: "totals" },
      tile(t.visitors, "visitors", "visitors"),
      tile(t.new_visitors, "new visitors", "visitors", { sort: "first_seen" }),
      tile(t.sessions, "sessions", "visitors", { sort: "sessions" }),
      tile(t.plays, "plays", "activity", { type: "play_start" }),
      tile(t.listening_hours, "listening hours", "songs", { sort: "listened" }),
      tile(t.songs_added, "songs added", "activity", { type: "track_add" }),
      tile(t.uploads, "uploads", "uploads"),
      tile(t.play_errors, "play errors", "errors")),
    el("h2", {}, "Visitors and plays per day"),
    chart(daily, [{ key: "visitors", label: "visitors", color: "#3b5bdb" }, { key: "plays", label: "plays", color: "#e8590c" }]),
  );
  const songCols = (key, label, fmt) => [{ key: "title" }, { key: "artist" }, { key, label, num: true, fmt }];
  const toSong = (r) => go("songs", { track: r.track_id });
  out.append(el("div", { class: "grid2" },
    el("section", {}, el("h2", {}, "Top songs by plays"), table(top, songCols("play_count", "plays"), { onRow: toSong })),
    el("section", {}, el("h2", {}, "Top songs by listening time"), table(longest, songCols("listened_sec", "listened", fmtDur), { onRow: toSong }))));
  const names = ["Provider (plays)", "Country", "Device type", "Browser"];
  out.append(el("div", { class: "grid2" }, breakdowns.map((rows, i) => el("section", {}, el("h2", {}, names[i]), table(rows)))));
};

TABS.visitors = async (out) => {
  const sort = params.sort || "last_seen", offset = Number(params.offset) || 0;
  const rows = await api(`report/people?${qs({ sort, limit: PAGE, offset, country: params.country })}`);
  const select = el("select", { id: "visitor-sort", onchange: () => go("visitors", { ...params, sort: select.value, offset: 0 }) },
    [["last_seen", "Last seen"], ["first_seen", "First seen"], ["sessions", "Sessions"], ["listened", "Listening time"], ["added", "Songs added"]]
      .map(([v, l]) => el("option", { value: v, selected: v === sort }, l)));
  out.append(
    el("div", { class: "filters" }, el("label", {}, "Sort by", select)),
    table(rows, [
      { key: "visitor_id", label: "visitor" }, { key: "first_seen_at", label: "first seen" }, { key: "last_seen_at", label: "last seen" },
      { key: "sessions", num: true }, { key: "listened_sec", label: "listened", fmt: fmtDur, num: true }, { key: "songs_added", label: "songs added", num: true },
      { key: "country" }, { key: "city" }, { key: "browser" }, { key: "os" }, { key: "device_type", label: "device" }, { key: "ips", num: true },
    ], { onRow: (r) => go("visitor", { visitor: r.visitor_id }) }),
    el("div", { class: "pager" },
      el("button", { type: "button", disabled: offset === 0, onclick: () => go("visitors", { ...params, offset: Math.max(0, offset - PAGE) }) }, "Previous"),
      el("span", {}, `${offset + 1}–${offset + rows.length}`),
      el("button", { type: "button", disabled: rows.length < PAGE, onclick: () => go("visitors", { ...params, offset: offset + PAGE }) }, "Next")),
  );
};

function describeEvent(e) {
  const d = detailOf(e), t = e.title ? `“${e.title}”` : e.track_id;
  switch (e.type) {
    case "session_start": return "Opened Mixtape";
    case "track_add": return `Added ${t}${d.provider ? ` (${d.provider})` : ""}${d.fileName ? `, file ${d.fileName}` : ""}`;
    case "track_remove": return `Removed ${t}`;
    case "play_start": return `Started ${t}`;
    case "play_end": return `Played ${t} for ${fmtDur(e.listened_sec)} (${e.reason || "?"})${d.host ? ` from ${d.host}` : ""}`;
    case "play_error": return `Couldn't play ${t}${d.message ? `: ${d.message}` : ""}`;
    case "collection_item": return `Collection item ${d.title ? `“${d.title}”` : d.itemUri || ""} in ${t}`;
    default: return `${e.type} ${t || ""}`;
  }
}

TABS.visitor = async (out) => {
  const id = params.visitor;
  const [[p], events] = await Promise.all([api(`report/visitor?${qs({ visitor: id }, { range: false })}`), api(`report/timeline?${qs({ visitor: id, limit: 5000 }, { range: false })}`)]);
  out.append(el("p", {}, el("button", { type: "button", onclick: () => go("visitors") }, "← Visitors")));
  if (!p) { out.append(el("p", { class: "empty" }, "No data for this visitor.")); return; }
  const row = (k, v) => [el("dt", {}, k), el("dd", {}, v ?? "")];
  out.append(
    el("h2", {}, `Visitor ${id}`),
    el("dl", { class: "profile", id: "profile" },
      row("First seen", el("span", { title: utc(p.first_seen_at) }, fmtTime(p.first_seen_at))),
      row("Last seen", el("span", { title: utc(p.last_seen_at) }, fmtTime(p.last_seen_at))),
      row("Sessions", p.sessions), row("Events", p.events), row("Plays", p.plays), row("Listening time", fmtDur(p.listened_sec)),
      row("Songs added", p.songs_added), row("Play errors", p.play_errors), row("IP addresses", p.ips), row("Locations", p.locations),
      row("Devices", p.devices), row("Top songs", p.top_songs)),
  );
  const erase = el("button", { type: "button", class: "danger", id: "erase", onclick: async () => {
    if (!confirm(`Erase visitor ${id}? This permanently deletes ${p.sessions} sessions and ${p.events} events.`)) return;
    const r = await api(`visitors/${encodeURIComponent(id)}`, { method: "DELETE" });
    status(`Erased ${r.events} events and ${r.sessions} sessions.`);
    go("visitors");
  } }, "Erase this visitor");
  out.append(el("div", { class: "actions" },
    el("a", { href: `/api/report/timeline?${qs({ visitor: id, limit: 5000, format: "csv" }, { range: false })}`, download: "" }, "Download events (CSV)"), erase));

  const sessions = new Map();
  for (const e of events) {
    if (!sessions.has(e.session_id)) sessions.set(e.session_id, { first: e, events: [] });
    sessions.get(e.session_id).events.push(e);
  }
  out.append(el("h2", {}, "Timeline"));
  for (const { first: s, events: list } of sessions.values()) {
    const where = [s.city, s.country].filter(Boolean).join(", ");
    const device = [s.browser, s.os && `on ${s.os}`, s.device_type && `(${s.device_type})`, s.device_model].filter(Boolean).join(" ");
    out.append(el("article", { class: "session", "data-session": s.session_id },
      el("h3", { title: utc(s.session_started_at) }, `${fmtTime(s.session_started_at)} · ${device || "unknown device"} · ${where || "unknown location"} · ${s.ip}`),
      el("ol", {}, list.map((e) => el("li", {}, el("small", { title: utc(e.received_at) }, new Date(e.received_at).toLocaleTimeString()), " ", describeEvent(e))))));
  }
};

const TYPES = ["", "session_start", "track_add", "track_remove", "play_start", "play_end", "play_error", "collection_item"];

TABS.activity = async (out) => {
  const f = { type: params.type || "", provider: params.provider || "", ip: params.ip || "", visitor: params.visitor_filter || "", track: params.track || "", q: params.q || "" };
  const input = (name, label) => el("label", {}, label, el("input", { name, value: f[name] }));
  const form = el("form", { class: "filters", id: "activity-filters" },
    el("label", {}, "Type", el("select", { name: "type" }, TYPES.map((t) => el("option", { value: t, selected: t === f.type }, t || "any")))),
    input("provider", "Provider"), input("ip", "IP"), input("visitor", "Visitor"), input("track", "Track id"), input("q", "Title or artist"),
    el("button", { type: "submit" }, "Apply"));
  form.onsubmit = (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(form));
    go("activity", { type: v.type, provider: v.provider, ip: v.ip, visitor_filter: v.visitor, track: v.track, q: v.q });
  };
  const filters = { ...f };
  const cols = [
    { key: "received_at", label: "time" }, { key: "type" }, { key: "title" }, { key: "artist" }, { key: "provider" },
    { key: "listened_sec", label: "listened", fmt: (v) => (v == null ? "" : fmtDur(v)), num: true }, { key: "reason" }, { key: "message" },
    { key: "visitor_id", label: "visitor", fmt: (v) => el("td", {}, el("a", { href: `?tab=visitor&visitor=${encodeURIComponent(v)}`, onclick: (e) => { e.preventDefault(); go("visitor", { visitor: v }); } }, v)) },
    { key: "ip" },
  ];
  const holder = el("div");
  const more = el("button", { type: "button", id: "more" }, "Load more");
  let rows = [];
  const load = async () => {
    const last = rows[rows.length - 1];
    const page = await api(`report/log?${qs({ ...filters, limit: PAGE, before: last ? `${last.received_at},${last.id}` : "" })}`);
    rows = rows.concat(page);
    holder.replaceChildren(table(rows, cols));
    more.hidden = page.length < PAGE;
  };
  more.onclick = () => load().catch((e) => status(e.message));
  await load();
  out.append(form, holder, el("div", { class: "pager" }, more,
    el("a", { href: `/api/report/log?${qs({ ...filters, limit: 5000, format: "csv" })}`, download: "" }, "Download filtered events (CSV)")));
};

TABS.songs = async (out) => {
  const sort = params.sort || "plays";
  const rows = await api(`report/top?${qs({ sort, limit: 500 })}`);
  const select = el("select", { onchange: () => go("songs", { sort: select.value }) },
    [["plays", "Plays"], ["listened", "Listening time"], ["adds", "Adds"]].map(([v, l]) => el("option", { value: v, selected: v === sort }, l)));
  const detail = el("div", { id: "song-detail" });
  const open = async (r) => {
    detail.replaceChildren(el("p", {}, "Loading…"));
    const [daily, plays] = await Promise.all([
      api(`report/song-daily?${qs({ track: r.track_id })}`), api(`report/plays?${qs({ track: r.track_id, limit: 500 })}`),
    ]);
    const total = daily.reduce((n, d) => n + (d.plays || 0), 0), ended = daily.reduce((n, d) => n + (d.ended || 0), 0);
    detail.replaceChildren(
      el("h2", {}, `${r.title || r.track_id}${r.artist ? ` · ${r.artist}` : ""}`),
      el("p", { id: "completion" }, total ? `Completion rate: ${Math.round((100 * ended) / total)}% (${ended} of ${total} plays played to the end)` : "No finished plays in this range."),
      chart(daily, [{ key: "plays", label: "plays", color: "#e8590c" }]),
      el("h2", {}, "Who played it"),
      table(plays, null, { onRow: (p) => go("visitor", { visitor: p.visitor_id }) }));
  };
  out.append(el("div", { class: "filters" }, el("label", {}, "Sort by", select)),
    table(rows, [
      { key: "title" }, { key: "artist" }, { key: "provider" }, { key: "play_count", label: "plays", num: true },
      { key: "add_count", label: "adds", num: true }, { key: "listened_sec", label: "listened", fmt: fmtDur, num: true }, { key: "last_seen_at", label: "last seen" },
    ], { onRow: (r) => open(r).catch((e) => status(e.message)) }),
    detail);
  if (params.track) {
    const r = rows.find((x) => x.track_id === params.track) || { track_id: params.track };
    await open(r);
  }
};

TABS.uploads = async (out) => {
  const [rows, cloud] = await Promise.all([api(`report/uploads?${qs()}`), api("uploads/cloud").catch((e) => ({ error: e.message }))]);
  const live = new Map((cloud.resources || []).map((r) => [r.public_id, r]));
  if (cloud.error) out.append(el("p", { class: "err" }, `Cloudinary is not reachable from the console (${cloud.error}). Sharing and deleting are unavailable.`));
  const actionCell = (r) => {
    const res = live.get(r.public_id);
    if (cloud.error || !r.public_id) return el("td");
    if (!res) return el("td", {}, "Deleted");
    const shared = res.tags.includes(SHARED_TAG);
    const enc = encodeURIComponent(r.public_id);
    const share = el("button", { type: "button", class: "share", onclick: async () => {
      if (!confirm(shared ? `Remove "${r.title || r.public_id}" from the shared playlist?` : `Add "${r.title || r.public_id}" to the shared playlist that every visitor sees?`)) return;
      await api(`uploads/${enc}/share`, { method: "POST", body: { shared: !shared } });
      status(shared ? "No longer shared." : "Shared with everyone.");
      render();
    } }, shared ? "Stop sharing" : "Share with everyone");
    const del = el("button", { type: "button", class: "danger delete", onclick: async () => {
      if (!confirm(`Delete "${r.title || r.public_id}" from Cloudinary? This cannot be undone.`)) return;
      await api(`uploads/${enc}`, { method: "DELETE" });
      status("Deleted from Cloudinary.");
      render();
    } }, "Delete from Cloudinary");
    return el("td", {}, share, " ", del);
  };
  out.append(table(rows, [
    { key: "at", label: "when", fmt: (v) => timeCell(v) }, { key: "origin", label: "by" }, { key: "title" }, { key: "artist" },
    { key: "file_name", label: "file" }, { key: "bytes", label: "size", fmt: fmtBytes, num: true }, { key: "mime", label: "type" },
    { key: "uploader", fmt: (v, r) => (r.origin === "visitor" ? el("td", {}, el("a", { href: `?tab=visitor&visitor=${encodeURIComponent(v)}`, onclick: (e) => { e.preventDefault(); go("visitor", { visitor: v }); } }, v)) : v) },
    { key: "public_id", label: "preview", fmt: (v) => (cloud.cloudName && v && live.has(v) ? el("td", {}, el("audio", { controls: true, preload: "none", src: `https://res.cloudinary.com/${cloud.cloudName}/video/upload/${v}.mp3` })) : "") },
    { key: "actions", label: "", fmt: (_, r) => actionCell(r) },
  ], { empty: "No uploads in this range." }));
};

/** "Artist - Title.mp3" → { artist, title }, like the site's upload dialog. */
function describeName(name) {
  const base = name.replace(/\.[a-z0-9]{1,5}$/i, "").replace(/_+/g, " ").trim();
  const [a, ...rest] = base.split(" - ");
  return rest.length ? { artist: a.trim(), title: rest.join(" - ").trim() } : { artist: "", title: base };
}

function sendToCloudinary(body, { cloudName, headers = {}, onProgress }) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(body)) fd.append(k, v);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `https://api.cloudinary.com/v1_1/${cloudName}/video/upload`);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    xhr.onload = () => {
      let res = null;
      try { res = JSON.parse(xhr.responseText); } catch { /* below */ }
      if (xhr.status >= 200 && xhr.status < 300 && res) resolve(res);
      else reject(new Error(res?.error?.message || `Upload failed (${xhr.status}).`));
    };
    xhr.onerror = () => reject(new Error("Network error during upload."));
    xhr.send(fd);
  });
}

/** Signed upload straight to Cloudinary (§17.6): the signed fields are posted unchanged; large files go in chunks. */
async function uploadSigned(file, sig, onProgress) {
  const body = { ...sig.params, api_key: sig.apiKey };
  if (file.size <= CHUNK) return sendToCloudinary({ ...body, file }, { cloudName: sig.cloudName, onProgress });
  const id = crypto.randomUUID();
  let res;
  for (let start = 0; start < file.size; start += CHUNK) {
    const end = Math.min(start + CHUNK, file.size) - 1, piece = file.slice(start, end + 1);
    res = await sendToCloudinary({ ...body, file: piece }, {
      cloudName: sig.cloudName, headers: { "X-Unique-Upload-Id": id, "Content-Range": `bytes ${start}-${end}/${file.size}` },
      onProgress: (p) => onProgress((start + p * piece.size) / file.size),
    });
  }
  return res;
}

TABS.upload = async (out) => {
  const list = el("div", { id: "upload-rows" });
  const go_ = el("button", { type: "button", id: "upload-go", disabled: true }, "Upload to the shared playlist");
  const picker = el("input", { type: "file", id: "upload-files", multiple: true, accept: "audio/*,video/*" });
  let items = [];
  picker.onchange = () => {
    items = [...picker.files].map((file) => {
      const d = describeName(file.name);
      const title = el("input", { class: "up-title", value: d.title, "aria-label": `Title for ${file.name}` });
      const artist = el("input", { class: "up-artist", value: d.artist, "aria-label": `Artist for ${file.name}` });
      const prog = el("progress", { max: 1, value: 0 });
      const state = el("span", { class: "up-status" }, fmtBytes(file.size));
      list.append(el("div", { class: "up-row" }, el("span", {}, file.name), title, artist, el("span", {}, prog, " ", state)));
      return { file, title, artist, prog, state, done: false };
    });
    go_.disabled = !items.length;
  };
  go_.onclick = async () => {
    go_.disabled = true;
    let ok = 0;
    for (const it of items) {
      if (it.done) continue;
      it.state.textContent = "Uploading…";
      try {
        const meta = { title: it.title.value.trim() || it.file.name, artist: it.artist.value.trim() };
        const sig = await api("upload-signature", { method: "POST", body: meta });
        const res = await uploadSigned(it.file, sig, (p) => (it.prog.value = p));
        await api("uploads", { method: "POST", body: { public_id: res.public_id, ...meta, bytes: it.file.size, mime: it.file.type } });
        it.done = true; ok++;
        it.prog.value = 1;
        it.state.textContent = "Uploaded and shared.";
      } catch (err) {
        if (err instanceof Unauthorized) return;
        it.state.textContent = err.message;
        it.state.className = "up-status err";
      }
    }
    go_.disabled = items.every((i) => i.done);
    if (ok) status(`Uploaded ${ok} song${ok > 1 ? "s" : ""}. Visitors see them on their next page load.`);
  };
  out.append(
    el("p", {}, "Songs uploaded here go straight to the shared playlist that every visitor sees (tag mixtape-public). Visitors pick them up on their next page load."),
    el("div", { class: "filters" }, el("label", {}, "Audio or video files", picker), go_),
    list);
};

TABS.errors = async (out) => {
  const [errors, fallbacks] = await Promise.all([api(`report/errors?${qs()}`), api(`report/fallbacks?${qs()}`)]);
  out.append(
    el("h2", {}, "Play errors"),
    table(errors, [
      { key: "title" }, { key: "artist" }, { key: "provider" }, { key: "message" }, { key: "count", num: true },
      { key: "visitors", num: true }, { key: "last_seen_at", label: "last seen" },
    ], { empty: "No play errors in this range." }),
    el("h2", {}, "Bundled songs: which copy played"),
    el("p", {}, "Plays of the bundled songs by host. Plays from \"pages\" while Cloudinary is the primary copy are fallbacks."),
    table(fallbacks, [{ key: "title" }, { key: "track_id", label: "track" }, { key: "host" }, { key: "plays", num: true }, { key: "last_seen_at", label: "last seen" }],
      { empty: "No bundled-song plays with a host in this range." }));
};

TABS.access = async (out) => {
  const rows = await api("admin/log?limit=1000");
  out.append(el("p", {}, "Every request to this console, sign-in attempts included (refused ones name the account and the reason)."),
    table(rows, [{ key: "at", label: "time" }, { key: "email" }, { key: "ip" }, { key: "method" }, { key: "path" }, { key: "query" }, { key: "status", num: true }]));
};

// ---------- Sign-in ----------

let signInShown = false;

function loadGsi() {
  if (window.google?.accounts?.id) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { s.remove(); reject(new Error("Couldn't load Google sign-in. Check your connection, and any blocker that stops accounts.google.com.")); };
    document.head.append(s);
  });
}

/** Shows progress in place of the Google button (and turns the tape's reels); "" ends it. */
function signInBusy(msg) {
  $("signin-busy").textContent = msg;
  $("signin-view").setAttribute("aria-busy", String(!!msg));
}

async function createSession(credential) {
  $("signin-error").textContent = "";
  signInBusy("Signing in…");
  let error;
  try {
    const r = await fetch("/api/auth/session", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential }) });
    if (r.ok) return signedIn((await r.json()).email);
    const body = await r.json().catch(() => ({}));
    error = body.error || `Sign-in failed (${r.status}). Try again.`;
    // The nonce cookie lasts 5 minutes, so a page left open longer is refused the first time.
    if (/\((nonce|expired|issued at)\)/.test(error)) error = "This page was open too long. Sign in again.";
  } catch {
    error = "Couldn't reach the server. Check your connection and sign in again.";
  }
  $("signin-error").textContent = error;
  signInShown = false;
  showSignIn(); // a fresh nonce for the next attempt
}

async function showSignIn() {
  if (signInShown) return;
  signInShown = true;
  $("app").hidden = true;
  $("topbar").hidden = true;
  $("signin-view").hidden = false;
  $("signin-retry").hidden = true;
  signInBusy("Loading Google sign-in…");
  try {
    const res = await fetch("/api/auth/config", { credentials: "same-origin" }).catch(() => null);
    if (!res?.ok) throw new Error("Couldn't reach the server. Check your connection.");
    const cfg = await res.json();
    $("dev-signin").hidden = !cfg.dev;
    if (cfg.clientId) {
      await loadGsi();
      google.accounts.id.initialize({ client_id: cfg.clientId, nonce: cfg.nonce, callback: (r) => createSession(r.credential), auto_select: false });
      signInBusy(""); // before rendering: the button's width is measured
      $("signin").replaceChildren();
      const dark = matchMedia("(prefers-color-scheme: dark)").matches;
      const width = Math.min(320, $("signin-view").querySelector(".lead").clientWidth);
      google.accounts.id.renderButton($("signin"), { theme: dark ? "filled_black" : "outline", size: "large", text: "signin_with", locale: "en", width });
    } else if (!cfg.dev) {
      $("signin-error").textContent = "GOOGLE_CLIENT_ID is not set on the mixtape-admin Worker.";
    }
  } catch (err) {
    $("signin-error").textContent = err.message;
    $("signin-retry").hidden = false;
    signInShown = false;
  }
  signInBusy("");
}

function signedIn(email) {
  signInShown = false;
  signInBusy("");
  $("signin-error").textContent = "";
  $("me").textContent = email;
  $("signin-view").hidden = true;
  $("topbar").hidden = false;
  $("app").hidden = false;
  render();
}

async function signOut() {
  await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
  window.google?.accounts?.id?.disableAutoSelect();
  $("view").replaceChildren();
  showSignIn();
}

// ---------- Start ----------

const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
$("to").value = day(new Date());
$("from").value = day(new Date(Date.now() - 29 * 86400000));
$("from").onchange = $("to").onchange = () => render();
$("signout").onclick = signOut;
$("dev-signin").onclick = () => createSession("");
$("signin-retry").onclick = () => { $("signin-error").textContent = ""; showSignIn(); };
for (const b of document.querySelectorAll("#tabs button")) b.onclick = () => go(b.dataset.tab);
addEventListener("popstate", () => { fromUrl(); render(); });
fromUrl();

const me = await fetch("/api/me", { credentials: "same-origin" }).catch(() => null);
if (me?.ok) signedIn((await me.json()).email);
else showSignIn();
