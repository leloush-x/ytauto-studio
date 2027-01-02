/* YTAuto Studio — clean dashboard frontend, no build step. */
document.documentElement.classList.add("js");
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtDur = (s) => { s = Math.round(Number(s) || 0); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const fmtSize = (b) => (b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.round(b / 1e3) + " KB");
const fmtCount = (n) => { n = Number(n) || 0; return n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "K" : String(Math.round(n)); };
const fmtDate = (v) => { if (!v) return "—"; const d = typeof v === "number" ? new Date(v * 1000) : new Date(v); return isNaN(d) ? "—" : d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }); };
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const haptic = (ms = 8) => { try { navigator.vibrate?.(ms); } catch {} };

let S = { jobs: [], settings: {}, quota: {}, logs: [], analytics: null };
let CHANNEL = null;
let deferredInstall = null;
let uploadType = "";
let ANA = null;
let ANA_TAB = "overview";
let SELECTED_VIDEO = "";
const RETENTION_CACHE = {};
const FRAMES = new Map();
const COVER_TRIED = new Set();
let COVER_BUSY = false, COVER_TIMER = null;
const readPref = (k, d) => { try { return localStorage.getItem(k) || d; } catch { return d; } };
const writePref = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
let JOB_SORT = readPref("ytauto-job-sort", "newest");
let JOB_VIEW = readPref("ytauto-job-view", "cards");
let VID_SORT = readPref("ytauto-vid-sort", "date");
let VID_VIEW = readPref("ytauto-vid-view", "table");
let RES_SORT = readPref("ytauto-res-sort", "views");
let RES_VIEW = readPref("ytauto-res-view", "table");
let RESEARCH = null;
let AI_ERROR = "";
let AI_LOADING = false;

function toast(msg, ms = 3400) {
  const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.add("hidden"), ms);
}
async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (r.status === 401 && path !== "/api/login") {
    $("#login").classList.remove("hidden");
    requestAnimationFrame(() => $("#pw")?.focus());
    throw new Error("Login required");
  }
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}
const jpost = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });

/* ---------- state / polling ---------- */
async function refresh() {
  S = await api("/api/state");
  renderHeader(); renderJobs(); renderSettings(); renderLogs(); renderAnalytics(S.analytics);
  const rsel = $("#region");
  if (rsel && !rsel.dataset.touched && S.settings.region) rsel.value = S.settings.region;
}
const jobsSig = (jobs) => (jobs || []).map((j) => [j.id, j.status, j.updated, j.video_id, j.error, j.retry_at, j.is_short, j.type_override, j.thumb_url, j.confidence, j.auto_flow].join(":")).join("|");
async function pollJobs() {
  if (document.hidden || !$("#login").classList.contains("hidden")) return;
  const box = $("#jobs");
  if (box && (box.contains(document.activeElement) || box.querySelector("details[open]"))) return;
  try {
    const prev = new Map((S.jobs || []).map((j) => [j.id, j]));
    const next = await api("/api/state");
    const changed = jobsSig(next.jobs) !== jobsSig(S.jobs) || next.quota.uploads_today !== S.quota.uploads_today || next.settings != null && next.settings.auto_publish !== S.settings.auto_publish;
    S.jobs = next.jobs; S.quota = next.quota; S.settings = next.settings; S.logs = next.logs; S.analytics = next.analytics;
    renderHeader(); renderLogs();
    if (changed) renderJobs();
    for (const j of next.jobs) {
      const p = prev.get(j.id);
      if (p && !p.video_id && j.video_id) toast(`Published public: ${j.title || j.filename}`, 5000);
      if (p && !p.error && j.error && j.auto_flow) toast(`Auto flow: ${j.error}`, 5500);
    }
  } catch {}
}

/* ---------- channel identity ---------- */
function applyChannel(c) {
  CHANNEL = c;
  const title = c.title || "YTAuto Studio";
  document.title = `${title} · YTAuto Studio`;
  // Site brand stays separate from channel identity: topbar = studio logo, hero = channel avatar + title.
  $("#brandName").textContent = "YTAuto Studio";
  $("#brandSub").textContent = "Creator studio";
  const cdnRe = /^https:\/\/(yt3\.ggpht\.com|yt3\.googleusercontent\.com)\//;
  const avatar = $("#channelAvatar");
  if (avatar) {
    avatar.alt = `${title} channel logo`;
    avatar.src = cdnRe.test(c.avatar || "") ? `/api/channel/asset/avatar?v=${Math.round(c.ts || 0)}` : "/channel-avatar.svg";
  }
  $("#channelTitle").textContent = title;
  $("#channelHandle").textContent = c.handle ? `${c.handle} · YouTube` : "YouTube channel";
  const desc = (c.description || "").replace(/[\u200b\u200c\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
  $("#channelDesc").textContent = desc || "No channel description yet.";
  const st = c.stats || {};
  const cards = [[fmtCount(st.subscribers), "Subscribers"], [fmtCount(st.views), "Lifetime views"], [fmtCount(st.videos), "Videos"], [String(S.quota?.uploads_today ?? "—"), "Uploads today"]];
  $("#channelStats").innerHTML = cards.map(([v, l]) => `<div class="stat-card"><b${l === "Uploads today" ? ' id="statUploadsToday"' : ""}>${esc(v)}</b><span>${esc(l)}</span></div>`).join("");
  $("#channelState").textContent = "Synced with your YouTube channel";
}
async function loadChannel(force = false) {
  try {
    const c = await api("/api/channel" + (force ? "?refresh=1" : ""));
    if (c.ok) applyChannel(c);
    else $("#channelState").textContent = "Channel sync unavailable — showing studio defaults";
  } catch (e) {
    if (e.message !== "Login required") $("#channelState").textContent = "Channel sync unavailable — showing studio defaults";
  }
}

function renderHeader() {
  const s = S.settings || {}, q = S.quota || {};
  const chip = $("#autoChip");
  const label = s.kill ? "KILLED" : s.auto ? "AUTO ON" : s.auto_publish ? "AUTO PUBLISH" : "MANUAL";
  chip.textContent = label;
  chip.className = "chip " + (s.kill ? "red" : (s.auto || s.auto_publish) ? "on" : "off");
  chip.title = s.kill ? "Kill switch is on — background work paused" : s.auto_publish ? "Uploads auto-generate metadata and publish public" : "Auto-publish is off";
  $("#quotaTop").textContent = `${q.uploads_today || 0}/${s.daily_cap || 100} uploads today`;
  const mini = $("#quotaMiniBar");
  if (mini) {
    const base = Math.max(1, Math.min(Number(q.uploads_limit) || 100, Number(s.daily_cap) || 100));
    mini.style.transform = `scaleX(${Math.min(1, (Number(q.uploads_today) || 0) / base)})`;
  }
  const today = $("#statUploadsToday"); if (today) today.textContent = String(q.uploads_today ?? 0);
  const badge = $("#autoPublishBadge");
  if (badge) {
    badge.classList.toggle("off", !s.auto_publish);
    badge.innerHTML = `<svg class="ico" aria-hidden="true"><use href="#i-bolt"/></svg><span>Auto-publish: ${s.auto_publish ? "Public" : "Off"}</span>`;
  }
}

/* ---------- jobs ---------- */
const STATUS_LABEL = { ingested: "Ingesting", analyzed: "Queued", researched: "Researched", generated: "Metadata ready", thumbnailed: "Ready", scheduled: "Scheduled", published: "Published", review: "Needs attention", failed: "Failed" };
function badgeClass(status) {
  if (status === "review") return "review";
  if (["published"].includes(status)) return "published";
  if (["generated", "thumbnailed"].includes(status)) return "generated";
  return status;
}
const JOB_STATUS_ORDER = { failed: 0, review: 1, ingested: 2, analyzed: 3, researched: 4, generated: 5, thumbnailed: 6, scheduled: 7, published: 8 };
const jobTitle = (j) => String(j.title || j.filename || "");
function sortedJobs() {
  const arr = [...S.jobs];
  if (JOB_SORT === "oldest") return arr.sort((a, b) => (a.created || 0) - (b.created || 0));
  if (JOB_SORT === "title") return arr.sort((a, b) => jobTitle(a).localeCompare(jobTitle(b)));
  if (JOB_SORT === "status") return arr.sort((a, b) => (JOB_STATUS_ORDER[a.status] ?? 99) - (JOB_STATUS_ORDER[b.status] ?? 99) || (b.created || 0) - (a.created || 0));
  return arr.sort((a, b) => (b.created || 0) - (a.created || 0));
}
function jobThumb(j) {
  return j.thumb_url
    ? `<img class="job-thumb" src="${esc(j.thumb_url)}" alt="Thumbnail for ${esc(j.filename)}">`
    : `<div class="job-thumb placeholder" aria-hidden="true"><svg class="ico"><use href="#i-play"/></svg></div>`;
}
function jobTableRow(j) {
  const status = j.status || "ingested";
  const isShort = !!j.is_short;
  const dur = j.duration ? fmtDur(j.duration) : "—";
  const created = j.created ? fmtDate(j.created) : "—";
  return `<details class="card job-table-row" data-table-row="${j.id}">
    <summary class="job-row-summary" aria-label="Expand ${esc(j.title || j.filename)}">
      <span class="job-row-thumb"><span class="job-thumb-wrap">${jobThumb(j)}<span class="job-dur">${dur}</span></span></span>
      <span class="job-row-title"><strong>${esc(j.title || j.filename)}</strong><small>#${j.id}${j.title ? " · " + esc(j.filename) : ""} · ${created}</small></span>
      <span class="job-row-cell"><span class="badge ${badgeClass(status)}">${esc(STATUS_LABEL[status] || status)}</span></span>
      <span class="job-row-cell hide-sm"><span class="badge ${isShort ? "short" : "long"}">${isShort ? "Short" : "Long"}</span></span>
      <span class="job-row-cell hide-sm mono">${dur}${j.width ? ` · ${j.width}×${j.height}` : ""}</span>
      <span class="job-row-chev" aria-hidden="true">▾</span>
    </summary>
    <div class="job-row-body">${jobCard(j)}</div>
  </details>`;
}
function renderJobs() {
  const box = $("#jobs");
  const qc = $("#queueCount"); if (qc) qc.textContent = `${S.jobs.length} video${S.jobs.length === 1 ? "" : "s"}`;
  const sortEl = $("#jobSort"), viewEl = $("#jobView");
  if (sortEl) sortEl.value = JOB_SORT;
  if (viewEl) for (const b of viewEl.querySelectorAll(".seg")) { const on = b.dataset.view === JOB_VIEW; b.classList.toggle("active", on); b.setAttribute("aria-pressed", String(on)); }
  if (!S.jobs.length) {
    box.className = "jobs";
    box.innerHTML = `<div class="card empty-state">
      <div class="empty-art" aria-hidden="true"><svg class="ico"><use href="#i-upload"/></svg></div>
      <h3>No videos yet</h3>
      <p class="muted">Upload a video above and the studio will write the metadata, then publish it public automatically. You can also explore trends first.</p>
      <div class="row" style="justify-content:center">
        <a class="btn sm" href="#upload">Upload a video</a>
        <button class="btn sm secondary" type="button" data-go-analytics>Open channel analysis</button>
      </div>
    </div>`;
    const g = box.querySelector("[data-go-analytics]"); if (g) g.addEventListener("click", () => switchTab("analytics"));
    return;
  }
  const list = sortedJobs();
  if (JOB_VIEW === "table") {
    box.className = "jobs jobs-table";
    box.innerHTML = `<div class="job-table-head" aria-hidden="true"><span>Video</span><span>Status</span><span>Type</span><span>Length</span><span></span></div>${list.map(jobTableRow).join("")}`;
  } else {
    box.className = "jobs";
    box.innerHTML = list.map(jobCard).join("");
  }
  for (const el of box.querySelectorAll("[data-act]")) el.addEventListener("click", onJobAction);
  for (const el of box.querySelectorAll(".variant")) el.addEventListener("click", () => {
    const card = el.closest(".job"); $("input[name=title]", card).value = el.dataset.t; toast("Title variant placed — press Save pack"); haptic(8);
  });
  paintFramePickers();
  scheduleCoverBackfill();
}
function setupJobView() {
  const sort = $("#jobSort"), view = $("#jobView");
  if (sort) sort.addEventListener("change", () => { JOB_SORT = sort.value; writePref("ytauto-job-sort", JOB_SORT); renderJobs(); });
  if (view) for (const b of view.querySelectorAll(".seg")) b.addEventListener("click", () => { JOB_VIEW = b.dataset.view === "table" ? "table" : "cards"; writePref("ytauto-job-view", JOB_VIEW); renderJobs(); });
}
function jobCard(j) {
  const status = j.status || "ingested";
  const dur = j.duration ? fmtDur(j.duration) : "—";
  const res = j.width && j.height ? `${j.width}×${j.height}` : "";
  const isShort = !!j.is_short;
  const variants = (j.variants || []).map((t) => `<button type="button" class="variant" data-t="${esc(t)}">${esc(t)}</button>`).join("");
  const thumb = jobThumb(j);
  return `<article class="card job" data-id="${j.id}" data-media="${esc(j.media_url)}" data-status="${esc(status)}">
    <div class="job-top">
      <div class="job-thumb-wrap">${thumb}<span class="job-dur">${dur}</span></div>
      <div class="job-info">
        <div class="job-title-row">
          <h3>${esc(j.title || j.filename)}</h3>
          <span class="badge ${badgeClass(status)}">${esc(STATUS_LABEL[status] || status)}</span>
        </div>
        <div class="meta-line">
          <span>#${j.id}</span>${j.title ? `<span>${esc(j.filename)}</span>` : ""}
          ${res ? `<span>${res}</span>` : ""}<span>${fmtSize(j.size || 0)}</span>
          ${j.auto_flow ? `<span class="badge accent">Auto → Public</span>` : ""}
          ${j.provider ? `<span class="badge soft">${esc(j.provider)} · ${j.confidence}%</span>` : ""}
          ${j.video_id ? `<a class="badge success" href="https://youtu.be/${esc(j.video_id)}" target="_blank" rel="noopener">YouTube ↗</a>` : ""}
          ${j.quota_units ? `<span class="badge soft">${j.quota_units} units</span>` : ""}
          ${j.has_captions ? `<span class="badge soft">CC</span>` : ""}
          ${j.playlist_id ? `<span class="badge soft">playlist</span>` : ""}
        </div>
        <div class="job-type-row">
          <span class="small muted">Video type</span>
          <div class="segmented sm" role="radiogroup" aria-label="Video type for job ${j.id}">
            <button type="button" class="seg ${!j.type_override ? "active" : ""}" data-act="type" data-type="" role="radio" aria-checked="${!j.type_override}">Auto</button>
            <button type="button" class="seg ${j.type_override === "short" ? "active" : ""}" data-act="type" data-type="short" role="radio" aria-checked="${j.type_override === "short"}">Shorts</button>
            <button type="button" class="seg ${j.type_override === "long" ? "active" : ""}" data-act="type" data-type="long" role="radio" aria-checked="${j.type_override === "long"}">Long</button>
          </div>
          <span class="badge ${isShort ? "short" : "long"}">${isShort ? "Short" : "Long"}${j.type_override ? " · manual" : " · auto"}</span>
        </div>
      </div>
    </div>
    ${j.error ? `<div class="alert error" role="alert">${esc(j.error)}</div>` : ""}
    ${j.retry_at ? `<div class="alert info">Auto-retry scheduled: ${esc(new Date(j.retry_at * 1000).toLocaleString())}</div>` : ""}
    ${j.publish_at ? `<div class="small muted" style="margin-top:8px">Scheduled for ${esc(j.publish_at)} · ${esc(j.visibility || "private")}</div>` : ""}
    <div class="job-actions">
      <button class="btn sm" data-act="generate" type="button">${j.title ? "Regenerate metadata" : "Generate metadata"}</button>
      <button class="btn sm secondary" data-act="save" type="button">Save changes</button>
      <button class="btn sm ghost" data-act="copy" type="button">Copy pack</button>
      <button class="btn sm danger-ghost" data-act="delete" type="button">Delete</button>
    </div>
    <details class="job-details">
      <summary><span>Edit details, thumbnail &amp; title variants</span><span class="chev">+</span></summary>
      <div class="details-body">
        ${j.thumb_url ? `<img class="thumb-preview" src="${esc(j.thumb_url)}" alt="Thumbnail preview for ${esc(j.filename)}">` : ""}
        <label>Title (${(j.title || "").length}/100)</label>
        <input type="text" name="title" maxlength="100" value="${esc(j.title || "")}">
        <label>Description</label>
        <textarea name="description" maxlength="5000">${esc(j.description || "")}</textarea>
        <label>Tags (comma separated)</label>
        <input type="text" name="tags" value="${esc((j.tags || []).join(", "))}">
        <label>Video summary / key points <span class="optional">used when regenerating</span></label>
        <textarea name="notes" maxlength="5000" placeholder="Paste what the video actually covers…">${esc(j.notes || "")}</textarea>
        <label>Topic</label>
        <input type="text" name="topic" maxlength="200" value="${esc(j.topic || "")}">
        ${variants ? `<label>Title variants from AI</label><div class="variants">${variants}</div>` : ""}
        <div class="frame-picker" data-frames="${j.id}"></div>
        <div class="row" style="margin-top:10px">
          <button class="btn sm ghost" data-act="save" type="button">Save pack</button>
          <label class="btn sm ghost" style="display:inline-flex;margin:0">Upload thumb<input type="file" accept="image/jpeg,image/png" hidden data-act="thumbfile"></label>
          <button class="btn sm ghost" data-act="capture" type="button">Capture thumb</button>
          <button class="btn sm ghost" data-act="capture-title" type="button">Capture + title</button>
          <button class="btn sm ghost" data-act="frames" type="button">Pick from 5 frames</button>
        </div>
      </div>
    </details>
    <details class="job-details">
      <summary><span>Transcript, captions &amp; playlist</span><span class="chev">+</span></summary>
      <div class="details-body">
        <label>Transcript <span class="optional">feeds the AI prompt; transcribe ≤24 MB with Groq Whisper</span></label>
        <textarea name="transcript" maxlength="20000">${esc(j.transcript || "")}</textarea>
        <div class="row" style="margin-top:8px">
          <button class="btn sm ghost" data-act="save-transcript" type="button">Save transcript</button>
          <button class="btn sm ghost" data-act="transcribe" type="button">Transcribe (Whisper)</button>
        </div>
        <label>YouTube playlist ID <span class="optional">optional · +50 quota units</span></label>
        <input type="text" name="playlist_id" maxlength="40" value="${esc(j.playlist_id || "")}">
        <label>Captions file (.srt / .vtt) <span class="optional">+400 units; Whisper builds SRT automatically</span></label>
        <div class="row">
          <label class="btn sm ghost" style="display:inline-flex;margin:0">Upload captions<input type="file" accept=".srt,.vtt,text/plain" hidden data-act="captionsfile"></label>
          <span class="small muted">${j.has_captions ? "captions ready ✓" : "no captions yet"}</span>
        </div>
      </div>
    </details>
    <details class="job-details">
      <summary><span>Preview video</span><span class="chev">+</span></summary>
      <div class="details-body">
        <video class="job-video" controls loading="lazy" preload="none" width="640" height="360" ${j.thumb_url ? `poster="${esc(j.thumb_url)}"` : ""} src="${esc(j.media_url)}"></video>
      </div>
    </details>
    <details class="job-details">
      <summary><span>Publish &amp; schedule</span><span class="chev">+</span></summary>
      <div class="details-body">
        <div class="form-grid two">
          <div><label>Visibility</label>
            <select name="visibility">${["public", "unlisted", "private"].map((v) => `<option value="${v}" ${(j.visibility || "public") === v ? "selected" : ""}>${v}</option>`).join("")}</select></div>
          <div><label>Publish at <span class="optional">optional, YouTube schedules as private</span></label><input type="datetime-local" name="publish_at" value="${esc(j.publish_at ? j.publish_at.slice(0, 16) : "")}"></div>
        </div>
        <div class="row" style="margin-top:10px">
          <button class="btn sm secondary" data-act="schedule" type="button" ${j.video_id ? "disabled" : ""}>Save schedule</button>
          <button class="btn sm" data-act="publish" type="button" ${j.video_id ? "disabled" : ""}>${j.video_id ? "Uploaded" : "Publish now"}</button>
          ${j.video_id ? `<button class="btn sm secondary" data-act="visibility" type="button">Update visibility on YouTube</button>` : ""}
        </div>
        <p class="small muted" style="margin:8px 0 0">Uploads use YouTube's separate 100/day upload bucket. Playlist +50, captions +400, thumbnail +50 from the 10,000 other units/day. YouTube's own channel daily upload limit may still apply — wait 24h or unlock Advanced features in YouTube Studio → Settings → Channel → Feature eligibility. Never upload content you do not own.</p>
      </div>
    </details>
  </article>`;
}

async function onJobAction(ev) {
  const el = ev.target.closest("[data-act]"); if (!el) return;
  const act = el.dataset.act;
  if (act === "thumbfile" || act === "captionsfile") return;
  const card = el.closest(".job"); const id = Number(card.dataset.id);
  const val = (name) => $(`[name=${name}]`, card)?.value ?? "";
  try {
    if (act === "type") {
      const type = el.dataset.type || "";
      const job = await api(`/api/jobs/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type_override: type }) });
      toast(`Video type: ${job.type_override === "short" ? "Shorts (manual)" : job.type_override === "long" ? "Long video (manual)" : job.is_short ? "Auto → Short" : "Auto → Long"}${job.title && job.status !== "published" ? " · regenerate metadata to refresh" : ""}`, 4200);
      await refresh(); haptic(8);
    } else if (act === "save") {
      const tags = val("tags").split(",").map((s) => s.trim()).filter(Boolean);
      await api(`/api/jobs/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: val("title"), description: val("description"), topic: val("topic"), notes: val("notes"), tags, playlist_id: val("playlist_id"), visibility: val("visibility") }) });
      toast("Pack saved"); await refresh();
    } else if (act === "generate") {
      el.disabled = true; el.textContent = "Racing providers…"; toast("Generating metadata with the AI pool…", 6000);
      const fresh = !!(val("title") || "").trim();
      const job = await jpost(`/api/jobs/${id}/generate`, { topic: val("topic"), notes: val("notes"), fresh });
      if (job.status === "review") toast(job.error || "Needs attention — below threshold or blocked word", 5000);
      else toast(`Metadata ready via ${job.provider}/${job.model}`, 4200);
      await refresh();
    } else if (act === "research") {
      toast("Researching trends…");
      const r = await api(`/api/research?region=${$("#region").value}&q=${encodeURIComponent(val("topic"))}`);
      toast(`Top trend: ${r.titles?.[0] || "none"}`, 4500);
      await refresh();
    } else if (act === "delete") {
      if (!confirm(`Delete job #${id} and its local media?`)) return;
      await api(`/api/jobs/${id}`, { method: "DELETE" }); revokeFrames(id); toast("Deleted"); await refresh();
    } else if (act === "schedule") {
      let pa = val("publish_at");
      if (pa) pa = new Date(pa).toISOString().replace(/\.\d{3}Z$/, "Z");
      const job = await jpost(`/api/jobs/${id}/schedule`, { publish_at: pa, visibility: val("visibility"), playlist_id: val("playlist_id") });
      toast(job.publish_at ? "Schedule saved" : "Visibility saved"); await refresh();
    } else if (act === "publish") {
      el.disabled = true; el.textContent = "Uploading…"; toast("Uploading to YouTube — background worker is on it", 8000);
      let pa = val("publish_at");
      if (pa) pa = new Date(pa).toISOString().replace(/\.\d{3}Z$/, "Z");
      const job = await jpost(`/api/jobs/${id}/publish`, { playlist_id: val("playlist_id"), visibility: val("visibility"), publish_at: pa });
      toast(`Uploaded (${job.visibility}): ${job.video_id || "ok"}`, 5000); await refresh(); await loadChannel(true);
    } else if (act === "visibility") {
      el.disabled = true; el.textContent = "Updating…";
      try {
        const job = await jpost(`/api/jobs/${id}/visibility`, { visibility: val("visibility") });
        toast(`Visibility on YouTube is now ${job.visibility}`, 5000); await refresh(); await loadChannel(true);
      } finally { el.disabled = false; el.textContent = "Update visibility on YouTube"; }
    } else if (act === "copy") {
      const text = `${val("title")}\n\n${val("description")}\n\nTags: ${val("tags")}`;
      try { await navigator.clipboard.writeText(text); toast("Copied title, description & tags", 4500); }
      catch { toast("Copy failed — select the text manually", 4000); }
    } else if (act === "frames") {
      const src = card.dataset.media;
      if (!src) return toast("Media missing for this job");
      const label = el.textContent; el.disabled = true; el.textContent = "Extracting 5 frames…";
      try {
        const rec = await extractFrameOptions(id, src);
        if (rec.error) toast(rec.error, 4200);
        else toast(`5 frames extracted — pick a cover`, 3600);
      } finally { el.disabled = false; el.textContent = label; }
    } else if (act === "capture" || act === "capture-title") {
      const src = card.dataset.media;
      if (!src) return toast("Media missing for this job");
      const label = el.textContent; el.disabled = true; el.textContent = "Capturing…";
      try {
        await captureAndUpload(id, src, act === "capture-title" ? (val("title") || val("topic")) : "");
        toast(act === "capture-title" ? "Thumbnail captured with title overlay" : "Thumbnail captured");
      } finally { el.disabled = false; el.textContent = label; }
      await refresh();
    } else if (act === "save-transcript") {
      await jpost(`/api/jobs/${id}/transcribe`, { transcript: val("transcript") });
      toast("Transcript saved"); await refresh();
    } else if (act === "transcribe") {
      el.disabled = true; el.textContent = "Transcribing…"; toast("Transcribing with Groq Whisper…", 6000);
      try { await jpost(`/api/jobs/${id}/transcribe`, {}); toast("Transcribed"); }
      finally { el.disabled = false; el.textContent = "Transcribe (Whisper)"; }
      await refresh();
    }
  } catch (e) { toast(e.message || String(e), 5000); await refresh().catch(() => {}); }
}
document.addEventListener("change", async (ev) => {
  const el = ev.target; const f = el.files?.[0];
  if (el.dataset.act === "thumbfile") {
    const card = el.closest(".job"); const id = Number(card.dataset.id);
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) return toast("Thumbnail must be ≤ 2 MB", 4000);
    try {
      await api(`/api/jobs/${id}/thumbnail`, { method: "POST", headers: { "Content-Type": f.type || "image/jpeg" }, body: f });
      toast("Thumbnail uploaded"); await refresh();
    } catch (e) { toast(e.message, 4500); }
  } else if (el.dataset.act === "captionsfile") {
    const card = el.closest(".job"); const id = Number(card.dataset.id);
    if (!f) return;
    try {
      await jpost(`/api/jobs/${id}/captions`, { captions: await f.text(), lang: "en" });
      toast("Captions saved"); await refresh();
    } catch (e) { toast(e.message, 4500); }
  }
});

/* ---------- browser media analysis, perceptual hash, thumbnails ---------- */
function loadVideoMeta(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video"); v.preload = "metadata"; v.muted = true; v.playsInline = true;
    v.onloadedmetadata = () => resolve({ duration: v.duration || 0, width: v.videoWidth || 0, height: v.videoHeight || 0, video: v });
    v.onerror = () => reject(new Error("Browser could not read video metadata"));
    v.src = url;
  });
}
const seekTo = (v, t) => new Promise((res, rej) => {
  const done = () => { v.removeEventListener("seeked", done); v.removeEventListener("error", bad); res(); };
  const bad = () => { v.removeEventListener("seeked", done); v.removeEventListener("error", bad); rej(new Error("seek failed")); };
  v.addEventListener("seeked", done); v.addEventListener("error", bad);
  v.currentTime = Math.max(0, t);
});
async function analyzeJob(id, url) {
  try {
    const m = await loadVideoMeta(url);
    await jpost(`/api/jobs/${id}/analyze`, { duration: m.duration, width: m.width, height: m.height });
  } catch (e) { console.warn("analyze failed", e); }
}
async function computePhash(url) {
  try {
    const m = await loadVideoMeta(url);
    await seekTo(m.video, Math.min(0.5, (m.duration || 1) * 0.1));
    const c = document.createElement("canvas"); c.width = 16; c.height = 16;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(m.video, 0, 0, 16, 16);
    const d = ctx.getImageData(0, 0, 16, 16).data;
    const gray = [];
    for (let i = 0; i < 256; i++) gray.push(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]);
    const avg = gray.reduce((a, b) => a + b, 0) / 256;
    let hex = "";
    for (let i = 0; i < 256; i += 4) {
      let nib = 0;
      for (let j = 0; j < 4; j++) nib = (nib << 1) | (gray[i + j] > avg ? 1 : 0);
      hex += nib.toString(16);
    }
    return hex;
  } catch { return ""; }
}
function frameScore(ctx, w, h) {
  const d = ctx.getImageData(0, 0, w, h).data;
  const sw = Math.min(w, 64), sh = Math.min(h, 36);
  let sum = 0, sum2 = 0, edges = 0, sat = 0, n = 0, prev = -1;
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const px = Math.floor(x * w / sw), py = Math.floor(y * h / sh), i = (py * w + px) * 4;
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    sum += lum; sum2 += lum * lum; n++;
    if (prev >= 0) edges += Math.abs(lum - prev);
    prev = lum;
    sat += Math.max(r, g, b) - Math.min(r, g, b);
  }
  const mean = sum / n, contrast = sum2 / n - mean * mean;
  return edges / n + Math.sqrt(Math.max(0, contrast)) * 0.6 + (sat / n) * 0.15;
}
async function captureAndUpload(id, url, overlayText = "") {
  const m = await loadVideoMeta(url);
  const v = m.video;
  const W = 1280;
  const scale = W / (v.videoWidth || W);
  const H = Math.round((v.videoHeight || 720) * scale);
  const canvas = document.createElement("canvas"); canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const dur = v.duration || 1;
  let bestT = Math.min(0.5, dur * 0.1), bestScore = -1;
  for (const frac of [0.1, 0.25, 0.45, 0.7]) {
    const t = Math.min(Math.max(0.05, dur * frac), Math.max(0.05, dur - 0.1));
    await seekTo(v, t);
    ctx.drawImage(v, 0, 0, W, H);
    const sc = frameScore(ctx, W, H);
    if (sc > bestScore) { bestScore = sc; bestT = t; }
  }
  await seekTo(v, bestT);
  ctx.drawImage(v, 0, 0, W, H);
  if (overlayText.trim()) {
    const text = overlayText.trim();
    let size = Math.round(H * 0.085);
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    const font = (s) => `800 ${s}px "Nunito Sans", system-ui, sans-serif`;
    const wrap = (t, s) => {
      ctx.font = font(s);
      const words = t.split(/\s+/), lines = []; let line = "";
      for (const w of words) {
        const test = line ? line + " " + w : w;
        if (ctx.measureText(test).width > W * 0.86 && line) { lines.push(line); line = w; } else line = test;
      }
      if (line) lines.push(line);
      return lines.slice(0, 3);
    };
    let lines = wrap(text, size);
    while (size > 26 && (lines.length > 2 || lines.some((l) => ctx.measureText(l).width > W * 0.88))) { size -= 4; lines = wrap(text, size); }
    const lh = size * 1.12, boxH = lh * lines.length + size * 0.5;
    ctx.fillStyle = "rgba(0,0,0,0.62)"; ctx.fillRect(0, H - boxH, W, boxH);
    ctx.font = font(size); ctx.lineJoin = "round"; ctx.lineWidth = Math.max(6, size * 0.14);
    ctx.strokeStyle = "#000"; ctx.fillStyle = "#fff";
    lines.forEach((l, i) => { const y = H - boxH + size * 0.35 + lh * (i + 0.5); ctx.strokeText(l, W / 2, y); ctx.fillText(l, W / 2, y); });
  }
  const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.86));
  if (!blob) throw new Error("Could not encode thumbnail");
  if (blob.size > 2 * 1024 * 1024) throw new Error("Captured thumbnail over 2 MB");
  await api(`/api/jobs/${id}/thumbnail`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob });
}

/* ---------- 5-frame cover picker ---------- */
function revokeFrames(id) {
  const rec = FRAMES.get(id); if (!rec) return;
  for (const f of rec.frames || []) { try { URL.revokeObjectURL(f.url); } catch {} }
  FRAMES.delete(id);
}
async function uploadThumbBlob(id, blob) {
  if (blob.size > 2 * 1024 * 1024) throw new Error("Cover frame over 2 MB");
  return api(`/api/jobs/${id}/thumbnail`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob });
}
async function extractFrameOptions(id, url) {
  const existing = FRAMES.get(id);
  if (existing?.frames?.length) return existing;
  if (existing?.loading) return existing.promise;
  const rec = { frames: [], loading: true, error: "", selected: null, best: 0 };
  FRAMES.set(id, rec);
  paintFramePickers(id);
  rec.promise = (async () => {
    try {
      const m = await loadVideoMeta(url);
      const v = m.video;
      const dur = v.duration || 1;
      const W = 480;
      const H = Math.max(2, Math.round(W * (v.videoHeight || 9) / (v.videoWidth || 16)));
      const c = document.createElement("canvas"); c.width = W; c.height = H;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      for (const frac of [0.08, 0.28, 0.48, 0.68, 0.88]) {
        const t = Math.min(Math.max(0.05, dur * frac), Math.max(0.05, dur - 0.12));
        await seekTo(v, t);
        ctx.drawImage(v, 0, 0, W, H);
        const score = frameScore(ctx, W, H);
        const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.82));
        if (!blob) continue;
        rec.frames.push({ t, score, blob, url: URL.createObjectURL(blob) });
      }
      if (!rec.frames.length) rec.error = "No frames could be read from this video";
      else rec.best = rec.frames.reduce((b, f, i) => (f.score > rec.frames[b].score ? i : b), 0);
    } catch { rec.error = "Could not read frames from this video"; }
    rec.loading = false;
    paintFramePickers(id);
    return rec;
  })();
  return rec.promise;
}
function paintFramePickers(onlyId = null) {
  const nodes = onlyId == null ? $$(".frame-picker[data-frames]") : $$(`.frame-picker[data-frames="${onlyId}"]`);
  for (const box of nodes) {
    const id = Number(box.dataset.frames);
    const rec = FRAMES.get(id);
    if (!rec) { box.innerHTML = ""; continue; }
    if (rec.loading) {
      box.innerHTML = `<div class="frame-picker-head"><strong>Cover frames</strong><span class="small muted">Extracting 5 frame options…</span></div>`;
      continue;
    }
    if (rec.error) {
      box.innerHTML = `<div class="frame-picker-head"><strong>Cover frames</strong><span class="small muted">${esc(rec.error)}</span></div>`;
      continue;
    }
    if (!rec.frames.length) { box.innerHTML = ""; continue; }
    box.innerHTML = `<div class="frame-picker-head"><strong>Cover frames</strong><span class="small muted">Pick 1 of ${rec.frames.length} extracted moments</span></div>
      <div class="frame-strip" role="group" aria-label="Cover frame options">${rec.frames.map((f, i) => (
        `<button type="button" class="frame-opt${rec.selected === i ? " active" : ""}" data-frame="${i}" aria-pressed="${rec.selected === i}" aria-label="Use cover frame ${i + 1} at ${fmtDur(f.t)}">
          <img src="${f.url}" alt="" loading="lazy"><span class="frame-time">${fmtDur(f.t)}</span>${rec.selected === i ? '<span class="frame-check" aria-hidden="true">✓</span>' : ""}
        </button>`)).join("")}</div>`;
    box.querySelectorAll(".frame-opt").forEach((btn) => btn.addEventListener("click", () => chooseFrame(id, Number(btn.dataset.frame), btn)));
  }
}
async function chooseFrame(id, idx, btn = null) {
  const rec = FRAMES.get(id);
  const f = rec?.frames?.[idx];
  if (!f) return;
  if (btn) btn.disabled = true;
  try {
    await uploadThumbBlob(id, f.blob);
    rec.selected = idx;
    paintFramePickers(id);
    toast(`Cover frame set · ${fmtDur(f.t)}`, 3200);
    await refresh();
  } catch (e) { toast(e.message || String(e), 4500); if (btn) btn.disabled = false; }
}
async function autoPickCover(id, url, msgEl = null) {
  const rec = await extractFrameOptions(id, url);
  if (!rec.frames.length) return rec;
  const bi = rec.best ?? 0;
  await uploadThumbBlob(id, rec.frames[bi].blob);
  rec.selected = bi;
  paintFramePickers(id);
  if (msgEl) msgEl.textContent += " · cover picked (5 frames ready in card)";
  return rec;
}

function scheduleCoverBackfill(delay = 450) {
  const has = S.jobs.some((j) => j.media_url && !j.thumb_url && j.status !== "ingested" && !COVER_TRIED.has(j.id) && !FRAMES.has(j.id));
  if (!has || COVER_BUSY) return;
  clearTimeout(COVER_TIMER);
  COVER_TIMER = setTimeout(backfillOneCover, delay);
}
async function backfillOneCover() {
  if (COVER_BUSY) return;
  const job = S.jobs.find((j) => j.media_url && !j.thumb_url && j.status !== "ingested" && !COVER_TRIED.has(j.id) && !FRAMES.has(j.id));
  if (!job) return;
  COVER_BUSY = true; COVER_TRIED.add(job.id);
  try {
    const rec = await extractFrameOptions(job.id, job.media_url);
    if (rec.frames?.length) {
      const bi = rec.best ?? 0;
      await uploadThumbBlob(job.id, rec.frames[bi].blob);
      rec.selected = bi;
      paintFramePickers(job.id);
      await refresh();
    }
  } catch (e) { console.warn("cover backfill failed", e); }
  finally { COVER_BUSY = false; scheduleCoverBackfill(150); }
}

function uploadChunk(url, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / Math.max(1, e.total)); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let m = "chunk failed"; try { m = JSON.parse(xhr.responseText).error || m; } catch {}
      reject(new Error(m));
    };
    xhr.onerror = () => reject(new Error("Network error during upload — try again"));
    xhr.ontimeout = () => reject(new Error("Upload timed out — try again"));
    xhr.send(blob);
  });
}

async function uploadFile(file, topic, notes, typeOverride, onEvent = null) {
  if (!file) return;
  const prog = $("#prog"), wrap = $("#progWrap"), msg = $("#uploadMsg");
  wrap.classList.remove("hidden"); prog.style.transform = "scaleX(0)"; msg.textContent = "Uploading " + file.name + "…";
  const t0 = performance.now();
  const paint = (loaded, phase = "upload") => {
    const frac = Math.min(1, loaded / Math.max(1, file.size));
    const elapsed = Math.max(0.05, (performance.now() - t0) / 1000);
    const speed = loaded / elapsed;
    const eta = frac >= 1 ? "0:00" : (speed > 0 ? fmtDur((file.size - loaded) / speed) : "—");
    prog.style.transform = `scaleX(${frac})`;
    wrap.setAttribute("aria-valuenow", String(Math.round(frac * 100)));
    if (phase === "upload") {
      const pct = Math.floor(frac * 100);
      msg.textContent = `Uploading ${file.name} — ${pct}% (${fmtSize(loaded)} / ${fmtSize(file.size)}) · ${fmtSize(speed)}/s · ETA ${eta}`;
      onEvent?.({ phase: "upload", progress: frac, label: `${pct}%`, detail: `${fmtSize(loaded)} / ${fmtSize(file.size)} · ${fmtSize(speed)}/s · ETA ${eta}` });
    }
  };
  onEvent?.({ phase: "init", progress: 0, label: "Preparing", detail: fmtSize(file.size) });
  paint(0);
  const init = await jpost("/api/upload/init", { name: file.name, size: file.size, mime: file.type || "video/mp4" });
  for (let off = 0; off < file.size; off += init.chunk_size) {
    const end = Math.min(file.size, off + init.chunk_size);
    await uploadChunk(`/api/upload/${init.id}?offset=${off}`, file.slice(off, end), (p) => paint(off + p * (end - off)));
    paint(end);
  }
  prog.style.transform = "scaleX(1)";
  msg.textContent = "Analyzing in browser…";
  onEvent?.({ phase: "analyze", progress: 1, label: "Analyzing", detail: "Reading duration, resolution & perceptual hash" });
  let meta = { duration: 0, width: 0, height: 0 }, phash = "";
  const objUrl = URL.createObjectURL(file);
  try { meta = await loadVideoMeta(objUrl); } catch {}
  try { phash = await computePhash(objUrl); } catch {}
  try {
    const r = await fetch(`/api/upload/${init.id}/finish`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic, notes, duration: meta.duration, width: meta.width, height: meta.height, phash, type_override: typeOverride }),
    });
    const job = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(job.error || "upload finish failed");
    msg.textContent = `Analyzed as ${job.is_short ? "Short" : "Long"} · ${fmtDur(meta.duration)} · ${meta.width}×${meta.height}. AI metadata + public publish running in background…`;
    toast(`Uploaded as job #${job.id} — auto metadata & public publish started`, 4500);
    onEvent?.({ phase: "cover", progress: 1, label: "Picking cover", detail: "Extracting 5 candidate frames" });
    try { await autoPickCover(job.id, job.media_url, msg); } catch (e) { console.warn(e); }
    $("#file").value = ""; await refresh();
  } finally { URL.revokeObjectURL(objUrl); }
}

function uploadQueueRow(f, i) {
  return `<div class="upload-q-item" data-q="${i}" data-state="queued">
    <span class="upload-q-state">Queued</span>
    <div class="upload-q-copy"><strong>${esc(f.name)}</strong><small>${fmtSize(f.size)} · queued</small><div class="upload-q-bar"><i></i></div></div>
  </div>`;
}
function updateUploadQueue(i, ev) {
  const row = $(`#uploadQueue [data-q="${i}"]`); if (!row) return;
  const state = ev.phase === "done" ? "done" : ev.phase === "error" ? "failed" : "active";
  row.dataset.state = state;
  row.querySelector(".upload-q-state").textContent = ev.label || (state === "done" ? "Done" : state === "failed" ? "Failed" : "Working");
  const small = row.querySelector("small"); if (small) small.textContent = ev.detail || "";
  const bar = row.querySelector(".upload-q-bar i");
  if (bar) bar.style.transform = `scaleX(${Math.max(0, Math.min(1, Number(ev.progress) || 0))})`;
}

function setupUpload() {
  const drop = $("#drop"), input = $("#file");
  const pick = () => input.click();
  drop.addEventListener("click", pick);
  drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } });
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); const fs = e.dataTransfer.files; if (fs?.length) doUpload(fs); });
  input.addEventListener("change", () => { const fs = input.files; if (fs?.length) doUpload(fs); });
  for (const b of $$("#uploadType .seg")) b.addEventListener("click", () => {
    uploadType = b.dataset.type || "";
    for (const x of $$("#uploadType .seg")) { const on = x === b; x.classList.toggle("active", on); x.setAttribute("aria-checked", String(on)); }
    $("#uploadTypeHint").textContent = uploadType === "short" ? "Forced as a Short (vertical, up to 3 minutes)." : uploadType === "long" ? "Forced as a long-form landscape video." : "Auto detects Shorts from duration and aspect ratio.";
    haptic(6);
  });
  async function doUpload(fileList) {
    const files = [...(fileList || [])].filter(Boolean);
    if (!files.length) return;
    const q = $("#uploadQueue");
    if (q) q.innerHTML = files.map(uploadQueueRow).join("");
    let ok = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      updateUploadQueue(i, { phase: "queued", label: "Starting", detail: fmtSize(f.size), progress: 0 });
      try {
        await uploadFile(f, $("#topic").value, $("#notes").value, uploadType, (ev) => updateUploadQueue(i, ev));
        ok++;
        updateUploadQueue(i, { phase: "done", label: "Done", detail: "Metadata + public publish queued · 5 cover frames ready", progress: 1 });
      } catch (e) {
        updateUploadQueue(i, { phase: "error", label: "Failed", detail: e.message || String(e), progress: 0 });
        $("#uploadMsg").textContent = `Upload failed: ${f.name} — ${e.message || e}`;
        toast(`Upload failed: ${f.name} — ${e.message || e}`, 5000);
      } finally { $("#progWrap").classList.add("hidden"); }
    }
    if (files.length > 1) toast(`${ok}/${files.length} video${files.length === 1 ? "" : "s"} queued for auto publish`, 4200);
    if (input) input.value = "";
  }
}

/* ---------- Google Photos Picker ---------- */
async function runPhotosPicker() {
  const btn = $("#photosPick"), status = $("#photosStatus"), list = $("#photosList");
  list.innerHTML = ""; btn.disabled = true; status.textContent = "Creating picker session…";
  try {
    const s = await jpost("/api/photos/session", {});
    status.textContent = "Select media in the Google Photos tab, then wait here…";
    window.open(s.pickerUri, "_blank", "noopener");
    const interval = Math.max(2000, Math.min(10000, Number(s.pollingConfig?.pollInterval?.seconds || 2) * 1000));
    const deadline = Date.now() + 10 * 60 * 1000;
    let items = [];
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, interval));
      const st = await api(`/api/photos/session/${encodeURIComponent(s.id)}`);
      if (st.mediaItemsSet) { items = st.items || []; break; }
    }
    if (!items.length) { status.textContent = "No items picked (or timed out)."; btn.disabled = false; return; }
    status.textContent = `${items.length} item(s) picked. Importing videos automatically…`;
    list.innerHTML = items.map((it) => `<div class="res-item"><span class="rank">${String(it.mime || "").startsWith("video/") ? '<svg class="ico" aria-hidden="true"><use href="#i-play"/></svg>' : '<svg class="ico" aria-hidden="true"><use href="#i-image"/></svg>'}</span>
      <div class="grow"><div>${esc(it.filename || it.id)}</div><div class="small muted">${esc(it.mime)} · ${it.width || "?"}×${it.height || "?"}</div></div>
      ${String(it.mime || "").startsWith("video/") ? `<button class="btn sm" data-import="${esc(it.id)}" type="button">Import</button>` : ""}</div>`).join("");
    const importOne = async (b) => {
      if (b.dataset.done) return;
      b.disabled = true; b.textContent = "Importing…";
      try {
        const job = await jpost("/api/photos/import", { session_id: s.id, item_id: b.dataset.import, topic: $("#topic").value, notes: $("#notes").value, type_override: uploadType });
        status.textContent = `Downloaded ${job.filename} — analyzing…`;
        await analyzeJob(job.id, job.media_url);
        try { await captureAndUpload(job.id, job.media_url); } catch {}
        toast(`Imported as job #${job.id} — auto flow started`);
        await refresh();
        b.dataset.done = "1"; b.textContent = "Imported ✓";
      } catch (e) { toast(e.message, 5000); b.disabled = false; b.textContent = "Import"; }
    };
    const btns = [...list.querySelectorAll("[data-import]")];
    for (const b of btns) b.addEventListener("click", () => importOne(b));
    if (!btns.length) status.textContent = "No videos picked — pick a video in Google Photos and try again.";
    else {
      for (let i = 0; i < btns.length; i++) {
        status.textContent = `Importing video ${i + 1} of ${btns.length} from Google Photos…`;
        await importOne(btns[i]);
      }
      status.textContent = `Done — ${btns.filter((b) => b.dataset.done).length} video(s) imported.`;
    }
  } catch (e) {
    status.innerHTML = `${esc(e.message)} — <a href="/api/oauth/start?scope=all">connect Google Photos scope</a>`;
  } finally { btn.disabled = false; }
}

/* ---------- research ---------- */
function sortedResearch() {
  const popular = [...(RESEARCH?.popular || [])];
  const n = (v) => Number(v.views) || 0;
  if (RES_SORT === "low") return popular.sort((a, b) => n(a) - n(b));
  if (RES_SORT === "title") return popular.sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));
  if (RES_SORT === "channel") return popular.sort((a, b) => String(a.channel || "").localeCompare(String(b.channel || "")));
  return popular.sort((a, b) => n(b) - n(a));
}
function renderResearch() {
  const box = $("#researchOut"); if (!box || !RESEARCH) return;
  const r = RESEARCH, items = sortedResearch();
  const table = `<div class="table-wrap"><table class="table res-table">
    <thead><tr><th>#</th><th>Video</th><th>Channel</th><th class="num">Views</th></tr></thead>
    <tbody>${items.map((p, i) => `<tr><td>${String(i + 1).padStart(2, "0")}</td><td>${esc(p.title)}</td><td>${esc(p.channel)}</td><td class="num">${Number(p.views || 0).toLocaleString()}</td></tr>`).join("")}</tbody>
  </table></div>`;
  const grid = `<div class="res-grid">${items.map((p, i) => `<div class="res-item"><span class="rank">${String(i + 1).padStart(2, "0")}</span><div><div style="font-weight:700">${esc(p.title)}</div><div class="small muted">${esc(p.channel)} · ${Number(p.views || 0).toLocaleString()} views</div></div></div>`).join("")}</div>`;
  box.innerHTML = `
    <section class="card res-card">
      <div class="card-head">
        <div><h2>Trending in ${esc(r.region)}</h2><span class="small muted">${items.length} videos · ${RES_VIEW === "table" ? "compact table" : "card grid"}</span></div>
        <div class="view-tools">
          <label class="sr-only" for="resSort">Sort trending videos</label>
          <select id="resSort" aria-label="Sort trending videos">
            <option value="views"${RES_SORT === "views" ? " selected" : ""}>Most views</option>
            <option value="low"${RES_SORT === "low" ? " selected" : ""}>Fewest views</option>
            <option value="title"${RES_SORT === "title" ? " selected" : ""}>Title A–Z</option>
            <option value="channel"${RES_SORT === "channel" ? " selected" : ""}>Channel A–Z</option>
          </select>
          <div class="segmented sm" id="resView" role="group" aria-label="Research layout">
            <button class="seg${RES_VIEW === "table" ? " active" : ""}" data-v="table" type="button" aria-pressed="${RES_VIEW === "table"}">Table</button>
            <button class="seg${RES_VIEW === "grid" ? " active" : ""}" data-v="grid" type="button" aria-pressed="${RES_VIEW === "grid"}">Grid</button>
          </div>
        </div>
      </div>
      ${items.length ? (RES_VIEW === "table" ? table : grid) : '<p class="muted small">No trending videos returned.</p>'}
    </section>
    <details class="card res-card" open>
      <summary><span class="summary-title">Keyword clusters <span class="badge">${(r.clusters || []).length}</span></span><span class="chev">+</span></summary>
      <div class="details-body"><div class="tags">${(r.clusters || []).map((c) => `<span class="tag">${esc(c.word)} ×${c.count}</span>`).join("") || '<span class="muted small">None</span>'}</div></div>
    </details>
    <details class="card res-card"${r.suggestions?.length ? " open" : ""}>
      <summary><span class="summary-title">Search suggestions <span class="badge">${(r.suggestions || []).length}</span></span><span class="chev">+</span></summary>
      <div class="details-body">${r.suggestions?.length ? `<div class="tags">${r.suggestions.map((s) => `<span class="tag">${esc(s)}</span>`).join("")}</div>` : '<span class="muted small">None</span>'}</div>
    </details>`;
  const sortEl = $("#resSort");
  sortEl?.addEventListener("change", () => { RES_SORT = sortEl.value; writePref("ytauto-res-sort", RES_SORT); renderResearch(); });
  for (const b of box.querySelectorAll("#resView .seg")) b.addEventListener("click", () => { RES_VIEW = b.dataset.v === "grid" ? "grid" : "table"; writePref("ytauto-res-view", RES_VIEW); renderResearch(); });
}
async function doResearch() {
  const btn = $("#researchBtn"); btn.disabled = true; btn.textContent = "Researching…";
  try {
    const region = $("#region").value;
    const r = await api(`/api/research?region=${region}&q=${encodeURIComponent($("#rq").value)}&remember=1`);
    RESEARCH = r;
    renderResearch();
    await refresh();
  } catch (e) { toast(e.message, 4500); }
  finally { btn.disabled = false; btn.innerHTML = '<svg class="ico" aria-hidden="true"><use href="#i-bolt"/></svg>Research trends'; }
}

/* ---------- analytics / AI coach ---------- */
function renderAnalytics(a) {
  const box = $("#analyticsOut"); if (!box) return;
  if (!a?.ok) { box.innerHTML = a?.error ? `<div class="alert error">${esc(a.error)}</div>` : `<p class="small muted">No analytics synced yet.</p>`; return; }
  const rows = a.rows || [];
  box.innerHTML = rows.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Video</th><th>Views</th><th>Watch min</th><th>Avg view</th><th>Retention</th><th>Likes</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td><a href="https://youtu.be/${esc(r.video)}" target="_blank" rel="noopener">${esc(r.video)}</a></td><td>${Number(r.views || 0).toLocaleString()}</td><td>${Number(r.estimatedMinutesWatched || 0).toLocaleString()}</td><td>${fmtDur(r.averageViewDuration)}</td><td>${Number(r.averageViewPercentage || 0).toFixed(1)}%</td><td>${Number(r.likes || 0).toLocaleString()}</td></tr>`).join("")}
  </tbody></table></div><p class="small muted" style="margin-top:6px">Updated ${new Date(a.ts * 1000).toLocaleString()}</p>`
    : `<p class="small muted">No analytics rows yet.</p>`;
}
async function syncAnalytics() {
  const btn = $("#analyticsBtn"), box = $("#analyticsOut");
  const old = btn.textContent; btn.disabled = true; btn.textContent = "Syncing…";
  try { const a = await api("/api/analytics"); S.analytics = a; renderAnalytics(a); toast("Analytics table updated"); }
  catch (e) { box.innerHTML = `<div class="alert error">${esc(e.message)} — <a href="/api/oauth/start?scope=all">reconnect Google</a></div>`; }
  finally { btn.disabled = false; btn.textContent = old; }
}

function statCard(value, label) {
  return `<div class="stat-card"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
}
function smoothLinePath(pts) {
  const n = pts.length;
  if (!n) return "";
  if (n === 1) return `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  if (n === 2) return `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}L${pts[1][0].toFixed(1)},${pts[1][1].toFixed(1)}`;
  // Monotone cubic Hermite (Fritsch-Carlson): smooth curves without overshooting zero or spikes.
  const dx = [], slope = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) {
    const h = Math.max(1e-6, pts[i + 1][0] - pts[i][0]);
    dx.push(h);
    slope.push((pts[i + 1][1] - pts[i][1]) / h);
  }
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slope[i - 1] * slope[i] <= 0) m[i] = 0;
    else {
      const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1];
      m[i] = (w1 + w2) / (w1 / slope[i - 1] + w2 / slope[i]);
    }
  }
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${(pts[i][0] + h).toFixed(1)},${(pts[i][1] + m[i] * h).toFixed(1)} ${(pts[i + 1][0] - h).toFixed(1)},${(pts[i + 1][1] - m[i + 1] * h).toFixed(1)} ${pts[i + 1][0].toFixed(1)},${pts[i + 1][1].toFixed(1)}`;
  }
  return d;
}
function smoothAreaPath(pts, baseY) {
  if (!pts.length) return "";
  const x0 = pts[0][0].toFixed(1), x1 = pts[pts.length - 1][0].toFixed(1);
  return `${smoothLinePath(pts)}L${x1},${baseY.toFixed(1)}L${x0},${baseY.toFixed(1)}Z`;
}
function chartSvg(values, labels, ariaLabel) {
  const n = values.length;
  if (!n) return "";
  const W = 640, H = 176, padL = 36, padR = 12, padT = 12, padB = 26;
  const max = Math.max(1, ...values.map((v) => Number(v) || 0));
  const baseY = H - padB;
  const x = (i) => (n > 1 ? padL + i * ((W - padL - padR) / (n - 1)) : W / 2);
  const y = (v) => padT + (1 - (Number(v) || 0) / max) * (baseY - padT);
  const coords = values.map((v, i) => [x(i), y(v)]);
  const grid = [0, .5, 1].map((f) => {
    const yy = padT + (1 - f) * (baseY - padT);
    return `<line x1="${padL}" x2="${W - padR}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="var(--border)" stroke-width="1" stroke-dasharray="3 4"/><text x="${padL - 6}" y="${(yy + 3.5).toFixed(1)}" text-anchor="end" class="chart-axis">${Math.round(max * f)}</text>`;
  }).join("");
  return `<div class="chart-wrap"><svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}">
    ${grid}
    <path class="chart-area" d="${smoothAreaPath(coords, baseY)}" fill="var(--accent-soft)" opacity=".7"/>
    <path class="chart-line" d="${smoothLinePath(coords)}" fill="none" stroke="var(--chart)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
    ${n === 1 ? `<circle cx="${coords[0][0].toFixed(1)}" cy="${coords[0][1].toFixed(1)}" r="3" fill="var(--chart)"/>` : ""}
    <text x="${padL}" y="${H - 7}" class="chart-axis">${esc(labels[0] || "")}</text>
    <text x="${W - padR}" y="${H - 7}" text-anchor="end" class="chart-axis">${esc(labels[n - 1] || "")}</text>
  </svg></div>`;
}
function retentionChart(rows) {
  const sorted = [...rows].sort((a, b) => a.ratio - b.ratio);
  const maxRaw = Math.max(0.01, ...sorted.map((r) => Number(r.audience) || 0));
  const mult = maxRaw <= 1.5 ? 100 : 1;
  const ys = sorted.map((r) => Math.max(0, (Number(r.audience) || 0) * mult));
  const yMax = Math.max(20, Math.ceil(Math.max(...ys) / 20) * 20);
  const W = 640, H = 230, padL = 40, padR = 14, padT = 14, padB = 28;
  const baseY = H - padB;
  const x = (ratio) => padL + Math.min(1, Math.max(0, Number(ratio) || 0)) * (W - padL - padR);
  const y = (val) => padT + (1 - Math.min(1, Math.max(0, val) / yMax)) * (baseY - padT);
  const coords = sorted.map((r, i) => [x(r.ratio), y(ys[i])]);
  const grid = [0, .25, .5, .75, 1].map((f) => {
    const yy = padT + (1 - f) * (baseY - padT);
    return `<line x1="${padL}" x2="${W - padR}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="var(--border)" stroke-width="1" stroke-dasharray="3 4"/><text x="${padL - 6}" y="${(yy + 3.5).toFixed(1)}" text-anchor="end" class="chart-axis">${Math.round(yMax * f)}%</text>`;
  }).join("");
  const xlabels = [0, .25, .5, .75, 1].map((f) => `<text x="${x(f).toFixed(1)}" y="${H - 8}" text-anchor="${f === 0 ? "start" : f === 1 ? "end" : "middle"}" class="chart-axis">${Math.round(f * 100)}%</text>`).join("");
  const first = ys[0] || 0, last = ys[ys.length - 1] || 0;
  return `<div class="retention-chart">
    <div class="row" style="justify-content:space-between;margin-bottom:4px"><span class="small muted">Audience retention across the video</span><span class="badge soft">${Math.round(first)}% → ${Math.round(last)}%</span></div>
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Retention curve starting at ${Math.round(first)} percent and ending at ${Math.round(last)} percent">
      ${grid}
      <path class="chart-area" d="${smoothAreaPath(coords, baseY)}" fill="var(--accent-soft)" opacity=".65"/>
      <path class="chart-line" d="${smoothLinePath(coords)}" fill="none" stroke="var(--chart)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
      ${coords.length === 1 ? `<circle cx="${coords[0][0].toFixed(1)}" cy="${coords[0][1].toFixed(1)}" r="3" fill="var(--chart)"/>` : ""}
      ${xlabels}
    </svg>
  </div>`;
}

async function loadAnalysis(force = false) {
  const loading = $("#anaLoading");
  loading?.classList.remove("hidden");
  $("#anaNotice").innerHTML = "";
  try {
    ANA = await api("/api/analysis" + (force ? "?refresh=1" : ""));
    AI_ERROR = "";
    renderAnalysis();
  } catch (e) {
    if (e.message !== "Login required") {
      $("#anaNotice").innerHTML = `<div class="notice">Could not load channel analysis: ${esc(e.message)} · <a href="/api/oauth/start?scope=all">Reconnect Google</a></div>`;
      if (!ANA) {
        for (const pane of ["overview", "videos", "diagnostics", "coach"]) {
          $("#pane-" + pane).innerHTML = `<div class="card empty-state"><h3>Analysis unavailable</h3><p class="muted">${esc(e.message)}</p><a class="btn sm" href="/api/oauth/start?scope=all">Reconnect Google</a></div>`;
        }
      }
    }
  } finally { loading?.classList.add("hidden"); }
}
function renderAnalysis() {
  if (!ANA) return;
  const notice = [];
  if (!ANA.analytics_ok) notice.push(`<div class="notice">YouTube Analytics report unavailable: ${esc(ANA.analytics_error || "permission error")}. Lifetime Data API stats still load; <a href="/api/oauth/start?scope=all">reconnect Google</a> for retention and 28-day trends.</div>`);
  else if ((ANA.totals?.recent?.rows || 0) === 0 && (ANA.totals?.lifetime?.views || 0) > 0) notice.push(`<div class="notice">YouTube Analytics has no processed rows for the last 28 days yet. Lifetime stats are live; 28-day metrics and retention fill in after YouTube processes views (usually 1–2 days).</div>`);
  $("#anaNotice").innerHTML = notice.join("");
  renderAnaOverview(); renderAnaVideos(); renderAnaDiagnostics(); renderAnaCoach();
}
function renderAnaOverview() {
  const box = $("#pane-overview"); if (!box || !ANA) return;
  const c = ANA.channel || {}, st = c.stats || {}, lt = ANA.totals?.lifetime || {}, rec = ANA.totals?.recent || {};
  const daily = ANA.daily || [];
  const values = daily.map((d) => Number(d.views) || 0);
  const labels = daily.map((d) => { const dt = new Date(d.date + "T00:00:00Z"); return dt.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" }); });
  const totalRecent = values.reduce((a, b) => a + b, 0);
  const chart = totalRecent > 0 || values.some((v) => v > 0) ? chartSvg(values, labels, `Daily views over the last 28 days, total ${totalRecent}`) : `<div class="chart-empty">No views recorded in the last 28 days yet.</div>`;
  const vids = ANA.videos || [];
  const shorts = vids.filter((v) => v.is_short), longs = vids.filter((v) => !v.is_short);
  const avg = (arr) => arr.length ? Math.round(arr.reduce((a, v) => a + (Number(v.views) || 0), 0) / arr.length) : 0;
  const sAvg = avg(shorts), lAvg = avg(longs);
  const maxAvg = Math.max(1, sAvg, lAvg);
  // upload cadence last 14 days (UTC date of publish)
  const dayCounts = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 864e5);
    const key = d.toISOString().slice(0, 10);
    const count = vids.filter((v) => v.published_at && String(v.published_at).slice(0, 10) === key).length;
    dayCounts.push({ key, label: d.toLocaleDateString(undefined, { weekday: "narrow" }), count });
  }
  const maxDay = Math.max(1, ...dayCounts.map((d) => d.count));
  const cadence = dayCounts.map((d) => `<div class="cadence-day" title="${d.count} uploaded on ${d.key}"><div class="cadence-bar ${d.count ? "" : "zero"}" style="height:${Math.max(3, Math.round((d.count / maxDay) * 64))}px"></div><span class="cadence-label">${esc(d.label)}</span></div>`).join("");
  const top = [...vids].sort((a, b) => b.views - a.views).slice(0, 6);
  const diags = (ANA.diagnostics || []).filter((d) => d.level !== "good").slice(0, 3);
  const uploads14 = dayCounts.reduce((a, d) => a + d.count, 0);
  const daySum = values.reduce((a, b) => a + b, 0);
  const peak = daily.length ? daily.reduce((b, d) => (Number(d.views) || 0) > (Number(b?.views) || 0) ? d : b, daily[0]) : null;
  const peakViews = Number(peak?.views) || 0;
  const activeDays = values.filter((v) => v > 0).length;
  const engagement = (lt.views || 0) > 0 ? (((lt.likes || 0) + (lt.comments || 0)) / lt.views * 100) : 0;
  const viewsPerVideo = (lt.videos || 0) > 0 ? Math.round((lt.views || 0) / lt.videos) : 0;
  const shortsShare = vids.length ? Math.round(shorts.length / vids.length * 100) : 0;
  const titleOk = vids.filter((v) => (Number(v.title_len) || 0) <= 60).length;
  const titleScore = vids.length ? Math.round(titleOk / vids.length * 100) : 0;
  box.innerHTML = `
    <div class="stats-grid">
      ${statCard(fmtCount(st.subscribers), "Subscribers")}
      ${statCard(fmtCount(st.views), "Lifetime views")}
      ${statCard(fmtCount(rec.views ?? 0), "28-day views")}
      ${statCard(rec.watch_minutes ? `${(rec.watch_minutes / 60).toFixed(1)}h` : "—", "28-day watch time")}
      ${statCard(rec.avg_view_percentage ? `${Number(rec.avg_view_percentage).toFixed(1)}%` : "—", "Avg retention")}
      ${statCard(fmtCount(lt.videos), "Videos")}
    </div>
    <div class="desk-strip" aria-label="Operating metrics">
      <div class="desk-metric"><span>Engagement rate</span><b>${engagement ? engagement.toFixed(1) + "%" : "—"}</b><small>likes + comments ÷ lifetime views</small></div>
      <div class="desk-metric"><span>Views per upload</span><b>${fmtCount(viewsPerVideo)}</b><small>lifetime average per video</small></div>
      <div class="desk-metric"><span>Uploads · 14 days</span><b>${uploads14}</b><small>${uploads14 ? (uploads14 / 2).toFixed(1) + " per week" : "no uploads in window"}</small></div>
      <div class="desk-metric"><span>Shorts mix</span><b>${shortsShare}%</b><small>${shorts.length} Shorts · ${longs.length} long-form</small></div>
      <div class="desk-metric"><span>Title fit ≤60 chars</span><b>${titleScore}%</b><small>${titleOk}/${vids.length} titles within limit</small></div>
    </div>
    <div class="overview-grid">
      <div class="stack">
        <section class="card">
          <div class="card-head"><h2>Views · last 28 days</h2><span class="badge">${fmtCount(totalRecent)} views</span></div>
          ${chart}
          ${daily.length && (daySum > 0 || peakViews > 0) ? `<div class="chart-stats"><span><small>Daily avg</small><b>${(daySum / daily.length).toFixed(1)}</b></span><span><small>Peak day</small><b>${peak ? esc(new Date(peak.date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })) + " · " + peakViews : "—"}</b></span><span><small>Active days</small><b>${activeDays}/${daily.length}</b></span><span><small>Likes / comments</small><b>${Number(rec.likes || 0)} / ${Number(rec.comments || 0)}</b></span></div>` : ""}
          <p class="hint">${esc(ANA.period?.start || "")} → ${esc(ANA.period?.end || "")} · ${Number(rec.likes || 0)} likes · ${Number(rec.comments || 0)} comments · ${Number(rec.subscribers_gained || 0)} subscribers gained</p>
        </section>
        <section class="card">
          <div class="card-head"><h2>Format &amp; upload cadence</h2><span class="badge">${shorts.length} Shorts · ${longs.length} Long</span></div>
          <div class="split-row"><div class="split-top"><span>Shorts — avg ${fmtCount(sAvg)} views</span><span>${shorts.length} videos</span></div><div class="bar-track"><div class="bar-fill" style="width:${Math.round((sAvg / maxAvg) * 100)}%"></div></div></div>
          <div class="split-row"><div class="split-top"><span>Long-form — avg ${fmtCount(lAvg)} views</span><span>${longs.length} videos</span></div><div class="bar-track"><div class="bar-fill alt" style="width:${Math.round((lAvg / maxAvg) * 100)}%"></div></div></div>
          <h3 style="margin:16px 0 4px;font-size:14px">Uploads · last 14 days</h3>
          <div class="cadence" role="img" aria-label="Uploads per day over the last 14 days">${cadence}</div>
          <p class="hint">${dayCounts.reduce((a, d) => a + d.count, 0)} uploads in the last 14 days · daily channel cap is independent of API quota.</p>
        </section>
      </div>
      <div class="stack">
        <section class="card">
          <div class="card-head"><h2>Top videos</h2><button class="btn sm ghost" type="button" data-ana-jump="videos">Open video desk ↗</button></div>
          ${top.length ? `<div class="top-list">${top.map((v) => `<button class="top-row" type="button" data-video="${esc(v.id)}">
            <img loading="lazy" src="${esc(v.thumbnail)}" alt="">
            <span class="top-copy"><strong>${esc(v.title || v.id)}</strong><small>${fmtCount(v.views)} views · ${fmtDur(v.duration_sec)} · ${v.is_short ? "Short" : "Long"}${v.recent?.retention_pct != null ? ` · ${Number(v.recent.retention_pct).toFixed(0)}% retention` : ""}</small></span>
          </button>`).join("")}</div>` : `<p class="muted small">No videos found on this channel yet.</p>`}
        </section>
        <section class="card">
          <div class="card-head"><h2>Needs attention</h2><button class="btn sm ghost" type="button" data-ana-jump="diagnostics">All diagnostics</button></div>
          ${diags.length ? diags.map((d) => `<div class="res-item"><span class="badge ${d.level === "warn" || d.level === "critical" ? "warn" : "info"}">${esc(d.level)}</span><div><div style="font-weight:700">${esc(d.title)}</div><div class="small muted">${esc(d.detail)}</div></div></div>`).join("") : `<p class="muted small">No issues detected in the current snapshot.</p>`}
        </section>
      </div>
    </div>`;
}
function sortedVideos(videos) {
  const arr = [...videos];
  const num = (v, k) => Number(v[k]) || 0;
  const date = (v) => Date.parse(v.published_at || 0) || 0;
  if (VID_SORT === "views") return arr.sort((a, b) => num(b, "views") - num(a, "views") || date(b) - date(a));
  if (VID_SORT === "vpd") return arr.sort((a, b) => num(b, "views_per_day") - num(a, "views_per_day") || num(b, "views") - num(a, "views"));
  if (VID_SORT === "retention") return arr.sort((a, b) => (b.recent?.retention_pct ?? -1) - (a.recent?.retention_pct ?? -1));
  if (VID_SORT === "length") return arr.sort((a, b) => num(b, "duration_sec") - num(a, "duration_sec"));
  if (VID_SORT === "title") return arr.sort((a, b) => String(a.title || b.id || "").localeCompare(String(b.title || b.id || "")));
  return arr.sort((a, b) => date(b) - date(a) || num(b, "views") - num(a, "views"));
}
function renderAnaVideos() {
  const box = $("#pane-videos"); if (!box || !ANA) return;
  const videos = ANA.videos || [];
  if (!videos.length) { box.innerHTML = `<div class="card empty-state"><h3>No uploads yet</h3><p class="muted">Videos appear here once the channel has public uploads.</p></div>`; return; }
  const ordered = sortedVideos(videos);
  if (!SELECTED_VIDEO || !videos.some((v) => v.id === SELECTED_VIDEO)) SELECTED_VIDEO = [...videos].sort((a, b) => (b.views || 0) - (a.views || 0))[0].id;
  const ret = (v) => v.recent?.retention_pct != null ? `${Number(v.recent.retention_pct).toFixed(0)}%` : "—";
  const rowInner = (v, compact) => compact
    ? `<span class="vid-table-title"><img loading="lazy" src="${esc(v.thumbnail)}" alt=""><span class="vid-row-copy"><strong>${esc(v.title || v.id)}</strong><small>${v.is_short ? "Short" : "Long"} · ${fmtDur(v.duration_sec)}${v.published_at ? ` · ${fmtDate(v.published_at)}` : ""}</small></span></span>
       <span class="vid-num">${fmtCount(v.views)}</span><span class="vid-num">${fmtCount(v.views_per_day)}</span><span class="vid-num">${ret(v)}</span><span class="vid-num">${fmtDur(v.duration_sec)}</span>`
    : `<img loading="lazy" src="${esc(v.thumbnail)}" alt=""><span class="vid-row-copy"><strong>${esc(v.title || v.id)}</strong><small>${fmtCount(v.views)} views · ${fmtDur(v.duration_sec)} · ${v.is_short ? "Short" : "Long"}${v.recent?.retention_pct != null ? ` · ${Number(v.recent.retention_pct).toFixed(0)}% ret` : ""}</small></span>`;
  const rows = ordered.map((v) => `<button class="vid-row${VID_VIEW === "table" ? " vid-row-table" : ""} ${v.id === SELECTED_VIDEO ? "active" : ""}" type="button" data-video="${esc(v.id)}">${rowInner(v, VID_VIEW === "table")}</button>`).join("");
  box.innerHTML = `<div class="vid-layout">
    <section class="card" style="padding:12px">
      <div class="card-head vid-head" style="padding:6px 6px 0">
        <h2>Videos <span class="badge">${videos.length}</span></h2>
        <div class="view-tools">
          <label class="sr-only" for="vidSort">Sort videos</label>
          <select id="vidSort" aria-label="Sort videos">
            <option value="date"${VID_SORT === "date" ? " selected" : ""}>Upload date</option>
            <option value="views"${VID_SORT === "views" ? " selected" : ""}>Views</option>
            <option value="vpd"${VID_SORT === "vpd" ? " selected" : ""}>Views / day</option>
            <option value="retention"${VID_SORT === "retention" ? " selected" : ""}>Retention</option>
            <option value="length"${VID_SORT === "length" ? " selected" : ""}>Length</option>
            <option value="title"${VID_SORT === "title" ? " selected" : ""}>Title A–Z</option>
          </select>
          <div class="segmented sm" id="vidView" role="group" aria-label="Videos layout">
            <button class="seg${VID_VIEW === "list" ? " active" : ""}" data-v="list" type="button" aria-pressed="${VID_VIEW === "list"}">List</button>
            <button class="seg${VID_VIEW === "table" ? " active" : ""}" data-v="table" type="button" aria-pressed="${VID_VIEW === "table"}">Table</button>
          </div>
        </div>
      </div>
      ${VID_VIEW === "table" ? `<div class="vid-list-head" aria-hidden="true"><span>Video</span><span>Views</span><span>Views/day</span><span>Ret</span><span>Len</span></div>` : ""}
      <div class="vid-list${VID_VIEW === "table" ? " vid-table" : ""}">${rows}</div>
    </section>
    <section class="card vid-detail" id="vidDetail"></section>
  </div>`;
  const sortEl = $("#vidSort");
  sortEl?.addEventListener("change", () => { VID_SORT = sortEl.value; writePref("ytauto-vid-sort", VID_SORT); renderAnaVideos(); });
  for (const b of box.querySelectorAll("#vidView .seg")) b.addEventListener("click", () => { VID_VIEW = b.dataset.v === "list" ? "list" : "table"; writePref("ytauto-vid-view", VID_VIEW); renderAnaVideos(); });
  renderVideoDetail();
  if (RETENTION_CACHE[SELECTED_VIDEO] === undefined) loadRetention(SELECTED_VIDEO);
}
function renderVideoDetail() {
  const box = $("#vidDetail"); if (!box || !ANA) return;
  const v = (ANA.videos || []).find((x) => x.id === SELECTED_VIDEO);
  if (!v) { box.innerHTML = `<p class="muted small">Select a video to see details.</p>`; return; }
  const ret = RETENTION_CACHE[v.id];
  let retHtml = `<div class="chart-empty">Loading retention…</div>`;
  if (ret && !ret.loading) {
    if (!ret.ok) retHtml = `<div class="chart-empty">Retention unavailable: ${esc(ret.error || "no data")}</div>`;
    else if (!ret.rows?.length) retHtml = `<div class="chart-empty">Retention curve isn't available yet — YouTube Analytics can take 1–2 days after views arrive.</div>`;
    else retHtml = retentionChart(ret.rows);
  } else if (ret && ret.loading) retHtml = `<div class="chart-empty">Loading retention…</div>`;
  box.innerHTML = `
    <div class="card-head"><div><h3>${esc(v.title || v.id)}</h3><a class="video-link" href="https://youtu.be/${esc(v.id)}" target="_blank" rel="noopener">youtu.be/${esc(v.id)} ↗</a></div><span class="badge ${v.is_short ? "short" : "long"}">${v.is_short ? "Short" : "Long"} · ${fmtDur(v.duration_sec)}</span></div>
    <div class="metric-grid">
      <div class="metric"><b>${fmtCount(v.views)}</b><span>Views</span></div>
      <div class="metric"><b>${fmtCount(v.views_per_day)}</b><span>Views / day</span></div>
      <div class="metric"><b>${fmtCount(v.likes)}</b><span>Likes</span></div>
      <div class="metric"><b>${fmtCount(v.comments)}</b><span>Comments</span></div>
      <div class="metric"><b>${v.engagement_rate}%</b><span>Engagement</span></div>
      <div class="metric"><b>${v.recent ? fmtCount(v.recent.views) : "—"}</b><span>28d views</span></div>
      <div class="metric"><b>${v.age_days ? `${v.age_days}d` : "—"}</b><span>Age</span></div>
      <div class="metric"><b>${v.recent ? fmtCount(v.recent.watch_minutes) : "—"}</b><span>28d watch min</span></div>
    </div>
    <p class="small muted" style="margin:0">Published ${fmtDate(v.published_at)}${v.analytics_available ? "" : " · 28-day analytics not processed yet"} · ${v.privacy || "public"}</p>
    <div class="retention-head"><h4>Retention curve</h4>${v.recent?.retention_pct != null ? `<span class="badge soft">Avg retention ${Number(v.recent.retention_pct).toFixed(1)}%</span>` : ""}</div>
    ${retHtml}`;
}
async function loadRetention(id) {
  if (!id || RETENTION_CACHE[id]) return;
  RETENTION_CACHE[id] = { loading: true, rows: [] };
  try { RETENTION_CACHE[id] = await api(`/api/analysis/video/${encodeURIComponent(id)}/retention`); }
  catch (e) { RETENTION_CACHE[id] = { ok: false, error: e.message, rows: [] }; }
  if (SELECTED_VIDEO === id) renderVideoDetail();
}
function renderAnaDiagnostics() {
  const box = $("#pane-diagnostics"); if (!box || !ANA) return;
  const diags = ANA.diagnostics || [];
  if (!diags.length) { box.innerHTML = `<div class="card empty-state"><h3>No diagnostics yet</h3><p class="muted">Add a few uploads and refresh to get channel diagnostics.</p></div>`; return; }
  const icon = (l) => l === "good" ? "✓" : l === "warn" || l === "critical" ? "!" : "i";
  box.innerHTML = `<div class="diag-list">${diags.map((d) => `<article class="diag diag-${esc(d.level)}">
    <div class="diag-icon" aria-hidden="true">${icon(d.level)}</div>
    <div class="diag-body">
      <div class="diag-title">${esc(d.title)}<span class="diag-level">${esc(d.level)}</span></div>
      <div class="diag-detail">${esc(d.detail)}</div>
      ${d.action ? `<div class="diag-action">→ ${esc(d.action)}</div>` : ""}
    </div>
  </article>`).join("")}</div>`;
}
function renderAnaCoach() {
  const box = $("#pane-coach"); if (!box) return;
  if (!ANA) { box.innerHTML = `<div class="card empty-state"><h3>AI coach</h3><p class="muted">Channel analysis is loading…</p></div>`; return; }
  const ai = ANA.ai;
  const aiReady = !!S.settings?.has_ai_keys;
  const header = `<div class="card coach-hero">
    <div><h2>AI content coach</h2><p class="muted">Reads your real channel stats, top/lowest videos, upload cadence and diagnostics, then proposes grounded next videos and experiments.</p></div>
    <button class="btn" type="button" data-gen-ai ${AI_LOADING || !aiReady ? "disabled" : ""}>${AI_LOADING ? "Analyzing channel…" : ai ? "Regenerate insights" : "Generate AI insights"}</button>
  </div>`;
  if (!aiReady && !ai) { box.innerHTML = header + `<div class="card"><p class="muted">No AI provider keys are configured on the server, so AI coaching is disabled. Deterministic diagnostics are available in the Diagnostics tab.</p>${AI_ERROR ? `<div class="alert error">${esc(AI_ERROR)}</div>` : ""}</div>`; return; }
  if (!ai) {
    box.innerHTML = header + `<div class="card empty-state"><div class="empty-art" aria-hidden="true"><svg class="ico"><use href="#i-sparkles"/></svg></div><h3>Turn your analytics into a plan</h3><p class="muted">Get a plain-English summary, strengths, problems, four next video ideas and experiments for this channel. It only uses the data above — no invented metrics.</p>${AI_ERROR ? `<div class="alert error" style="text-align:left">${esc(AI_ERROR)}</div>` : ""}</div>`;
    return;
  }
  box.innerHTML = header + `
    <section class="card"><div class="card-head"><h2>Summary</h2><span class="badge accent">${esc(ai.provider || "AI")}</span></div>
      <p class="ai-summary">${esc(ai.summary || "")}</p>
      ${ai.posting_plan ? `<p class="small muted" style="margin:8px 0 0"><strong>Posting plan:</strong> ${esc(ai.posting_plan)}</p>` : ""}
    </section>
    <div class="two-col">
      <section class="card"><div class="card-head"><h2>Strengths</h2></div><ul class="list-clean">${(ai.strengths || []).map((x) => `<li>${esc(x)}</li>`).join("") || "<li class='muted'>—</li>"}</ul></section>
      <section class="card"><div class="card-head"><h2>Problems</h2></div><ul class="list-clean">${(ai.problems || []).map((x) => `<li>${esc(x)}</li>`).join("") || "<li class='muted'>—</li>"}</ul></section>
    </div>
    <section class="card"><div class="card-head"><h2>Next video ideas</h2><span class="badge">${(ai.next_videos || []).length} ideas</span></div>
      <div class="idea-grid">${(ai.next_videos || []).map((v) => `<article class="idea-card"><span class="badge ${v.format === "long" ? "long" : "short"}">${v.format === "long" ? "Long video" : "Short"}</span><strong>${esc(v.title)}</strong><p class="idea-hook"><strong>Hook:</strong> ${esc(v.hook)}</p><p class="idea-why"><strong>Why:</strong> ${esc(v.why)}</p></article>`).join("")}</div>
    </section>
    <section class="card"><div class="card-head"><h2>Experiments</h2></div><ul class="list-clean">${(ai.experiments || []).map((x) => `<li>${esc(x)}</li>`).join("") || "<li class='muted'>—</li>"}</ul>
      <p class="ai-meta">Generated ${fmtDate(ai.ts)}${ai.model ? ` with ${esc(ai.provider || "")}/${esc(ai.model)}` : ""} · based on ${ai.based_on?.videos ?? "—"} videos · ${fmtCount(ai.based_on?.lifetime_views ?? 0)} lifetime views. Suggestions are ideas, not verified facts.</p>
    </section>`;
  if (AI_ERROR) box.insertAdjacentHTML("afterbegin", `<div class="alert error">${esc(AI_ERROR)}</div>`);
}
async function generateAiInsights() {
  if (AI_LOADING) return;
  if (!ANA) { try { await loadAnalysis(false); } catch {} }
  if (!ANA) { toast("Load channel analysis first", 4000); return; }
  AI_LOADING = true; AI_ERROR = ""; renderAnaCoach();
  try {
    const ai = await jpost("/api/analysis/ai", {});
    ANA.ai = ai;
    toast("AI insights ready", 4000);
  } catch (e) { AI_ERROR = e.message || String(e); toast(AI_ERROR, 6000); }
  finally { AI_LOADING = false; renderAnaCoach(); }
}
function setAnaTab(tab) {
  ANA_TAB = ["overview", "videos", "diagnostics", "coach"].includes(tab) ? tab : "overview";
  for (const b of $$("#anaTabs .subtab")) { const on = b.dataset.ana === ANA_TAB; b.classList.toggle("active", on); b.setAttribute("aria-selected", String(on)); }
  for (const p of $$(".ana-pane")) p.classList.toggle("hidden", p.dataset.pane !== ANA_TAB);
  if (ANA_TAB === "videos") renderAnaVideos();
  if (ANA_TAB === "coach") renderAnaCoach();
}
function setupAnalytics() {
  for (const b of $$("#anaTabs .subtab")) b.addEventListener("click", () => setAnaTab(b.dataset.ana));
  $("#anaRefresh").addEventListener("click", async () => { await loadAnalysis(true); if (ANA) toast("Channel analysis refreshed"); });
  $("#anaAiQuick").addEventListener("click", async () => {
    setAnaTab("coach");
    if (!ANA) await loadAnalysis(false);
    if (ANA && !ANA.ai) generateAiInsights();
  });
  $("#pane-overview").addEventListener("click", (ev) => {
    const v = ev.target.closest("[data-video]");
    if (v) { SELECTED_VIDEO = v.dataset.video; setAnaTab("videos"); renderAnaVideos(); return; }
    const jump = ev.target.closest("[data-ana-jump]");
    if (jump) setAnaTab(jump.dataset.anaJump || "diagnostics");
  });
  $("#pane-videos").addEventListener("click", (ev) => {
    const v = ev.target.closest("[data-video]");
    if (v) { SELECTED_VIDEO = v.dataset.video; renderAnaVideos(); }
  });
  $("#pane-coach").addEventListener("click", (ev) => { if (ev.target.closest("[data-gen-ai]")) generateAiInsights(); });
}

/* ---------- settings / logs ---------- */
function renderSettings() {
  const s = S.settings || {};
  const setT = (id, on) => { const el = $(id); if (!el) return; el.classList.toggle("on", !!on); el.setAttribute("aria-checked", String(!!on)); };
  setT("#tglAutoPublish", s.auto_publish); setT("#tglAuto", s.auto); setT("#tglKill", s.kill);
  const cap = $("#cap"), th = $("#threshold"), bl = $("#blocked"), r2 = $("#region2");
  if (cap && document.activeElement !== cap) cap.value = s.daily_cap ?? 100;
  if (th && document.activeElement !== th) th.value = s.threshold ?? 70;
  if (bl && document.activeElement !== bl) bl.value = s.blocked_words || "";
  if (r2 && document.activeElement !== r2) r2.value = s.region || "IN";
  const q = S.quota || {};
  const ulim = q.uploads_limit ?? 100;
  const qp = $("#quotaPct"); if (qp) qp.textContent = `${Math.min(100, Math.round(Math.max((q.uploads_today || 0) / Math.max(1, Math.min(ulim, s.daily_cap || 100)), (q.used || 0) / Math.max(1, q.limit || 10000)) * 100))}%`;
  const pct = Math.min(100, Math.max((q.uploads_today || 0) / Math.max(1, Math.min(ulim, s.daily_cap || 100)), (q.used || 0) / Math.max(1, q.limit || 10000)));
  const qbar = $("#quotaBar"); if (qbar) qbar.style.transform = `scaleX(${pct})`;
  const qt = $("#quotaText"); if (qt) qt.textContent = `${q.uploads_today || 0}/${s.daily_cap || 100} uploads (API bucket ${q.uploads_today || 0}/${ulim}) · ${q.used || 0}/${q.limit || 10000} other API units · resets 00:00 PT (08:00 UTC)`;
  const ap = $("#autoPublishState"); if (ap) ap.textContent = s.auto_publish ? "Public" : "Paused";
  const note = $("#settingsNote");
  if (note) note.textContent = `Worker: ${s.worker_ready ? "ready" : "missing"} · YouTube OAuth: ${s.has_youtube ? "connected" : "missing"} · AI pool: ${(s.ai_providers || []).join(", ") || "none"} (${s.ai_keys || 0} keys, raced in parallel) · ffmpeg: ${s.ffmpeg ? "yes" : "no (browser mode)"} · analytics: ${s.has_analytics_scope ? "ready" : "reconnect"} · photos: ${s.has_photos_scope ? "yes" : "no"} · synthetic flag: ${s.synthetic_flag ? "ON" : "off"}`;
  const conn = $("#connectionList");
  if (conn) {
    const rows = [
      ["YouTube OAuth", s.has_youtube && s.oauth_connected ? "Connected" : s.has_youtube ? "Token saved" : "Not connected", s.has_youtube ? "ok" : "no"],
      ["Analytics scope", s.has_analytics_scope ? "Ready" : "Reconnect Google", s.has_analytics_scope ? "ok" : "no"],
      ["Photos Picker scope", s.has_photos_scope ? "Ready" : "Not granted", s.has_photos_scope ? "ok" : "no"],
      ["Blood worker", s.worker_ready ? "Ready" : "Missing binary", s.worker_ready ? "ok" : "no"],
      ["AI providers", (s.ai_providers || []).length ? `${(s.ai_providers || []).join(", ")} · ${s.ai_keys || 0} keys` : "No keys", s.ai_keys ? "ok" : "no"],
      ["ffmpeg", s.ffmpeg ? "Installed" : "Not installed (browser mode)", s.ffmpeg ? "ok" : "no"],
    ];
    conn.innerHTML = rows.map(([k, v, cls]) => `<div class="conn-row"><span class="conn-key">${esc(k)}</span><span class="conn-val ${cls}">${esc(v)}</span></div>`).join("");
  }
}
function renderLogs() {
  const el = $("#logs"); if (!el) return;
  el.innerHTML = (S.logs || []).map((l) => `${new Date(l.ts * 1000).toLocaleTimeString()} [${esc(l.level)}] ${l.job_id ? "#" + l.job_id + " " : ""}${esc(l.msg)}`).join("<br>") || "No activity yet.";
}
async function saveSettings(patch, silent = false) {
  try {
    S = await jpost("/api/settings", patch);
    renderHeader(); renderSettings(); renderJobs(); renderLogs();
    if (!silent) toast("Settings saved");
  } catch (e) { toast(e.message || String(e), 4500); }
}
function setupSettings() {
  for (const [id, key] of [["#tglAutoPublish", "auto_publish"], ["#tglAuto", "auto"], ["#tglKill", "kill"]]) {
    const el = $(id);
    const flip = async () => {
      const next = !el.classList.contains("on");
      await saveSettings({ [key]: next });
      if (key === "auto_publish") toast(next ? "Uploads will auto-publish public" : "Auto-publish paused — manual publish only", 4000);
      if (key === "kill") toast(next ? "Kill switch ON — background work paused" : "Kill switch off", 4000);
    };
    el.addEventListener("click", flip);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); } });
  }
  $("#saveSettings").addEventListener("click", async () => {
    const btn = $("#saveSettings"); btn.disabled = true; btn.textContent = "Saving…";
    await saveSettings({ daily_cap: Number($("#cap").value), threshold: Number($("#threshold").value), blocked_words: $("#blocked").value, region: $("#region2").value });
    btn.disabled = false; btn.textContent = "Save settings";
    const saved = $("#settingsSaved"); if (saved) { saved.textContent = "Saved just now"; setTimeout(() => { if (saved.textContent === "Saved just now") saved.textContent = ""; }, 3000); }
  });
  $("#region").addEventListener("change", () => { $("#region").dataset.touched = "1"; });
}

/* ---------- navigation / theme / install ---------- */
function switchTab(tab) {
  if (!["home", "analytics", "research", "settings"].includes(tab)) tab = "home";
  for (const b of $$("[data-tab]")) {
    const on = b.dataset.tab === tab;
    b.classList.toggle("active", on);
    if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  }
  for (const v of $$(".view")) v.classList.toggle("hidden", v.id !== "view-" + tab);
  window.scrollTo({ top: 0, behavior: "instant" });
  const target = $("#view-" + tab); target?.focus?.({ preventScroll: true });
  if (tab === "analytics") { if (!ANA || Date.now() / 1000 - ANA.ts > 300) loadAnalysis(false); }
}
function setupNav() {
  for (const b of $$("[data-tab]")) b.addEventListener("click", () => switchTab(b.dataset.tab));
  $("#brandLink").addEventListener("click", (e) => { e.preventDefault(); switchTab("home"); });
  $("#heroUpload").addEventListener("click", (e) => { e.preventDefault(); switchTab("home"); $("#upload")?.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" }); $("#drop")?.focus(); });
  $("#goAnalytics").addEventListener("click", () => switchTab("analytics"));
}

const THEME_ORDER = ["auto", "light", "dark"];
const THEME_LABEL = { auto: "Auto (system)", light: "Light", dark: "Dark" };
function setupLogoVideos() {
  const vids = $$(".logo-video");
  if (!vids.length) return;
  const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
  const sync = () => {
    for (const v of vids) {
      if (mq.matches || document.hidden) {
        try { v.pause(); } catch {}
        v.classList.remove("playing");
        continue;
      }
      try {
        const p = v.play();
        if (p?.then) p.then(() => v.classList.add("playing")).catch(() => {});
        else v.classList.add("playing");
      } catch {}
    }
  };
  for (const v of vids) {
    v.addEventListener("playing", () => v.classList.add("playing"));
    v.addEventListener("error", () => v.classList.remove("playing"));
  }
  sync();
  mq.addEventListener?.("change", sync);
  document.addEventListener("visibilitychange", sync);
}
function setupTheme() {
  const btn = $("#themeBtn"), meta = $("#themeColor");
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const mode = () => { const m = document.documentElement.dataset.themeMode || "auto"; return THEME_ORDER.includes(m) ? m : "auto"; };
  const apply = (m, persist = true) => {
    if (!THEME_ORDER.includes(m)) m = "auto";
    const dark = m === "dark" || (m === "auto" && mq.matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.dataset.themeMode = m;
    const icon = $("#themeIcon");
    if (icon) icon.setAttribute("href", m === "auto" ? "#i-auto" : dark ? "#i-moon" : "#i-sun");
    btn.setAttribute("aria-label", `Theme: ${THEME_LABEL[m]}. Click to switch to ${THEME_LABEL[THEME_ORDER[(THEME_ORDER.indexOf(m) + 1) % 3]]}.`);
    btn.title = `Theme: ${THEME_LABEL[m]}`;
    if (meta) meta.content = dark ? "#0a0d12" : "#f5f6f8";
    if (persist) { try { localStorage.setItem("ytauto-theme", m); } catch {} }
  };
  apply(mode(), false);
  btn.addEventListener("click", () => {
    const next = THEME_ORDER[(THEME_ORDER.indexOf(mode()) + 1) % THEME_ORDER.length];
    apply(next); haptic(8); toast(`Theme: ${THEME_LABEL[next]}`, 1800);
  });
  mq.addEventListener?.("change", () => { if (mode() === "auto") apply("auto", false); });
}
function setupInstall() {
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstall = e; $("#installBtn").classList.remove("hidden"); });
  $("#installBtn").addEventListener("click", async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; $("#installBtn").classList.add("hidden");
  });
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
  if (isIOS && !navigator.standalone) {
    $("#installBtn").textContent = "Share → Add to Home Screen"; $("#installBtn").classList.remove("hidden");
    $("#installBtn").addEventListener("click", () => toast("Tap Share then Add to Home Screen", 5000));
  }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
}

/* ---------- share target / deep links / boot ---------- */
async function watchShare() {
  const q = new URL(location.href).searchParams.get("share");
  if (!q) return;
  history.replaceState({}, "", "/");
  if (q === "empty") { toast("No video came through — try sharing again", 5000); return; }
  if (q === "failed") { toast("Share upload failed — open the app and upload directly", 5000); return; }
  if (q !== "uploading") return;
  const prog = $("#prog"), wrap = $("#progWrap"), msg = $("#uploadMsg");
  wrap.classList.remove("hidden"); prog.style.transform = "scaleX(0)"; msg.textContent = "Uploading shared video… 0%";
  let lastPct = -1;
  for (let i = 0; i < 1800; i++) {
    let st = null;
    try { const c = await caches.open("ytauto-share-status"); const r = await c.match("/__share_status"); if (r) st = await r.json(); } catch {}
    if (st && st.state === "uploading") {
      const pct = Number(st.pct) || 0;
      if (pct !== lastPct) {
        lastPct = pct;
        prog.style.transform = `scaleX(${Math.min(1, pct / 100)})`;
        wrap.setAttribute("aria-valuenow", String(pct));
        msg.textContent = `Uploading shared video${st.name ? " " + st.name : ""}… ${pct}%`;
        toast(`Uploading shared video… ${pct}%`, 2500);
      }
    }
    if (st && st.state === "done" && st.jobId) {
      prog.style.transform = "scaleX(1)"; msg.textContent = "Shared video uploaded — analyzing…";
      toast("Shared video uploaded", 3500); location.replace(`/?job=${st.jobId}`); return;
    }
    if (st && st.state === "failed") {
      msg.textContent = "Share failed: " + (st.error || "try uploading in the app");
      toast("Share failed: " + (st.error || "try uploading in the app"), 8000); return;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  msg.textContent = "Share upload is taking too long — check the app";
  toast("Share upload is taking too long — check the app", 6000);
}
async function handleDeepLinks() {
  const u = new URL(location.href); const jobId = Number(u.searchParams.get("job"));
  if (u.searchParams.get("oauth") === "ok") { toast("Google connected", 4000); loadChannel(true); if (ANA) loadAnalysis(true); }
  if (jobId) {
    try {
      const job = await api(`/api/jobs/${jobId}`);
      if (!job.duration || !job.width) {
        await analyzeJob(jobId, job.media_url);
        try { await captureAndUpload(jobId, job.media_url); } catch {}
        await refresh();
      }
      switchTab("home");
      const card = document.querySelector(`.job[data-id="${jobId}"]`);
      card?.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
    } catch {}
    history.replaceState({}, "", "/");
  } else if (u.searchParams.has("oauth")) history.replaceState({}, "", "/");
}

$("#loginBtn").addEventListener("click", async () => {
  try { await jpost("/api/login", { password: $("#pw").value }); $("#login").classList.add("hidden"); await refresh(); loadChannel(); }
  catch (e) { toast(e.message, 3500); }
});
$("#pw").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#loginBtn").click(); });
$("#researchBtn").addEventListener("click", doResearch);
$("#analyticsBtn").addEventListener("click", syncAnalytics);
$("#photosPick").addEventListener("click", runPhotosPicker);

setupTheme(); setupLogoVideos(); setupNav(); setupJobView(); setupUpload(); setupSettings(); setupAnalytics(); setupInstall();
watchShare().catch(() => {});
refresh().then(handleDeepLinks).then(() => loadChannel(false)).catch((e) => { if (e.message !== "Login required") toast(e.message, 5000); });
setInterval(pollJobs, 5000);
