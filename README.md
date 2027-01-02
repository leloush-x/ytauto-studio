# YTAuto Studio

Self-hosted YouTube automation studio: a clean installable PWA + Bun API + Blood worker. Upload a video in the browser, let free AI providers race to write the packaging, then auto-publish public (blocked words still pause for review) or run the guarded manual queue.

## Features
- **PWA ingest**: installable manifest/icons/service worker, Android Web Share Target, Google Photos Picker import, 4 MiB chunked upload with live speed/ETA + multi-file queue, browser-side duration/resolution metadata, Shorts routing (vertical/square ≤ 3 min)
- **Duplicate guard**: 16×16 perceptual hash on upload; near-duplicates (Hamming ≤ 5) rejected with 409
- **AI packaging with key pooling**: Groq, Gemini, NVIDIA NIM, OpenRouter `:free`, Cerebras; comma-separated key pools raced in parallel (one Blood process per provider, losers killed), backup key waves, 60 s failed-key cooldown, 24 h cache, local template fallback, heuristic second-pass title scorer, provider/model logged per job
- **Transcript**: manual paste or Groq Whisper (`whisper-large-v3-turbo`, ≤ 24 MB direct) with auto SRT captions
- **Thumbnails**: browser extracts 5 candidate frames by edge energy + contrast + saturation, auto-picks the best cover, manual picker in job details, cache-busted previews, optional title overlay, or manual JPG/PNG ≤ 2 MB; older jobs missing covers backfill automatically
- **Research**: YouTube `mostPopular` by region + search suggestions + keyword clusters, sortable table/grid + retractable sections, cached 6 h per region, costs 1 quota unit
- **Auto mode**: upload auto-flow (AI metadata → public publish, no prompt) plus manual queue `ingested → analyzed → researched → generated → thumbnailed → scheduled → published`, with `review` branch; confidence threshold, blocked-words list, daily upload cap, 10,000-unit quota ledger, kill switch; explicit Auto/Shorts/Long override per upload or job
- **Publish**: resumable YouTube upload, custom thumbnail, `publishAt`, playlist insert (+50 units), captions insert (+400 units)
- **Feedback**: Analytics desk with operating metrics, 28-day chart summary, sortable video table/list, per-video metrics + retention curve, server-side diagnostics and grounded AI content-coach insights (CTA/impressions are not exposed by the API)
- **Ops**: Bun-native backend (`Bun.serve`, `Bun.spawn`, `Bun.file`, `Bun.write`, `Bun.CryptoHasher`, `bun:sqlite`), SQLite state, activity log, per-video quota usage, Telegram notifications via existing bot, cookie login

## Architecture
```
Browser PWA (public/)
  | chunked upload / JSON API / share target / canvas thumbnails + phash
  v
Bun web (web/server.ts)  ---> SQLite data/ytauto.db + local media/thumbs
  | static PWA, JSON API, async auto-mode tick
  | spawn(worker, [generate|upload, input.json]) -> JSON stdout (mode 600 tmp, removed after)
  v
Blood worker (blood-worker/ytauto-worker)
  |-> one AI provider call per process (raced by Bun)
  |-> Google OAuth + resumable YouTube upload + playlist/captions
  v
YouTube Data API v3 / Analytics API
```

## Quick start
```bash
# Build the Blood worker (Blood 0.0.23)
cd blood-worker && blood check && blood build --release -o ytauto-worker && cd ..

cp .env.example .env    # fill keys; panel/process env wins over .env
chmod 600 .env
./start.sh              # default port 8787 (PORT/YTAUTO_PORT override)
# or: PORT=8787 bun run web/server.ts

./tests/smoke.sh        # offline smoke test (worker + API, no AI/YouTube calls)
```
`GET /healthz` returns `{"ok":true,"worker":true}` when the binary is present.

## Environment
| Key | Notes |
|---|---|
| `YTAUTO_HOST` / `HOST` | Bind host, default `0.0.0.0`; `YTAUTO_HOST` wins |
| `YTAUTO_PORT` / `PORT` | Port, `YTAUTO_PORT` wins, default 8787 |
| `YTAUTO_DATA` | Data directory, default `data/` |
| `YTAUTO_PASSWORD` | Sets cookie login for `/api/*`, `/media/*`, `/thumbs/*`; unset = open |
| `YTAUTO_ENV` | Extra env file loaded before project `.env` (process env wins) |
| `YTAUTO_WORKER` | Worker binary path, default `blood-worker/ytauto-worker` |
| `YTAUTO_PUBLIC_URL` / `YTAUTO_OAUTH_REDIRECT` | Public origin / OAuth callback override |
| `YTAUTO_AUTO_PUBLISH` | `1` allows auto mode to upload ready jobs above threshold and without error |
| `YTAUTO_SYNTHETIC` | `1` sets `containsSyntheticMedia` on uploads |
| `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` / `YOUTUBE_REFRESH_TOKEN` | Google OAuth; reconnected tokens are stored in SQLite kv |
| `GROQ_API_KEYS` / `GEMINI_API_KEYS` / `NVIDIA_API_KEYS` / `OPENROUTER_API_KEYS` / `CEREBRAS_API_KEYS` | Comma-separated key pools, raced in parallel |
| `GROQ_MODEL` / `GEMINI_MODEL` / `NVIDIA_MODEL` / `OPENROUTER_MODEL` / `CEREBRAS_MODEL` | Model overrides (live-verified defaults in `.env.example`) |
| `GROQ_WHISPER_MODEL` | Whisper model, default `whisper-large-v3-turbo` |
| `TELEGRAM_BOT_TOKEN` / `ALLOWED_CHAT_IDS` | Optional notifications (ingest, publish/schedule, failure) |

## OAuth scopes & reconnect
- Initial token scopes: `youtube`, `youtube.force-ssl`, `youtube.upload`. These are enough for upload + research + Analytics reports (verified live with the existing token).
- **Google Photos Picker needs re-consent**: open `GET /api/oauth/start?scope=all` (or the “Connect Google” buttons in the UI), approve all scopes, and make sure `https://<your-host>/api/oauth/callback` is an authorized redirect URI in Google Cloud. New refresh token and scopes are stored in SQLite kv and take precedence over env.
- Analytics works now (`/api/analytics` → `ok:true`, rows `[]` until your channel has views in the 28-day window). CTR/impressions metrics are rejected by the YouTube Analytics API (`Unknown identifier (impressions)`) and are not shown.

## Deploy
- Primary target: Render Docker web service (`srv-dcr58nuq1p3s73c29sc0`), health check `/healthz`, auto-deploy from `main`; Linux worker binary is built by GitHub Actions and committed under `blood-worker/ytauto-worker-linux-x64`.
- OAuth redirect: `https://ytauto-studio.onrender.com/api/oauth/callback`.
- Set env vars in Render; set `YTAUTO_PASSWORD`, `YTAUTO_PUBLIC_URL`, and register `/api/oauth/callback`.
- Media stays in `data/media`; for long-term disk limits move old media to R2/B2 (offload is pending, so keep clips short).
- Unaudited Google Cloud projects can only upload as private; request an API audit before public auto-publishing.
- Do not push/deploy without explicit user OK.

## Security notes
- Default bind is `0.0.0.0`. Set `YTAUTO_PASSWORD` on any reachable host; without it every route is open.
- Session cookie is `HttpOnly`, `SameSite=Lax`, derived from the password. No CSRF token — use HTTPS and don't expose the panel casually.
- Worker temp inputs (which carry API keys / refresh token) are written mode `600` and removed after each call.
- Secrets live in env/`.env` (mode 600); `.env`, `data/`, `output/`, and the worker binary are gitignored.
- Uploads default to private; `publishAt` schedules as private until YouTube publishes. Never upload content you do not own.
- A failed upload attempt still consumes the local quota ledger entry (YouTube only counts accepted API calls).

## Known limits
- Runtime uses browser metadata/frames (no server-side transcode/audio extraction); Whisper direct upload is capped at 24 MB (paste transcript for larger files). Local tooling has ffmpeg installed via Void `xbps`.
- Thumbnail capture renders up to 1280 px wide JPEG; vertical captures are taller than 16:9 (YouTube recommends 1280×720, accepts 16:9).
- Upload is one long worker call (no cross-restart resume). Playlist/caption failures after upload are logged but don't block the video.
- Daily upload cap defaults to 5 (5 × 1600 + extras stays inside 10,000 units).
- Browser share-target upload has no phash/duration until the app opens and analyzes the job.
- SQLite + local disk, single process, single user; no multi-user accounts.
- R2/B2 media offload and server-side transcoding remain pending. Live Render still serves old commit `136b793` until user approves push.
