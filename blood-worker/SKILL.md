# blood-worker — YTAuto Blood module

Blood 0.0.23 worker binary (`ytbot.main` → `ytauto-worker`). Invoked by the Bun server; reads one JSON file path argument, prints one JSON object to stdout, exits 0 on ok / 1 on handled failure. Built binary is gitignored (`blood-worker/ytauto-worker`), rebuild after edits.

## Files
- `package.blood` — package `ytbot`, entry `ytbot.main`, `http` dep + grants
- `main.blood` — `main`, `GenInput`/`UpInput` structs, `generate` (AI router + local template), `upload_job`, `add_to_playlist`, `upload_caption`
- `upload.blood` — OAuth refresh, resumable 8 MiB upload, `publishAt`, thumbnail, `sanitize_yt`
- `pack.blood` — `PackMeta`, deterministic template pack fallback
- `checks.blood` — YouTube limits/rules, `form_encode`
- `config.blood` — env/.env setting loaders (`YOUTUBE_*`, `.env` fallback)
- `store.blood` — `upload_state.json` per pack under `output/<stem>/`
- `util.blood` — text/slug/env helpers

## Commands
```bash
blood check
blood build --release -o ytauto-worker
./ytauto-worker health
./ytauto-worker generate input.json   # {topic, notes, is_short, research[], transcript, provider?, api_key?, api_url?, api_model?}
./ytauto-worker upload input.json     # {stem, video, thumb, title, description, tags, category_id, privacy, publish_at, playlist_id, captions, caption_lang, refresh_token, self_declared_made_for_kids, contains_synthetic_media}
```

## AI generation
- Forced single-provider mode (used by Bun's key-pool racer): `provider` non-empty and not `"local"` → calls `api_url` with `api_model` and `api_key`; failure returns `{ok:false, error:"provider failed"}`. Provider `"local"` returns the deterministic template pack immediately.
- Standalone sequential fallback (when no `provider` is passed): Groq → Gemini → NVIDIA → OpenRouter → Cerebras → local template (`provider:"local"`, confidence 55). Only the first key in each env list is used in this mode; Bun handles multi-key racing.
- Defaults: Groq `openai/gpt-oss-120b`, Gemini `gemini-3.5-flash-lite`, NVIDIA `nvidia/nemotron-3-ultra-550b-a55b`, OpenRouter `z-ai/glm-5.3:free`, Cerebras `gpt-oss-120b`.
- Prompt includes topic, format, notes, transcript excerpt (up to 2500 chars from Bun), and trending reference titles. Response is parsed as JSON keys `titles[]`, `description`, `tags[]`, `confidence`.
- `health` returns `{ok, providers:[groq, gemini, nvidia, openrouter, cerebras]}`.

## Upload
`upload_job` gets a Google access token (uses `UpInput.refresh_token` when present, else env refresh token), uploads video resumably (8 MiB chunks, 308 = continue), sets `publishAt` (private + scheduled when present), strips `<`/`>` from title/description, sets thumbnail if provided, optionally inserts into `playlist_id` (50 units, failure logged via `playlist_ok:false`) and uploads `captions` multipart SRT/VTT (400 units, `caption_ok`). Video is never re-encoded. Errors are written to `output/<stem>/upload_error.txt`.

## Blood 0.0.23 quirks
- No `let mut`: bindings are immutable; build new values (`set_header` chains, `Vec.push`, rebind with `let x: T = ...`).
- No `upload.` / `util.` prefix inside the same namespace `ytbot`: all files share one namespace; call functions directly.
- No `Vec<str>.join` and no escaped quotes inside `${...}` interpolation; build JSON/strings with plain concatenation or intermediate bindings.
- `http.ClientRequest` is consumed by `with_header`/`with_bytes_body`; helpers return the new request.
- `resp.json<T>()` / `std.json.decode<T>()` need `@derive(std.Json)` structs; missing fields fail, defaults only apply for omitted fields.
- `provide { std.sys.Host, http.DnsLookup, http.ClientFetch(...) }` wraps `main`; capabilities are enforced by compiler grants; `fails` lists must cover every propagated error.
- `dbg` is stripped in release builds (benign warning).
