# AGENTS.md — SuperTuxKart WASM / Discord Activity Fork

This repository is a fork of **SuperTuxKart** (branch `wasm`, originally based on upstream [PR #5106](https://github.com/supertuxkart/stk-code/pull/5106) by `ading2210`) **dedicated exclusively to running SuperTuxKart as a Discord Activity** (WASM browser client hosted on Cloudflare Workers + headless `-DSERVER_ONLY=ON` gameserver behind the Rust gateway).

- **Scope & Freedom to Modify:** This fork will **never** be compiled as a standard desktop client and does **not** need upstream/desktop backwards compatibility. Only the **WASM client** and **headless gameserver** matter — we are free to modify STK's C++ code, GUI `.stkgui` screens, and network protocols directly to deliver the best Discord Activity experience.

---

## Development & CI Preferences

- **Defer full validation to CI:** GitHub Actions (`.github/workflows/wasm.yml`) runs all JS/Worker unit tests (`node --test wasm/web/tests/*.test.mjs`), builds/caches the WASM binary and asset bundles, and deploys to Cloudflare Workers on pushes to `wasm`.
- **Targeted local tests are fine:** When changing JS/Worker logic, running the specific relevant test file locally (e.g. `node --test wasm/web/tests/telemetry.test.mjs`) before committing is encouraged, then commit and push so CI validates the full suite and deploys.
- **Native `.stkgui` UI strictly preferred over HTML/CSS overlays:** Build in-game UI natively in SuperTuxKart's `.stkgui` screens/dialogs rather than HTML/CSS hacks on top of the canvas, which look out of place. The current HTML landing page (`wasm/web/index.html`) is temporary. `.stkgui` files are split into a lightweight overlay (`data_gui.tar.gz`) and are not affected by long asset-packing CI times.
- **Keep `-sASSERTIONS=1` enabled for now:** We actively debug using the deployed production build; do not strip Emscripten assertions until the Discord Activity port is stable.
- **CI build times:** Routine CI builds (both web-only and C++/WASM rebuilds) are fast enough not to worry about — only full asset repacks take ~1 hour, and those rarely happen anyway because `stk-assets` is not vendored here and GUI files (`data/gui/**`) are packed separately into `data_gui.tar.gz`. Still avoid pushing while a cold asset repack is running because `concurrency: cancel-in-progress: true` cancels the run and skips `Post Cache` saves.
- **Keep credits intact:** Always preserve attribution/links to **SuperTuxKart** and **ading2210** (original WASM port & PR #5106) in the launcher UI.

---

## Critical Technical Constraints (Do Not Regress)

1. **Single-threaded WASM only (NO `-pthread` / NO `SharedArrayBuffer`):**
   - Discord's Activity iframe (`discordsays.com`) is **not** cross-origin isolated (`crossOriginIsolated: false`, `SharedArrayBuffer: false`), even when our origin sends COOP/COEP headers.
   - Do **not** re-introduce `-pthread`, `-sPTHREAD_POOL_SIZE*`, `-sPROXY_TO_PTHREAD`, or `supertuxkart.worker.js`.
   - `CMakeLists.txt` and `wasm/build_deps.sh` (including OpenSSL `no-threads`) must stay single-threaded.
   - Single-player background threads are disabled/inlined under `__EMSCRIPTEN__` in:
     - `src/graphics/sp/sp_texture_manager.cpp` (inline texture loading)
     - `src/audio/sfx_manager.cpp` (no audio thread on Emscripten)
     - `src/addons/news_manager.cpp` (no news download thread on Emscripten)
     - `src/online/request_manager.cpp` (no HTTP request thread on Emscripten)

2. **Main-thread GLES2 / WebGL2 rendering:**
   - STK renders via Irrlicht → SDL2 → Emscripten EGL/WebGL2 on the browser main thread.
   - `USE_GLES2=1` must remain forced on in `CMakeLists.txt`; the generic `UNIX` block is explicitly guarded to exclude `EMSCRIPTEN` (since Emscripten sets `UNIX=1`).

3. **Emscripten `Module` hooks must be defined BEFORE `supertuxkart.js` loads:**
   - With `-sASSERTIONS=1`, Emscripten defines poisoned getter traps on unexported `Module` properties (`print`, `printErr`) that immediately call `abort()` if read.
   - `wasm/web/index.html` pre-defines `Module.print`, `Module.printErr`, `Module.onAbort`, and an early `window` error listener *before* `<script src="/game/supertuxkart.js">` loads.
   - `wasm/web/telemetry.js` must always check `Object.getOwnPropertyDescriptor()` and never invoke accessor getters on `Module`.

4. **Strict Discord CSP (no external CDNs / safe external links):**
   - All frontend JS dependencies (`pako`, `js-untar`, `@discord/embedded-app-sdk`) are vendored under `wasm/web/vendor/`.
   - All dynamic endpoints (`/api/token`, `/api/telemetry`) must remain same-origin on the Cloudflare Worker.
   - External links in `wasm/web/index.html` are routed through `discordSdk.commands.openExternalLink()` when running inside Discord.

5. **Asset packing requires `bsdextrautils` (`hexdump`):**
   - `android/generate_assets.sh` converts opaque `.png` textures to `.jpg` and patches `.spm`/`.b3d` binary meshes in-place using `hexdump`. Never remove `bsdextrautils` from `wasm/docker/Dockerfile`, or models will render white/untextured.
   - Note: `sed: couldn't open file asm/web/game/...` during `Generate files list` in `android/generate_assets.sh` only affects Android's `files.txt` (which is excluded from the WASM tarballs) and is harmless.

6. **Cloudflare Workers Static Assets 25 MiB per-file limit:**
   - Asset tarballs are split into 20 MB chunks. Keep an eye on `supertuxkart.wasm` (~15 MiB) so it stays under 25 MiB.

7. **Centralized C++ ↔ JS interop & fail-fast Emscripten JS patching:**
   - All C++ → JS `EM_ASM*` calls in `src/` live exclusively in `src/utils/wasm_bridge.{hpp,cpp}` and talk to the unified `globalThis.stkRuntime` namespace (with fallbacks to legacy `globalThis.stk*` properties). Do not scatter new `EM_ASM*` blocks across UI, gameplay, or online files (`lib/enet/unix.c` and `EMSCRIPTEN_KEEPALIVE` entrypoints are the only other Emscripten interop boundaries).
   - Reuse `src/utils/simple_json.{hpp,cpp}` (`SimpleJson::escape` / `extract*`) instead of adding local JSON helpers.
   - `wasm/patch_js.py` applies `wasm/fragments/` in deterministic sorted order and fails fast on unmatched regexes or unknown modes.

---

## Telemetry & Observability (High Priority During Development)

Rich, fail-open telemetry is essential for debugging Discord Activity sessions that cannot be easily inspected locally:

- **Client collector (`wasm/web/telemetry.js`, wired in `index.html` + `wasm/web/launcher/diagnostics.js`):**
  - Captures early window errors, `Module.print`/`printErr`/`onAbort`, `console.*`, `window.onerror`, `unhandledrejection`, `webglcontextcreationerror`, `webglcontextlost`/`restored`, and a 20 s startup watchdog if `globalThis.ready` stalls.
  - Emits an immediate `[env]` diagnostic snapshot on load (Discord iframe detection, `crossOriginIsolated`, `SharedArrayBuffer`, CPU/RAM/viewport/DPR, offscreen WebGL2/renderer probe, storage quota, `is_mobile`, `recommended_quality`) and `[lifecycle]` timing events across startup, asset download/cache/unpack, and engine launch.
  - Fatal errors and aborts flush **immediately** via `navigator.sendBeacon` (fallback `fetch(..., {keepalive: true})`). Everything is fail-open and must never break game startup.
- **Ingest route (`wasm/worker/routes/telemetry.mjs` at `POST /api/telemetry`):**
  - Validates/clamps batches and writes to Cloudflare **Analytics Engine** (`stk_wasm_telemetry`, binding `TELEMETRY`) and **Workers Logs** (`observability.enabled: true`).
  - Tail live sessions from `wasm/`: `npx wrangler tail`.

---

## Repository Map (WASM / Discord Activity Parts)

- **Frontend launcher (`wasm/web/`):**
  - `index.html`, `launcher.css` — Pre-load `Module` telemetry hooks + responsive SuperTuxKart-styled launcher shell (quality picker, progress bar, PiP/transition overlays, credits).
  - `script.js` — Thin bootstrap entrypoint wiring the modular launcher controllers under `wasm/web/launcher/`:
    - `store.js` (state & selectors), `view.js` (DOM rendering & modals), `diagnostics.js` (telemetry & motion-sensor probe), `idb-cache.js` (IndexedDB split-asset caching & IDBFS `/home` sync), `popout-tracker.js` (Discord pop-out resume), `race-transition.js` (loading/PiP transitions), `discord-boot.js` (Discord SDK auth, launch context, LAN bridge), `prepare-launch.js` (pre-download & WASM launch lifecycle), `runtime-bridges.js` (Emscripten loader & `globalThis.stkRuntime` facade).
  - Feature bridges: `discord-activity.js`, `discord-profile.js`, `discord-avatars.js`, `discord-presence.js`, `discord-share.js`, `lan-bridge.js`, `time-trials.js`, `achievements.js`, `telemetry.js`, `perf-telemetry.js`, `viewport.js`, `motion-sensors.js`, `keyboard-layout.js`, `asset-loader.js`.
  - `tests/*.test.mjs` — Node built-in test runner (`node --test`) unit tests covering the Worker, launcher modules, Discord auth/avatars, Time Trials, Daily challenges, achievements, telemetry, viewport, and `patch_js.py`.
- **Cloudflare Worker (`wasm/worker/`):**
  - `index.mjs` — HTTP router & scheduled cron dispatcher (`wasm/wrangler.jsonc` configures Static Assets `./web`, D1, R2, Analytics Engine, and Observability).
  - `lib/` — Shared utilities (`http.mjs`, `jwt.mjs`, `auth.mjs`, `discord-api.mjs`, `discord-verify.mjs`, `tracks.mjs`).
  - `db/` — Shared D1 helpers (`users.mjs`, `member-verification.mjs`).
  - `domains/` — Domain logic organized by feature: `achievements/` (`catalog`, `store`, `stats`, `recorders`, `ui`), `daily/` (`schedule`, `leaderboard-db`, `leaderboard-stats`, `leaderboard-ui`), `time-trials/` (`queries`, `podium`, `notifications`, `ui`).
  - `interactions/` — Discord slash command & button router (`router.mjs`, `helpers.mjs`, `commands/*.mjs`, `components/*.mjs`).
  - `routes/` & `jobs/` — HTTP API endpoints (`token`, `telemetry`, `time-trials`, `achievements`, `matches`, `share-attachment`) and cron handler (`daily-cron.mjs`).
- **C++ WASM / Discord Activity layer (`src/`):**
  - `src/utils/wasm_bridge.{hpp,cpp}` — Centralized typed C++ → JS `EM_ASM*` facade talking to `globalThis.stkRuntime`.
  - `src/utils/simple_json.{hpp,cpp}` — Zero-dependency RFC-8259 JSON escaping & flat payload extractors shared across WASM and headless server code.
  - `src/tracks/track_preloader.{hpp,cpp}` — Frame-budgeted incremental texture & `.spm` mesh preloader.
  - `src/online/wasm_time_trial_bridge.{hpp,cpp}` — Time Trial / Daily challenge coordinator, `GhostParticipant` replay loading, submission, and `EMSCRIPTEN_KEEPALIVE` callbacks.
  - `src/online/wasm_achievements_bridge.{hpp,cpp}`, `src/graphics/discord_avatar_manager.{hpp,cpp}`, `src/states_screens/online/activity_reconnect_screen.{hpp,cpp}`.
- **Build, packaging & services (`wasm/` & `.github/`):**
  - `wasm/docker/Dockerfile`, `pipeline.sh`, `build.sh`, `build_deps.sh`, `patch_js.py`, `fragments/` — Pinned Emscripten `3.1.64` build & fail-fast post-link patching.
  - `wasm/pack_assets.sh`, `wasm/split_pack_data.py`, `wasm/pack_gui_overlay.sh`, `wasm/extract_presence_assets.sh` — Split core + per-track asset bundles and lightweight GUI overlay.
  - `wasm/gateway/` (Rust WebSocket ↔ ENet/UDP multiplayer gateway) and `wasm/podium-renderer/` (podium image renderer).
  - `.github/workflows/wasm.yml` — CI/CD workflow (JS/Worker tests, multi-layer caching, conditional Docker build, Cloudflare Workers deploy).

---

## Secrets (Configured Out-of-Band, Never Commit)

- **GitHub Actions secrets:** `CLOUDFLARE_API_TOKEN` (*Edit Cloudflare Workers*), `CLOUDFLARE_ACCOUNT_ID`.
- **Cloudflare Worker secrets (`wrangler secret put` in `wasm/`):** `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`.

---

## Current Status & Focus Areas

- **Working:** Single-threaded WASM build (no `SharedArrayBuffer`), Discord OAuth2 + profile/avatar provisioning, split core + per-track IndexedDB asset caching + lightweight `.stkgui` overlay, Time Trials & Daily challenges with ghost replays and podium rendering, achievements & leaderboards, Discord Activity multiplayer over WebSocket LAN bridge + Rust gateway, rich telemetry & perf observability, modular Worker/launcher/C++ bridge architecture, and cached CI/CD.
- **Ongoing focus areas:**
  1. End-to-end playtesting & stability across Discord desktop, web, and mobile clients (viewport/PiP sizing, reconnect recovery, touch/motion controls).
  2. Startup latency, bundle size, and WASM memory footprint optimization.
  3. Keeping `.stkgui` screens/dialogs native and cohesive inside the Discord Activity viewport.
