# web — YTAuto Bun server module

Single-file Bun server (`web/server.ts`): serves `public/` with `Bun.serve`/`Bun.file`, JSON API, `bun:sqlite` store, OAuth/Analytics/Photos integration, and spawns the Blood worker with `Bun.spawn`. Uses `Bun.CryptoHasher`, `Bun.write`, Web Crypto random values, and a small Bun-native env loader. No framework, no build step.

## Run
```bash
bun run web/server.ts    # or ./start.sh
```
Env load order: process env (Wispbyte panel) → `YTAUTO_ENV` file → project `.env` → `/home/youtube-automation/.env`. `YTAUTO_DATA`/`YTAUTO_WORKER` are resolved after env loading. Key env: `YTAUTO_PORT`/`PORT` (8787), `YTAUTO_HOST`/`HOST` (`0.0.0.0`), `YTAUTO_DATA` (`./data`), `YTAUTO_PASSWORD` (enables auth), `YTAUTO_WORKER`, `YTAUTO_AUTO_PUBLISH`, `YTAUTO_SYNTHETIC`, `YTAUTO_PUBLIC_URL`, `YTAUTO_OAUTH_REDIRECT`, `GROQ_API_KEYS` / `GEMINI_API_KEYS` / `NVIDIA_API_KEYS` / `OPENROUTER_API_KEYS` / `CEREBRAS_API_KEYS`, model overrides, `GROQ_WHISPER_MODEL`, `YOUTUBE_*`, `TELEGRAM_BOT_TOKEN` / `ALLOWED_CHAT_IDS`.

## Auth
When `YTAUTO_PASSWORD` is set, all `/api/*` routes except `/api/login` and `/api/oauth/callback`, plus `/media/*` and `/thumbs/*`, require the `yt_session` cookie (SHA-256 of `ytauto:<password>`, `HttpOnly; SameSite=Lax; Max-Age=30d`, compared timing-safe). `/healthz` and static PWA assets stay public. `YTAUTO_PASSWORD` unset = open.

## API routes
| Method | Path | Notes |
|---|---|---|
| GET | `/healthz` | `{ok, worker}` — no auth |
| POST | `/api/login` | `{password}` → cookie (403 on mismatch) |
| GET | `/api/state` | jobs (100), logs (40), settings (incl. provider list/key count, ffmpeg, scopes, OAuth), quota, latest analytics |
| POST | `/api/settings` | `auto`, `kill`, `daily_cap` 1–6, `threshold` 0–100 (0 honored), `blocked_words`, `region` |
| POST | `/api/upload/init` | `{name, mime, size}` → `{id, chunk_size: 4 MiB}` |
| PUT | `/api/upload/:id?offset=` | append one chunk; offset must equal current size; ≤ 4 MiB; total ≤ declared size |
| POST | `/api/upload/:id/finish` | requires full size; `{topic, notes, duration, width, height, phash}`; phash Hamming ≤ 5 → 409; creates job (analyzed or ingested) |
| GET/DELETE/PATCH | `/api/jobs/:id` | PATCH limits: title 100, description 5000, topic 300, notes 2000, tags 15×50, visibility, publish_at, category_id, playlist_id |
| POST | `/api/jobs/:id/analyze` | `{duration, width, height}`; Shorts if ≤180 s and w ≤ h |
| POST | `/api/jobs/:id/generate` | `{topic?, fresh?}`; cached/raced pack; status `review` (low confidence/blocked) / `generated` / `thumbnailed` / `scheduled` (if `publish_at` set); never downgrades `published` |
| POST | `/api/jobs/:id/thumbnail` | raw JPG/PNG magic-checked, ≤ 2 MB |
| POST | `/api/jobs/:id/schedule` | `{publish_at, visibility, playlist_id}`; rejected 409 once uploaded; clears/restores status when publish_at cleared/set; playlist sanitized `[A-Za-z0-9_-]` |
| POST | `/api/jobs/:id/publish` | checks busy, uploaded, daily cap, quota; worker `upload`; status `scheduled` (publish_at) or `published` |
| POST | `/api/jobs/:id/transcribe` | `{transcript}` manual save, or empty body → Groq Whisper ≤24 MB (`verbose_json` → transcript + auto SRT captions) |
| POST | `/api/jobs/:id/captions` | `{captions, lang}` SRT/VTT text (≤60k, not returned in job payload; `has_captions` flag) |
| GET | `/api/research?region=&q=&remember=1` | YouTube mostPopular + suggestions + word clusters; cached `research:<region>` 6 h; 1 quota unit |
| GET | `/api/analytics` | 28-day channel report per video: views, watch minutes, avg view duration/%, likes, comments, shares, subs; caches `analytics:latest`; returns `{ok:false, needs_scope}` on API errors |
| GET | `/api/oauth/start?scope=all\|analytics\|photos` | redirect to Google consent with offline access; state stored in kv with 15 min expiry |
| GET | `/api/oauth/callback` | exchanges code, stores refresh token + scopes in kv, resets cached access token; public (state-checked) |
| POST | `/api/photos/session` | creates Photos Picker session → `{id, pickerUri, pollingConfig}` |
| GET | `/api/photos/session/:id` | polls session; once `mediaItemsSet`, lists items up to 100 |
| POST | `/api/photos/import` | `{session_id, item_id}` → downloads media (`=dv` video / `=d` image) to `data/media`, creates ingested job |
| GET | `/media/:name`, `/thumbs/:name` | local files, auth required when password set; basename only |
| GET | `*` | static from `public/`, SPA fallback, path-escape guarded (`STATIC + sep`) |

## SQLite schema (`data/ytauto.db`, WAL)
- `jobs` — id, timestamps, filename/stored/mime/size, duration/width/height/is_short, topic/notes, status, title/description/tags_json/variants_json, confidence/provider/model/scored_by/score_reason, thumb, publish_at/visibility/category_id, video_id, error, plus migrated columns `phash`, `transcript`, `playlist_id`, `captions`, `caption_lang`
- `usage` — ts, kind (`upload`/`playlist`/`captions`/`research`/`analytics`/`transcribe`), units, job_id, note; daily totals from UTC midnight
- `kv` — settings defaults, `research:<REGION>`, `ai_cache:<sha256>`, `oauth:refresh_token`, `oauth:scopes`, `oauth:state:<hex>`, `analytics:latest`
- `logs` — ts, job_id, level, msg
- `publicJob` exposes `tags`, `variants`, `is_short`, `quota_units`, `has_captions`, `media_url`, cache-busted `thumb_url` (`/thumbs/<file>?v=<updated>`); hides raw captions. `/thumbs/*` served `private, no-cache`; media `private, max-age=3600`.

## Worker invocation & AI racing
`runWorker(cmd, input, timeoutMs, signal)`: writes input JSON mode `0600` to `data/tmp/`, spawns `YTAUTO_WORKER <cmd> <tmp>` with `Bun.spawn` (piped stdout/stderr, `exited` promise), parses last stdout line, kills on abort/timeout (default 180 s, upload 1 h), removes tmp. `aiCandidates()` round-robins keys across providers (Groq, Gemini, NVIDIA, OpenRouter, Cerebras). `raceGenerate` runs up to 5 candidates in parallel (`Promise.any`), aborts losers on first success, cools a failed batch 60 s, then tries the next key wave. If none succeed, local template worker call. Successful non-local results cached 24 h by `sha256(topic, notes, is_short, research, transcript)`. `pickTitle` scores variants locally (30–70 chars, number, topic words, hook words, punctuation, all-caps penalty). `generateFor` applies threshold + blocked words → `review`, logs provider/model, sets scheduled if `publish_at`. Local quota ledger records upload (1600), playlist (50), captions (400), research (1), analytics (1), transcribe (0), including failed upload attempts.

## OAuth / scopes / analytics
`accessToken()` refreshes via kv refresh token or env; caches access token; stores scopes from token response or `tokeninfo`. Boot hydrates scopes if missing. `YT_SCOPES` = youtube, youtube.force-ssl, youtube.upload; optional extra scopes analytics + photospicker on `/api/oauth/start`. Existing youtube scopes can call Analytics reports (verified live). CTR/impressions are not accepted by the API (`Unknown identifier (impressions)`). Photos Picker requires re-consent with `photospicker.mediaitems.readonly`.

## Auto mode
15 s interval; skips when `auto != 1` or `kill == 1`; one step per tick, `autoBusy`/`busy` guards:
1. oldest `analyzed` → research if region cache stale (failure logged, skipped), then `researched`
2. oldest `researched` → `generateFor`
3. if `YTAUTO_AUTO_PUBLISH=1`: oldest `generated`/`thumbnailed`/`scheduled` with `video_id=''`, `confidence >= threshold`, `error=''` → `publishJob` (no retry loop on error because `publishJob` sets `error`).
Quota: 10,000 units/day UTC; daily upload cap enforced on publish; publish failure notifies Telegram and records error. Kill switch and auto toggle are persisted in kv.

## Gotchas
- `fail(msg, status)` returns `{error}`; UI `api()` throws that message.
- `Bun.serve` top-level catch logs unhandled errors to DB and returns 500.
- Generated thumbnails are stored as `job<id>.jpg|png` in `data/thumbs`.
- `state()` calls `aiCandidates()` each time (cheap).
