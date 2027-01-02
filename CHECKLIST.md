# YTAuto Studio — working checklist

_Updated: 2026-01-02. Uncommitted / unpushed — waiting for user OK before commit, push, deploy._

## Requested scope
- [x] Clean channel dashboard (avatar/title/actions, auto-publish pill, quota meter, stats; channel identity separated from studio brand)
- [x] Dark / Light / Auto theme with persisted preference and reduced-motion support
- [x] AMOLED black dark theme (`#000000` base) with neutral surfaces and saturated crimson/orange accents; no purple
- [x] Manual Shorts vs Long-video override (upload form + per-job, persisted via `type_override`)
- [x] Full channel analytics desk: 6 headline stats, operating metrics strip, 28-day views chart with daily/peak/active stats, upload cadence, format mix, top videos
- [x] Per-video desk: sortable compact table/list, retention curve, 8 per-video metrics, empty/pending fallbacks
- [x] Diagnostics + grounded AI content-coach insights (cached, regenerate, disclaimer)
- [x] Research desk: sortable trending table/grid, retractable keyword clusters & search suggestions, persisted view/sort
- [x] Auto upload flow: browser metadata + phash, chunk progress/speed/ETA, multi-file queue, 5-frame cover picker, automatic best-cover pick, background AI metadata → public publish (blocked words still pause for review)
- [x] Retractable sortable table/grid options for videos and research lists, persisted preferences, responsive mobile layouts
- [x] Thumbnail reliability: versioned cover URLs, no-cache cover serving, automatic backfill for earlier jobs missing covers, 5-frame picker refreshes preview
- [x] Brand logo uses supplied flame-head art with lightweight animated WebM + WebP fallback; channel avatar shown separately in hero
- [x] PWA shell + service worker cache `ytauto-v14`; no-cache headers for html/js/css/sw
- [x] Tests: bun build, offline smoke suite, Playwright mocked-API suite + screenshots, contrast audit
- [x] Docs updated; report and wait for explicit user OK before commit/push/deploy

## Approach
- Stack unchanged: Bun web (`web/server.ts`) + Blood worker + SQLite kv. No new runtime dependencies/infra. Backend uses Bun-native `Bun.serve`, `Bun.spawn`, `Bun.file`, `Bun.write`, `Bun.CryptoHasher`, `bun:sqlite`.
- Frontend: 4 views (Home, Analytics, Research, Settings), token-based themes, sticky topbar + mobile bottom nav.
  Home cards/table toggle, Analytics list/table toggle, Research table/grid toggle, sort selects via localStorage.
- Server: `publicJob()` emits cache-busted `/thumbs/<name>?v=<updated>`; cover files served `private, no-cache`; media keeps `max-age=3600`.
- Upload: sequential multi-file queue, XHR chunk progress with speed/ETA, in-browser meta/phash, auto best-cover from 5 frames; job card keeps picker for manual changes.
- Cover backfill: frontend extracts frames for older jobs missing covers, sequential with in-memory guard, skips pending frame extraction.
- Identity: topbar always shows studio mark; hero shows channel avatar via `/api/channel/asset/avatar` with neutral fallback `/channel-avatar.svg`.
- Tests: local server with isolated data dir (`/tmp/opencode/ui-data`) + dummy secrets; route-mocked Playwright + screenshots in `/tmp/opencode/shots`.

## Tests run (2026-01-02)
- `node --check public/app.js` → OK.
- `bun build web/server.ts --target=bun` → OK.
- `bash tests/smoke.sh` → `PASS: smoke (worker, auth, kill, upload, Shorts/manual type, captions, settings, analysis error, PWA, no-cache, SW)`.
- Playwright (`/tmp/opencode/ui-test.mjs`) → **163/163 assertions PASS**, 0 console/page errors:
  - Home light/dark: channel identity separated, 5 jobs with covers (only ingesting job placeholder), upload segmented control, Home table/row expand-retract/sort, job details/variants/save/copy/delete, 5-frame picker + cover URL cache-bust + preview sync, upload flow with forced Shorts + queue done state + auto cover, overflow/contrast.
  - Theme/Analytics: Auto/Light/Dark cycle, token contrast audit both themes, overview stats/metrics/chart, video table sort/toggle/retention, diagnostics, AI coach cached/regenerate/zero-data/error states.
  - Research: sortable table, grid toggle, retractable sections, query params.
  - Settings, empty queue, login (401/wrong/correct + login logo), reduced motion logo, desktop 1440 + mobile 390/360 overflow.
- Visual inspection: light/dark Home, job details, upload card, Home table, Analytics overview/videos/coach, Research, Settings, mobile, login. No overlap/clipping; contrast pairs ≥ 4.5 verified for both palette sets (dark base `#000000`, light base `#f4f5f7`).

## Bugs found / fixed in this pass
- Stale thumbnails after changing cover: versioned thumb URLs + `no-cache` on `/thumbs`; picker and upload update preview.
- Earlier jobs missing generated covers: auto-backfill sequential extraction; placeholders only for truly ingest-only jobs.
- Site logo merged visually with channel identity: topbar keeps studio mark, hero shows channel avatar; placeholder avatar no longer purple.
- Purple/violet accents removed from tokens and placeholder art; long-form badge uses amber token.
- Analytics looked sparse: added operating metrics strip, chart summary stats, jump link to video desk; widened desktop video table/retention layout.
- Upload feedback was single-shot: added per-file queue rows with progress/speed/ETA and completion states.
- Section/row table controls added for Home videos, Analytics videos, Research trending; preferences persisted.
- SW cache bumped to `ytauto-v14`; shell includes logo WebM/WebP and channel avatar placeholder.

## Notes / remaining external items
- Live channel daily upload cap (8/Pacific day) / verification: user-side YouTube Studio → Settings → Channel → Feature eligibility, or wait 24h. Not fixable in code.
- Analytics API recent rows/retention curves can lag for fresh uploads; UI shows pending/empty states gracefully.
- No test videos uploaded to the live channel; live Render still runs old commit `136b793` until user approves push.
- `.env` / `/home/youtube-automation/.env` secrets never printed or committed; smoke test overrides all secrets with dummies and enables kill switch.
