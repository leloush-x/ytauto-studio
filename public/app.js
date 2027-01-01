/* YTAuto Studio — async fetch, no build step. */
document.documentElement.classList.add("js");
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtDur = (s) => { s = Math.round(Number(s) || 0); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const fmtSize = (b) => (b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.round(b / 1e3) + " KB");
const fmtCount = (n) => { n = Number(n) || 0; return n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "K" : String(n); };
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const finePointer = () => window.matchMedia("(hover: hover) and (pointer: fine)").matches;
const haptic = (ms = 10) => { try { navigator.vibrate?.(ms); } catch {} };
let S = { jobs: [], settings: {}, quota: {}, logs: [], analytics: null };
let CHANNEL = null;
let deferredInstall = null;

function toast(msg, ms = 3200) {
  const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.add("hidden"), ms);
}
async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  if (r.status === 401) {
    $("#login").classList.remove("hidden");
    requestAnimationFrame(() => $("#pw")?.focus());
    throw new Error("Login required");
  }
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}
const jpost = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });

async function refresh() {
  S = await api("/api/state");
  renderHeader(); renderJobs(); renderSettings(); renderLogs(); renderAnalytics(S.analytics);
  const rsel = $("#region");
  if (rsel && !rsel.dataset.touched && S.settings.region) rsel.value = S.settings.region;
}
/* ---------- channel identity (adopts the connected YouTube channel) ---------- */
function splitTitle(el, text) {
  el.textContent = "";
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  words.forEach((w, i) => {
    const wrap = document.createElement("span"); wrap.className = "word";
    const inner = document.createElement("span"); inner.textContent = w;
    inner.style.animationDelay = `${Math.min(i * 55, 330)}ms`;
    wrap.appendChild(inner); el.appendChild(wrap);
    if (i < words.length - 1) el.appendChild(document.createTextNode(" "));
  });
}
function countUp(el, target) {
  const t = Number(target) || 0;
  if (reduceMotion() || t <= 0) { el.textContent = fmtCount(t); return; }
  const start = performance.now(), dur = 750;
  const tick = (now) => {
    const p = Math.min(1, (now - start) / dur), eased = 1 - Math.pow(1 - p, 3);
    el.textContent = fmtCount(Math.round(t * eased));
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function applyChannel(c) {
  CHANNEL = c;
  const title = c.title || "Cutie Explaines";
  document.title = `${title} · Studio`;
  $("#brandName").textContent = title;
  $("#brandSub").textContent = c.handle ? `${c.handle} · Studio` : "YouTube Studio";
  const cdnRe = /^https:\/\/(yt3\.ggpht\.com|yt3\.googleusercontent\.com)\//;
  if (cdnRe.test(c.avatar || "")) { $("#brandAvatar").src = "/api/channel/asset/avatar"; $("#channelAvatar").src = "/api/channel/asset/avatar"; }
  splitTitle($("#channelTitle"), title);
  $("#channelHandle").textContent = c.handle ? `${c.handle} · YouTube` : "Your YouTube channel";
  const desc = (c.description || "").replace(/[\u200b\u200c\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
  if (desc) $("#channelDesc").textContent = desc;
  const banner = $("#channelBanner"), hero = $("#hero");
  if (cdnRe.test(c.banner || "")) {
    banner.hidden = false;
    banner.onload = () => hero.classList.remove("no-banner");
    banner.onerror = () => { banner.hidden = true; hero.classList.add("no-banner"); };
    banner.src = "/api/channel/asset/banner";
  } else {
    banner.hidden = true; hero.classList.add("no-banner");
  }
  const stats = c.stats || {};
  const box = $("#channelStats");
  const items = [["Videos", stats.videos], ["Subscribers", stats.subscribers], ["Views", stats.views]];
  box.innerHTML = items.map(([k, v]) => `<div class="stat"><b data-count="${Number(v) || 0}">0</b><span>${k}</span></div>`).join("");
  box.hidden = false;
  box.querySelectorAll("[data-count]").forEach((el) => countUp(el, el.dataset.count));
  const strip = $("#recentStrip");
  if ((c.recent || []).length) {
    strip.innerHTML = `<a class="recent-card" href="https://www.youtube.com/channel/${esc(c.id)}/videos" target="_blank" rel="noopener"><span class="recent-label">Latest</span></a>` +
      c.recent.slice(0, 8).map((v) => `<a class="recent-card" href="https://youtu.be/${esc(v.video_id)}" target="_blank" rel="noopener">${/^[A-Za-z0-9_-]{6,20}$/.test(v.video_id || "") ? `<img src="/api/channel/thumb/${esc(v.video_id)}" alt="" loading="lazy" width="52" height="30">` : ""}<span>${esc(v.title)}</span></a>`).join("");
    strip.hidden = false;
  }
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
  const s = S.settings, q = S.quota;
  const chip = $("#autoChip");
  chip.textContent = s.kill ? "KILLED" : s.auto ? "AUTO ON" : "AUTO OFF";
  chip.className = "chip " + (s.kill ? "red" : s.auto ? "on" : "off");
  $("#quotaTop").textContent = `${q.uploads_today}/${q.uploads_limit ?? 100} uploads`;
}

/* ---------- jobs ---------- */
function renderJobs() {
  const box = $("#jobs");
  const qc = $("#queueCount"); if (qc) qc.textContent = `${S.jobs.length} video${S.jobs.length === 1 ? "" : "s"}`;
  if (!S.jobs.length) {
    box.innerHTML = `<div class="panel empty-state reveal"><div class="empty-art" aria-hidden="true"><svg class="ico"><use href="#i-play"/></svg></div>
      <h3>Nothing queued yet</h3><p class="muted small">No video needed to get started — explore trends in Research, or upload whenever you're ready and the studio will organise the rest.</p>
      <div class="row"><button class="btn sm" type="button" data-goto="research"><svg class="ico" aria-hidden="true"><use href="#i-search"/></svg>Explore trends</button></div></div>`;
    const g = box.querySelector("[data-goto]"); if (g) g.addEventListener("click", () => switchTab(g.dataset.goto));
    observeReveals(box);
    return;
  }
  box.innerHTML = S.jobs.map(jobCard).join("");
  for (const el of box.querySelectorAll("[data-act]")) el.addEventListener("click", onJobAction);
  for (const el of box.querySelectorAll(".variant")) el.addEventListener("click", () => {
    const card = el.closest(".job"); $("input[name=title]", card).value = el.dataset.t; toast("Title variant picked — press Save pack"); haptic(8);
  });
  observeReveals(box);
}
function jobCard(j) {
  const status = j.status || "ingested";
  const dur = j.duration ? fmtDur(j.duration) : "—";
  const res = j.width && j.height ? `${j.width}×${j.height}` : "—";
  const variants = (j.variants || []).map((t) => `<button type="button" class="variant" data-t="${esc(t)}">${esc(t)}</button>`).join("");
  return `<article class="job" data-id="${j.id}" data-media="${esc(j.media_url)}">
    <div class="job-head">
      <div class="job-title"><div class="name">${esc(j.title || j.filename)}</div>
        <div class="sub">#${j.id} · ${esc(j.filename)}</div></div>
      <span class="badge ${esc(status)}">${esc(status)}</span>
    </div>
    <div class="job-body">
      <div class="meta-line">
        <span class="pill ${j.is_short ? "short" : "long"}">${j.is_short ? "SHORT" : "LONG"}</span>
        <span class="pill">${dur}</span><span class="pill">${res}</span><span class="pill">${fmtSize(j.size || 0)}</span>
        ${j.provider ? `<span class="pill">${esc(j.provider)}/${esc(j.model)} · ${j.confidence}%</span>` : ""}
        ${j.video_id ? `<span class="pill" style="color:var(--mint-hi)">↗ ${esc(j.video_id)}</span>` : ""}
        ${j.quota_units ? `<span class="pill">${j.quota_units} units</span>` : ""}
        ${j.playlist_id ? `<span class="pill">playlist ${esc(j.playlist_id)}</span>` : ""}
        ${j.has_captions ? `<span class="pill">CC captions</span>` : ""}
      </div>
      ${j.error ? `<div class="error-box">${esc(j.error)}</div>` : ""}
      ${j.retry_at ? `<div class="small muted">Auto-retry scheduled: ${new Date(j.retry_at * 1000).toLocaleString()}</div>` : ""}
      ${j.publish_at ? `<div class="small muted">Scheduled for ${esc(j.publish_at)} · ${esc(j.visibility || "private")}</div>` : ""}
      ${j.thumb_url ? `<img class="thumb-preview" src="${j.thumb_url}" alt="Thumbnail for ${esc(j.filename)}">` : ""}
      <details ${j.thumb_url ? "" : "open"}>
        <summary>Preview video</summary>
        <video class="job-video" controls loading="lazy" preload="none" width="640" height="360" ${j.thumb_url ? `poster="${esc(j.thumb_url)}"` : ""} src="${esc(j.media_url)}"></video>
      </details>
      <details>
        <summary>Edit pack</summary>
        <label>Title (${(j.title || "").length}/100)</label>
        <input type="text" name="title" maxlength="100" value="${esc(j.title || "")}">
        <label>Description</label>
        <textarea name="description" maxlength="5000">${esc(j.description || "")}</textarea>
        <label>Tags (comma separated)</label>
        <input type="text" name="tags" value="${esc((j.tags || []).join(", "))}">
        <label>Video summary / key points (AI builds title, description bullets &amp; tags from this)</label>
        <textarea name="notes" maxlength="5000" placeholder="Paste your video summary or key points here…">${esc(j.notes || "")}</textarea>
        <label>Topic (replaces transcript context on regenerate)</label>
        <input type="text" name="topic" maxlength="200" value="${esc(j.topic || "")}">
        ${variants ? `<label>Title variants from AI</label><div class="variants">${variants}</div>` : ""}
        <div class="row" style="margin-top:10px">
          <button class="btn sm ghost" data-act="save" type="button">Save pack</button>
          <label class="btn sm ghost" style="display:inline-flex;margin:0">Upload thumb<input type="file" accept="image/jpeg,image/png" hidden data-act="thumbfile"></label>
          <button class="btn sm ghost" data-act="capture" type="button">Capture thumb</button>
          <button class="btn sm ghost" data-act="capture-title" type="button">Capture + title</button>
        </div>
      </details>
      <details>
        <summary>Transcript &amp; playlist</summary>
        <label>Transcript (feeds the AI prompt; paste manually or transcribe ≤24 MB with Groq Whisper)</label>
        <textarea name="transcript" maxlength="20000">${esc(j.transcript || "")}</textarea>
        <div class="row" style="margin-top:8px">
          <button class="btn sm ghost" data-act="save-transcript" type="button">Save transcript</button>
          <button class="btn sm ghost" data-act="transcribe" type="button">Transcribe (Whisper)</button>
        </div>
        <label>YouTube playlist ID (optional; adds 50 quota units)</label>
        <input type="text" name="playlist_id" maxlength="40" value="${esc(j.playlist_id || "")}">
        <label>Captions file (.srt / .vtt; adds 400 quota units; Whisper transcribe auto-builds SRT)</label>
        <label class="btn sm ghost" style="display:inline-flex;margin:0">Upload captions<input type="file" accept=".srt,.vtt,text/plain" hidden data-act="captionsfile"></label>
        <span class="small muted" style="margin-left:8px">${j.has_captions ? "captions ready ✓" : "no captions yet"}</span>
      </details>
      <div class="row job-actions">
        <button class="btn sm" data-act="generate" type="button">${j.title ? "Regenerate pack" : "Generate pack"}</button>
        <button class="btn sm ghost" data-act="research" type="button">Research</button>
        <button class="btn sm ghost" data-act="save" type="button">Save</button>
        <button class="btn sm ghost" data-act="copy" type="button">Copy pack</button>
        <button class="btn sm red" data-act="delete" type="button">Delete</button>
      </div>
      <details>
        <summary>Publish to YouTube</summary>
        <div class="row">
          <div class="grow"><label>Visibility</label>
            <select name="visibility">${["private", "unlisted", "public"].map((v) => `<option value="${v}" ${(j.visibility || "private") === v ? "selected" : ""}>${v}</option>`).join("")}</select></div>
          <div class="grow"><label>Publish at (optional, YouTube schedules as private)</label><input type="datetime-local" name="publish_at" value="${esc(j.publish_at ? j.publish_at.slice(0, 16) : "")}"></div>
        </div>
        <div class="row" style="margin-top:10px">
          <button class="btn gold" data-act="schedule" type="button" ${j.video_id ? "disabled" : ""}>Save schedule</button>
          <button class="btn" data-act="publish" type="button" ${j.video_id ? "disabled" : ""}>${j.video_id ? "Uploaded" : "Publish now"}</button>
          ${j.video_id ? `<button class="btn gold" data-act="visibility" type="button">Update visibility on YouTube</button>` : ""}
        </div>
        <p class="small muted" style="margin-top:8px">Uploads use YouTube's separate 100/day upload bucket. Playlist +50, captions +400, thumbnail +50 from 10,000 other units/day. YouTube's own channel daily upload limit may still apply — wait 24h or unlock Advanced features in YouTube Studio → Settings → Channel → Feature eligibility. Never upload content you don't own.</p>
      </details>
    </div>
  </article>`;
}

async function onJobAction(ev) {
  const el = ev.target.closest("[data-act]"); if (!el) return;
  const act = el.dataset.act;
  if (act === "thumbfile" || act === "captionsfile") return;
  const card = el.closest(".job"); const id = Number(card.dataset.id);
  const val = (name) => $(`[name=${name}]`, card)?.value ?? "";
  try {
    if (act === "save") {
      const tags = val("tags").split(",").map((s) => s.trim()).filter(Boolean);
      await api(`/api/jobs/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: val("title"), description: val("description"), topic: val("topic"), notes: val("notes"), tags, playlist_id: val("playlist_id") }) });
      toast("Pack saved"); await refresh();
    } else if (act === "generate") {
      el.disabled = true; el.textContent = "Racing providers…"; toast("Blood worker is racing free AI providers…", 6000);
      const fresh = !!card.querySelector("input[name=title]")?.value;
      const job = await jpost(`/api/jobs/${id}/generate`, { topic: val("topic"), notes: val("notes"), fresh });
      if (job.status === "review") toast(job.error || "Needs review — below threshold or blocked word", 5000);
      else toast(`Pack ready via ${job.provider}/${job.model}`, 4000);
      await refresh();
    } else if (act === "research") {
      toast("Researching trends…");
      const r = await api(`/api/research?region=${$("#region").value}&q=${encodeURIComponent(val("topic"))}`);
      toast(`Top trend: ${r.titles?.[0] || "none"}`, 4500);
      await refresh();
    } else if (act === "delete") {
      if (!confirm(`Delete job #${id} and its local media?`)) return;
      await api(`/api/jobs/${id}`, { method: "DELETE" }); toast("Deleted"); await refresh();
    } else if (act === "schedule") {
      let pa = val("publish_at");
      if (pa) pa = new Date(pa).toISOString().replace(/\.\d{3}Z$/, "Z");
      const job = await jpost(`/api/jobs/${id}/schedule`, { publish_at: pa, visibility: val("visibility"), playlist_id: val("playlist_id") });
      toast(job.publish_at ? "Schedule saved" : "Visibility saved"); await refresh();
    } else if (act === "publish") {
      const extras = (val("playlist_id") ? 50 : 0) + (card.querySelector("[data-act=captionsfile]")?.closest("details")?.textContent.includes("captions ready") ? 400 : 0);
      if (!confirm(`Upload this video to YouTube now? Uses 1 of 100 daily uploads${extras ? ` + ${extras} other API units` : ""}.`)) return;
      el.disabled = true; el.textContent = "Uploading…"; toast("Blood is uploading to YouTube… keep this tab open", 8000);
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
      try { await navigator.clipboard.writeText(text); toast("Copied title, description & tags — paste into YouTube Studio", 5000); }
      catch { toast("Copy failed — select the text manually", 4000); }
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
      const text = await f.text();
      await jpost(`/api/jobs/${id}/captions`, { captions: text, lang: "en" });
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
    const font = (s) => `700 ${s}px "Fredoka", "Nunito Sans", sans-serif, sans-serif`;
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
    ctx.fillStyle = "rgba(0,0,0,0.55)"; ctx.fillRect(0, H - boxH, W, boxH);
    ctx.font = font(size); ctx.lineJoin = "round"; ctx.lineWidth = Math.max(6, size * 0.14);
    ctx.strokeStyle = "#000"; ctx.fillStyle = "#fff";
    lines.forEach((l, i) => { const y = H - boxH + size * 0.35 + lh * (i + 0.5); ctx.strokeText(l, W / 2, y); ctx.fillText(l, W / 2, y); });
  }
  const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.86));
  if (!blob) throw new Error("Could not encode thumbnail");
  if (blob.size > 2 * 1024 * 1024) throw new Error("Captured thumbnail over 2 MB");
  await api(`/api/jobs/${id}/thumbnail`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob });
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

async function uploadFile(file, topic, notes) {
  if (!file) return;
  const prog = $("#prog"), wrap = $("#progWrap"), msg = $("#uploadMsg");
  wrap.classList.remove("hidden"); prog.style.transform = "scaleX(0)"; msg.textContent = "Uploading " + file.name + "…";
  const paint = (loaded) => {
    const frac = Math.min(1, loaded / Math.max(1, file.size));
    prog.style.transform = `scaleX(${frac})`;
    wrap.setAttribute("aria-valuenow", String(Math.round(frac * 100)));
    msg.textContent = `Uploading ${file.name} — ${Math.floor(frac * 100)}% (${fmtSize(loaded)} / ${fmtSize(file.size)})`;
  };
  paint(0);
  const init = await jpost("/api/upload/init", { name: file.name, size: file.size, mime: file.type || "video/mp4" });
  for (let off = 0; off < file.size; off += init.chunk_size) {
    const end = Math.min(file.size, off + init.chunk_size);
    await uploadChunk(`/api/upload/${init.id}?offset=${off}`, file.slice(off, end), (p) => paint(off + p * (end - off)));
    paint(end);
  }
  prog.style.transform = "scaleX(1)";
  msg.textContent = "Analyzing in browser…";
  let meta = { duration: 0, width: 0, height: 0 }, phash = "";
  const objUrl = URL.createObjectURL(file);
  try { meta = await loadVideoMeta(objUrl); } catch {}
  try { phash = await computePhash(objUrl); } catch {}
  const r = await fetch(`/api/upload/${init.id}/finish`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic, notes, duration: meta.duration, width: meta.width, height: meta.height, phash }) });
  const job = await r.json().catch(() => ({}));
  if (!r.ok) { URL.revokeObjectURL(objUrl); throw new Error(job.error || "upload finish failed"); }
  msg.textContent = "Analyzed: " + (job.is_short ? "Short" : "Long-form") + " · " + fmtDur(meta.duration) + " · " + meta.width + "×" + meta.height;
  toast("Uploaded as job #" + job.id);
  try { await captureAndUpload(job.id, job.media_url); msg.textContent += " · thumbnail picked"; } catch (e) { console.warn(e); }
  URL.revokeObjectURL(objUrl);
  $("#file").value = ""; await refresh();
}

function setupUpload() {
  const drop = $("#drop"), input = $("#file");
  const pick = () => input.click();
  drop.addEventListener("click", pick); drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } });
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); const f = e.dataTransfer.files?.[0]; if (f) doUpload(f); });
  input.addEventListener("change", () => { const f = input.files?.[0]; if (f) doUpload(f); });
  async function doUpload(f) {
    try { await uploadFile(f, $("#topic").value, $("#notes").value); }
    catch (e) { $("#uploadMsg").textContent = "Upload failed: " + e.message; toast(e.message, 5000); }
    finally { $("#progWrap").classList.add("hidden"); }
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
        const job = await jpost("/api/photos/import", { session_id: s.id, item_id: b.dataset.import, topic: $("#topic").value, notes: $("#notes").value });
        status.textContent = `Downloaded ${job.filename} — analyzing…`;
        await analyzeJob(job.id, job.media_url);
        try { await captureAndUpload(job.id, job.media_url); } catch {}
        toast(`Imported as job #${job.id}`);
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

/* ---------- research / analytics / settings / tabs ---------- */
async function doResearch() {
  const btn = $("#researchBtn"); btn.disabled = true; btn.textContent = "Researching…";
  try {
    const region = $("#region").value;
    const r = await api(`/api/research?region=${region}&q=${encodeURIComponent($("#rq").value)}&remember=1`);
    $("#researchOut").innerHTML = `
      <div class="panel reveal"><h2>Trending in ${esc(r.region)}</h2>
        ${(r.popular || []).map((p, i) => `<div class="res-item"><span class="rank">${String(i + 1).padStart(2, "0")}</span><div><div>${esc(p.title)}</div><div class="small muted">${esc(p.channel)} · ${Number(p.views).toLocaleString()} views</div></div></div>`).join("")}
      </div>
      <div class="panel reveal"><h2>Keyword clusters</h2><div class="tags">${(r.clusters || []).map((c) => `<span class="tag">${esc(c.word)} ×${c.count}</span>`).join("") || '<span class="muted small">None</span>'}</div>
        ${r.suggestions?.length ? `<h3 style="margin-top:14px">Search suggestions</h3><div class="tags">${r.suggestions.map((s) => `<span class="tag">${esc(s)}</span>`).join("")}</div>` : ""}
      </div>`;
    observeReveals($("#researchOut"));
    await refresh();
  } catch (e) { toast(e.message, 4500); }
  finally { btn.disabled = false; btn.innerHTML = '<svg class="ico" aria-hidden="true"><use href="#i-bolt"/></svg>Research'; }
}
function renderAnalytics(a) {
  const box = $("#analyticsOut"); if (!box) return;
  if (!a?.ok) { if (a?.error) box.innerHTML = `<div class="error-box">${esc(a.error)}</div>`; return; }
  const rows = a.rows || [];
  box.innerHTML = rows.length ? `<div style="overflow:auto"><table class="table"><thead><tr><th>Video</th><th>Views</th><th>Watch min</th><th>Avg view</th><th>Retention</th><th>Likes</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td><a href="https://youtu.be/${esc(r.video)}" target="_blank" rel="noopener">${esc(r.video)}</a></td><td>${Number(r.views || 0).toLocaleString()}</td><td>${Number(r.estimatedMinutesWatched || 0).toLocaleString()}</td><td>${fmtDur(r.averageViewDuration)}</td><td>${Number(r.averageViewPercentage || 0).toFixed(1)}%</td><td>${Number(r.likes || 0).toLocaleString()}</td></tr>`).join("")}
  </tbody></table></div><p class="small muted" style="margin-top:6px">Updated ${new Date(a.ts * 1000).toLocaleString()} · retention feeds title/thumbnail decisions.</p>`
    : `<p class="small muted">No analytics rows yet.</p>`;
}
async function syncAnalytics() {
  const btn = $("#analyticsBtn"), box = $("#analyticsOut");
  btn.disabled = true; btn.textContent = "Syncing…"; box.innerHTML = "";
  try {
    const a = await api("/api/analytics");
    S.analytics = a; renderAnalytics(a); toast("Analytics updated");
  } catch (e) {
    box.innerHTML = `<div class="error-box">${esc(e.message)} — <a href="/api/oauth/start?scope=all">reconnect Google with analytics scope</a></div>`;
  } finally { btn.disabled = false; btn.textContent = "Sync analytics (28d)"; }
}
function renderSettings() {
  const s = S.settings;
  const ta = $("#tglAuto"), tk = $("#tglKill");
  ta.classList.toggle("on", !!s.auto); ta.setAttribute("aria-checked", String(!!s.auto));
  tk.classList.toggle("on", !!s.kill); tk.setAttribute("aria-checked", String(!!s.kill));
  $("#cap").value = s.daily_cap; $("#threshold").value = s.threshold;
  $("#blocked").value = s.blocked_words || "";
  if (s.region) $("#region2").value = s.region;
  const ulim = S.quota.uploads_limit ?? 100;
  $("#quotaText").textContent = `${S.quota.uploads_today}/${s.daily_cap} uploads (API bucket ${S.quota.uploads_today}/${ulim}) · ${S.quota.used}/${S.quota.limit} other API units · resets 00:00 PT (08:00 UTC)`;
  const pct = Math.min(100, Math.round(Math.max(S.quota.uploads_today / Math.max(1, Math.min(ulim, s.daily_cap)), S.quota.used / Math.max(1, S.quota.limit)) * 100));
  $("#quotaBar").style.transform = `scaleX(${pct / 100})`;
  const qp = $("#quotaPct"); if (qp) qp.textContent = pct + "%";
  const providers = (s.ai_providers || []).join(", ") || "none";
  $("#settingsNote").textContent = `Worker: ${s.worker_ready ? "ready" : "missing"} · YouTube OAuth: ${s.has_youtube ? "yes" : "no"} · AI pool: ${providers} (${s.ai_keys || 0} keys, raced in parallel) · ffmpeg: ${s.ffmpeg ? "yes" : "no (browser mode)"} · auto-publish: ${s.auto_publish ? "ON" : "off (manual review)"} · synthetic flag: ${s.synthetic_flag ? "ON" : "off"} · analytics: ${s.has_analytics_scope ? "ready" : "reconnect"} · photos scope: ${s.has_photos_scope ? "yes" : "no"}`;
}
function renderLogs() {
  $("#logs").innerHTML = (S.logs || []).map((l) => `${new Date(l.ts * 1000).toLocaleTimeString()} [${esc(l.level)}] ${l.job_id ? "#" + l.job_id + " " : ""}${esc(l.msg)}`).join("<br>") || "No activity yet.";
}
async function saveSettings(patch) {
  try { S = await jpost("/api/settings", patch); renderHeader(); renderSettings(); renderLogs(); renderJobs(); }
  catch (e) { toast(e.message, 4500); }
}
function switchTab(tab) {
  const btn = document.querySelector(`.nav-btn[data-tab="${tab}"]`);
  if (!btn) return;
  const apply = () => {
    for (const x of document.querySelectorAll(".nav-btn")) {
      const on = x === btn; x.classList.toggle("active", on);
      if (on) x.setAttribute("aria-current", "page"); else x.removeAttribute("aria-current");
    }
    for (const v of document.querySelectorAll(".view")) v.classList.toggle("hidden", v.id !== "view-" + tab);
    window.scrollTo({ top: 0, behavior: "instant" });
  };
  const target = $("#view-" + tab);
  if (document.startViewTransition && !reduceMotion()) {
    const vt = document.startViewTransition(apply);
    vt.finished.finally(() => target?.focus({ preventScroll: true }));
  } else {
    apply(); target?.focus({ preventScroll: true });
  }
}
function setupNav() {
  for (const b of document.querySelectorAll(".nav-btn")) b.addEventListener("click", () => switchTab(b.dataset.tab));
  $("#goResearch")?.addEventListener("click", () => switchTab("research"));
}
function setupSettings() {
  for (const [id, key] of [["#tglAuto", "auto"], ["#tglKill", "kill"]]) {
    const el = $(id);
    const flip = () => saveSettings({ [key]: !el.classList.contains("on") });
    el.addEventListener("click", flip);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); } });
  }
  $("#saveSettings").addEventListener("click", () => saveSettings({
    daily_cap: Number($("#cap").value), threshold: Number($("#threshold").value),
    blocked_words: $("#blocked").value, region: $("#region2").value,
  }).then(() => toast("Settings saved")));
  $("#region").addEventListener("change", () => { $("#region").dataset.touched = "1"; });
}
function setupInstall() {
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstall = e; $("#installBtn").classList.remove("hidden"); });
  $("#installBtn").addEventListener("click", async () => { if (!deferredInstall) return; deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; $("#installBtn").classList.add("hidden"); });
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
  if (isIOS && !navigator.standalone) {
    $("#installBtn").textContent = "Share → Add to Home Screen"; $("#installBtn").classList.remove("hidden");
    $("#installBtn").addEventListener("click", () => toast("Tap Share then Add to Home Screen", 5000));
  }
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
}
/* ---------- motion system (Modern Web Guidance: transform/opacity only, reduced-motion aware) ---------- */
const revealIO = "IntersectionObserver" in window && !reduceMotion()
  ? new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) { en.target.classList.add("in"); revealIO.unobserve(en.target); }
    }, { threshold: 0.06, rootMargin: "0px 0px -6% 0px" })
  : null;
function observeReveals(root = document) {
  const els = root.matches?.(".panel, .job, .step-card, .section-title") ? [root] : [];
  els.push(...root.querySelectorAll(".panel, .job, .step-card, .section-title"));
  let n = 0;
  for (const el of els) {
    if (el.dataset.revealReady) continue;
    el.dataset.revealReady = "1";
    el.classList.add("reveal");
    el.style.setProperty("--i", String(n++ % 6));
    if (revealIO) revealIO.observe(el); else el.classList.add("in");
  }
}
function setupReveal() { observeReveals(document); }

function initFire() {
  const c = $("#fireCanvas"), btn = $("#fireToggle"), hearth = $("#hearth");
  if (!c || !c.getContext) return;
  const ctx = c.getContext("2d"), W = c.width, H = c.height;
  const img = ctx.createImageData(W, H), fire = new Uint8Array(W * H), pal = [];
  for (let i = 0; i < 37; i++) {
    const t = i / 36;
    pal.push([Math.min(255, Math.round(t * 3.4 * 255)), Math.min(255, Math.max(0, Math.round((t - 0.34) * 2.9 * 255))), Math.min(255, Math.max(0, Math.round((t - 0.78) * 5.5 * 255)))]);
  }
  function seed() {
    for (let x = 0; x < W; x++) fire[(H - 1) * W + x] = Math.random() < 0.88 ? 24 + ((Math.random() * 12) | 0) : (Math.random() * 10) | 0;
  }
  function step() {
    seed();
    for (let y = H - 2; y >= 0; y--) {
      const row = y * W, below = (y + 1) * W;
      for (let x = 0; x < W; x++) {
        const v = fire[below + x];
        const nx = (x + ((Math.random() * 3) | 0) - 1 + W) % W;
        const cool = v > 0 ? ((Math.random() < 0.45 ? 2 : 1)) : 0;
        fire[row + nx] = Math.max(0, v - cool);
      }
    }
  }
  function draw() {
    for (let i = 0; i < W * H; i++) {
      const v = fire[i], p = pal[v] || pal[0], o = i * 4;
      img.data[o] = p[0]; img.data[o + 1] = p[1]; img.data[o + 2] = p[2]; img.data[o + 3] = v ? Math.min(255, 90 + v * 5) : 0;
    }
    ctx.putImageData(img, 0, 0);
  }
  if (reduceMotion()) {
    seed(); for (let k = 0; k < 22; k++) step(); draw();
    if (btn) btn.hidden = true;
    return;
  }
  let running = true, visible = true, last = 0;
  const frameMs = window.matchMedia("(max-width: 719px)").matches ? 42 : 32; // ≤30fps desktop, ~24fps mobile
  function loop(now) {
    if (!running || !visible) return;
    if (now - last >= frameMs) { last = now; step(); draw(); }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  if ("IntersectionObserver" in window && hearth) {
    new IntersectionObserver(([en]) => {
      const was = visible; visible = en.isIntersecting;
      if (visible && !was) requestAnimationFrame(loop);
    }, { threshold: 0.02 }).observe(hearth);
  }
  document.addEventListener("visibilitychange", () => {
    const was = visible; visible = !document.hidden && (!hearth || hearth.getBoundingClientRect().bottom > 0);
    if (visible && !was) requestAnimationFrame(loop);
  });
  btn?.addEventListener("click", () => {
    running = !running;
    btn.textContent = running ? "Pause fire" : "Play fire";
    btn.setAttribute("aria-label", running ? "Pause fire animation" : "Play fire animation");
    if (running) requestAnimationFrame(loop);
  });
}

function setupTheme() {
  const btn = $("#themeBtn"), meta = $("#themeColor");
  const sync = () => {
    const dark = document.documentElement.dataset.theme === "dark";
    btn.querySelector("use")?.setAttribute("href", dark ? "#i-sun" : "#i-moon");
    btn.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
    if (meta) meta.content = dark ? "#171012" : "#f4f0ec";
  };
  sync();
  btn.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    const apply = () => { document.documentElement.dataset.theme = next; sync(); };
    try { localStorage.setItem("ytauto-theme", next); } catch {}
    if (document.startViewTransition && !reduceMotion()) document.startViewTransition(apply); else apply();
    haptic(8);
  });
}
function setupPointerEffects() {
  if (!finePointer()) return;
  const glow = document.createElement("div");
  glow.className = "cursor-glow"; glow.setAttribute("aria-hidden", "true"); document.body.appendChild(glow);
  let raf = 0, mx = 0, my = 0;
  document.addEventListener("pointermove", (e) => {
    mx = e.clientX; my = e.clientY;
    if (reduceMotion()) return;
    glow.classList.add("on");
    if (!raf) raf = requestAnimationFrame(() => {
      raf = 0;
      glow.style.transform = `translate3d(${mx}px, ${my}px, 0)`;
      const btn = e.target.closest?.(".btn");
      if (btn) {
        const r = btn.getBoundingClientRect();
        btn.style.setProperty("--mag-x", Math.max(-3, Math.min(3, ((mx - (r.left + r.width / 2)) / Math.max(1, r.width)) * 6)).toFixed(1) + "px");
        btn.style.setProperty("--mag-y", Math.max(-3, Math.min(3, ((my - (r.top + r.height / 2)) / Math.max(1, r.height)) * 6)).toFixed(1) + "px");
      }
    });
  }, { passive: true });
  document.addEventListener("pointerover", (e) => {
    const prev = e.relatedTarget?.closest?.(".btn");
    if (prev && prev !== e.target.closest?.(".btn")) { prev.style.setProperty("--mag-x", "0px"); prev.style.setProperty("--mag-y", "0px"); }
  }, { passive: true });
  document.addEventListener("pointerleave", () => glow.classList.remove("on"), { passive: true });
}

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
  if (u.searchParams.get("oauth") === "ok") { toast("Google connected", 4000); loadChannel(true); }
  if (jobId) {
    try {
      const job = await api(`/api/jobs/${jobId}`);
      if (!job.duration || !job.width) { await analyzeJob(jobId, job.media_url); try { await captureAndUpload(jobId, job.media_url); } catch {} await refresh(); }
      const card = document.querySelector(`.job[data-id="${jobId}"]`); card?.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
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

splitTitle($("#channelTitle"), $("#channelTitle").textContent);
setupReveal(); setupTheme(); setupPointerEffects(); initFire();
setupNav(); setupUpload(); setupSettings(); setupInstall();
watchShare().catch(() => {});
refresh().then(handleDeepLinks).then(() => loadChannel(true)).catch((e) => { if (e.message !== "Login required") toast(e.message, 5000); });
