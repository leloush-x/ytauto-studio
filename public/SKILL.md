# public — YTAuto PWA module

Static, no-build frontend served by `web/server.ts`.

## Files
- `index.html` — app shell: Home (upload card with multi-file queue, 5-frame cover picker, Google Photos import, sortable cards/table videos), Analytics (overview, videos, diagnostics, AI coach), Research, Settings, bottom mobile nav, login overlay
- `app.js` — API client, job cards/table views, chunked upload with progress/speed/ETA, browser metadata, perceptual hash, 5-frame cover extraction + auto best cover, backfill for missing covers, Google Photos polling, research table/grid, analytics desk, settings, service worker registration/install prompt, deep links
- `styles.css` — token-based light theme + AMOLED black dark theme, saturated crimson/orange accents, responsive layout, reduced-motion support
- `sw.js` — service worker cache `ytauto-v14`, `/share` handler, network-first navigation, cache-first static, network-only API/media/thumbs
- `manifest.webmanifest` — installable metadata, PNG/SVG icons, Android share target (`POST /share`, multipart, file field `video`)
- `icon.svg`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png`, `logo-tile.webp`, `logo-tile.webm`, `channel-avatar.svg` — brand/channel assets

## Design tokens (`styles.css`)
- Light: `--bg #f4f5f7`, `--surface #ffffff`, `--surface-2 #f8f9fb`, `--surface-3 #f1f3f6`, `--text #0b0d12`, `--muted #59606e`, `--border #e1e4ea`
- Dark (AMOLED): `--bg #000000`, `--surface #09090c`, `--surface-2 #101014`, `--surface-3 #191920`, `--text #ffffff`, `--muted #adb0bf`, `--border #272832`
- Accents: crimson `--accent #ff2e63`, orange `--accent-2 #ff8a1f` (light: `#d10f3f`/`#e11d48`), plus cyan `--info`, mint `--success`, yellow `--warn`, red `--danger`, amber `--amber`; no purple/violet
- Fonts: `Nunito Sans`; mono `--data`; radii 16/10/8 px
- Look: softly elevated cards, sticky glass topbar, gradient primary actions, visible focus ring, contrast-verified text tokens (≥4.5)

## Upload flow (app.js)
1. `POST /api/upload/init` → `{id, chunk_size}` (4 MiB)
2. `PUT /api/upload/:id?offset=` per chunk with progress bar
3. Read duration/dimensions from hidden `<video>` (`loadVideoMeta`); compute 16×16 average-hash (`computePhash`, 64 hex chars) from a frame at 10% duration
4. `POST /api/upload/:id/finish` with topic/notes + metadata + phash → job (409 shows duplicate error)
5. `autoPickCover` / `extractFrameOptions`: seek to 8/28/48/68/88% of duration, score edge energy + contrast + saturation (`frameScore`), upload best of 5 frames as cover; job card keeps all 5 options for manual switching. Cover URLs are cache-busted (`?v=<updated>`); older jobs missing covers backfill sequentially. `captureAndUpload` keeps single-frame overlay capture (≤2 MB) → `/api/jobs/:id/thumbnail`
6. Map picker captured frame to `/thumbs`; manual thumbnail upload accepts JPG/PNG ≤ 2 MB (magic bytes checked server-side)
7. `analyzeJob`: for deep-linked/photos-ingested jobs, read browser metadata and POST `/api/jobs/:id/analyze`
8. Captions: `<input type=file accept=".srt,.vtt,text/plain">` text → `POST /api/jobs/:id/captions`; transcript panel saves manual text or calls Whisper transcribe (`/transcribe`), UI shows `captions ready ✓` and quota warning includes +400.

## Job card actions
Generate/Regenerate (fresh flag if title exists), Research, Save PATCH, Delete, Preview video, Edit pack (title variants click-to-pick, description, tags, topic), transcript & playlist fields, Captions upload, Start/Publish (confirmation shows 1600 + 50 playlist + 400 captions units), Schedule (converted to UTC ISO; disabled after upload).

## Views / tables
- Home `Your videos`: Cards/Table toggle + sort (newest/oldest/status/title), `<details>` rows expand inline to full job card/actions.
- Analytics `Videos`: List/Table toggle + sort (date/views/views-per-day/retention/length/title), row click updates detail + retention.
- Research: Table/Grid toggle + sort (views/low/title/channel); keyword clusters and suggestions collapse.
- Preferences persisted in `localStorage` (`ytauto-job-*`, `ytauto-vid-*`, `ytauto-res-*`).

## Google Photos flow
`POST /api/photos/session` → open `pickerUri` new tab → poll `GET /api/photos/session/:id` every 2–10 s up to 10 min → show video items with Import → `POST /api/photos/import` → `analyzeJob` + auto thumbnail → refresh. Errors show the server message plus “connect Google Photos scope” link (`/api/oauth/start?scope=all`).

## Analytics & settings UI
Auto/kill toggles save immediately; Save settings sends `daily_cap`, `threshold` (0 allowed), `blocked_words`, `region`. Analytics sync calls `/api/analytics`, renders table (video, views, watch minutes, avg view duration, retention %, likes); empty state text when no rows. Settings note shows worker, OAuth, AI provider pool/key count (raced), ffmpeg availability, auto-publish, synthetic flag, analytics readiness, Photos Picker scope.

## Share target / deep links
`sw.js` `handleShare`: FormData → init → PUT chunks → finish with title/text as topic/notes (no metadata/phash yet) → redirect `/?job=:id` (or `/?share=failed`). `app.js` refreshes state, then `handleDeepLinks` reads `?job=` and analyzes/captures thumbnail if metadata is missing; `?share=failed` and `?oauth=ok` show toasts; URL is cleaned with `history.replaceState`.

## Cache / PWA
- Bump `CACHE` in `sw.js` whenever shell assets change (currently `ytauto-v14`); old caches deleted on activate; `skipWaiting` + `clients.claim`.
- Install button uses `beforeinstallprompt`; iOS gets “Share → Add to Home Screen” hint.
- Service worker only intercepts same-origin; API/media/thumbs are network-only (no offline queue).
- Auth-protected media works because same-origin `<video>`/`<img>` and SW `fetch` send the session cookie.
