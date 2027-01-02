const CACHE = "ytauto-v14";
const SHARE_CACHE = "ytauto-share-status";
const SHARE_KEY = "/__share_status";
const SHELL = ["/", "/styles.css", "/app.js", "/manifest.webmanifest", "/icon.svg", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png", "/logo-tile.webm", "/logo-tile.webp", "/channel-avatar.svg", "/fonts/fredoka-latin.woff2", "/fonts/nunito-sans-latin.woff2"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== SHARE_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()).then(() => self.clients.matchAll({ type: "window" })).then((cs) => cs.forEach((c) => c.navigate(c.url).catch(() => {}))));
});

async function setShareStatus(status) {
  try {
    const c = await caches.open(SHARE_CACHE);
    await c.put(SHARE_KEY, new Response(JSON.stringify(status), { headers: { "Content-Type": "application/json" } }));
  } catch {}
}

// Android share target: the redirect happens immediately, upload runs in the background and reports via SHARE_CACHE.
async function uploadShared(form, file) {
  await setShareStatus({ state: "uploading", pct: 0, name: file.name || "shared-video.mp4" });
  try {
    const init = await fetch("/api/upload/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: file.name || "shared-video.mp4", size: file.size, mime: file.type || "video/mp4" }),
    });
    if (!init.ok) throw new Error(init.status === 401 ? "Log in to the studio first, then share again" : `Upload start failed (${init.status})`);
    const { id, chunk_size } = await init.json();
    for (let off = 0; off < file.size; off += chunk_size) {
      const part = file.slice(off, Math.min(file.size, off + chunk_size));
      const r = await fetch(`/api/upload/${id}?offset=${off}`, { method: "PUT", body: part });
      if (!r.ok) throw new Error(`Upload failed at ${Math.round((off / file.size) * 100)}% (${r.status})`);
      await setShareStatus({ state: "uploading", pct: Math.round(((off + part.size) / file.size) * 100), name: file.name });
    }
    const fin = await fetch(`/api/upload/${id}/finish`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: String(form.get("title") || ""), notes: String(form.get("text") || "") }),
    });
    const job = await fin.json().catch(() => ({}));
    if (!fin.ok || !job.id) throw new Error(job.error || `Could not save video (${fin.status})`);
    await setShareStatus({ state: "done", jobId: job.id, pct: 100 });
  } catch (e) {
    await setShareStatus({ state: "failed", error: String(e?.message || e || "Upload failed") });
  }
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (e.request.method === "POST" && url.pathname === "/share") {
    const parsed = e.request.formData().then((form) => {
      const file = form.get("video") || form.get("file");
      return { form, file };
    });
    e.respondWith(parsed.then(({ file }) => {
      if (!file || !file.size) {
        e.waitUntil(setShareStatus({ state: "failed", error: "No video came through — try sharing again" }));
        return Response.redirect("/?share=empty", 303);
      }
      return Response.redirect("/?share=uploading", 303);
    }).catch(() => Response.redirect("/?share=failed", 303)));
    e.waitUntil(parsed.then(({ form, file }) => (file && file.size ? uploadShared(form, file) : null)).catch((err) => setShareStatus({ state: "failed", error: String(err?.message || err) })));
    return;
  }
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/") || url.pathname.startsWith("/thumbs/")) return;
  if (e.request.mode === "navigate") {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await Promise.race([
          fetch(e.request),
          new Promise((_, reject) => setTimeout(() => reject(new Error("slow network")), 2500)),
        ]);
        if (res && res.ok) { cache.put("/", res.clone()); return res; }
      } catch {}
      return (await cache.match("/")) || Response.error();
    })());
    return;
  }
  e.respondWith((async () => {
    const cached = await caches.match(e.request);
    const fresh = fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => null);
    if (cached) { e.waitUntil(fresh); return cached; }
    return (await fresh) || Response.error();
  })());
});
