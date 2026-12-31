const CACHE = "ytauto-v4";
const SHELL = ["/", "/styles.css", "/app.js", "/manifest.webmanifest", "/icon.svg", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png", "/fonts/fredoka-latin.woff2", "/fonts/nunito-sans-latin.woff2"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Android share target: upload the shared video in chunks, then send the user to the app.
async function handleShare(request) {
  try {
    const form = await request.formData();
    const file = form.get("video");
    if (!file || !file.size) return Response.redirect("/?share=empty", 303);
    const init = await fetch("/api/upload/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: file.name || "shared-video.mp4", size: file.size, mime: file.type || "video/mp4" }),
    });
    if (!init.ok) return Response.redirect("/?share=failed", 303);
    const { id, chunk_size } = await init.json();
    for (let off = 0; off < file.size; off += chunk_size) {
      const part = file.slice(off, Math.min(file.size, off + chunk_size));
      const r = await fetch(`/api/upload/${id}?offset=${off}`, { method: "PUT", body: part });
      if (!r.ok) return Response.redirect("/?share=failed", 303);
    }
    const fin = await fetch(`/api/upload/${id}/finish`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: form.get("title") || "", notes: form.get("text") || "" }),
    });
    const job = await fin.json();
    return Response.redirect(job.id ? `/?job=${job.id}` : "/?share=failed", 303);
  } catch {
    return Response.redirect("/?share=failed", 303);
  }
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (e.request.method === "POST" && url.pathname === "/share") {
    e.respondWith(handleShare(e.request));
    return;
  }
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/") || url.pathname.startsWith("/thumbs/")) return;
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).catch(() => caches.match("/")));
    return;
  }
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return res;
  })));
});
