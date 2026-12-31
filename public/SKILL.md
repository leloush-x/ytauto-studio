# public — YTAuto PWA module

Static, no-build frontend served by `web/server.ts`.

## Files
- `index.html` — app shell: Home (upload card, Google Photos import, jobs), Research, Auto/Ops (auto/kill toggles, cap/threshold/region/blocked words, analytics, quota ledger, activity log), bottom hotbar, login overlay
- `app.js` — fetch API client, job cards, chunked upload, browser metadata, perceptual hash, thumbnail capture/overlay, Google Photos polling, research, analytics table, settings, service worker registration/install prompt, deep links
- `styles.css` — Minecraft pixel design tokens and components
- `sw.js` — service worker: cache `ytauto-v3` app shell, `/share` share-target handler, network-first navigation, cache-first static, network-only API/media/thumbs
- `manifest.webmanifest` — installable metadata, PNG/SVG icons, Android share target (`POST /share`, multipart, file field `video`)
- `icon.svg`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png`, `flame.svg` — pixel assets

## Design tokens (`styles.css`)
- Palette: `--bg #0b0d10`, `--card #15181d`, `--line #2b3038`, `--text #f1f3f5`, `--muted #9aa3ae`
- Accents: `--grass #58b44a`, `--gold #f2c14e`, `--red #e05a4f`, `--blue #5b9cf5`, `--purple`
- Fonts: `--pixel "Pixelify Sans"`, `--data "VT323"` (Google Fonts import; canvas falls back to Arial Black if font not ready)
- Look: hard 2 px borders, `--shadow 4px 4px 0 #000`, inset pixel bevels, `image-rendering: pixelated`
- Components: `.panel`, `.btn` (+ `.gold`/`.red`/`.ghost`/`.sm`/`.block`), `.chip`, `.badge` (status-colored incl. `researched`, `thumbnailed`, `scheduled`, `review`), `.pill`, `.job`, `.hotbar`, `.table`, `.error-box`

## Upload flow (app.js)
1. `POST /api/upload/init` → `{id, chunk_size}` (4 MiB)
2. `PUT /api/upload/:id?offset=` per chunk with progress bar
3. Read duration/dimensions from hidden `<video>` (`loadVideoMeta`); compute 16×16 average-hash (`computePhash`, 64 hex chars) from a frame at 10% duration
4. `POST /api/upload/:id/finish` with topic/notes + metadata + phash → job (409 shows duplicate error)
5. `captureAndUpload`: seek to 10/25/45/70% of duration, score edge energy + contrast + saturation (`frameScore`), redraw best frame at 1280 px wide canvas, optional title overlay (wrapped, stroked, ≤3 lines), JPEG 0.86, ≤2 MB → `/api/jobs/:id/thumbnail`
6. Map picker captured frame to `/thumbs`; manual thumbnail upload accepts JPG/PNG ≤ 2 MB (magic bytes checked server-side)
7. `analyzeJob`: for deep-linked/photos-ingested jobs, read browser metadata and POST `/api/jobs/:id/analyze`
8. Captions: `<input type=file accept=".srt,.vtt,text/plain">` text → `POST /api/jobs/:id/captions`; transcript panel saves manual text or calls Whisper transcribe (`/transcribe`), UI shows `captions ready ✓` and quota warning includes +400.

## Job card actions
Generate/Regenerate (fresh flag if title exists), Research, Save PATCH, Delete, Preview video, Edit pack (title variants click-to-pick, description, tags, topic), transcript & playlist fields, Captions upload, Start/Publish (confirmation shows 1600 + 50 playlist + 400 captions units), Schedule (converted to UTC ISO; disabled after upload).

## Google Photos flow
`POST /api/photos/session` → open `pickerUri` new tab → poll `GET /api/photos/session/:id` every 2–10 s up to 10 min → show video items with Import → `POST /api/photos/import` → `analyzeJob` + auto thumbnail → refresh. Errors show the server message plus “connect Google Photos scope” link (`/api/oauth/start?scope=all`).

## Analytics & settings UI
Auto/kill toggles save immediately; Save settings sends `daily_cap`, `threshold` (0 allowed), `blocked_words`, `region`. Analytics sync calls `/api/analytics`, renders table (video, views, watch minutes, avg view duration, retention %, likes); empty state text when no rows. Settings note shows worker, OAuth, AI provider pool/key count (raced), ffmpeg availability, auto-publish, synthetic flag, analytics readiness, Photos Picker scope.

## Share target / deep links
`sw.js` `handleShare`: FormData → init → PUT chunks → finish with title/text as topic/notes (no metadata/phash yet) → redirect `/?job=:id` (or `/?share=failed`). `app.js` refreshes state, then `handleDeepLinks` reads `?job=` and analyzes/captures thumbnail if metadata is missing; `?share=failed` and `?oauth=ok` show toasts; URL is cleaned with `history.replaceState`.

## Cache / PWA
- Bump `CACHE` in `sw.js` whenever shell assets change (currently `ytauto-v3`); old caches deleted on activate; `skipWaiting` + `clients.claim`.
- Install button uses `beforeinstallprompt`; iOS gets “Share → Add to Home Screen” hint.
- Service worker only intercepts same-origin; API/media/thumbs are network-only (no offline queue).
- Auth-protected media works because same-origin `<video>`/`<img>` and SW `fetch` send the session cookie.
