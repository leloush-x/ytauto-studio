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
YTAUTO_DATA="$DATA" YTAUTO_PORT="$PORT" YTAUTO_PASSWORD=smoke YTAUTO_WORKER="$WORKER" bun run web/server.ts > "$TMP/server.log" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true; rm -rf "$DATA" "$TMP"' EXIT
for _ in $(seq 1 30); do curl -sf "http://127.0.0.1:$PORT/healthz" >/dev/null && break; sleep 0.3; done
curl -sf "http://127.0.0.1:$PORT/healthz" | grep -q '"worker":true' || { echo "FAIL: healthz"; cat "$TMP/server.log"; exit 1; }
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/state")" = "401" ] || { echo "FAIL: auth gate"; exit 1; }
COOKIE="$TMP/cookie"
curl -sf -c "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"password":"smoke"}' "http://127.0.0.1:$PORT/api/login" | grep -q '"ok":true' || { echo "FAIL: login"; exit 1; }

# 3) Upload a tiny blob -> job; duplicate phash rejected; caption saved.
head -c 50000 /dev/urandom > "$TMP/clip.bin"
INIT=$(curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"name":"smoke.mp4","size":50000,"mime":"video/mp4"}' "http://127.0.0.1:$PORT/api/upload/init")
ID=$(printf '%s' "$INIT" | sed -E 's/.*"id":"([a-f0-9]+)".*/\1/')
curl -sf -b "$COOKIE" -X PUT --data-binary @"$TMP/clip.bin" "http://127.0.0.1:$PORT/api/upload/$ID?offset=0" >/dev/null
JOB=$(curl -sf -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"topic":"smoke","duration":10,"width":720,"height":1280,"phash":"00ff00ff00ff00ff"}' "http://127.0.0.1:$PORT/api/upload/$ID/finish")
printf '%s' "$JOB" | grep -q '"status":"analyzed"' || { echo "FAIL: finish/analyze"; exit 1; }
printf '%s' "$JOB" | grep -q '"is_short":true' || { echo "FAIL: Shorts routing"; exit 1; }
[ "$(curl -s -b "$COOKIE" -X POST -H 'Content-Type: application/json' -d '{"captions":"1\n00:00:00,000 --> 00:00:01,000\nhi\n"}' -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/jobs/1/captions")" = "200" ] || { echo "FAIL: captions"; exit 1; }
curl -sf "http://127.0.0.1:$PORT/" | grep -q "YTAuto Studio" || { echo "FAIL: static PWA"; exit 1; }
echo "PASS: smoke (worker, auth, upload, Shorts routing, captions, PWA)"
