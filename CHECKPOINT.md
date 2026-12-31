# CHECKPOINT — YTAuto build tracker

_Last updated: 2026-12-31 (post full-build verification)_

## What this is
Self-hosted YouTube automation studio for **Cutie Explaines**: an installable Minecraft-styled PWA uploads a video, a Blood worker races free AI providers to write the title/description/tags, and uploads resumably to YouTube (optional `publishAt`, playlist, captions). Target host: Wispbyte free (Bun web + Blood worker binary).

## Stack
- **Blood 0.0.23 worker** — `blood-worker/`, builds `ytbot.main` → `ytauto-worker` (`health` / `generate` / `upload`). AI router, YouTube OAuth refresh, resumable upload, thumbnail, playlist, captions.
- **Bun 1.5 web** — `web/server.ts`: static PWA, JSON API, SQLite, async auto-mode tick, parallel key-pool racing, OAuth/Analytics/Photos Picker proxy, Whisper/SRT.
- **SQLite** — `data/ytauto.db` (WAL): `jobs`, `usage`, `kv`, `logs`.
- **Local files** — `data/media`, `data/uploads`, `data/thumbs`, `data/tmp` (worker secrets written mode 600 and deleted).
- **PWA** — `public/` (manifest, service worker cache `ytauto-v3`, share target, PNG/SVG icons, install button).
- **Tests** — `tests/smoke.sh` (offline worker + API smoke), `blood check`, live provider/transcript/analytics checks.

## Env vars
| Key | Purpose |
|---|---|
| `YTAUTO_HOST` / `HOST` | Bind host (default `0.0.0.0`) |
| `YTAUTO_PORT` / `PORT` | HTTP port (default 8787) |
| `YTAUTO_DATA` | Data dir (default `./data`) |
| `YTAUTO_PASSWORD` | Enables cookie login on `/api/*`, `/media/*`, `/thumbs/*`; unset = open |
| `YTAUTO_ENV` | Extra env file path (loaded after process env, before project `.env`) |
| `YTAUTO_WORKER` | Worker binary path (default `blood-worker/ytauto-worker`) |
| `YTAUTO_PUBLIC_URL` / `YTAUTO_OAUTH_REDIRECT` | Public origin / OAuth callback override |
| `YTAUTO_AUTO_PUBLISH` | `1` lets auto mode publish above-threshold, error-free jobs |
| `YTAUTO_SYNTHETIC` | `1` sets `containsSyntheticMedia` on uploads |
| `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` / `YOUTUBE_REFRESH_TOKEN` | Google OAuth (reconnected token stored in SQLite kv) |
| `GROQ_API_KEYS` / `GEMINI_API_KEYS` / `NVIDIA_API_KEYS` / `OPENROUTER_API_KEYS` / `CEREBRAS_API_KEYS` | Comma-separated key pools; raced in parallel |
| `GROQ_MODEL` / `GEMINI_MODEL` / `NVIDIA_MODEL` / `OPENROUTER_MODEL` / `CEREBRAS_MODEL` | Model overrides |
| `GROQ_WHISPER_MODEL` | Whisper model (default `whisper-large-v3-turbo`) |
| `TELEGRAM_BOT_TOKEN` / `ALLOWED_CHAT_IDS` | Optional Telegram notifications (existing bot `@Hisoka_Xrobot`) |

## Request / feature log
| Request / feature | Status | Notes |
|---|---|---|
| Build full YTAuto website (Blood + Bun, autonomous) | done | PWA + Bun API + Blood worker built and tested; see pending external items below |
| Blood backend (not Python) | done | Python drafts removed; Blood worker + Bun web |
| Lightweight / Wispbyte target | done (code) / deploy pending | 512 MB RAM / 1 GB disk notes; R2/B2 offload pending; deploy needs panel access |
| Env for host/port/keys/OAuth | done | Panel env wins; `YTAUTO_ENV` → project `.env` → bot `.env`; data/worker paths resolved after env load; `start.sh` |
| Modular + async Bun web | done | Single Bun process, async routes, background auto tick, Blood subprocess jobs with abort |
| Free AI providers + model defaults | done | Live 2026-12-31: Groq `openai/gpt-oss-120b`, Gemini `gemini-3.5-flash-lite`, NVIDIA `nvidia/nemotron-3-ultra-550b-a55b`, OpenRouter `z-ai/glm-5.3:free` (free, sometimes 429), Cerebras `gpt-oss-120b` (no key configured) |
| Multiple AI suppliers + key pooling + fastest response | done | 10 keys across 4 providers; first wave races ≤5 Blood processes, `Promise.any` winner kills losers, failed batch cooled 60 s, backup key waves, local fallback |
| CP0 env/auth/state | done | Cookie login, `/api/state`, `/healthz`; login route public; media/thumbs also protected when password set |
| CP1 installable PWA + share target + chunk upload | done | 4 MiB chunks, full-size check on finish, PNG+SVG icons, SW v3; share target no metadata until app opens (documented) |
| CP2 Blood AI router + caching + scoring | done | Provider race, 24 h SQLite cache, heuristic second-pass scorer (`scored_by: heuristic-v1`), logs provider/model; separate LLM judge not used (heuristic substitute) |
| CP3 thumbnails | done | Browser picks best of 4 frames (edge energy + contrast + saturation), optional title overlay, manual JPG/PNG ≤ 2 MB |
| CP4 auto mode + guardrails | done | `ingested→analyzed→researched→generated→thumbnailed→scheduled→published` + `review`; threshold, blocked words, daily cap, quota ledger, kill switch; scheduled jobs are publish candidates, regeneration can demote to review |
| CP5 YouTube resumable upload + publishAt + playlist + captions | done (pending live upload) | 8 MiB resumable, thumbnail, `publishAt`, playlist (+50 units, failure logged), captions (+400 units, failure logged); schedule locked after upload |
| CP6 research engine | done | YouTube mostPopular + suggestions + word clusters, 6 h cache per region; 1 quota unit |
| Transcript (Whisper via Groq) | done — live verified | Synthetic flite WAV transcribed live (text + auto SRT); manual paste works; direct upload capped at 24 MB |
| Feedback: YouTube Analytics API | done — live verified | User enabled API; `/api/analytics` returns `ok:true` with existing youtube scopes, 0 rows (no views yet). CTR/impressions rejected by API (`Unknown identifier (impressions)`); retention shown via `averageViewPercentage` |
| "Update i enabled analytics" | done | Checked live after enable; fixed scope readiness display, boot scope hydration, error hint when API disabled |
| OAuth reconnect flow (analytics + Photos scopes) | done (flow) / Photos reconsent pending | `/api/oauth/start?scope=all`, `/api/oauth/callback` stores token/scopes in kv; existing token lacks `photospicker.mediaitems.readonly` |
| Google Photos Picker import | done (pending live scope) | Session create/poll/list/import coded; currently returns expected `insufficient authentication scopes` until user reconnects Google with Photos scope |
| Duplicate detection (perceptual hash) | done | 16×16 aHash on upload; Hamming ≤ 5 rejected 409 |
| Per-video quota ledger | done | `quota_units` per job; `usage` table + daily meter; upload 1600, playlist 50, captions 400, research 1 |
| Telegram notify | done | Ingest, publish/schedule, upload failure |
| Ops dashboard / logs / analytics table | done | Activity log, status badges, settings, analytics table with reconnect/error states |
| Hardening / review fixes | done | Threshold 0 honored; incomplete upload rejected; upload schedule locked after upload; path-escape guard; worker key/refresh-token temp file mode 600; playlist IDs sanitized; schedule clear restores pre-schedule status |
| Per-module SKILL.md | done | `blood-worker/SKILL.md`, `web/SKILL.md`, `public/SKILL.md` (updated to match code) |
| Tests / checkpoints / commits | done | `blood check` ok, release build ok, `tests/smoke.sh` PASS, live provider/analytics/Whisper checks; git commits + tags CP0–CP6 |
| "Complete the full job pls" | done (code/tests/docs/commits) | External pending items listed below cannot be completed from this environment |
| Wispbyte deploy | pending (external) | Needs Wispbyte login/panel env + public OAuth redirect URI |
| Google Photos reconsent | pending (user action) | Open `/api/oauth/start?scope=all` in deployed UI |
| Live YouTube upload test | pending (optional, quota/user content) | Not run to avoid uploading unowned/test content and spending quota |
| R2 / B2 media offload | pending | Needed for 1 GB Wispbyte disk on large videos |
| ffmpeg/ffprobe transcode/audio extraction | pending | Not installed; browser metadata/frames fallback; Whisper capped at 24 MB |
| Cloudflare Pages split frontend | optional | Same PWA can be served by Bun directly |

## Verified in this session
- `blood check` passes; `blood build --release -o ytauto-worker` succeeds (1.68 MB, benign `dbg` stripped warning).
- `tests/smoke.sh` PASS: worker health/local generate, auth gate 401/login, upload + Shorts routing, captions, PWA HTML.
- Live Bun API checks (test data dir `/tmp/ytauto-test3`, password `testpw`): settings threshold 0 persists; incomplete upload → 400; media 401 without cookie / 200 with cookie; traversal → 404; upload+phash duplicate → 409; generate live race Groq `openai/gpt-oss-120b` ~6.5 s with heuristic title; blocked word on scheduled job → review; cached regen restores scheduled; clearing schedule restores generated; captions saved; analytics `ok:true` rows `[]`; Photos session returns expected scope error; OAuth start 302 with all scopes (client_id/state redacted); static `/`, `app.js`, `styles.css`, manifest, SW, icons 200.
- Live Whisper: flite synthetic WAV 88 KB → transcript text + `has_captions:true`.
- Live AI pool state: providers `groq, gemini, nvidia, openrouter`, 10 keys; `has_youtube:true`, `analytics ready:true`, `photos scope:false`, `worker_ready:true`.
- `node --check public/app.js` OK; `bun build web/server.ts --target=bun` bundles OK.

## How to run locally
```bash
# 1. Build the Blood worker
cd blood-worker && blood check && blood build --release -o ytauto-worker && cd ..
# 2. Configure
cp .env.example .env   # fill keys; process/panel env wins over .env
chmod 600 .env
# 3. Start
./start.sh             # or: PORT=8787 bun run web/server.ts
./tests/smoke.sh       # offline smoke test
```
Open `http://localhost:8787`.

## Wispbyte deploy checklist
- Build `blood-worker/ytauto-worker` (Linux x86_64) and ship repo + binary.
- Start command: `bun run web/server.ts` (reads `$PORT`, binds `0.0.0.0`).
- Set panel env vars; set `YTAUTO_PASSWORD`, `YTAUTO_PUBLIC_URL`, `YTAUTO_OAUTH_REDIRECT` if needed.
- Register `https://<domain>/api/oauth/callback` as an authorized redirect URI in Google Cloud.
- Disk is ~1 GB: media stays in `data/media`; delete old jobs or move to R2/B2 (pending).
- Log into Wispbyte panel every 14 days to keep the free server alive.

## Security / policy notes
- `.env` holds live provider keys and OAuth secrets — chmod 600, never commit (`.gitignore`).
- All `/api/*` (except login/OAuth callback), `/media/*`, `/thumbs/*` require the session cookie when `YTAUTO_PASSWORD` is set; `/healthz` and PWA shell stay public.
- Worker input files contain API keys/refresh token: written under `data/tmp` with mode 600, removed after each call; keys are never logged.
- Upload failures still consume the local quota ledger entry (attempted upload); YouTube only counts accepted API calls.
- Unaudited Google Cloud projects upload as private; request audit before public auto-publish.
- Never upload content you do not own; set `YTAUTO_SYNTHETIC=1` for altered/synthetic media.
