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

const fmtTime = (ms) => (typeof ms === "number" ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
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

const num = (v) => (typeof v === "number" ? v.toLocaleString() : v ?? 0);
const shortId = (id) => (String(id ?? "").length > 16 ? `${String(id).slice(0, 8)}…` : id ?? "");
const regions = new Intl.DisplayNames(["en"], { type: "region" });
const countryName = (c) => { try { return /^[A-Z]{2}$/.test(c || "") ? regions.of(c) : c || ""; } catch { return c; } };
const PROVIDERS = { youtube: "YouTube", soundcloud: "SoundCloud", vimeo: "Vimeo", spotify: "Spotify", cloudinary: "Cloud upload", direct: "Direct link" };
const providerName = (p) => PROVIDERS[p] || p || "";
const TYPES = {
  session_start: "Visit", track_add: "Song added", track_remove: "Song removed", play_start: "Play started",
  play_end: "Play ended", play_error: "Play error", collection_item: "Collection item",
};

// ---------- Building blocks ----------

const icon = (name) => svg("svg", { class: "i", "aria-hidden": "true" }, svg("use", { href: `#i-${name}` }));
const tag = (label, kind) => el("span", { class: kind ? `tag ${kind}` : "tag" }, label);
const twoLine = (main, sub, title) => el("td", { title }, el("b", {}, main), sub ? el("small", {}, sub) : null);
const songCol = { key: "title", label: "song", fmt: (_, r) => twoLine(r.title || r.track_id || r.public_id || "", r.artist, [r.title, r.artist].filter(Boolean).join(" · ")) };
const placeCol = { key: "country", label: "location", fmt: (_, r) => twoLine(r.city || countryName(r.country), r.city ? countryName(r.country) : "") };
const deviceCol = { key: "browser", label: "device", fmt: (_, r) => twoLine(r.browser || "Unknown", [r.os, r.device_type].filter(Boolean).join(", ")) };
const providerCol = { key: "provider", label: "source", fmt: providerName };
const visitorLink = (v) => el("a", { href: `?tab=visitor&visitor=${encodeURIComponent(v)}`, title: v, onclick: (e) => { e.preventDefault(); e.stopPropagation(); go("visitor", { visitor: v }); } }, shortId(v));

/** A titled surface. `note` is one line of explanation under the title. */
function panel(title, { note, aside, pad } = {}, ...kids) {
  return el("section", { class: "panel" },
    title ? el("div", { class: "panel-head" }, el("h2", {}, title), aside, note ? el("p", { class: "note" }, note) : null) : null,
    pad ? el("div", { class: "panel-body" }, kids) : kids);
}

/** Modal confirmation. Resolves to true only when the action button is pressed. */
function ask(title, message, action) {
  const d = $("confirm");
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = message;
  $("confirm-yes").textContent = action.label;
  $("confirm-yes").className = action.danger ? "primary danger" : "primary";
  return new Promise((resolve) => {
    let ok = false;
    $("confirm-yes").onclick = () => { ok = true; d.close(); };
    $("confirm-no").onclick = () => d.close();
    d.onclose = () => resolve(ok);
    d.showModal();
    $("confirm-no").focus();
  });
}

/** A button that runs an async action: disabled meanwhile, and a failure is reported instead of lost. */
function actionButton(props, label, run) {
  const b = el("button", { type: "button", ...props }, label);
  b.onclick = async () => {
    b.disabled = true;
    try { await run(); }
    catch (err) { if (!(err instanceof Unauthorized)) status(err.message || String(err)); }
    finally { b.disabled = false; }
  };
  return b;
}

/**
 * cols: [{ key, label, fmt?(value,row) -> string|Node, num? }].
 * Keys ending in _at are shown as local times with UTC in a tooltip.
 */
function table(rows, cols, { onRow, empty = "Nothing in this range." } = {}) {
  if (!rows.length) return el("p", { class: "empty" }, empty);
  const head = el("tr", {}, cols.map((c) => el("th", { class: c.num ? "num" : null, scope: "col" }, c.label ?? c.key.replace(/_/g, " "))));
  const body = rows.map((r) => {
    const tr = el("tr", { class: onRow ? "click" : null, tabindex: onRow ? 0 : null }, cols.map((c) => {
      const v = r[c.key];
      if (c.fmt) { const out = c.fmt(v, r); return out instanceof Node && out.tagName === "TD" ? out : el("td", { class: c.num ? "num" : null }, out ?? ""); }
      if (/_at$/.test(c.key) && typeof v === "number") return timeCell(v);
      return el("td", { class: c.num ? "num" : null, title: typeof v === "string" && v.length > 30 ? v : null }, c.num ? num(v) : v ?? "");
    }));
    if (onRow) { tr.onclick = () => onRow(r); tr.onkeydown = (e) => { if (e.key === "Enter" && e.target === tr) onRow(r); }; }
    return tr;
  });
  return el("div", { class: "wrap" }, el("table", {}, el("thead", {}, head), el("tbody", {}, body)));
}

/** Ranked horizontal bars. Every row prints its name and value, so the bar is only the comparison. */
function bars(rows, { label, value, unit }) {
  if (!rows.length) return el("p", { class: "note" }, "Nothing in this range.");
  const max = Math.max(1, ...rows.map((r) => Number(r[value]) || 0));
  return el("ul", { class: "bars" }, rows.slice(0, 8).map((r) => el("li", { title: `${label(r)}: ${num(r[value])} ${unit}` },
    el("span", {}, label(r)), el("b", {}, num(r[value])),
    svg("svg", { "aria-hidden": "true" }, svg("rect", { width: `${(100 * (Number(r[value]) || 0)) / max}%`, height: 8, rx: 2 })))));
}

/** The query leaves out days with no activity; a time axis needs them, as zeros. */
function fillDays(rows) {
  const DAY = 86400000, at = (d) => Date.parse(`${d}T00:00:00Z`), byDay = new Map(rows.map((r) => [r.day, r]));
  const first = rows[0].day, last = rows[rows.length - 1].day;
  const from = $("from").value && $("from").value < first ? $("from").value : first, to = $("to").value > last ? $("to").value : last;
  const out = [];
  for (let t = Math.max(at(from), at(to) - 4000 * DAY); t <= at(to); t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push(byDay.get(day) || { day });
  }
  return out;
}
const dayLabel = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** A whole-number step giving at most four intervals. */
function niceStep(max) {
  const raw = Math.max(1, max / 4), p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw);
}

/**
 * Daily line chart with a crosshair readout (pointer, or arrow keys when focused) and the same data as a table.
 * series: [{ key, label, cls? }]; the first is drawn in --s1 and the second in --s2 unless `cls` says otherwise.
 */
function chart(data, series) {
  if (!data.length) return el("p", { class: "note" }, "No activity in this range.");
  const rows = fillDays(data), n = rows.length, val = (r, s) => Number(r[s.key]) || 0, cls = (s, i) => s.cls || `s${i + 1}`;
  const top = Math.max(1, ...rows.flatMap((r) => series.map((s) => val(r, s)))), step = niceStep(top), max = Math.ceil(top / step) * step;
  const H = 240, L = 44, R = 14, T = 12, B = 28;
  const g = svg("svg", { class: "chart", role: "img", tabindex: 0, "aria-label": `Daily ${series.map((s) => s.label).join(" and ")}. Use the arrow keys to read each day.` });
  const holder = el("div", { class: "plot" }, g);
  let W = 0, at = null, over = null;
  const x = (i) => L + (n === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (n - 1));
  const y = (v) => T + (H - T - B) * (1 - v / max);

  function draw() {
    g.replaceChildren();
    g.setAttribute("viewBox", `0 0 ${W} ${H}`);
    for (let v = 0; v <= max; v += step) {
      g.append(svg("line", { class: "grid", x1: L, x2: W - R, y1: y(v), y2: y(v) }), svg("text", { x: L - 8, y: y(v) + 4, "text-anchor": "end" }, num(v)));
    }
    g.append(svg("text", { x: n === 1 ? x(0) : L, y: H - 6, "text-anchor": n === 1 ? "middle" : "start" }, dayLabel(rows[0].day)));
    if (n > 1) g.append(svg("text", { x: W - R, y: H - 6, "text-anchor": "end" }, dayLabel(rows[n - 1].day)));
    series.forEach((s, i) => {
      const pts = rows.map((r, k) => `${x(k)},${y(val(r, s))}`);
      if (n > 1) g.append(svg("path", { class: `area ${cls(s, i)}`, d: `M${x(0)},${y(0)}L${pts.join("L")}L${x(n - 1)},${y(0)}Z` }));
      g.append(svg("polyline", { class: `line ${cls(s, i)}`, points: pts.join(" ") }),
        svg("circle", { class: `dot ${cls(s, i)}`, cx: x(n - 1), cy: y(val(rows[n - 1], s)), r: 5 }));
    });
    over = svg("g");
    g.append(over);
    if (at != null) show(at);
  }

  function show(i) {
    if (!over) return;
    at = Math.max(0, Math.min(n - 1, i));
    const r = rows[at], px = x(at), w = 168, h = 34 + series.length * 20;
    const tip = svg("g", { class: "tip", transform: `translate(${px + 12 + w > W ? Math.max(0, px - 12 - w) : px + 12} ${T})` },
      svg("rect", { width: w, height: h, rx: 8 }), svg("text", { x: 12, y: 20 }, dayLabel(r.day)));
    series.forEach((s, k) => {
      const ty = 41 + k * 20;
      tip.append(svg("path", { class: cls(s, k), d: `M12 ${ty - 4}h12` }), svg("text", { x: 32, y: ty }, svg("tspan", { class: "v" }, num(val(r, s))), ` ${s.label}`));
    });
    over.replaceChildren(svg("line", { class: "cross", x1: px, x2: px, y1: T, y2: H - B }),
      ...series.map((s, k) => svg("circle", { class: `dot ${cls(s, k)}`, cx: px, cy: y(val(r, s)), r: 5 })), tip);
    g.setAttribute("aria-label", `${dayLabel(r.day)}: ${series.map((s) => `${val(r, s)} ${s.label}`).join(", ")}`);
  }
  const hide = () => { at = null; over?.replaceChildren(); };
  g.onpointermove = g.onpointerdown = (e) => {
    const b = g.getBoundingClientRect();
    show(n === 1 ? 0 : Math.round(((e.clientX - b.left - L) / (W - L - R)) * (n - 1)));
  };
  g.onpointerleave = g.onblur = hide;
  g.onkeydown = (e) => {
    const to = { ArrowLeft: (at ?? n) - 1, ArrowRight: (at ?? -1) + 1, Home: 0, End: n - 1 }[e.key];
    if (e.key === "Escape") hide();
    else if (to != null) { e.preventDefault(); show(to); }
  };
  new ResizeObserver(([entry]) => { const w = Math.round(entry.contentRect.width); if (w && w !== W) { W = w; draw(); } }).observe(holder);

  return el("div", {}, holder,
    el("details", {}, el("summary", {}, "Show as a table"),
      table([...rows].reverse(), [{ key: "day", fmt: dayLabel }, ...series.map((s) => ({ key: s.key, label: s.label, num: true }))])));
}
const legend = (series) => el("div", { class: "legend" }, series.map((s, i) => el("span", {}, el("i", { class: s.cls || `s${i + 1}` }), s.label)));

// ---------- Navigation ----------

let tab = "overview", params = {}, shown = null;
const TITLES = { overview: "Overview", visitors: "Visitors", visitor: "Visitor", activity: "Activity log", songs: "Songs", uploads: "Uploads", upload: "Upload songs", errors: "Errors", access: "Admin access" };
const NO_RANGE = new Set(["visitor", "upload", "access"]); // these ignore the date range, so its controls are hidden

function go(name, p = {}, push = true) {
  tab = name;
  params = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  if (push) history.pushState(null, "", `?${new URLSearchParams({ tab: name, ...params })}`);
  render();
}

function fromUrl() {
  const q = new URLSearchParams(location.search);
  tab = q.get("visitor") ? "visitor" : q.get("tab") || "overview";
  if (!Object.hasOwn(TABS, tab) || (tab === "visitor" && !q.get("visitor"))) tab = "overview";
  params = Object.fromEntries([...q].filter(([k]) => k !== "tab"));
}

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  for (const b of document.querySelectorAll("#tabs button")) {
    const current = b.dataset.tab === tab || (tab === "visitor" && b.dataset.tab === "visitors");
    current ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current");
    if (current) b.parentElement.scrollLeft = b.offsetLeft - 16; // the nav is a scrolling row on small screens
  }
  $("page-title").textContent = TITLES[tab];
  document.title = `${TITLES[tab]} · Mixtape admin`;
  $("range").hidden = NO_RANGE.has(tab);
  const view = $("view");
  view.setAttribute("aria-busy", "true");
  // Reloading the same page (new dates, sort, filter) keeps the old content, dimmed, until the new one is ready.
  if (shown !== tab) { view.replaceChildren(el("p", { class: "loading" }, "Loading…")); scrollTo(0, 0); }
  shown = tab;
  const out = el("div", { class: "stack" });
  try {
    await TABS[tab](out);
    if (seq === renderSeq) view.replaceChildren(out);
  } catch (err) {
    if (err instanceof Unauthorized || seq !== renderSeq) return;
    view.replaceChildren(panel(null, {}, el("p", { class: "empty err", role: "alert" }, err.message || String(err))));
  }
  if (seq === renderSeq) view.setAttribute("aria-busy", "false");
}

// ---------- Tabs ----------

const TABS = {};

const tile = (value, label, onclick) => el(onclick ? "button" : "div", { type: onclick ? "button" : null, class: "tile", "data-stat": label, ...(onclick && { onclick }) }, el("b", {}, num(value)), el("span", {}, label));

TABS.overview = async (out) => {
  const [[t = {}], daily, top, longest, ...breakdowns] = await Promise.all([
    api(`report/overview?${qs()}`),
    api(`report/daily?${qs()}`),
    api(`report/top?${qs({ sort: "plays", limit: 10 })}`),
    api(`report/top?${qs({ sort: "listened", limit: 10 })}`),
    ...["provider", "country", "device_type", "browser"].map((by) => api(`report/breakdown?${qs({ by })}`)),
  ]);
  const stat = (value, label, target, p) => tile(value, label, () => go(target, p));
  const series = [{ key: "visitors", label: "visitors" }, { key: "plays", label: "plays" }];
  const songCols = (key, label, fmt) => [songCol, { key, label, num: true, fmt }];
  const toSong = (r) => go("songs", { track: r.track_id });
  const allTime = "All-time totals for songs last active in these dates.";
  const named = (fn) => (r) => (r.value === "unknown" ? "Unknown" : fn(r.value));
  const cap = named((s) => s.charAt(0).toUpperCase() + s.slice(1));
  out.append(
    el("div", { class: "tiles", id: "totals" },
      stat(t.visitors, "visitors", "visitors"),
      stat(t.plays, "plays", "activity", { type: "play_start" }),
      stat(t.listening_hours, "listening hours", "songs", { sort: "listened" }),
      stat(t.sessions, "sessions", "visitors", { sort: "sessions" }),
      stat(t.new_visitors, "new visitors", "visitors", { sort: "first_seen" }),
      stat(t.songs_added, "songs added", "activity", { type: "track_add" }),
      stat(t.uploads, "uploads", "uploads"),
      stat(t.play_errors, "play errors", "errors")),
    panel("Visitors and plays per day", { pad: true, aside: daily.length ? legend(series) : null }, chart(daily, series)),
    el("div", { class: "grid2" },
      panel("Top songs by plays", { note: allTime }, table(top, songCols("play_count", "plays"), { onRow: toSong })),
      panel("Top songs by listening time", { note: allTime }, table(longest, songCols("listened_sec", "listened", fmtDur), { onRow: toSong }))),
    el("div", { class: "grid2" },
      panel("Plays by source", { pad: true }, bars(breakdowns[0], { label: (r) => (r.value === "unknown" ? "Bundled or device songs" : providerName(r.value)), value: "plays", unit: "plays" })),
      panel("Visitors by country", { pad: true }, bars(breakdowns[1], { label: named(countryName), value: "visitors", unit: "visitors" })),
      panel("Visitors by device", { pad: true }, bars(breakdowns[2], { label: cap, value: "visitors", unit: "visitors" })),
      panel("Visitors by browser", { pad: true }, bars(breakdowns[3], { label: cap, value: "visitors", unit: "visitors" }))));
};

TABS.visitors = async (out) => {
  const sort = params.sort || "last_seen", offset = Number(params.offset) || 0;
  const rows = await api(`report/people?${qs({ sort, limit: PAGE, offset, country: params.country })}`);
  const select = el("select", { id: "visitor-sort", onchange: () => go("visitors", { ...params, sort: select.value, offset: 0 }) },
    [["last_seen", "Last seen"], ["first_seen", "First seen"], ["sessions", "Sessions"], ["listened", "Listening time"], ["added", "Songs added"]]
      .map(([v, l]) => el("option", { value: v, selected: v === sort }, l)));
  out.append(
    el("div", { class: "filters" }, el("label", { class: "sort" }, "Sort by", select)),
    panel(null, {},
      table(rows, [
        { key: "visitor_id", label: "visitor", fmt: (v) => twoLine(shortId(v), "", v) }, placeCol, deviceCol,
        { key: "sessions", num: true }, { key: "listened_sec", label: "listened", fmt: fmtDur, num: true }, { key: "songs_added", label: "songs added", num: true },
        { key: "ips", label: "IPs", num: true }, { key: "last_seen_at", label: "last seen" }, { key: "first_seen_at", label: "first seen" },
      ], { onRow: (r) => go("visitor", { visitor: r.visitor_id }), empty: offset ? "No more visitors." : "No visitors in this range." }),
      offset || rows.length >= PAGE ? el("div", { class: "pager" },
        el("button", { type: "button", disabled: offset === 0, onclick: () => go("visitors", { ...params, offset: Math.max(0, offset - PAGE) }) }, "Previous"),
        rows.length ? el("span", {}, `${offset + 1} to ${offset + rows.length}`) : null,
        el("button", { type: "button", disabled: rows.length < PAGE, onclick: () => go("visitors", { ...params, offset: offset + PAGE }) }, "Next")) : null),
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
  const back = el("button", { type: "button", onclick: () => go("visitors") }, "← All visitors");
  if (!p) { out.append(el("div", { class: "bar" }, back), panel(null, {}, el("p", { class: "empty" }, "No data for this visitor."))); return; }
  const erase = actionButton({ class: "danger", id: "erase" }, "Erase this visitor", async () => {
    if (!await ask("Erase this visitor?", `This permanently deletes ${p.sessions} sessions and ${p.events} events for ${id}.`, { label: "Erase visitor", danger: true })) return;
    const r = await api(`visitors/${encodeURIComponent(id)}`, { method: "DELETE" });
    status(`Erased ${r.events} events and ${r.sessions} sessions.`);
    go("visitors");
  });
  const row = (k, v) => [el("dt", {}, k), el("dd", {}, v || "None")];
  const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean).join(", ");
  out.append(
    el("div", { class: "bar" }, back, el("div", { class: "actions" },
      el("a", { class: "button", href: `/api/report/timeline?${qs({ visitor: id, limit: 5000, format: "csv" }, { range: false })}`, download: "" }, "Download events (CSV)"), erase)),
    el("div", { class: "tiles" },
      tile(p.sessions, "sessions"), tile(p.plays, "plays"), tile(fmtDur(p.listened_sec), "listening time"), tile(p.songs_added, "songs added")),
    panel("Details", { pad: true }, el("dl", { class: "profile", id: "profile" },
      row("Visitor id", id),
      row("First seen", el("span", { title: utc(p.first_seen_at) }, fmtTime(p.first_seen_at))),
      row("Last seen", el("span", { title: utc(p.last_seen_at) }, fmtTime(p.last_seen_at))),
      row("Devices", list(p.devices)), row("Locations", list(p.locations)), row("IP addresses", list(p.ips)),
      row("Top songs", p.top_songs), row("Events", num(p.events)), row("Play errors", num(p.play_errors)))),
  );

  const sessions = new Map();
  for (const e of events) {
    if (!sessions.has(e.session_id)) sessions.set(e.session_id, { first: e, events: [] });
    sessions.get(e.session_id).events.push(e);
  }
  out.append(el("h2", {}, "Visits, newest first"));
  for (const { first: s, events: items } of sessions.values()) {
    const where = [s.city, countryName(s.country)].filter(Boolean).join(", ");
    const device = [s.browser, s.os && `on ${s.os}`, s.device_type && `(${s.device_type})`, s.device_model].filter(Boolean).join(" ");
    out.append(el("article", { class: "panel session", "data-session": s.session_id },
      el("div", { class: "panel-head" },
        el("h3", { title: utc(s.session_started_at) }, fmtTime(s.session_started_at)),
        el("span", {}, device || "Unknown device"), el("span", {}, where || "Unknown location"), el("span", {}, s.ip)),
      el("ol", {}, items.map((e) => el("li", { class: e.type === "play_error" ? "bad" : null },
        el("small", { title: utc(e.received_at) }, new Date(e.received_at).toLocaleTimeString()), el("span", {}, describeEvent(e)))))));
  }
};

TABS.activity = async (out) => {
  const f = { type: params.type || "", provider: params.provider || "", ip: params.ip || "", visitor: params.visitor_filter || "", track: params.track || "", q: params.q || "" };
  const input = (name, label) => el("label", {}, label, el("input", { name, value: f[name] }));
  const pick = (name, label, options) => el("label", {}, label, el("select", { name },
    [["", "Any"], ...Object.entries(options)].map(([v, l]) => el("option", { value: v, selected: v === f[name] }, l))));
  const form = el("form", { class: "filters", id: "activity-filters" },
    input("q", "Title or artist"), pick("type", "Event", TYPES), pick("provider", "Source", PROVIDERS),
    input("visitor", "Visitor id"), input("track", "Track id"), input("ip", "IP address"),
    el("button", { type: "submit", class: "primary" }, "Apply filters"),
    Object.values(f).some(Boolean) ? el("button", { type: "button", onclick: () => go("activity") }, "Clear") : null);
  form.onsubmit = (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(form));
    go("activity", { type: v.type, provider: v.provider, ip: v.ip.trim(), visitor_filter: v.visitor.trim(), track: v.track.trim(), q: v.q.trim() });
  };
  const cols = [
    { key: "received_at", label: "time" },
    { key: "type", label: "event", fmt: (v) => tag(TYPES[v] || v, v === "play_error" ? "bad" : null) },
    { ...songCol, fmt: (v, r) => (r.type === "session_start" ? "" : songCol.fmt(v, r)) }, providerCol,
    { key: "listened_sec", label: "listened", fmt: (v) => (v == null ? "" : fmtDur(v)), num: true },
    { key: "reason", label: "result", fmt: (_, r) => { const s = r.message || r.reason || ""; return el("td", { title: s || null }, s); } },
    { key: "visitor_id", label: "visitor", fmt: visitorLink },
    { key: "ip", label: "IP" },
  ];
  const holder = el("div");
  let rows = [];
  const load = async () => {
    const last = rows[rows.length - 1];
    const page = await api(`report/log?${qs({ ...f, limit: PAGE, before: last ? `${last.received_at},${last.id}` : "" })}`);
    rows = rows.concat(page);
    holder.replaceChildren(table(rows, cols, { empty: "No events match. Try other filters or a longer date range." }));
    more.hidden = page.length < PAGE;
  };
  const more = actionButton({ id: "more" }, "Load more", load);
  await load();
  out.append(form, panel(null, {}, holder, rows.length ? el("div", { class: "pager" }, more,
    el("a", { href: `/api/report/log?${qs({ ...f, limit: 5000, format: "csv" })}`, download: "" }, "Download filtered events (CSV)")) : null));
};

TABS.songs = async (out) => {
  const sort = params.sort || "plays";
  const rows = await api(`report/top?${qs({ sort, limit: 500 })}`);
  const select = el("select", { onchange: () => go("songs", { sort: select.value }) },
    [["plays", "Plays"], ["listened", "Listening time"], ["adds", "Adds"]].map(([v, l]) => el("option", { value: v, selected: v === sort }, l)));
  // Above the table, so opening a song far down a long list does not put its details out of sight.
  const detail = el("div", { id: "song-detail", class: "stack", hidden: true });
  const open = async (r) => {
    const [daily, plays] = await Promise.all([
      api(`report/song-daily?${qs({ track: r.track_id })}`), api(`report/plays?${qs({ track: r.track_id, limit: 500 })}`),
    ]);
    const total = daily.reduce((n, d) => n + (d.plays || 0), 0), ended = daily.reduce((n, d) => n + (d.ended || 0), 0);
    detail.replaceChildren(
      panel(`${r.title || r.track_id}${r.artist ? ` · ${r.artist}` : ""}`, { pad: true, aside: el("button", { type: "button", onclick: () => { detail.hidden = true; } }, "Close") },
        el("p", { id: "completion", class: "note" }, total ? `Completion rate: ${Math.round((100 * ended) / total)}% (${ended} of ${total} plays played to the end)` : "No finished plays in this range."),
        total ? chart(daily, [{ key: "plays", label: "plays", cls: "s2" }]) : null),
      panel("Who played it", {}, table(plays, [
        { key: "received_at", label: "time" }, { key: "visitor_id", label: "visitor", fmt: visitorLink }, placeCol, deviceCol,
        { key: "listened_sec", label: "listened", fmt: fmtDur, num: true }, { key: "reason", label: "result" }, { key: "ip", label: "IP" },
      ], { onRow: (p) => go("visitor", { visitor: p.visitor_id }) })));
    detail.hidden = false;
    if (detail.isConnected) detail.scrollIntoView({ block: "start" });
  };
  out.append(detail,
    el("div", { class: "filters" }, el("label", { class: "sort" }, "Sort by", select)),
    panel(null, {}, table(rows, [
      songCol, providerCol, { key: "play_count", label: "plays", num: true },
      { key: "add_count", label: "adds", num: true }, { key: "listened_sec", label: "listened", fmt: fmtDur, num: true }, { key: "last_seen_at", label: "last active" },
    ], { onRow: (r) => open(r).catch((e) => status(e.message)), empty: "No songs were active in this range." })),
    el("p", { class: "note" }, "Plays, adds and listening time are all-time totals for songs last active in the chosen dates."));
  if (params.track) await open(rows.find((x) => x.track_id === params.track) || { track_id: params.track });
};

TABS.uploads = async (out) => {
  const [rows, cloud] = await Promise.all([api(`report/uploads?${qs()}`), api("uploads/cloud").catch((e) => ({ error: e.message }))]);
  const live = new Map((cloud.resources || []).map((r) => [r.public_id, r]));
  if (cloud.error) out.append(el("p", { class: "err", role: "alert" }, `Cloudinary is not reachable from the console (${cloud.error}). Sharing and deleting are unavailable.`));
  const isShared = (r) => !!live.get(r.public_id)?.tags.includes(SHARED_TAG);
  const stateOf = (r) => (cloud.error || !r.public_id ? "" : !live.has(r.public_id) ? tag("Deleted") : isShared(r) ? tag("Shared", "on") : tag("Not shared"));
  const actionCell = (r) => {
    if (cloud.error || !live.has(r.public_id)) return el("td");
    const shared = isShared(r), name = r.title || r.public_id, enc = encodeURIComponent(r.public_id);
    const share = actionButton({ class: "share" }, shared ? "Stop sharing" : "Share with everyone", async () => {
      const yes = shared
        ? await ask("Stop sharing this song?", `“${name}” leaves the shared playlist. The file stays in Cloudinary.`, { label: "Stop sharing" })
        : await ask("Share this song with everyone?", `“${name}” joins the shared playlist that every visitor sees.`, { label: "Share with everyone" });
      if (!yes) return;
      await api(`uploads/${enc}/share`, { method: "POST", body: { shared: !shared } });
      status(shared ? "No longer shared." : "Shared with everyone.");
      render();
    });
    const del = actionButton({ class: "danger delete" }, "Delete", async () => {
      if (!await ask("Delete this song?", `“${name}” is removed from Cloudinary. This cannot be undone.`, { label: "Delete song", danger: true })) return;
      await api(`uploads/${enc}`, { method: "DELETE" });
      status("Deleted from Cloudinary.");
      render();
    });
    return el("td", { class: "act" }, el("div", {}, share, del));
  };
  out.append(panel(null, {}, table(rows, [
    { ...songCol, fmt: (_, r) => twoLine(r.title || r.file_name || r.public_id || "", r.artist, r.file_name || r.public_id) },
    { key: "state", label: "status", fmt: (_, r) => stateOf(r) },
    { key: "public_id", label: "preview", fmt: (v, r) => (cloud.cloudName && v && live.has(v) ? el("audio", { controls: true, preload: "none", "aria-label": `Preview ${r.title || v}`, src: `https://res.cloudinary.com/${cloud.cloudName}/video/upload/${v}.mp3` }) : "") },
    { key: "actions", label: "", fmt: (_, r) => actionCell(r) },
    { key: "uploader", label: "uploaded by", fmt: (v, r) => (r.origin === "visitor" ? el("span", {}, "Visitor ", visitorLink(v)) : v) },
    { key: "at", label: "when", fmt: (v) => timeCell(v) },
    { key: "bytes", label: "size", fmt: fmtBytes, num: true }, { key: "mime", label: "type" },
  ], { empty: "No uploads in this range." })));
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
  const go_ = el("button", { type: "button", class: "primary", id: "upload-go", disabled: true }, "Upload to the shared playlist");
  const picker = el("input", { type: "file", id: "upload-files", multiple: true, accept: "audio/*,video/*" });
  const drop = el("label", { class: "drop" }, icon("upload"), el("b", {}, "Choose songs, or drop them here"), el("span", {}, "Any audio or video file. Videos play as audio only."), picker);
  const queue = panel("Ready to upload", { aside: go_, note: "Check each title and artist first: they are what visitors see." }, list);
  queue.hidden = true;
  let items = [], busy = false;
  const refresh = () => { queue.hidden = !items.length; go_.disabled = busy || items.every((i) => i.done); };
  const add = (files) => {
    for (const file of files) {
      const d = describeName(file.name);
      const title = el("input", { class: "up-title", value: d.title, placeholder: "Title", "aria-label": `Title for ${file.name}` });
      const artist = el("input", { class: "up-artist", value: d.artist, placeholder: "Artist", "aria-label": `Artist for ${file.name}` });
      const prog = el("progress", { max: 1, value: 0, "aria-label": `Progress for ${file.name}` });
      const state = el("span", { class: "up-status" }, fmtBytes(file.size));
      const remove = el("button", { type: "button", "aria-label": `Remove ${file.name}` }, "Remove");
      const row = el("div", { class: "up-row" }, el("span", { class: "up-file", title: file.name }, file.name), title, artist, el("div", {}, prog, state), remove);
      const item = { file, title, artist, prog, state, remove, done: false };
      remove.onclick = () => { items = items.filter((i) => i !== item); row.remove(); refresh(); };
      items.push(item);
      list.append(row);
    }
    refresh();
  };
  picker.onchange = () => { add([...picker.files]); picker.value = ""; };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    const files = [...e.dataTransfer.files], media = files.filter((f) => /^(audio|video)\//.test(f.type));
    if (media.length < files.length) status("Only audio and video files can be uploaded.");
    add(media);
  };
  go_.onclick = async () => {
    busy = true;
    refresh();
    let ok = 0;
    for (const it of [...items]) {
      if (it.done || !items.includes(it)) continue;
      it.remove.disabled = true;
      it.state.className = "up-status";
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
      it.remove.disabled = false;
    }
    busy = false;
    refresh();
    if (ok) status(`Uploaded ${ok} song${ok > 1 ? "s" : ""}. Visitors see them on their next page load.`);
  };
  out.append(
    el("p", { class: "note" }, "Songs uploaded here go straight to the shared playlist. Visitors see them on their next page load."),
    drop, queue);
};

TABS.errors = async (out) => {
  const [errors, fallbacks] = await Promise.all([api(`report/errors?${qs()}`), api(`report/fallbacks?${qs()}`)]);
  const HOSTS = { cloudinary: "Cloudinary", pages: "GitHub Pages" };
  out.append(
    panel("Play errors", {}, table(errors, [
      songCol, providerCol, { key: "message", label: "error" }, { key: "count", label: "times", num: true },
      { key: "visitors", num: true }, { key: "last_seen_at", label: "last seen" },
    ], { empty: "No play errors in this range." })),
    panel("Bundled songs: which copy played", { note: "While Cloudinary is the primary copy, plays from GitHub Pages are fallbacks." },
      table(fallbacks, [songCol, { key: "host", label: "played from", fmt: (v) => HOSTS[v] || v }, { key: "plays", num: true }, { key: "last_seen_at", label: "last played" }],
        { empty: "No bundled songs played in this range." })));
};

TABS.access = async (out) => {
  const rows = await api("admin/log?limit=1000");
  out.append(el("p", { class: "note" }, "Every request to this console, including sign-in attempts. Refused sign-ins name the account and the reason."),
    panel(null, {}, table(rows, [
      { key: "at", label: "time", fmt: (v) => timeCell(v) }, { key: "email", label: "account" },
      { key: "status", fmt: (v) => tag(v, v >= 400 ? "bad" : null) }, { key: "method" }, { key: "path" },
      { key: "query", label: "details" }, { key: "ip", label: "IP" },
    ], { empty: "No requests logged yet." })));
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
  if ($("confirm").open) $("confirm").close();
  document.title = "Mixtape admin";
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
      const width = Math.min(340, $("signin-view").querySelector(".lead").clientWidth);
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
  $("me").textContent = $("me").title = email;
  $("signin-view").hidden = true;
  $("app").hidden = false;
  render();
}

async function signOut() {
  await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
  window.google?.accounts?.id?.disableAutoSelect();
  $("view").replaceChildren();
  shown = null;
  showSignIn();
}

// ---------- Start ----------

const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
/** Marks the preset that matches the date inputs, if any. */
function markRange() {
  const from = $("from").value, to = $("to").value, today = day(new Date());
  for (const b of document.querySelectorAll("#range [data-days]")) {
    const n = Number(b.dataset.days);
    b.setAttribute("aria-pressed", String(n ? to === today && from === day(new Date(Date.now() - (n - 1) * 86400000)) : !from && !to));
  }
}
function setRange(days) {
  $("to").value = days ? day(new Date()) : "";
  $("from").value = days ? day(new Date(Date.now() - (days - 1) * 86400000)) : "";
  markRange();
}
setRange(30);
const rangeChanged = () => { markRange(); delete params.offset; render(); }; // paged lists start from the top again
$("from").onchange = $("to").onchange = rangeChanged;
for (const b of document.querySelectorAll("#range [data-days]")) b.onclick = () => { setRange(Number(b.dataset.days)); rangeChanged(); };
$("signout").onclick = signOut;
$("dev-signin").onclick = () => createSession("");
$("signin-retry").onclick = () => { $("signin-error").textContent = ""; showSignIn(); };
for (const b of document.querySelectorAll("#tabs button")) b.onclick = () => go(b.dataset.tab);
addEventListener("popstate", () => { fromUrl(); render(); });
fromUrl();

const me = await fetch("/api/me", { credentials: "same-origin" }).catch(() => null);
if (me?.ok) signedIn((await me.json()).email);
else showSignIn();
