// YTAuto web process (Bun): static PWA + async JSON API + SQLite job store.
// Heavy automation (AI providers, YouTube resumable upload) is delegated to the Blood worker binary.
import { Database } from "bun:sqlite";
import { appendFile, mkdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { timingSafeEqual } from "node:crypto";

const sha256 = (v: string) => new Bun.CryptoHasher("sha256").update(v).digest("hex");
const randomHex = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("hex");

const ROOT = resolve(import.meta.dir, "..");
const STATIC = join(ROOT, "public");

// Load env first: process env (Wispbyte panel) wins; then project .env; then the existing bot .env.
for (const envPath of [process.env.YTAUTO_ENV, join(ROOT, ".env"), "/home/youtube-automation/.env"]) {
  if (!envPath) continue;
  try {
    const envText = await Bun.file(envPath).text();
    for (const line of envText.split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
  } catch { /* optional fallback */ }
}

const DATA = resolve(process.env.YTAUTO_DATA || join(ROOT, "data"));
const MEDIA = join(DATA, "media"), UPLOADS = join(DATA, "uploads"), THUMBS = join(DATA, "thumbs"), TMP = join(DATA, "tmp");
const DB_PATH = join(DATA, "ytauto.db");
const WORKER = process.env.YTAUTO_WORKER || join(ROOT, "blood-worker", "ytauto-worker");
const CHUNK = 8 * 1024 * 1024, THUMB_MAX = 2 * 1024 * 1024, UPLOAD_DAILY = 100, PLAYLIST_COST = 50, CAPTION_COST = 400, THUMB_COST = 50, DAILY_QUOTA = 10000;
const ANALYTICS_SCOPE = "https://www.googleapis.com/auth/yt-analytics.readonly";
const PHOTOS_SCOPE = "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";
const YT_SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube", "https://www.googleapis.com/auth/youtube.force-ssl"];
for (const d of [MEDIA, UPLOADS, THUMBS, TMP]) await mkdir(d, { recursive: true });

const db = new Database(DB_PATH, { create: true });
db.exec("PRAGMA journal_mode=WAL;");
db.exec(`
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created REAL, updated REAL,
  filename TEXT, stored TEXT, mime TEXT, size INTEGER,
  duration REAL DEFAULT 0, width INTEGER DEFAULT 0, height INTEGER DEFAULT 0, is_short INTEGER DEFAULT 0,
  topic TEXT DEFAULT '', notes TEXT DEFAULT '', status TEXT DEFAULT 'ingested',
  title TEXT DEFAULT '', description TEXT DEFAULT '', tags_json TEXT DEFAULT '[]', variants_json TEXT DEFAULT '[]',
  confidence INTEGER DEFAULT 0, provider TEXT DEFAULT '', model TEXT DEFAULT '', scored_by TEXT DEFAULT '', score_reason TEXT DEFAULT '',
  thumb TEXT DEFAULT '', publish_at TEXT DEFAULT '', visibility TEXT DEFAULT 'private', category_id TEXT DEFAULT '22',
  video_id TEXT DEFAULT '', error TEXT DEFAULT '', retry_at REAL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, kind TEXT, units INTEGER, job_id INTEGER DEFAULT 0, note TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, job_id INTEGER DEFAULT 0, level TEXT DEFAULT 'info', msg TEXT DEFAULT '');
`);
// Lightweight migrations for DBs created by earlier builds.
for (const [col, def] of [["phash", "TEXT DEFAULT ''"], ["transcript", "TEXT DEFAULT ''"], ["playlist_id", "TEXT DEFAULT ''"], ["captions", "TEXT DEFAULT ''"], ["caption_lang", "TEXT DEFAULT 'en'"], ["retry_at", "REAL DEFAULT 0"], ["type_override", "TEXT DEFAULT ''"], ["auto_flow", "INTEGER DEFAULT 0"]]) {
  const cols = (db.query("PRAGMA table_info(jobs)").all() as any[]).map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${def}`);
}
for (const [k, v] of [["auto", "0"], ["kill", "0"], ["daily_cap", "100"], ["threshold", "70"], ["blocked_words", ""], ["region", "IN"]]) {
  db.query("INSERT OR IGNORE INTO kv(k,v) VALUES(?,?)").run(k, v);
}

const kvGet = (k: string, d = "") => (db.query("SELECT v FROM kv WHERE k=?").get(k) as any)?.v ?? d;
const kvSet = (k: string, v: string) => db.query("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v);
const addUsage = (kind: string, units: number, jobId = 0, note = "") => db.query("INSERT INTO usage(ts,kind,units,job_id,note) VALUES(?,?,?,?,?)").run(Date.now() / 1000, kind, units, jobId, note);
const log = (msg: string, jobId = 0, level = "info") => db.query("INSERT INTO logs(ts,job_id,level,msg) VALUES(?,?,?,?)").run(Date.now() / 1000, jobId, level, msg.slice(0, 500));
// YouTube quota resets at midnight America/Los_Angeles, not UTC.
const PT_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });
const ptDay = () => PT_DAY.format(new Date());
const dayStart = () => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "longOffset" }).formatToParts(new Date());
  const m = (parts.find((x) => x.type === "timeZoneName")?.value || "GMT-08:00").match(/GMT([+-])(\d{2}):?(\d{2})?/);
  const offMin = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : -480;
  const now = Date.now() / 1000;
  return Math.floor((now + offMin * 60) / 86400) * 86400 - offMin * 60;
};
// videos.insert has its own 100/day bucket since 1 June 2026; every other method shares the 10,000 units/day pool.
const todayUsage = () => kvGet("quota_hit_day", "") === ptDay() ? DAILY_QUOTA : Number((db.query("SELECT COALESCE(SUM(units),0) u FROM usage WHERE ts>=? AND kind!='upload'").get(dayStart()) as any).u);
const todayUploads = () => Number((db.query("SELECT COUNT(*) n FROM usage WHERE ts>=? AND kind='upload'").get(dayStart()) as any).n);
const nextPtMidnight = () => dayStart() + 86400;

function sanitizeName(name: string) {
  const b = basename(name || "video.mp4").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "");
  return (b || "video.mp4").slice(-120);
}
const isShort = (duration: number, w: number, h: number) => !!(duration > 0 && duration <= 180 && w > 0 && h > 0 && w <= h);
const normType = (v: any) => (v === "short" || v === "long" ? v : "");
const resolveShort = (override: string, duration: number, w: number, h: number) =>
  override === "short" ? true : override === "long" ? false : isShort(duration, w, h);
// Uploads auto-publish public by default; env can only disable with YTAUTO_AUTO_PUBLISH=0, UI setting wins.
const autoPublishEnabled = () => kvGet("auto_publish", process.env.YTAUTO_AUTO_PUBLISH === "0" ? "0" : "1") === "1";
const overrideFromBody = (b: any) =>
  b && "type_override" in b ? normType(b.type_override)
    : b && typeof b.is_short === "boolean" ? (b.is_short ? "short" : "long") : "";

function publicJob(row: any) {
  if (!row) return null;
  const tags = JSON.parse(row.tags_json || "[]"), variants = JSON.parse(row.variants_json || "[]");
  const { tags_json, variants_json, captions, ...rest } = row;
  const quota = Number((db.query("SELECT COALESCE(SUM(units),0) u FROM usage WHERE job_id=?").get(row.id) as any).u);
  return {
    ...rest, tags, variants, is_short: !!row.is_short, auto_flow: !!row.auto_flow, type_override: row.type_override || "",
    quota_units: quota, has_captions: !!captions,
    media_url: "/media/" + encodeURIComponent(row.stored),
    thumb_url: row.thumb ? "/thumbs/" + encodeURIComponent(row.thumb) + "?v=" + Math.round((Number(row.updated) || 0) * 1000) : "",
  };
}

function createJob(meta: { filename: string; stored: string; mime: string; size: number; topic: string; notes: string; duration?: number; width?: number; height?: number; phash?: string; type_override?: string; auto_flow?: boolean }) {
  const duration = Number(meta.duration || 0), width = Number(meta.width || 0), height = Number(meta.height || 0);
  const typeOverride = normType(meta.type_override);
  const short = resolveShort(typeOverride, duration, width, height);
  const status = duration && width && height ? "analyzed" : "ingested";
  const info = db.query(`INSERT INTO jobs(created,updated,filename,stored,mime,size,duration,width,height,is_short,type_override,auto_flow,topic,notes,status,phash,visibility)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    Date.now() / 1000, Date.now() / 1000, meta.filename, meta.stored, meta.mime, meta.size,
    duration, width, height, short ? 1 : 0, typeOverride, meta.auto_flow ? 1 : 0,
    String(meta.topic || "").slice(0, 300), String(meta.notes || "").slice(0, 5000), status, String(meta.phash || "").slice(0, 64), "public",
  );
  log("ingested", Number(info.lastInsertRowid));
  return publicJob(db.query("SELECT * FROM jobs WHERE id=?").get(info.lastInsertRowid));
}

function state() {
  const jobs = (db.query("SELECT * FROM jobs ORDER BY id DESC LIMIT 100").all() as any[]).map(publicJob);
  const logs = db.query("SELECT * FROM logs ORDER BY id DESC LIMIT 40").all();
  let analytics: any = null;
  try { analytics = JSON.parse(kvGet("analytics:latest", "null")); } catch {}
  const scopes = kvGet("oauth:scopes");
  const oauthRefresh = kvGet("oauth:refresh_token");
  return {
    jobs, logs, analytics,
    settings: {
      auto: kvGet("auto") === "1", kill: kvGet("kill") === "1",
      daily_cap: Number(kvGet("daily_cap", "100")), threshold: Number(kvGet("threshold", "70")),
      blocked_words: kvGet("blocked_words", ""), region: kvGet("region", "US"),
      auto_publish: autoPublishEnabled(),
      synthetic_flag: process.env.YTAUTO_SYNTHETIC === "1",
      has_youtube: !!(process.env.YOUTUBE_REFRESH_TOKEN || oauthRefresh),
      has_ai_keys: aiCandidates().length > 0,
      ai_providers: [...new Set(aiCandidates().map((c) => c.provider))],
      ai_keys: aiCandidates().length,
      auth_required: !!process.env.YTAUTO_PASSWORD, worker_ready: existsSync(WORKER),
      ffmpeg: !!Bun.which("ffmpeg"),
      oauth_connected: !!(process.env.YOUTUBE_REFRESH_TOKEN || oauthRefresh) && !String(process.env.YOUTUBE_REFRESH_TOKEN || oauthRefresh).startsWith("disabled"),
      // Live-verified: the existing youtube/youtube.force-ssl grants can call Analytics reports; explicit scope also works.
      has_analytics_scope: scopes.includes("yt-analytics.readonly") || scopes.includes("youtube") || scopes.includes("youtube.force-ssl"),
      has_photos_scope: scopes.includes("photospicker.mediaitems.readonly"),
    },
    quota: { used: todayUsage(), limit: DAILY_QUOTA, upload_cost: 1, uploads_today: todayUploads(), uploads_limit: UPLOAD_DAILY },
    chunk_size: CHUNK,
  };
}

async function runWorker(cmd: string, input: any, timeoutMs = 180000, signal?: AbortSignal): Promise<any> {
  if (!existsSync(WORKER)) throw new Error("Blood worker binary missing: " + WORKER);
  const tmp = join(TMP, `${cmd}-${Date.now()}-${randomHex(4)}.json`);
  await writeFile(tmp, JSON.stringify(input), { mode: 0o600 });
  let child: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => child?.kill("SIGKILL");
  try {
    child = Bun.spawn([WORKER, cmd, tmp], { cwd: ROOT, env: process.env, stdout: "pipe", stderr: "pipe" });
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true }); }
    const outP = new Response(child.stdout as ReadableStream).text();
    const errP = new Response(child.stderr as ReadableStream).text();
    const exited = child.exited;
    const timedOut = new Promise<never>((_, reject) => { timer = setTimeout(() => { child?.kill("SIGKILL"); reject(new Error("worker timeout")); }, timeoutMs); });
    const code = await Promise.race([exited, timedOut]);
    const [out, err] = await Promise.all([outP, errP]);
    if (code !== 0 && !out.trim()) throw new Error("worker failed: " + (err || out || "no output").trim().slice(0, 300));
    const last = out.trim().split("\n").pop() || "";
    if (!last) throw new Error("worker failed: " + (err || out || "no output").trim().slice(0, 300));
    try { return JSON.parse(last); }
    catch { throw new Error("worker bad output: " + (err || out).slice(0, 300)); }
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    await rm(tmp, { force: true });
  }
}

// Free AI providers and key pools. Panel/process env wins; .env is loaded at boot.
const splitKeys = (v = "") => [...new Set(v.split(",").map((s) => s.trim()).filter(Boolean))];
function aiCandidates() {
  const providers: Array<[string, string, string, string[]]> = [
    ["groq", process.env.GROQ_MODEL || "openai/gpt-oss-120b", "https://api.groq.com/openai/v1/chat/completions", splitKeys(process.env.GROQ_API_KEYS)],
    ["gemini", process.env.GEMINI_MODEL || "gemini-3.5-flash-lite", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", splitKeys(process.env.GEMINI_API_KEYS)],
    ["nvidia", process.env.NVIDIA_MODEL || "nvidia/nemotron-3-ultra-550b-a55b", "https://integrate.api.nvidia.com/v1/chat/completions", splitKeys(process.env.NVIDIA_API_KEYS)],
    ["openrouter", process.env.OPENROUTER_MODEL || "z-ai/glm-5.3:free", "https://openrouter.ai/api/v1/chat/completions", splitKeys(process.env.OPENROUTER_API_KEYS)],
    ["cerebras", process.env.CEREBRAS_MODEL || "gpt-oss-120b", "https://api.cerebras.ai/v1/chat/completions", splitKeys(process.env.CEREBRAS_API_KEYS)],
  ];
  // Round-robin across keys: the first wave races one key per provider, later waves use backup keys.
  const out: Array<{ provider: string; model: string; url: string; key: string }> = [];
  const max = Math.max(0, ...providers.map((p) => p[3].length));
  for (let i = 0; i < max; i++) {
    for (const [provider, model, url, keys] of providers) {
      if (keys[i]) out.push({ provider, model, url, key: keys[i] });
    }
  }
  return out;
}

// Per-key cooldown after a whole batch fails (rate limit / upstream error).
const cooldowns = new Map<string, number>();
const keyId = (c: { provider: string; key: string }) => sha256(c.provider + c.key).slice(0, 16);

// Race the fastest provider/key batch; losers are killed as soon as one wins.
async function raceGenerate(base: any, batchSize = 5): Promise<any> {
  const now = Date.now();
  const cands = aiCandidates().filter((c) => (cooldowns.get(keyId(c)) || 0) <= now);
  for (let i = 0; i < cands.length; i += batchSize) {
    const batch = cands.slice(i, i + batchSize);
    const ac = new AbortController();
    try {
      const win = await Promise.any(batch.map(async (c) => {
        const r = await runWorker("generate", {
          ...base, provider: c.provider, api_key: c.key, api_url: c.url, api_model: c.model,
        }, 120000, ac.signal);
        if (!r?.ok || !r?.title) throw new Error(r?.error || "provider failed");
        return r;
      }));
      ac.abort();
      return win;
    } catch {
      // Whole batch failed: cool the batch's keys down and try the next wave.
      for (const c of batch) cooldowns.set(keyId(c), Date.now() + 60_000);
    }
  }
  return null;
}

// Lightweight second-pass scorer: ranks AI title variants locally (no extra API call).
function pickTitle(variants: string[], topic: string, fallback: string) {
  const words = topic.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
  let best = fallback || "", bestScore = -1, why = "";
  for (const raw of variants || []) {
    const t = String(raw || "").trim();
    if (!t || t.length > 100) continue;
    let score = 0; const reasons: string[] = [];
    if (t.length >= 30 && t.length <= 70) { score += 3; reasons.push("ideal length"); }
    else if (t.length <= 90) score += 1;
    if (/\d/.test(t)) { score += 2; reasons.push("number"); }
    const lower = t.toLowerCase();
    if (words.some((w) => lower.includes(w))) { score += 2; reasons.push("topic match"); }
    if (/\b(how|why|secret|truth|mistake|hack|tips|guide|best|worst|must|stop|never|proven|easy|real)\b/i.test(t)) { score += 1; reasons.push("hook word"); }
    if (/[!?]/.test(t)) score += 0.5;
    if (t === t.toUpperCase()) score -= 2;
    if (score > bestScore) { bestScore = score; best = t; why = reasons.join(", "); }
  }
  return { title: best, why };
}

function blockedHit(text: string): string {
  const words = kvGet("blocked_words", "").split(/[,\n]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const hay = text.toLowerCase();
  for (const w of words) if (hay.includes(w)) return w;
  return "";
}

async function generateFor(jobId: number, fresh = false) {
  const job: any = db.query("SELECT * FROM jobs WHERE id=?").get(jobId);
  if (!job) throw new Error("job not found");
  const topic = job.topic || job.filename.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ");
  let research: string[] = [];
  try {
    const region = (kvGet("region", "US") || "US").toUpperCase().slice(0, 2);
    const cached = JSON.parse(kvGet(`research:${region}`, kvGet("research:US", "{}")));
    research = (cached.titles || []).slice(0, 10);
  } catch {}
  const transcript = String(job.transcript || "").slice(0, 2500);
  const cacheKey = "ai_cache:" + sha256(JSON.stringify({ topic, notes: job.notes || "", is_short: !!job.is_short, research, transcript }));
  let res: any = null;
  if (!fresh) {
    try {
      const c = JSON.parse(kvGet(cacheKey, "null"));
      if (c && Date.now() / 1000 - c.ts < 24 * 3600) { res = c.res; res.cached = true; }
    } catch {}
  }
  if (!res) {
    res = await raceGenerate({ topic, notes: job.notes || "", is_short: !!job.is_short, research, transcript });
    if (!res) res = await runWorker("generate", { topic, notes: job.notes || "", is_short: !!job.is_short, research, transcript, provider: "local" });
    if (!res.ok) throw new Error(res.error || "generate failed");
    if (res.provider && res.provider !== "local") kvSet(cacheKey, JSON.stringify({ ts: Date.now() / 1000, res }));
  }
  const picked = pickTitle(res.variants || [], topic, res.title || "");
  const title = picked.title || res.title || topic;
  const threshold = Number(kvGet("threshold", "70"));
  const confidence = Number(res.confidence || 0);
  const hit = blockedHit([title, res.description || "", ...(res.tags || [])].join(" "));
  // Auto-flow uploads publish without a review stop, so confidence alone never blocks them (blocked words still do).
  let status = confidence < threshold && !job.auto_flow ? "review" : "generated";
  let error = "";
  if (hit) { status = "review"; error = `Blocked word: ${hit}`; }
  if (status === "generated" && job.thumb) status = "thumbnailed";
  // Never downgrade an uploaded video; an un-uploaded scheduled job can still fall back to review.
  if (status !== "review" && job.publish_at) status = "scheduled";
  const finalStatus = job.status === "published" ? job.status : status;
  db.query(`UPDATE jobs SET title=?, description=?, tags_json=?, variants_json=?, confidence=?, provider=?, model=?, scored_by=?, score_reason=?, updated=?, status=?, error=? WHERE id=?`)
    .run(title, res.description || "", JSON.stringify(res.tags || []), JSON.stringify(res.variants || []), confidence, res.provider || "", res.model || "", res.variants?.length ? "heuristic-v1" : "", picked.why, Date.now() / 1000, finalStatus, error, jobId);
  res.title = title;
  res.status = status;
  log(`pack generated by ${res.provider}/${res.model}${res.cached ? " (cache)" : ""}${hit ? " — blocked: " + hit : ""}`, jobId);
  return res;
}

let busy = new Set<number>();
async function publishJob(jobId: number, opts: { playlist_id?: string } = {}) {
  const job: any = db.query("SELECT * FROM jobs WHERE id=?").get(jobId);
  if (!job) throw new Error("job not found");
  if (job.video_id) throw new Error("already uploaded: " + job.video_id);
  if (!(job.title || "").trim()) throw new Error("generate or write a title first");
  const cap = Number(kvGet("daily_cap", "100"));
  if (todayUploads() >= cap) throw new Error(`daily upload cap reached (${cap})`);
  if (todayUploads() >= UPLOAD_DAILY) throw new Error("YouTube API daily upload allowance reached (100/day) — resets midnight Pacific / 08:00 UTC");
  const playlistId = String(opts.playlist_id ?? job.playlist_id ?? "").trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 50);
  const captions = String(job.captions || "");
  const video = join(MEDIA, job.stored);
  if (!existsSync(video)) throw new Error("media file missing");
  const thumb = job.thumb ? join(THUMBS, job.thumb) : "";
  const cost = (playlistId ? PLAYLIST_COST : 0) + (captions ? CAPTION_COST : 0) + (thumb ? THUMB_COST : 0);
  if (todayUsage() + cost > DAILY_QUOTA) throw new Error("quota budget would be exceeded for non-upload API calls (thumbnail 50, playlist 50, captions 400) — try again after midnight Pacific / 08:00 UTC");
  if (playlistId) db.query("UPDATE jobs SET playlist_id=? WHERE id=?").run(playlistId, jobId);
  log("upload started" + (playlistId ? " (+playlist)" : "") + (captions ? " (+captions)" : ""), jobId);
  const errFile = join(ROOT, "output", "job" + jobId, "upload_error.txt");
  await rm(errFile, { force: true }).catch(() => {});
  try {
    const res = await runWorker("upload", {
      stem: "job" + jobId, video, thumb, title: job.title, description: job.description,
      tags: JSON.parse(job.tags_json || "[]"), category_id: job.category_id || "22",
      privacy: job.visibility || "private", publish_at: job.publish_at || "",
      self_declared_made_for_kids: false,
      contains_synthetic_media: process.env.YTAUTO_SYNTHETIC === "1",
      playlist_id: playlistId,
      refresh_token: kvGet("oauth:refresh_token") || process.env.YOUTUBE_REFRESH_TOKEN || "",
      captions: captions,
      caption_lang: job.caption_lang || "en",
    }, 3600000);
    if (!res.ok || !res.video_id) {
      // The worker writes the real YouTube response to output/job<id>/upload_error.txt before failing.
      const detail = await Bun.file(errFile).text().catch(() => "");
      const flat = detail.replace(/\s+/g, " ").slice(0, 500);
      if (/uploadLimitExceeded|exceeded the number of videos/i.test(detail)) {
        const ra = Date.now() / 1000 + 86400;
        db.query("UPDATE jobs SET retry_at=? WHERE id=?").run(ra, jobId);
        throw new Error("Channel daily upload limit reached (YouTube channel limit, separate from API quota) — auto-retry in 24 hours. To raise it now: YouTube Studio → Settings → Channel → Feature eligibility (phone + ID/video verification)");
      }
      if (/quotaExceeded|dailyLimitExceeded|RESOURCE_EXHAUSTED|Quota exceeded/i.test(detail)) {
        kvSet("quota_hit_day", ptDay());
        const ra = nextPtMidnight();
        db.query("UPDATE jobs SET retry_at=? WHERE id=?").run(ra, jobId);
        throw new Error("YouTube API daily quota exceeded — auto-retry after midnight Pacific reset");
      }
      throw new Error(flat || res.error || "upload failed");
    }
    addUsage("upload", 1, jobId, "videos.insert");
    if (playlistId) addUsage("playlist", PLAYLIST_COST, jobId, "playlistItems.insert");
    if (captions) addUsage("captions", CAPTION_COST, jobId, "captions.insert");
    if (thumb) addUsage("thumbnail", THUMB_COST, jobId, "thumbnails.set");
    const status = job.publish_at ? "scheduled" : "published";
    // Verify/repair the real YouTube privacy: the API can force private when the upload request asked for public.
    let actualVis = job.publish_at ? "private" : (job.visibility || "public");
    if (!job.publish_at) {
      try {
        const token = await accessToken();
        const gr = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=status&id=${encodeURIComponent(res.video_id)}`, { headers: { Authorization: `Bearer ${token}` } });
        const gd: any = await gr.json();
        let got = gd?.items?.[0]?.status?.privacyStatus || actualVis;
        if (got !== actualVis) {
          const ur = await fetch("https://www.googleapis.com/youtube/v3/videos?part=status", {
            method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ id: res.video_id, status: { privacyStatus: actualVis, selfDeclaredMadeForKids: false } }),
          });
          const ud: any = await ur.json();
          if (ur.ok && ud?.status?.privacyStatus) got = ud.status.privacyStatus;
          log(`privacy was ${gd?.items?.[0]?.status?.privacyStatus || "unknown"}, requested ${actualVis}, now ${got}`, jobId);
        }
        actualVis = got;
      } catch (e: any) { log("visibility verify failed: " + String(e?.message || e), jobId, "error"); }
    }
    db.query("UPDATE jobs SET video_id=?, visibility=?, status=?, error='', retry_at=0, updated=? WHERE id=?").run(res.video_id, actualVis, status, Date.now() / 1000, jobId);
    if (kvGet("analysis:latest", "")) kvSet("analysis:latest", "");
    log(`uploaded ${res.video_id}${res.playlist_ok ? " (playlist ok)" : playlistId ? " (playlist failed)" : ""}${res.caption_ok ? " (captions ok)" : captions ? " (captions failed)" : ""}`, jobId);
    notify(`YTAuto ${status}: ${job.title} https://youtu.be/${res.video_id}`);
    return res;
  } catch (e: any) {
    db.query("UPDATE jobs SET error=?, updated=? WHERE id=?").run(String(e.message || e).slice(0, 500), Date.now() / 1000, jobId);
    log("upload failed: " + String(e.message || e), jobId, "error");
    notify(`YTAuto upload failed: ${job.filename}`);
    throw e;
  }
}

async function notify(text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chats = (process.env.ALLOWED_CHAT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!token || !chats.length) return;
  for (const chat of chats.slice(0, 2)) {
    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ chat_id: chat, text: text.slice(0, 4000) }),
      });
    } catch {}
  }
}

// Persist the OAuth refresh token into Render env so an ephemeral disk wipe does not log the channel out.
async function persistRefreshToken(token: string) {
  const key = process.env.RENDER_API_KEY || "", sid = process.env.RENDER_SERVICE_ID || "";
  if (!key || !sid || !token) { log("persist skipped: Render env missing", 0, "error"); return; }
  try {
    const h = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
    const gr = await fetch(`https://api.render.com/v1/services/${sid}/env-vars?limit=100`, { headers: h });
    const cur: any = await gr.json();
    if (!gr.ok) { log(`persist env read failed ${gr.status}: ${JSON.stringify(cur).slice(0, 160)}`, 0, "error"); return; }
    const items = (Array.isArray(cur) ? cur : cur.envVars || []).map((x: any) => x.envVar || x).filter((x: any) => x?.key);
    if (items.some((x: any) => x.key === "YOUTUBE_REFRESH_TOKEN" && x.value === token)) { log("Refresh token already in Render env"); return; }
    const envs = items.map((x: any) => ({ key: x.key, value: x.value ?? "" }));
    const i = envs.findIndex((e: any) => e.key === "YOUTUBE_REFRESH_TOKEN");
    if (i >= 0) envs[i].value = token; else envs.push({ key: "YOUTUBE_REFRESH_TOKEN", value: token });
    const r = await fetch(`https://api.render.com/v1/services/${sid}/env-vars`, { method: "PUT", headers: h, body: JSON.stringify(envs) });
    if (r.ok) log("Refresh token persisted to Render env");
    else log(`persist env write failed ${r.status}: ${(await r.text()).slice(0, 160)}`, 0, "error");
  } catch (e: any) { log("persist exception: " + String(e?.message || e).slice(0, 160), 0, "error"); }
}

let ytToken: { value: string; exp: number; src: string } = { value: "", exp: 0, src: "" };
async function accessToken() {
  const refresh = kvGet("oauth:refresh_token") || process.env.YOUTUBE_REFRESH_TOKEN || "";
  if (!refresh || refresh.startsWith("disabled")) throw new Error("YouTube OAuth not configured");
  if (ytToken.value && ytToken.src === refresh && Date.now() < ytToken.exp - 60000) return ytToken.value;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.YOUTUBE_CLIENT_ID || "", client_secret: process.env.YOUTUBE_CLIENT_SECRET || "",
      refresh_token: refresh, grant_type: "refresh_token",
    }),
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error("YouTube OAuth failed: " + (j.error_description || j.error || r.status));
  if (j.scope) kvSet("oauth:scopes", String(j.scope));
  else if (j.access_token) {
    try {
      const tr = await fetch("https://oauth2.googleapis.com/tokeninfo?" + new URLSearchParams({ access_token: j.access_token }));
      const td: any = await tr.json();
      if (tr.ok && td.scope) kvSet("oauth:scopes", String(td.scope));
    } catch { /* scope display is best-effort */ }
  }
  ytToken = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000, src: refresh };
  return ytToken.value;
}

function originOf(req: Request) {
  const u = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto") || u.protocol.replace(":", "");
  return process.env.YTAUTO_PUBLIC_URL || `${proto}://${req.headers.get("x-forwarded-host") || u.host}`;
}
function redirectUri(req: Request) { return process.env.YTAUTO_OAUTH_REDIRECT || originOf(req) + "/api/oauth/callback"; }

async function fetchChannel(force = false) {
  const cached = kvGet("channel:latest", "");
  if (!force && cached) {
    try { const c = JSON.parse(cached); if (Date.now() / 1000 - c.ts < 600) return c; } catch {}
  }
  const token = await accessToken();
  const cr = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet,brandingSettings,contentDetails,statistics&mine=true", { headers: { Authorization: `Bearer ${token}` } });
  const cj: any = await cr.json();
  if (!cr.ok) throw new Error(cj?.error?.message || "YouTube channel fetch failed");
  const ch = cj.items?.[0];
  if (!ch) throw new Error("No YouTube channel found for this Google account");
  const uploads = ch.contentDetails?.relatedPlaylists?.uploads || "";
  let recent: any[] = [];
  if (uploads) {
    try {
      const pr = await fetch(`https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=${encodeURIComponent(uploads)}&maxResults=8`, { headers: { Authorization: `Bearer ${token}` } });
      const pj: any = await pr.json();
      recent = (pj.items || []).map((it: any) => ({
        video_id: it.snippet?.resourceId?.videoId || "",
        title: it.snippet?.title || "", published: it.snippet?.publishedAt || "",
        thumb: it.snippet?.thumbnails?.medium?.url || it.snippet?.thumbnails?.default?.url || "",
      })).filter((v: any) => v.video_id);
    } catch { /* recent uploads are optional */ }
  }
  const sn = ch.snippet || {}, st = ch.statistics || {};
  const out = {
    ts: Date.now() / 1000,
    id: ch.id || "",
    title: String(sn.title || "").trim(),
    handle: sn.customUrl ? (String(sn.customUrl).startsWith("@") ? sn.customUrl : "@" + sn.customUrl) : "",
    description: sn.description || "",
    avatar: sn.thumbnails?.high?.url || sn.thumbnails?.medium?.url || sn.thumbnails?.default?.url || "",
    banner: ch.brandingSettings?.image?.bannerExternalUrl || "",
    keywords: ch.brandingSettings?.channel?.keywords || "",
    uploads, recent,
    stats: { videos: Number(st.videoCount || 0), subscribers: Number(st.subscriberCount || 0), views: Number(st.viewCount || 0) },
  };
  kvSet("channel:latest", JSON.stringify(out));
  return out;
}

async function research(region: string, q: string) {
  region = (region || "US").toUpperCase().slice(0, 2);
  const token = await accessToken();
  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.search = new URLSearchParams({ part: "snippet,statistics", chart: "mostPopular", regionCode: region, maxResults: "15" }).toString();
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const data: any = await r.json();
  if (!r.ok) throw new Error(data?.error?.message || "YouTube research failed");
  addUsage("research", 1, 0, "mostPopular " + region);
  const popular = (data.items || []).map((it: any) => ({ video_id: it.id, title: it.snippet?.title || "", channel: it.snippet?.channelTitle || "", views: Number(it.statistics?.viewCount || 0) }));
  const titles = popular.map((p: any) => p.title);
  let suggestions: string[] = [];
  if (q) {
    try {
      const s = await fetch("https://suggestqueries.google.com/complete/search?" + new URLSearchParams({ client: "firefox", q }));
      suggestions = (await s.json())[1] || [];
    } catch {}
  }
  const stop = new Set(["the", "and", "for", "with", "this", "that", "from", "your", "you", "how", "why", "what", "official", "video"]);
  const counts: Record<string, number> = {};
  for (const t of [...titles, ...suggestions]) for (const w of String(t).toLowerCase().match(/[a-z0-9]{4,}/g) || []) if (!stop.has(w)) counts[w] = (counts[w] || 0) + 1;
  const clusters = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([word, count]) => ({ word, count }));
  const out = { region, query: q, titles, popular, suggestions, clusters, ts: Date.now() / 1000 };
  kvSet(`research:${region}`, JSON.stringify(out));
  return out;
}

/* ---------- Channel analysis, diagnostics, retention, AI coach ---------- */
const ISO_DUR = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/;
function isoDuration(s: string) {
  const m = String(s || "").match(ISO_DUR);
  return m ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : 0;
}
const ytDay = (d: Date) => d.toISOString().slice(0, 10);
async function ytGetToken(url: string, token: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body) headers["Content-Type"] = "application/json";
  const r = await fetch(url, { ...init, headers: { ...headers, ...((init.headers as any) || {}) } });
  const d: any = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d?.error?.message || `YouTube API ${r.status}`), { status: r.status });
  return d;
}
async function analyticsQuery(token: string, params: Record<string, string>) {
  const u = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
  u.search = new URLSearchParams({ ids: "channel==MINE", ...params }).toString();
  return ytGetToken(u.toString(), token);
}
function tableRows(d: any) {
  const headers: string[] = (d.columnHeaders || []).map((h: any) => h.name);
  return (d.rows || []).map((row: any[]) => Object.fromEntries(headers.map((h, i) => [h, row[i]])));
}
function median(nums: number[]) {
  const a = nums.filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function aiCache() {
  try { return JSON.parse(kvGet("analysis:ai", "null")); } catch { return null; }
}

async function fetchAnalysis(force = false) {
  const cachedRaw = kvGet("analysis:latest", "");
  if (!force && cachedRaw) {
    try {
      const c = JSON.parse(cachedRaw);
      if (Date.now() / 1000 - c.ts < 300) return { ...c, ai: aiCache() };
    } catch {}
  }
  const token = await accessToken();
  const now = new Date();
  const end = ytDay(now), start = ytDay(new Date(now.getTime() - 27 * 864e5));
  const cr = await ytGetToken("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true", token);
  const ch = cr.items?.[0];
  if (!ch) throw new Error("No YouTube channel found for this Google account");
  const uploads = ch.contentDetails?.relatedPlaylists?.uploads || "";
  const pItems: any[] = [];
  if (uploads) {
    let pageToken = "";
    for (let page = 0; page < 2; page++) {
      const pu = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
      pu.search = new URLSearchParams({ part: "contentDetails", playlistId: uploads, maxResults: "50", ...(pageToken ? { pageToken } : {}) }).toString();
      const pj = await ytGetToken(pu.toString(), token).catch(() => null);
      if (!pj) break;
      pItems.push(...(pj.items || []));
      pageToken = pj.nextPageToken || "";
      if (!pageToken) break;
    }
  }
  const ids = [...new Set<string>(pItems.map((it: any) => it.contentDetails?.videoId).filter(Boolean))];
  const vmap = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const vr = await ytGetToken(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails,status&id=${encodeURIComponent(chunk.join(","))}`, token);
    for (const v of vr.items || []) vmap.set(v.id, v);
  }
  const recent: any = { ok: false, error: "", perVideo: {}, daily: [] as any[] };
  try {
    const vrep = tableRows(await analyticsQuery(token, {
      startDate: start, endDate: end,
      metrics: "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares,subscribersGained",
      dimensions: "video", maxResults: "50", sort: "-views",
    }));
    const drep = tableRows(await analyticsQuery(token, {
      startDate: start, endDate: end, metrics: "views,estimatedMinutesWatched,subscribersGained,subscribersLost", dimensions: "day", sort: "day",
    }));
    recent.ok = true;
    for (const r of vrep) recent.perVideo[r.video] = r;
    recent.daily = drep.map((r: any) => ({
      date: r.day, views: Number(r.views || 0), watch_minutes: Number(r.estimatedMinutesWatched || 0),
      subscribers_gained: Number(r.subscribersGained || 0), subscribers_lost: Number(r.subscribersLost || 0),
    }));
  } catch (e: any) { recent.error = String(e?.message || e).slice(0, 300); }

  const videos = ids.map((id) => {
    const v = vmap.get(id);
    if (!v) return null;
    const sn = v.snippet || {}, st = v.statistics || {}, cd = v.contentDetails || {}, sta = v.status || {};
    const duration_sec = isoDuration(cd.duration || "");
    const published = sn.publishedAt || "";
    const age_days = published ? Math.max(0.5, (Date.now() - Date.parse(published)) / 864e5) : 0;
    const views = Number(st.viewCount || 0), likes = Number(st.likeCount || 0), comments = Number(st.commentCount || 0);
    const a = recent.perVideo[id];
    const metrics = a ? {
      views: Number(a.views || 0), watch_minutes: Number(a.estimatedMinutesWatched || 0),
      avg_view_duration: Number(a.averageViewDuration || 0),
      retention_pct: a.averageViewPercentage !== undefined && a.averageViewPercentage !== null ? Number(a.averageViewPercentage) : null,
      likes: Number(a.likes || 0), comments: Number(a.comments || 0), shares: Number(a.shares || 0),
      subscribers_gained: Number(a.subscribersGained || 0),
    } : null;
    return {
      id, title: sn.title || "", description: sn.description || "",
      published_at: published, published_ts: published ? Date.parse(published) / 1000 : 0,
      thumbnail: `/api/channel/thumb/${id}`,
      duration_sec, is_short: duration_sec > 0 && duration_sec <= 180,
      privacy: sta.privacyStatus || "", tags_count: (sn.tags || []).length,
      title_len: String(sn.title || "").length, has_description: !!(sn.description || "").trim(),
      views, likes, comments, age_days: Math.round(age_days * 10) / 10,
      views_per_day: age_days ? Math.round((views / age_days) * 10) / 10 : views,
      engagement_rate: views ? Math.round(((likes + comments) / views) * 1000) / 10 : 0,
      recent: metrics, analytics_available: !!metrics,
    };
  }).filter((v): v is NonNullable<typeof v> => !!v);

  const sumOf = (fn: (v: any) => number) => videos.reduce((acc, v) => acc + (Number(fn(v)) || 0), 0);
  const withRecent = videos.filter((v) => v.recent);
  const recentSum = (k: string) => withRecent.reduce((acc, v) => acc + Number(v.recent[k] || 0), 0);
  const recentWeighted = (k: string) => {
    if (!withRecent.length) return 0;
    const tw = withRecent.reduce((acc, v) => acc + Number(v.recent.views || 0), 0);
    if (tw > 0) return withRecent.reduce((acc, v) => acc + Number(v.recent[k] || 0) * Number(v.recent.views || 0), 0) / tw;
    return withRecent.reduce((acc, v) => acc + Number(v.recent[k] || 0), 0) / withRecent.length;
  };
  const medViews = median(videos.map((v) => v.views));
  const avgEngagement = videos.length ? Math.round((sumOf((v) => v.engagement_rate) / videos.length) * 10) / 10 : 0;
  const lifetimeViews = sumOf((v) => v.views), lifetimeLikes = sumOf((v) => v.likes), lifetimeComments = sumOf((v) => v.comments);

  const diagnostics: any[] = [];
  const addDiag = (id: string, level: string, title: string, detail: string, action = "") => diagnostics.push({ id, level, title, detail, action });
  if (recent.error) {
    addDiag("analytics-unavailable", "warn", "YouTube Analytics unavailable", recent.error, "Reconnect Google from Settings so retention and 28-day metrics can load.");
  }
  const perDay = new Map<string, number>();
  for (const v of videos) if (v.published_ts) {
    const day = PT_DAY.format(new Date(v.published_ts * 1000));
    perDay.set(day, (perDay.get(day) || 0) + 1);
  }
  const peakDay = [...perDay.entries()].sort((a, b) => b[1] - a[1])[0];
  if (peakDay && peakDay[1] >= 8) {
    addDiag("daily-cap", "warn", `Daily channel cap reached (${peakDay[1]} uploads on ${peakDay[0]})`,
      "YouTube limits how many videos a channel can upload per Pacific day (often 8 before verification). Extra uploads are rejected until the next reset.",
      "Verify the channel in YouTube Studio → Settings → Channel → Feature eligibility, or spread uploads across days.");
  } else if (peakDay && peakDay[1] >= 4) {
    addDiag("upload-batching", "info", `Uploads are batched (${peakDay[1]} videos on ${peakDay[0]})`,
      "Several videos share the same release day, so they compete for the same audience and test window.", "Try 1–2 uploads per day.");
  }
  const zeroViews = videos.filter((v) => v.views === 0).length;
  if (zeroViews) {
    addDiag("zero-views", zeroViews >= Math.max(2, Math.ceil(videos.length * 0.25)) ? "warn" : "info",
      `${zeroViews} video${zeroViews === 1 ? " has" : "s have"} zero views`,
      "These uploads have not picked up distribution yet. Check title, thumbnail and whether the topic has search demand.",
      "Open the Videos tab and compare them with your top performer.");
  }
  const lowViews = videos.filter((v) => medViews > 0 && v.views < medViews * 0.25);
  if (lowViews.length) {
    addDiag("low-performers", "info", `${lowViews.length} video${lowViews.length === 1 ? "" : "s"} below 25% of median views`,
      `Median views is ${medViews}. Lowest: ${lowViews.slice(0, 3).map((v) => `“${v.title}” (${v.views})`).join(", ")}.`,
      "Rework title/thumbnail or unlist content that does not match the channel promise.");
  }
  const shorts = videos.filter((v) => v.is_short), longs = videos.filter((v) => !v.is_short);
  const avg = (arr: any[], k: string) => arr.length ? arr.reduce((acc, v) => acc + Number(v[k] || 0), 0) / arr.length : 0;
  if (shorts.length && longs.length) {
    const sAvg = avg(shorts, "views"), lAvg = avg(longs, "views");
    addDiag("format-mix", sAvg > lAvg * 1.15 ? "good" : lAvg > sAvg * 1.15 ? "good" : "info",
      `Shorts average ${Math.round(sAvg)} views · long-form ${Math.round(lAvg)}`,
      `${shorts.length} Shorts and ${longs.length} long videos. ${sAvg >= lAvg ? "Shorts" : "Long-form"} currently has the higher average views.`,
      sAvg >= lAvg ? "Use Shorts as the discovery top-of-funnel and link them to long-form." : "Lean into long-form topics and clip Shorts from them.");
  } else if (shorts.length >= 2 || longs.length >= 2) {
    addDiag("format-only", "info", `All ${videos.length} videos are ${shorts.length ? "Shorts" : "long-form"}`,
      "A mixed format lets you compare discovery vs watch-time performance.", "Test the other format with the manual Short/Long switch.");
  }
  const retentionVideos = withRecent.filter((v) => v.recent && v.recent.retention_pct !== null && Number(v.recent.retention_pct) > 0);
  let avgRetention = 0;
  if (retentionVideos.length) {
    const tw = retentionVideos.reduce((acc, v) => acc + Number(v.recent.views || 0), 0);
    avgRetention = tw > 0
      ? retentionVideos.reduce((acc, v) => acc + Number(v.recent.retention_pct) * Number(v.recent.views || 0), 0) / tw
      : retentionVideos.reduce((acc, v) => acc + Number(v.recent.retention_pct), 0) / retentionVideos.length;
    const best = [...retentionVideos].sort((a, b) => Number(b.recent.retention_pct) - Number(a.recent.retention_pct))[0];
    addDiag("retention", avgRetention < 35 ? "warn" : avgRetention >= 50 ? "good" : "info",
      `Average retention ${avgRetention.toFixed(1)}%`,
      `${retentionVideos.length} video${retentionVideos.length === 1 ? "" : "s"} with retention data. Best: “${best.title}” at ${Number(best.recent.retention_pct).toFixed(1)}%.`,
      "Strong first 30 seconds and open loops early; compare the retention curve in the Videos tab.");
  } else if (!recent.error) {
    addDiag("retention-pending", "info", "Retention data is still pending",
      "YouTube Analytics can lag 1–2 days for new uploads; retention curves appear after views are processed.", "");
  }
  if (lifetimeViews > 0) {
    const engRate = Math.round(((lifetimeLikes + lifetimeComments) / lifetimeViews) * 1000) / 10;
    if (lifetimeViews >= 30 && lifetimeComments === 0) {
      addDiag("no-comments", "warn", "No comments yet", `You have ${lifetimeViews} views and ${lifetimeLikes} likes, but no comments.`,
        "Ask one specific question at the end of each video and reply to every comment to start conversations.");
    } else if (engRate < 1) {
      addDiag("engagement", "info", `Engagement rate ${engRate}%`, "Likes plus comments per view is under 1%.", "Add a clear, low-effort question or poll prompt.");
    } else {
      addDiag("engagement", "good", `Engagement rate ${engRate}%`, `${lifetimeLikes} likes and ${lifetimeComments} comments across ${lifetimeViews} views.`, "Keep replying to commenters to reinforce the habit.");
    }
  }
  const longTitles = videos.filter((v) => v.title_len > 60);
  if (longTitles.length) {
    addDiag("title-length", "info", `${longTitles.length} title${longTitles.length === 1 ? "" : "s"} over 60 characters`,
      "Long titles truncate in mobile search and Suggested feeds.", "Keep the hook in the first 40–55 characters.");
  }
  const missingDesc = videos.filter((v) => !v.has_description);
  if (missingDesc.length) {
    addDiag("missing-description", "info", `${missingDesc.length} video${missingDesc.length === 1 ? "" : "s"} without a description`,
      "Descriptions help search context and give viewers next steps.", "Add a short 2–3 sentence summary grounded in the actual video.");
  }
  const scoreOrder = { critical: 0, warn: 1, info: 2, good: 3 } as Record<string, number>;
  diagnostics.sort((a, b) => (scoreOrder[a.level] ?? 9) - (scoreOrder[b.level] ?? 9));

  const sn = ch.snippet || {}, st = ch.statistics || {};
  const out = {
    ok: true, ts: Date.now() / 1000,
    channel: {
      id: ch.id || "", title: String(sn.title || "").trim(),
      handle: sn.customUrl ? (String(sn.customUrl).startsWith("@") ? sn.customUrl : "@" + sn.customUrl) : "",
      description: sn.description || "", avatar: sn.thumbnails?.high?.url || sn.thumbnails?.default?.url || "",
      published_at: sn.publishedAt || "", country: sn.country || "", uploads,
      stats: { videos: Number(st.videoCount || 0), subscribers: Number(st.subscriberCount || 0), views: Number(st.viewCount || 0) },
    },
    period: { start, end, days: 28 },
    totals: {
      lifetime: { videos: videos.length, views: lifetimeViews, likes: lifetimeLikes, comments: lifetimeComments },
      recent: {
        // Per-video rows can lag behind the daily report; fall back to daily totals so cards match the chart.
        rows: withRecent.length,
        views: withRecent.length ? recentSum("views") : recent.daily.reduce((a: number, d: any) => a + Number(d.views || 0), 0),
        watch_minutes: withRecent.length ? recentSum("watch_minutes") : recent.daily.reduce((a: number, d: any) => a + Number(d.watch_minutes || 0), 0),
        likes: recentSum("likes"), comments: recentSum("comments"), shares: recentSum("shares"),
        subscribers_gained: recent.daily.reduce((a: number, d: any) => a + Number(d.subscribers_gained || 0), 0),
        avg_view_duration: recentWeighted("avg_view_duration"), avg_view_percentage: recentWeighted("retention_pct"),
      },
    },
    daily: recent.daily,
    analytics_ok: recent.ok, analytics_error: recent.error || null,
    videos, diagnostics,
    benchmarks: { median_views: medViews, avg_retention: Math.round(avgRetention * 10) / 10, avg_engagement_rate: avgEngagement },
  };
  kvSet("analysis:latest", JSON.stringify(out));
  return { ...out, ai: aiCache() };
}

async function fetchRetention(videoId: string) {
  const cacheKey = "retention:" + videoId;
  const cached = kvGet(cacheKey, "");
  if (cached) {
    try { const c = JSON.parse(cached); if (Date.now() / 1000 - c.ts < 1800) return c; } catch {}
  }
  const token = await accessToken();
  const today = new Date();
  const end = ytDay(today), start = ytDay(new Date(today.getTime() - 364 * 864e5));
  try {
    const d = await analyticsQuery(token, {
      startDate: start, endDate: end,
      metrics: "audienceWatchRatio,relativeRetentionPerformance",
      dimensions: "elapsedVideoTimeRatio", filters: `video==${videoId}`,
      sort: "elapsedVideoTimeRatio", maxResults: "100",
    });
    const rows = tableRows(d).map((r: any) => ({
      ratio: Number(r.elapsedVideoTimeRatio || 0),
      audience: Number(r.audienceWatchRatio || 0),
      relative: Number(r.relativeRetentionPerformance || 0),
    })).filter((r: any) => Number.isFinite(r.ratio));
    const out = { ok: true, video_id: videoId, rows, ts: Date.now() / 1000 };
    kvSet(cacheKey, JSON.stringify(out));
    return out;
  } catch (e: any) {
    return { ok: false, video_id: videoId, error: String(e?.message || e).slice(0, 300), rows: [], ts: Date.now() / 1000 };
  }
}

// Direct OpenAI-compatible chat using the same free key pool (used for channel-wide analysis, not metadata).
async function aiChat(messages: any[], maxTokens = 1500, timeoutMs = 45000) {
  const cands = aiCandidates();
  if (!cands.length) throw new Error("No AI provider keys configured");
  for (let i = 0; i < cands.length; i += 3) {
    const batch = cands.slice(i, i + 3);
    const ac = new AbortController();
    try {
      const win = await Promise.any(batch.map(async (c) => {
        const timer = setTimeout(() => ac.abort(), timeoutMs);
        try {
          const r = await fetch(c.url, {
            method: "POST", signal: ac.signal,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.key}` },
            body: JSON.stringify({ model: c.model, messages, temperature: 0.35, max_tokens: maxTokens }),
          });
          const d: any = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d?.error?.message || `HTTP ${r.status}`);
          const content = d?.choices?.[0]?.message?.content;
          if (!content) throw new Error("empty AI response");
          return { content: String(content), provider: c.provider, model: c.model };
        } finally { clearTimeout(timer); }
      }));
      ac.abort();
      return win;
    } catch {
      for (const c of batch) cooldowns.set(keyId(c), Date.now() + 60_000);
    }
  }
  throw new Error("All AI providers failed");
}

function parseAiJson(text: string) {
  let s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  return JSON.parse(s);
}
const strList = (v: any, max: number, len = 240) => (Array.isArray(v) ? v : []).map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, max).map((x) => x.slice(0, len));

async function generateAiInsights() {
  const analysis: any = await fetchAnalysis(false);
  const vids = [...analysis.videos];
  const top = [...vids].sort((a, b) => b.views - a.views).slice(0, 12);
  const worst = [...vids].sort((a, b) => a.views - b.views).slice(0, 5);
  const compact = (v: any) => ({
    title: v.title, format: v.is_short ? "short" : "long", duration_sec: v.duration_sec,
    views: v.views, views_per_day: v.views_per_day, likes: v.likes, comments: v.comments,
    recent_views: v.recent?.views ?? null, retention_pct: v.recent?.retention_pct ?? null,
    published: v.published_at ? v.published_at.slice(0, 10) : "",
  });
  const context = {
    channel: { title: analysis.channel.title, handle: analysis.channel.handle, stats: analysis.channel.stats },
    period_days: 28,
    lifetime_totals: analysis.totals.lifetime,
    recent_totals: analysis.totals.recent,
    benchmarks: analysis.benchmarks,
    diagnostics: analysis.diagnostics.map((d: any) => ({ level: d.level, title: d.title })),
    top_videos: top.map(compact),
    lowest_videos: worst.map(compact),
    uploads_by_day_last_14: analysis.videos.reduce((acc: Record<string, number>, v: any) => {
      if (v.published_ts && Date.now() / 1000 - v.published_ts < 14 * 86400) {
        const day = ytDay(new Date(v.published_ts * 1000));
        acc[day] = (acc[day] || 0) + 1;
      }
      return acc;
    }, {}),
  };
  const system = [
    "You are a precise YouTube growth analyst and content strategist for a small creator channel.",
    "Use ONLY the numbers and facts in the JSON data provided. Never invent names, events, or claims about what a video contains.",
    "Be direct, specific and practical. No generic 'post consistently' filler unless tied to the data.",
    "Return strict JSON only with this shape:",
    '{"summary":string,"strengths":string[],"problems":string[],"next_videos":[{"title":string,"format":"short"|"long","hook":string,"why":string}],"experiments":string[],"posting_plan":string}',
    "Give 3 strengths, 3 problems, 4 next_videos, 3 experiments. Keep every string under 220 characters.",
  ].join(" ");
  const res = await aiChat([
    { role: "system", content: system },
    { role: "user", content: "Channel data (JSON):\n" + JSON.stringify(context) },
  ], 1700);
  let parsed: any;
  try { parsed = parseAiJson(res.content); }
  catch { throw new Error("AI returned invalid JSON — try again"); }
  const next = (Array.isArray(parsed.next_videos) ? parsed.next_videos : []).slice(0, 5).map((v: any) => ({
    title: String(v?.title || "").trim().slice(0, 120),
    format: v?.format === "long" ? "long" : "short",
    hook: String(v?.hook || "").trim().slice(0, 220),
    why: String(v?.why || "").trim().slice(0, 220),
  })).filter((v: any) => v.title);
  const out = {
    ok: true, ts: Date.now() / 1000,
    summary: String(parsed.summary || "").trim().slice(0, 600),
    strengths: strList(parsed.strengths, 4), problems: strList(parsed.problems, 4),
    next_videos: next, experiments: strList(parsed.experiments, 5),
    posting_plan: String(parsed.posting_plan || "").trim().slice(0, 400),
    provider: res.provider, model: res.model,
    based_on: { videos: vids.length, lifetime_views: analysis.totals.lifetime.views, generated_ts: analysis.ts },
  };
  kvSet("analysis:ai", JSON.stringify(out));
  return out;
}

const srtTime = (sec: number) => {
  const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(r).padStart(3, "0")}`;
};

// Perceptual-hash duplicate check (hex strings, Hamming distance <= 5).
function hammingHex(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return 999;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}
function findDuplicate(phash: string) {
  if (!phash) return null;
  const rows = db.query("SELECT id, phash FROM jobs WHERE phash != ''").all() as any[];
  for (const r of rows) if (hammingHex(r.phash, phash) <= 5) return r.id as number;
  return null;
}

async function downloadPhotoItem(sessionId: string, itemId: string) {
  const token = await accessToken();
  const listUrl = `https://photospicker.googleapis.com/v1/mediaItems?sessionId=${encodeURIComponent(sessionId)}&pageSize=100`;
  const lr = await fetch(listUrl, { headers: { Authorization: `Bearer ${token}` } });
  const ld: any = await lr.json();
  if (!lr.ok) throw Object.assign(new Error(ld?.error?.message || "Photos Picker list failed"), { status: lr.status });
  const item = (ld.mediaItems || []).find((it: any) => it.id === itemId);
  if (!item?.mediaFile?.baseUrl) throw new Error("Photo item not found in session");
  const base: string = item.mediaFile.baseUrl;
  const dlUrl = base + (String(item.mediaFile.mimeType || "").startsWith("video/") ? "=dv" : "=d");
  const resp = await fetch(dlUrl, { headers: { Authorization: `Bearer ${token}` } });
  if (!resp.ok) throw Object.assign(new Error("Photo download failed: " + resp.status), { status: resp.status });
  const mime = item.mediaFile.mimeType || "video/mp4";
  const name = sanitizeName(item.mediaFile.filename || `${itemId}.${mime.startsWith("video/") ? "mp4" : "jpg"}`);
  const id = randomHex(12);
  const stored = `${id}_${name}`, dest = join(MEDIA, stored);
  await Bun.write(dest, resp);
  const size = (await stat(dest)).size;
  return { stored, name, mime, size };
}

const authEnabled = () => !!process.env.YTAUTO_PASSWORD;
const cookieValue = () => sha256("ytauto:" + (process.env.YTAUTO_PASSWORD || ""));
const json = (data: any, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
const fail = (msg: string, status = 400) => json({ error: msg }, status);
const authed = (req: Request) => {
  if (!authEnabled()) return true;
  const cookie = req.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)yt_session=([a-f0-9]+)/);
  if (!m) return false;
  try { return timingSafeEqual(Buffer.from(m[1]), Buffer.from(cookieValue())); } catch { return false; }
};

async function serveStatic(pathname: string) {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
  let target = resolve(STATIC, rel);
  if (target !== STATIC && !target.startsWith(STATIC + sep)) return fail("not found", 404);
  if (!existsSync(target) || !(await stat(target)).isFile()) {
    if (extname(rel)) return fail("not found", 404);
    target = join(STATIC, "index.html");
  }
  const noCache = ["index.html", "sw.js", "app.js", "styles.css"].includes(rel);
  return new Response(Bun.file(target), { headers: { "Cache-Control": noCache ? "no-cache" : "public, max-age=3600" } });
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url), p = url.pathname, method = req.method;
  if (p === "/healthz") return json({ ok: true, worker: existsSync(WORKER) });
  // Fallback for Android share target when the service worker is not controlling yet.
  if (method === "POST" && p === "/share") {
    try {
      const form = await req.formData();
      const f: any = form.get("video") || form.get("file");
      if (!f || typeof f === "string" || !f.size) return Response.redirect(new URL("/?share=empty", url), 303);
      const id = randomHex(12);
      const name = sanitizeName(f.name || "shared-video.mp4");
      const stored = `${id}_${name}`, dest = join(MEDIA, stored);
      await Bun.write(dest, f);
      const size = (await stat(dest)).size;
      const job = createJob({ filename: name, stored, mime: f.type || "video/mp4", size, topic: String(form.get("title") || ""), notes: String(form.get("text") || ""), type_override: overrideFromBody({ type_override: form.get("type_override") }), auto_flow: true });
      log("ingested from share fallback", job.id);
      return Response.redirect(new URL(`/?job=${job.id}`, url), 303);
    } catch { return Response.redirect(new URL("/?share=failed", url), 303); }
  }
  const publicApi = p === "/api/login" || p === "/api/oauth/callback";
  if (p.startsWith("/api/") && !publicApi && !authed(req)) return fail("auth required", 401);

  if (method === "GET" && p === "/api/state") return json(state());
  if (method === "POST" && p === "/api/login") {
    const b: any = await req.json().catch(() => ({}));
    if (!authEnabled() || b.password === process.env.YTAUTO_PASSWORD) {
      const c = `yt_session=${cookieValue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`;
      return json({ ok: true }, 200, { "Set-Cookie": c });
    }
    return fail("wrong password", 403);
  }

  // ---- OAuth connect (re-auth with analytics / Photos Picker scopes) ----
  if (method === "GET" && p === "/api/oauth/start") {
    const cid = process.env.YOUTUBE_CLIENT_ID || "", csec = process.env.YOUTUBE_CLIENT_SECRET || "";
    if (!cid || !csec) return fail("YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET missing", 400);
    const want = url.searchParams.get("scope") || "all";
    const scopes = [...YT_SCOPES];
    if (want === "all" || want === "analytics" || want.includes("analytics")) scopes.push(ANALYTICS_SCOPE);
    if (want === "all" || want === "photos" || want.includes("photos")) scopes.push(PHOTOS_SCOPE);
    const state = randomHex(16);
    const redirect_uri = redirectUri(req);
    kvSet("oauth:state:" + state, JSON.stringify({ redirect_uri, ts: Date.now() / 1000, scopes }));
    const au = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    au.search = new URLSearchParams({
      client_id: cid, redirect_uri, response_type: "code", access_type: "offline", prompt: "consent",
      include_granted_scopes: "true", scope: scopes.join(" "), state,
    }).toString();
    return Response.redirect(au.toString(), 302);
  }
  if (method === "POST" && p === "/api/oauth/sync-token") {
    const t = kvGet("oauth:refresh_token");
    if (!t) return fail("no refresh token in kv — reconnect Google first", 400);
    await persistRefreshToken(t);
    return json({ ok: true });
  }
  if (method === "GET" && p === "/api/oauth/callback") {
    const code = url.searchParams.get("code") || "", state = url.searchParams.get("state") || "";
    const err = url.searchParams.get("error");
    if (err) return new Response(`OAuth error: ${err}`, { status: 400 });
    let saved: any = null;
    try { saved = JSON.parse(kvGet("oauth:state:" + state, "null")); } catch {}
    if (!code || !saved || Date.now() / 1000 - saved.ts > 900) return new Response("Invalid or expired OAuth state", { status: 400 });
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.YOUTUBE_CLIENT_ID || "", client_secret: process.env.YOUTUBE_CLIENT_SECRET || "",
        code, redirect_uri: saved.redirect_uri, grant_type: "authorization_code",
      }),
    });
    const j: any = await r.json();
    if (!r.ok) return new Response("Token exchange failed: " + (j.error_description || j.error || r.status), { status: 400 });
    if (j.refresh_token) { kvSet("oauth:refresh_token", j.refresh_token); await persistRefreshToken(j.refresh_token); }
    kvSet("oauth:scopes", String(j.scope || (saved.scopes || []).join(" ")));
    kvSet("channel:latest", "");
    ytToken = { value: "", exp: 0, src: "" };
    log("Google OAuth reconnected");
    return new Response(`<!doctype html><meta charset="utf-8"><body style="background:#0b0d10;color:#f1f3f5;font-family:monospace;padding:24px">Google connected. <a style="color:#f2c14e" href="/?oauth=ok">Back to YTAuto</a><script>setTimeout(()=>location.href="/?oauth=ok",800)</script></body>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // ---- Channel identity (drives site branding) ----
  if (method === "GET" && p === "/api/channel") {
    try { return json({ ok: true, ...(await fetchChannel(url.searchParams.get("refresh") === "1")) }); }
    catch (e: any) { return json({ ok: false, error: String(e.message || e) }, 200); }
  }
  // Same-origin proxy for channel avatar/banner so the CDN never blocks the UI.
  if (method === "GET" && p.startsWith("/api/channel/thumb/")) {
    const id = p.slice("/api/channel/thumb/".length);
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) return fail("bad id", 400);
    try {
      const up = await fetch(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
      if (!up.ok) return fail("upstream", 502);
      return new Response(up.body, { headers: { "Content-Type": up.headers.get("content-type") || "image/jpeg", "Cache-Control": "private, max-age=3600" } });
    } catch (e: any) { return fail(String(e.message || e), 502); }
  }
  if (method === "GET" && p.startsWith("/api/channel/asset/")) {
    const kind = p.slice("/api/channel/asset/".length);
    const cached = kvGet("channel:latest", "");
    let src = "";
    try { const c = JSON.parse(cached); src = kind === "avatar" ? c.avatar : kind === "banner" ? c.banner : ""; } catch {}
    let host = "";
    try { host = new URL(src).hostname; } catch {}
    if (!src || !/^(yt3\.ggpht\.com|yt3\.googleusercontent\.com)$/.test(host)) return fail("no image", 404);
    try {
      const up = await fetch(src);
      if (!up.ok) return fail("upstream", 502);
      return new Response(up.body, { headers: { "Content-Type": up.headers.get("content-type") || "image/jpeg", "Cache-Control": "private, max-age=3600" } });
    } catch (e: any) { return fail(String(e.message || e), 502); }
  }
  // ---- Research / Analytics ----
  if (method === "GET" && p === "/api/research") {
    try {
      const region = (url.searchParams.get("region") || kvGet("region", "US") || "US");
      const q = url.searchParams.get("q") || "";
      const out = await research(region, q);
      if (url.searchParams.get("remember") === "1") kvSet("region", out.region);
      return json(out);
    } catch (e: any) { return fail(String(e.message || e), 502); }
  }
  if (method === "GET" && p === "/api/analytics") {
    try {
      const token = await accessToken();
      const end = new Date().toISOString().slice(0, 10);
      const start = new Date(Date.now() - 27 * 864e5).toISOString().slice(0, 10);
      const au = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
      au.search = new URLSearchParams({
        ids: "channel==MINE", startDate: start, endDate: end,
        metrics: "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares,subscribersGained",
        dimensions: "video", maxResults: "25", sort: "-views",
      }).toString();
      const r = await fetch(au, { headers: { Authorization: `Bearer ${token}` } });
      const d: any = await r.json();
      if (!r.ok) {
        const msg = d?.error?.message || "Analytics request failed";
        const needs = /scope|permission/i.test(msg) && !/has not been used|is disabled/i.test(msg);
        return json({ ok: false, error: msg, needs_scope: needs }, r.status === 403 ? 403 : 502);
      }
      const headers: string[] = (d.columnHeaders || []).map((h: any) => h.name);
      const rows = (d.rows || []).map((row: any[]) => Object.fromEntries(headers.map((h, i) => [h, row[i]])));
      const out = { ok: true, ts: Date.now() / 1000, headers, rows };
      kvSet("analytics:latest", JSON.stringify(out));
      addUsage("analytics", 1, 0, "reports.query");
      return json(out);
    } catch (e: any) { return fail(String(e.message || e), 502); }
  }

  // ---- Channel analysis / retention / AI coach ----
  if (method === "GET" && p === "/api/analysis") {
    try { return json(await fetchAnalysis(url.searchParams.get("refresh") === "1")); }
    catch (e: any) { return fail(String(e.message || e), 502); }
  }
  const retMatch = p.match(/^\/api\/analysis\/video\/([A-Za-z0-9_-]{6,20})\/retention$/);
  if (method === "GET" && retMatch) {
    try { return json(await fetchRetention(retMatch[1])); }
    catch (e: any) { return fail(String(e.message || e), 502); }
  }
  if (method === "POST" && p === "/api/analysis/ai") {
    try { return json(await generateAiInsights()); }
    catch (e: any) { return fail(String(e.message || e), 502); }
  }

  // ---- Google Photos Picker ----
  if (method === "POST" && p === "/api/photos/session") {
    try {
      const token = await accessToken();
      const r = await fetch("https://photospicker.googleapis.com/v1/sessions", {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}",
      });
      const d: any = await r.json();
      if (!r.ok) {
        const msg = d?.error?.message || "Photos Picker session failed";
        return json({ error: msg, needs_scope: r.status === 403 || /scope|permission/i.test(msg) }, r.status === 403 ? 403 : 502);
      }
      return json({ id: d.id, pickerUri: d.pickerUri, pollingConfig: d.pollingConfig || {}, expireTime: d.expireTime });
    } catch (e: any) { return fail(String(e.message || e), 502); }
  }
  let pm = p.match(/^\/api\/photos\/session\/([A-Za-z0-9_-]+)$/);
  if (method === "GET" && pm) {
    try {
      const token = await accessToken();
      const r = await fetch(`https://photospicker.googleapis.com/v1/sessions/${encodeURIComponent(pm[1])}`, { headers: { Authorization: `Bearer ${token}` } });
      const d: any = await r.json();
      if (!r.ok) return fail(d?.error?.message || "Photos session poll failed", r.status === 403 ? 403 : 502);
      let items: any[] = [];
      if (d.mediaItemsSet) {
        const lr = await fetch(`https://photospicker.googleapis.com/v1/mediaItems?sessionId=${encodeURIComponent(pm[1])}&pageSize=100`, { headers: { Authorization: `Bearer ${token}` } });
        const ld: any = await lr.json();
        if (!lr.ok) return fail(ld?.error?.message || "Photos list failed", lr.status === 403 ? 403 : 502);
        items = (ld.mediaItems || []).map((it: any) => ({
          id: it.id, type: it.type, createTime: it.createTime,
          filename: it.mediaFile?.filename || "", mime: it.mediaFile?.mimeType || "",
          width: it.mediaFile?.mediaFileMetadata?.width || 0, height: it.mediaFile?.mediaFileMetadata?.height || 0,
          duration: it.mediaFile?.mediaFileMetadata?.videoMetadata?.duration || 0,
        }));
      }
      return json({ id: d.id, mediaItemsSet: !!d.mediaItemsSet, pollingConfig: d.pollingConfig || {}, items });
    } catch (e: any) { return fail(String(e.message || e), 502); }
  }
  if (method === "POST" && p === "/api/photos/import") {
    try {
      const b: any = await req.json().catch(() => ({}));
      if (!b.session_id || !b.item_id) return fail("session_id and item_id required");
      const f = await downloadPhotoItem(String(b.session_id), String(b.item_id));
      const job = createJob({ ...f, topic: String(b.topic || ""), notes: String(b.notes || ""), type_override: overrideFromBody(b), auto_flow: true });
      log(`imported from Google Photos: ${f.name}`, job.id);
      notify(`YTAuto imported from Photos: ${f.name} (job ${job.id})`);
      return json(job);
    } catch (e: any) {
      const needs = e.status === 403 || /scope|permission/i.test(String(e.message || ""));
      log(`photos import failed: ${String(e.message || e).slice(0, 200)}`, 0, "error");
      return json({ error: String(e.message || e), needs_scope: needs }, e.status === 403 ? 403 : 502);
    }
  }

  // ---- Resumable chunk uploads ----
  if (method === "POST" && p === "/api/upload/init") {
    const b: any = await req.json().catch(() => ({}));
    const id = randomHex(12);
    await writeFile(join(UPLOADS, id + ".json"), JSON.stringify({ name: sanitizeName(b.name), mime: b.mime || "video/mp4", size: Number(b.size || 0) }));
    await writeFile(join(UPLOADS, id + ".part"), new Uint8Array());
    return json({ id, chunk_size: CHUNK });
  }
  let m = p.match(/^\/api\/upload\/([a-f0-9]+)$/);
  if (method === "PUT" && m) {
    const id = m[1], metaPath = join(UPLOADS, id + ".json"), part = join(UPLOADS, id + ".part");
    if (!existsSync(metaPath) || !existsSync(part)) return fail("upload not found", 404);
    const meta = JSON.parse(await Bun.file(metaPath).text());
    const offset = Number(url.searchParams.get("offset") || 0);
    const buf = new Uint8Array(await req.arrayBuffer());
    if (buf.length > CHUNK) return fail("chunk too large", 400);
    const cur = (await stat(part)).size;
    if (offset !== cur || offset + buf.length > Number(meta.size)) return fail("bad offset or chunk size", 400);
    await appendFile(part, buf);
    return json({ offset: offset + buf.length });
  }
  m = p.match(/^\/api\/upload\/([a-f0-9]+)\/finish$/);
  if (method === "POST" && m) {
    const id = m[1], metaPath = join(UPLOADS, id + ".json"), part = join(UPLOADS, id + ".part");
    if (!existsSync(metaPath) || !existsSync(part)) return fail("upload not found", 404);
    const meta = JSON.parse(await Bun.file(metaPath).text()), b: any = await req.json().catch(() => ({}));
    if ((await stat(part)).size !== Number(meta.size)) return fail("upload incomplete", 400);
    const phash = String(b.phash || "").slice(0, 64);
    const dup = findDuplicate(phash);
    if (dup) { await unlink(part).catch(() => {}); await unlink(metaPath).catch(() => {}); return fail(`Duplicate of job #${dup} (similar video fingerprint)`, 409); }
    const stored = `${id}_${meta.name}`, dest = join(MEDIA, stored);
    await rename(part, dest); await unlink(metaPath).catch(() => {});
    const size = (await stat(dest)).size;
    const job = createJob({ filename: meta.name, stored, mime: meta.mime, size, topic: String(b.topic || ""), notes: String(b.notes || ""), duration: b.duration, width: b.width, height: b.height, phash, type_override: overrideFromBody(b), auto_flow: true });
    notify(`YTAuto ingested: ${meta.name} (job ${job.id})`);
    kickAuto(400);
    return json(job);
  }

  // ---- Jobs ----
  m = p.match(/^\/api\/jobs\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    if (method === "GET") { const row = db.query("SELECT * FROM jobs WHERE id=?").get(id); return row ? json(publicJob(row)) : fail("not found", 404); }
    if (method === "DELETE") {
      const row: any = db.query("SELECT * FROM jobs WHERE id=?").get(id);
      if (!row) return fail("not found", 404);
      db.query("DELETE FROM jobs WHERE id=?").run(id);
      await unlink(join(MEDIA, row.stored)).catch(() => {});
      if (row.thumb) await unlink(join(THUMBS, row.thumb)).catch(() => {});
      return json({ ok: true });
    }
    if (method === "PATCH") {
      const b: any = await req.json().catch(() => ({}));
      const cur: any = db.query("SELECT * FROM jobs WHERE id=?").get(id);
      if (!cur) return fail("not found", 404);
      const cols: string[] = [], vals: any[] = [];
      const limits: Record<string, number> = { title: 100, description: 5000, topic: 300, notes: 5000, category_id: 5, visibility: 10, publish_at: 40, playlist_id: 40 };
      for (const [k, lim] of Object.entries(limits)) if (k in b) { cols.push(`${k}=?`); vals.push(String(b[k]).slice(0, lim)); }
      if (Array.isArray(b.tags)) { cols.push("tags_json=?"); vals.push(JSON.stringify(b.tags.slice(0, 15).map((x: any) => String(x).slice(0, 50)))); }
      if ("type_override" in b || typeof b.is_short === "boolean") {
        const ov = "type_override" in b ? normType(b.type_override) : (b.is_short ? "short" : "long");
        cols.push("type_override=?"); vals.push(ov);
        cols.push("is_short=?"); vals.push(resolveShort(ov, Number(cur.duration || 0), Number(cur.width || 0), Number(cur.height || 0)) ? 1 : 0);
      }
      if (!cols.length) return fail("nothing to update");
      cols.push("updated=?"); vals.push(Date.now() / 1000, id);
      db.query(`UPDATE jobs SET ${cols.join(",")} WHERE id=?`).run(...vals);
      return json(publicJob(db.query("SELECT * FROM jobs WHERE id=?").get(id)));
    }
  }

  m = p.match(/^\/api\/jobs\/(\d+)\/(analyze|generate|publish|thumbnail|schedule|transcribe|captions|visibility)$/);
  if (method === "POST" && m) {
    const id = Number(m[1]), action = m[2];
    const row: any = db.query("SELECT * FROM jobs WHERE id=?").get(id);
    if (!row) return fail("job not found", 404);
    try {
      if (action === "analyze") {
        const b: any = await req.json().catch(() => ({}));
        const d = Number(b.duration || 0), w = Number(b.width || 0), h = Number(b.height || 0);
        const short = resolveShort(row.type_override || "", d, w, h);
        db.query("UPDATE jobs SET duration=?,width=?,height=?,is_short=?,status=CASE WHEN status='ingested' THEN 'analyzed' ELSE status END,updated=? WHERE id=?").run(d, w, h, short ? 1 : 0, Date.now() / 1000, id);
        log(`analyzed: ${short ? "Short" : "Long-form"} ${Math.round(d)}s ${w}x${h}`, id);
        kickAuto(300);
      } else if (action === "generate") {
        const b: any = await req.json().catch(() => ({}));
        if (b.topic) db.query("UPDATE jobs SET topic=?, updated=? WHERE id=?").run(String(b.topic).slice(0, 300), Date.now() / 1000, id);
        if (typeof b.notes === "string") db.query("UPDATE jobs SET notes=?, updated=? WHERE id=?").run(b.notes.slice(0, 5000), Date.now() / 1000, id);
        await generateFor(id, !!b.fresh);
      } else if (action === "thumbnail") {
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.length > THUMB_MAX) return fail("thumbnail must be <= 2 MB", 413);
        const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff, isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
        if (!isJpg && !isPng) return fail("thumbnail must be JPG or PNG");
        const name = `job${id}${isPng ? ".png" : ".jpg"}`;
        await writeFile(join(THUMBS, name), bytes);
        db.query("UPDATE jobs SET thumb=?, status=CASE WHEN status='generated' THEN 'thumbnailed' ELSE status END, updated=? WHERE id=?").run(name, Date.now() / 1000, id);
        log("thumbnail set", id);
      } else if (action === "schedule") {
        if (row.video_id) return fail("already uploaded; schedule cannot be changed", 409);
        const b: any = await req.json().catch(() => ({}));
        const pa = String(b.publish_at || "").slice(0, 40), vis = ["private", "unlisted", "public"].includes(b.visibility) ? b.visibility : "private";
        const pid = (b.playlist_id !== undefined ? String(b.playlist_id || "") : row.playlist_id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 50);
        let st = row.status;
        if (pa && ["generated", "thumbnailed", "scheduled"].includes(st)) st = "scheduled";
        else if (!pa && st === "scheduled") st = row.thumb ? "thumbnailed" : "generated";
        db.query("UPDATE jobs SET publish_at=?, visibility=?, playlist_id=?, status=?, updated=? WHERE id=?").run(pa, vis, pid, st, Date.now() / 1000, id);
      } else if (action === "publish") {
        if (busy.has(id)) return fail("job already running", 409);
        const b: any = await req.json().catch(() => ({}));
        const vis = ["private", "unlisted", "public"].includes(b.visibility) ? b.visibility : row.visibility || "private";
        const pa = b.publish_at !== undefined ? String(b.publish_at || "").slice(0, 40) : row.publish_at || "";
        const pid = (b.playlist_id !== undefined ? String(b.playlist_id || "") : row.playlist_id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 50);
        db.query("UPDATE jobs SET visibility=?, publish_at=?, playlist_id=?, updated=? WHERE id=?").run(vis, pa, pid, Date.now() / 1000, id);
        busy.add(id);
        try { await publishJob(id, { playlist_id: pid }); }
        finally { busy.delete(id); }
        return json(publicJob(db.query("SELECT * FROM jobs WHERE id=?").get(id)));
      } else if (action === "visibility") {
        if (!row.video_id) return fail("job is not uploaded yet — use Publish now with a visibility selected");
        const b: any = await req.json().catch(() => ({}));
        const vis = ["private", "unlisted", "public"].includes(b.visibility) ? b.visibility : "";
        if (!vis) return fail("visibility must be private, unlisted or public");
        const token = await accessToken();
        const vr = await fetch("https://www.googleapis.com/youtube/v3/videos?part=status", {
          method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ id: row.video_id, status: { privacyStatus: vis, selfDeclaredMadeForKids: false } }),
        });
        const vd: any = await vr.json();
        if (!vr.ok) return fail(vd?.error?.message || "YouTube rejected the visibility change", vr.status === 403 ? 403 : 502);
        const actual = vd.status?.privacyStatus || vis;
        db.query("UPDATE jobs SET visibility=?, updated=? WHERE id=?").run(actual, Date.now() / 1000, id);
        log(`visibility set to ${actual}`, id);
        return json(publicJob(db.query("SELECT * FROM jobs WHERE id=?").get(id)));
      } else if (action === "captions") {
        const b: any = await req.json().catch(() => ({}));
        const srt = String(b.captions || b.srt || "").slice(0, 60000);
        if (!srt.trim()) return fail("captions (SRT/VTT text) required");
        const lang = String(b.lang || row.caption_lang || "en").replace(/[^A-Za-z-]/g, "").slice(0, 10) || "en";
        db.query("UPDATE jobs SET captions=?, caption_lang=?, updated=? WHERE id=?").run(srt, lang, Date.now() / 1000, id);
        log(`captions saved (${lang})`, id);
      } else if (action === "transcribe") {
        const b: any = await req.json().catch(() => ({}));
        if (typeof b.transcript === "string" && b.transcript.trim()) {
          db.query("UPDATE jobs SET transcript=?, updated=? WHERE id=?").run(b.transcript.slice(0, 20000), Date.now() / 1000, id);
          log("transcript saved (manual)", id);
        } else if (!row.transcript) {
          const key = splitKeys(process.env.GROQ_API_KEYS)[0];
          if (!key) return fail("GROQ_API_KEYS missing for Whisper", 400);
          const filePath = join(MEDIA, row.stored);
          if (!existsSync(filePath)) return fail("media missing", 400);
          if ((await stat(filePath)).size > 24 * 1024 * 1024) return fail("File is over 24 MB. Paste the transcript manually (direct Whisper upload is capped at 24 MB).", 413);
          const form = new FormData();
          form.append("file", new Blob([await Bun.file(filePath).arrayBuffer()], { type: row.mime || "video/mp4" }), row.filename);
          form.append("model", process.env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo");
          form.append("response_format", "verbose_json");
          const wr = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
          const wd: any = await wr.json();
          if (!wr.ok) return fail("Whisper: " + (wd?.error?.message || wr.status), 502);
          const text = String(wd.text || "").slice(0, 20000);
          const segs: any[] = Array.isArray(wd.segments) ? wd.segments : [];
          const srt = segs.map((sg: any, i: number) => `${i + 1}\n${srtTime(sg.start)} --> ${srtTime(sg.end)}\n${String(sg.text || "").trim()}\n`).join("\n");
          db.query("UPDATE jobs SET transcript=?, captions=CASE WHEN captions='' THEN ? ELSE captions END, updated=? WHERE id=?").run(text, srt.slice(0, 60000), Date.now() / 1000, id);
          addUsage("transcribe", 0, id, "whisper");
          log(`transcribed (${text.length} chars${srt ? ", SRT captions built" : ""})`, id);
        }
      }
      return json(publicJob(db.query("SELECT * FROM jobs WHERE id=?").get(id)));
    } catch (e: any) { return fail(String(e.message || e), 500); }
  }

  if (method === "POST" && p === "/api/settings") {
    const b: any = await req.json().catch(() => ({}));
    for (const k of ["auto", "kill"]) if (k in b) kvSet(k, b[k] ? "1" : "0");
    if ("daily_cap" in b) kvSet("daily_cap", String(Math.max(1, Math.min(100, Number(b.daily_cap) || 100))));
    if ("threshold" in b) { const n = Number(b.threshold); kvSet("threshold", String(Math.max(0, Math.min(100, Number.isFinite(n) ? n : 70)))); }
    if ("blocked_words" in b) kvSet("blocked_words", String(b.blocked_words || "").slice(0, 1000));
    if ("region" in b) kvSet("region", String(b.region || "US").toUpperCase().slice(0, 2));
    if ("auto_publish" in b) kvSet("auto_publish", b.auto_publish ? "1" : "0");
    if ("auto_publish" in b && b.auto_publish) kickAuto(100);
    return json(state());
  }

  if (p.startsWith("/media/") || p.startsWith("/thumbs/")) {
    if (!authed(req)) return fail("auth required", 401);
    const isMedia = p.startsWith("/media/");
    const name = basename(decodeURIComponent(p.slice(isMedia ? 7 : 8))), file = join(isMedia ? MEDIA : THUMBS, name);
    const cache = isMedia ? "private, max-age=3600" : "private, no-cache";
    return existsSync(file) ? new Response(Bun.file(file), { headers: { "Cache-Control": cache } }) : fail("not found", 404);
  }
  if (method === "GET") return serveStatic(p);
  return fail("not found", 404);
}

// Async background worker: uploads auto-flow (generate → public publish) + optional legacy auto mode.
// Never blocks request handling; one heavy step at a time.
let autoBusy = false, autoKickTimer: any = null;
function kickAuto(ms = 600) {
  if (autoKickTimer) return;
  autoKickTimer = setTimeout(() => { autoKickTimer = null; autoTick().catch(() => {}); }, Math.max(100, ms));
  autoKickTimer?.unref?.();
}
async function autoTick() {
  if (autoBusy || kvGet("kill") === "1") return;
  autoBusy = true;
  try {
    // 1) Upload auto-flow: metadata generation is automatic. Jobs still waiting for browser metadata
    // (share target / Photos import) get a short grace so Shorts detection is not guessed wrong.
    const ingestGrace = Date.now() / 1000 - 15;
    let row: any = db.query(
      "SELECT * FROM jobs WHERE auto_flow=1 AND video_id='' AND error='' AND retry_at=0 AND " +
      "(status IN ('analyzed','researched') OR (status='ingested' AND (type_override!='' OR updated<=?))) ORDER BY id LIMIT 1"
    ).get(ingestGrace);
    if (row && !busy.has(row.id)) {
      busy.add(row.id);
      try { await generateFor(row.id); }
      catch (e: any) {
        db.query("UPDATE jobs SET error=?, updated=? WHERE id=?").run(String(e.message || e).slice(0, 500), Date.now() / 1000, row.id);
        log("auto generate failed: " + String(e.message || e), row.id, "error");
      } finally { busy.delete(row.id); }
      kickAuto(500);
      return;
    }
    // 2) Upload auto-flow: publish PUBLIC automatically (small grace period so browser thumbnail lands first).
    if (autoPublishEnabled()) {
      const grace = Date.now() / 1000 - 5;
      row = db.query("SELECT id FROM jobs WHERE auto_flow=1 AND video_id='' AND status IN ('generated','thumbnailed','scheduled') AND error='' AND retry_at=0 AND updated<=? ORDER BY id LIMIT 1").get(grace);
      if (row && !busy.has(row.id)) {
        db.query("UPDATE jobs SET visibility=CASE WHEN publish_at!='' THEN 'private' ELSE 'public' END WHERE id=?").run(row.id);
        busy.add(row.id);
        try { await publishJob(row.id, {}); }
        catch (e: any) { log("auto publish failed: " + String(e.message || e), row.id, "error"); }
        finally { busy.delete(row.id); }
        kickAuto(400);
        return;
      }
    }
    // 3) Legacy global auto mode for non-upload jobs (manual queue / research).
    if (kvGet("auto") === "1") {
      row = db.query("SELECT * FROM jobs WHERE auto_flow=0 AND status='analyzed' AND error='' ORDER BY id LIMIT 1").get();
      if (row) {
        const region = (kvGet("region", "US") || "US").toUpperCase().slice(0, 2);
        let cached: any = null;
        try { cached = JSON.parse(kvGet(`research:${region}`, "{}")); } catch {}
        if (!cached || !cached.ts || Date.now() / 1000 - cached.ts > 6 * 3600) {
          try { await research(region, row.topic || ""); } catch (e: any) { log("auto research skipped: " + String(e.message || e), row.id, "error"); }
        }
        db.query("UPDATE jobs SET status='researched', updated=? WHERE id=? AND status='analyzed'").run(Date.now() / 1000, row.id);
        log("researched (auto)", row.id);
        kickAuto(300);
        return;
      }
      row = db.query("SELECT id FROM jobs WHERE auto_flow=0 AND status='researched' AND error='' ORDER BY id LIMIT 1").get();
      if (row && !busy.has(row.id)) {
        busy.add(row.id);
        try { await generateFor(row.id); }
        catch (e: any) {
          db.query("UPDATE jobs SET error=?, updated=? WHERE id=?").run(String(e.message || e).slice(0, 500), Date.now() / 1000, row.id);
          log("auto generate failed: " + String(e.message || e), row.id, "error");
        } finally { busy.delete(row.id); }
        kickAuto(300);
        return;
      }
      if (autoPublishEnabled()) {
        const j: any = db.query("SELECT id FROM jobs WHERE auto_flow=0 AND status IN ('generated','thumbnailed','scheduled') AND video_id='' AND confidence>=? AND error='' AND retry_at=0 ORDER BY id LIMIT 1").get(Number(kvGet("threshold", "70")));
        if (j && !busy.has(j.id)) {
          busy.add(j.id);
          try { await publishJob(j.id, {}); }
          catch (e: any) { log("auto publish failed: " + String(e.message || e), j.id, "error"); }
          finally { busy.delete(j.id); }
        }
      }
    }
  } catch (e: any) { log("auto: " + String(e.message || e), 0, "error"); }
  finally { autoBusy = false; }
}
setInterval(() => { autoTick().catch(() => {}); }, 10000);

// Hydrate OAuth scope info on boot (best-effort; also refreshes a stale env refresh token once).
if (!kvGet("oauth:scopes") && (process.env.YOUTUBE_REFRESH_TOKEN || kvGet("oauth:refresh_token"))) accessToken().catch(() => {});

const hostname = process.env.YTAUTO_HOST || process.env.HOST || "0.0.0.0";
const port = Number(process.env.YTAUTO_PORT || process.env.PORT || 8787);
// Auto-retry uploads that hit YouTube's daily quota (midnight PT) or channel limit (24h).
async function processRetries() {
  if (kvGet("kill", "0") === "1") return;
  const due = db.query("SELECT id, auto_flow FROM jobs WHERE retry_at>0 AND retry_at<=? AND video_id='' ORDER BY retry_at LIMIT 5").all(Date.now() / 1000) as any[];
  for (const row of due) {
    if (busy.has(row.id)) continue;
    if (row.auto_flow && !autoPublishEnabled()) continue;
    busy.add(row.id);
    db.query("UPDATE jobs SET retry_at=0 WHERE id=?").run(row.id);
    log("auto-retry upload", row.id);
    try { await publishJob(row.id, {}); }
    catch { /* error + next retry_at already saved by publishJob */ }
    finally { busy.delete(row.id); }
  }
}
setInterval(() => { processRetries().catch(() => {}); }, 60000);

Bun.serve({ hostname, port, idleTimeout: 120, async fetch(req) {
  try { return await handle(req); }
  catch (e: any) { log("unhandled: " + String(e.message || e), 0, "error"); return fail(String(e.message || e), 500); }
} });
console.log(`YTAuto Bun listening on http://${hostname}:${port} (worker: ${existsSync(WORKER) ? "ready" : "missing"})`);
