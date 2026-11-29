# GBA Run Tracker

A static, installable web app: mGBA (WASM) plus a live tracker for FireRed-engine runs.

- **ROMs** are loaded from your device and stored only in IndexedDB, through mGBA's IDBFS. They are never uploaded or synced.
- **SRAM** auto-persists to IndexedDB. Export/Import `.sav` are in the panel.
- **Controls:** a virtual pad (portrait, plus a fullscreen landscape overlay), keyboard, and Gamepad API. Fast-forward is 1×/2×/4× and there are quick save/load state buttons.
- **Tracker:** polls party memory once per second (FireRed / Rocket Edition presets). It detects catches, steals, level-ups and faints (0 HP), and shows a toast with Graveyard / Found Revive choices. Polling can be paused, and CFRU hacks such as Unbound run as manual-only.
- **Sync:** a secret GitHub Gist holds the run JSON and, optionally, a base64 `.sav`. ROMs, save states and keys are never synced.
- **Quick Log:** an optional Claude (Opus 5.5, low effort) or Gemini parser that shows a Confirm/Undo preview first.

## Emulator core

The stock `@thenick775/mgba-wasm` build can't read guest memory. CI clones `thenick775/mgba` (`feature/wasm`) and runs `tools/patch-mgba.sh`. That script adds a `readGuestMemory(addr, len)` export and exposes `HEAPU8`. CI then builds the core with the upstream Docker image and caches the result per upstream commit. Building it locally needs Docker:

```bash
git clone https://github.com/thenick775/mgba.git mgba-src && bash tools/patch-mgba.sh mgba-src
docker build -t local-mgba/wasm:2.0 mgba-src/src/platform/wasm/docker
docker run --rm -t -v "$PWD/mgba-src:/home/mgba/src" local-mgba/wasm:2.0
# copy mgba.js, mgba.wasm (and mgba.data if present) from mgba-src/build-wasm/... into vendor/mgba/
```

## Build & run locally

```powershell
python tools/build_site.py          # -> dist/ (stamps the service worker)
python tools/serve.py dist 8080     # serves without COOP/COEP, like GitHub Pages
```

The core is threaded, so it needs cross-origin isolation. `sw.js` adds the COOP/COEP headers itself (the coi-serviceworker approach), so GitHub Pages works without custom headers. On the very first visit the page reloads once.

Tests: run `python tools/serve.py . 8081` and open `http://localhost:8081/tests/`.

## Deploy

Push to `main`. `.github/workflows/deploy.yml` builds the core, assembles the site, and deploys it to Pages. In the repo, go to Settings → Pages and set Source to "GitHub Actions".
