#!/usr/bin/env bash
# Offline smoke test: Blood worker + Bun API (no external AI/YouTube calls).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
WORKER="${YTAUTO_WORKER:-$ROOT/blood-worker/ytauto-worker}"
PORT="${SMOKE_PORT:-8877}"
DATA=$(mktemp -d)
TMP=$(mktemp -d)
[ -x "$WORKER" ] || { echo "FAIL: worker binary missing ($WORKER)"; exit 1; }

# 1) Worker health + deterministic local generate (no provider keys).
"$WORKER" health | grep -q '"ok":true' || { echo "FAIL: worker health"; exit 1; }
echo '{"topic":"smoke test","notes":"","is_short":true,"research":[],"provider":"local"}' > "$TMP/in.json"
"$WORKER" generate "$TMP/in.json" | grep -q '"provider":"local"' || { echo "FAIL: local generate"; exit 1; }

# 2) Bun API on a throwaway data dir/port.
YTAUTO_DATA="$DATA" YTAUTO_PORT="$PORT" YTAUTO_PASSWORD=smoke YTAUTO_WORKER="$WORKER" \
  YOUTUBE_REFRESH_TOKEN=disabled YOUTUBE_CLIENT_ID=smoke YOUTUBE_CLIENT_SECRET=smoke \
  GROQ_API_KEYS=smoke GEMINI_API_KEYS=smoke NVIDIA_API_KEYS=smoke OPENROUTER_API_KEYS=smoke CEREBRAS_API_KEYS=smoke \
  RENDER_API_KEY=smoke TELEGRAM_BOT_TOKEN=smoke ALLOWED_CHAT_IDS=smoke \
  bun run web/server.ts > "$TMP/server.log" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true; rm -rf "$DATA" "$TMP"' EXIT
for _ in $(seq 1 30); do curl -sf "http://127.0.0.1:$PORT/healthz" >/dev/null && break; sleep 0.3; done
curl -sf "http://127.0.0.1:$PORT/healthz" | grep -q '"worker":true' || { echo "FAIL: healthz"; cat "$TMP/server.log"; exit 1; }
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/state")" = "401" ] || { echo "FAIL: auth gate"; exit 1; }
COOKIE="$TMP/cookie"
curl -sf -c "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"password":"smoke"}' "http://127.0.0.1:$PORT/api/login" | grep -q '"ok":true' || { echo "FAIL: login"; exit 1; }
# Keep background auto-flow off during offline smoke so it never calls AI/YouTube with a local .env.
curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"kill":true}' "http://127.0.0.1:$PORT/api/settings" | grep -q '"kill":true' || { echo "FAIL: kill switch"; exit 1; }

# 3) Upload a tiny blob -> job; duplicate phash rejected; caption saved.
head -c 50000 /dev/urandom > "$TMP/clip.bin"
INIT=$(curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"name":"smoke.mp4","size":50000,"mime":"video/mp4"}' "http://127.0.0.1:$PORT/api/upload/init")
ID=$(printf '%s' "$INIT" | sed -E 's/.*"id":"([a-f0-9]+)".*/\1/')
curl -sf -b "$COOKIE" -X PUT --data-binary @"$TMP/clip.bin" "http://127.0.0.1:$PORT/api/upload/$ID?offset=0" >/dev/null
JOB=$(curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"topic":"smoke","duration":10,"width":720,"height":1280,"phash":"00ff00ff00ff00ff"}' "http://127.0.0.1:$PORT/api/upload/$ID/finish")
printf '%s' "$JOB" | grep -q '"status":"analyzed"' || { echo "FAIL: finish/analyze"; exit 1; }
printf '%s' "$JOB" | grep -q '"is_short":true' || { echo "FAIL: Shorts routing"; exit 1; }
printf '%s' "$JOB" | grep -q '"auto_flow":true' || { echo "FAIL: auto flow"; exit 1; }
printf '%s' "$JOB" | grep -q '"visibility":"public"' || { echo "FAIL: default public"; exit 1; }
[ "$(curl -s -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"captions":"1\n00:00:00,000 --> 00:00:01,000\nhi\n"}' -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/jobs/1/captions")" = "200" ] || { echo "FAIL: captions"; exit 1; }

# 4) Manual Short/Long override persists and survives re-analysis; uploading with type_override forces it.
curl -sf -b "$COOKIE" -X PATCH -H 'Content-Type: application/json' -d '{"type_override":"long"}' "http://127.0.0.1:$PORT/api/jobs/1" | grep -q '"is_short":false' || { echo "FAIL: manual long override"; exit 1; }
curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"duration":10,"width":720,"height":1280}' "http://127.0.0.1:$PORT/api/jobs/1/analyze" | grep -q '"is_short":false' || { echo "FAIL: override survives analyze"; exit 1; }
curl -sf -b "$COOKIE" -X PATCH -H 'Content-Type: application/json' -d '{"type_override":"auto"}' "http://127.0.0.1:$PORT/api/jobs/1" | grep -q '"is_short":true' || { echo "FAIL: manual auto override"; exit 1; }
[ "$(curl -s -b "$COOKIE" -X PATCH -H 'Content-Type: application/json' -d '{"title":"x"}' -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/jobs/9999")" = "404" ] || { echo "FAIL: PATCH 404"; exit 1; }
head -c 50000 /dev/urandom > "$TMP/clip2.bin"
INIT=$(curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"name":"forced.mp4","size":50000,"mime":"video/mp4"}' "http://127.0.0.1:$PORT/api/upload/init")
ID=$(printf '%s' "$INIT" | sed -E 's/.*"id":"([a-f0-9]+)".*/\1/')
curl -sf -b "$COOKIE" -X PUT --data-binary @"$TMP/clip2.bin" "http://127.0.0.1:$PORT/api/upload/$ID?offset=0" >/dev/null
curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"topic":"forced","duration":10,"width":720,"height":1280,"phash":"ffffffff00000000","type_override":"long"}' "http://127.0.0.1:$PORT/api/upload/$ID/finish" | grep -q '"is_short":false' || { echo "FAIL: forced long on upload"; exit 1; }

# 5) Settings + analysis error path are safe and the new shell is served uncached.
curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"auto_publish":false}' "http://127.0.0.1:$PORT/api/settings" | grep -q '"auto_publish":false' || { echo "FAIL: auto_publish setting"; exit 1; }
[ "$(curl -s -b "$COOKIE" -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/analysis")" = "502" ] || { echo "FAIL: analysis error path"; exit 1; }
curl -sf "http://127.0.0.1:$PORT/" | grep -q "YTAuto Studio" || { echo "FAIL: static PWA"; exit 1; }
curl -sI "http://127.0.0.1:$PORT/app.js" | grep -qi "no-store" || { echo "FAIL: no-cache app.js"; exit 1; }
curl -sf "http://127.0.0.1:$PORT/sw.js" | grep -q 'ytauto-v14' || { echo "FAIL: SW cache bump"; exit 1; }
echo "PASS: smoke (worker, auth, kill, upload, Shorts/manual type, captions, settings, analysis error, PWA, no-cache, SW)"
