# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Velocity Circuit is a 3D arcade car racing game built on Three.js. It's a zero-build static site: no root package.json, no bundler. The dev/CI harness has its own `tools/package.json` (kept out of the root so Vercel never runs `npm install`). Three.js r160 is vendored as `three.module.js` and mapped via an import map in `index.html`. The import map also maps `three/addons/` to `vendor/three-addons/`, which holds r160's `BufferGeometryUtils.js` (used by `car.js`) and `GLTFLoader.js` (loaded lazily, only when a car style declares a model). There are no other runtime dependencies.

## Running

ES modules need an HTTP server (`file://` won't work):

```bash
python3 -m http.server 8517
# open http://localhost:8517
```

Use port **8517** (or another uncommon port). Popular ports like 8000/8080/3000 may already be taken by an app on the host when working inside a dev container, and the browser then hangs on the wrong app.

There is no lint or test command. `node --check *.js` catches syntax errors (skip `three.module.js`). To verify behavior, run the server and check the game in a browser. `window.__vc` (defined at the bottom of `game.js`) exposes `player`, `ais`, `entrants`, `samples`, `keys`, `N`, `trackLen`, `pickups`/`slicks`/`cones`, live getters (`state`, `weather`, `champRound`, `styleIdx`) and drivers (`confirmSelect`, `setPlayerStyle`, `restart`, `nextRaceOrSeason`, `startChampionship`) for console-driven or headless smoke testing. The game boots into the `select` showroom, so a headless driver must call `__vc.confirmSelect()` before a race starts.

**Dev/CI harness (`tools/`, tracked, listed in `.vercelignore`):** a puppeteer + SwiftShader setup for rendering headlessly. In the dev container puppeteer resolves from the parent `/workspace/node_modules`; elsewhere run `cd tools && npm ci`. CI (`.github/workflows/ci.yml`) runs the syntax check and `regress.mjs` against `tools/golden.json`; the game state, hashes and render grid came out identical on a GitHub runner and in this container, so one golden serves both. To refresh it after an intended change, run `node tools/regress.mjs --update` locally (or the workflow's `update_golden` input, then commit the artifact). `GOLDEN=<file>` selects another golden if a Chromium bump ever makes renders diverge. Run these with the server up:
- `node tools/regress.mjs` is the regression suite to run before/after any refactor: seeded RNG + fake 60 Hz clock, scripted drives for every weather x car style, items, overheat and a full 3-lap autopilot race, compared against `tools/golden.json` (~1 min; `--quick` skips the full race, `--update` re-records; starts its own server on :8517 if none is up)
- `node tools/checkgame.mjs` loads the real game and asserts the car contract
- `node tools/shoot.mjs` (or `STYLE=<id> node tools/shoot.mjs`) renders `buildCar()` via `tools/preview.html` to PNGs in `tools/shots/`
- `node tools/carstats.mjs` races headless and reports per-style mesh/triangle counts, FPS, wheel spin vs caliper, and the overheat floor drop
- `node tools/bench.mjs` times `renderer.render()` for 5 cars via `tools/bench.html` (copy an older `car.js` to `tools/old-car.js` to compare)

Puppeteer's own Chrome download isn't installed in the dev container. Set `PUPPETEER_EXECUTABLE_PATH=~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome` (Playwright's Chromium). SwiftShader frame rates are CPU-bound and only useful as relative numbers.

Deployment is Vercel as-is (no build command, no output directory). `vercel.json` only sets an immutable cache header on `three.module.js`.

## Architecture

`game.js` (~1000 lines) is the entry module: it owns the renderer, camera, lighting, HUD, input, race state, car select, player physics, AI, minimap, adaptive quality and the main loop, organized into `// ---- section` banners that run top to bottom at load. The pieces with clean seams live in their own modules:
- `track.js`: the spline, `samples`/`tangents`/`lefts`, `N`, `ROAD_HALF`, `trackLen`, `aiSpeedTable` and `nearestIndex()`. Pure data and math, no scene.
- `scenery.js`: `buildScenery({ scene, canvasTexture, noise })` builds the road, start line, ground, trees, skyline, grandstand and billboards, in a fixed order.
- `weather.js`: `WEATHER_PRESETS`, `PRESET_NAMES` and `createWeather(deps)`, a controller with `current`, `apply(name)`, `updateRain(dt)` and `refreshEnv()`. `game.js` holds it as `wx`.
- `items.js`: `createItems(deps)` lays out pickups, slicks and cones, and returns `{ pickups, slicks, cones, reset(), update(dt, player, ais, racing) }`.
- `audio.js`: WebAudio engine drone and `blip()` effects (`initAudio`, `updateAudio`, `toggleMute`).
- `car.js` is the procedural car builder (styles, wheels, glTF overrides, `buildCar`); `car-kit.js` holds its geometry toolkit (`makeLoft`, `patch`, `stick`, `Kit`, primitives). They were split out of `game.js` so `tools/preview.html` can render cars without running the game.

Modules that need the renderer or scene take them as injected `deps` rather than importing them, and mutable shared state (`state`, `styleIdx`, `weatherIdx`) stays in `game.js`. Module load order matters: scenery, weather and items consume `Math.random` at creation, so keep the call order in `game.js` (the regression suite will flag drift). `index.html` holds the HUD DOM/CSS, a global error handler, a WebGL availability check, and the import map.

Structural facts that span sections:

- **The track is the coordinate backbone.** A closed Catmull-Rom spline is sampled into `N = 800` segments, producing three parallel arrays indexed together: `samples` (centerline points), `tangents` and `lefts`. Nearly everything works in terms of a sample index `i` plus a lateral offset from the centerline: road geometry, grid placement, lap counting, AI driving, the minimap, off-track detection, and pickup/hazard placement.
- **Player and AI use different motion models.** The player has real arcade physics: the velocity vector is split into forward/lateral components, with grip, drag and a soft barrier. The player moves freely in world space and is tracked back to the spline via `nearestIndex()`, a windowed search around the last index. AI cars don't simulate physics. They advance a scalar `traveled` distance along the spline, with speed set by:
  - `aiSpeedTable`: per-segment target speeds computed from curvature, with backward braking passes so AI slow down *before* corners
  - each driver's `skill`
  - rubber-banding against `player.progress`
- **Lap counting differs to match.** The player counts start-line crossings (the sample index wrapping past 0), gated by a halfway checkpoint (`passedHalf`) to prevent cheating. AI laps come from `traveled / trackLen` arithmetic. `progress` (laps + fraction) is the shared measure for position ranking and rubber-banding.
- **State machine.** The module-level `state` runs `select → countdown → racing → finished` inside `frame()`. A championship is `CHAMP_ROUNDS = 4` races, one per weather preset, with `CHAMP_POINTS` awarded by finishing position. Per-entrant `champPoints` carry across rounds. `nextRaceOrSeason()` either advances a round or returns to car select once a season ends.
- **Car contract (`car.js`).** `buildCar(color, styleId)` returns `{ group, body, wheels, frontPivots, lightMat, tailMat, floor }`, and `game.js` animates against that shape. All 5 `CAR_STYLES` (viper/brute/apex/dune/comet) share roughly the same footprint (~2.1 × 4.4 m including flared arches) and wheel layout (radius 0.42 at x ±0.95, z ±1.45), so grid slots, collision and wheel-spin math hold for every style. Keep that true when adding or editing styles.
  - `stats` multipliers (`topSpeed`, `accel`, `grip`, `heat`, `offroad`) apply only to the player's physics. On AI cars, styles are cosmetic.
  - `floor` is an underbody pan that must stay hidden inside the body until an overheat tears it off. Each style's `floor: [w, len, y]` sizes it. Closed-fender cars hide it inside the dark `wellCore`.
  - Bodies are smooth lofts. `makeLoft(stations, opts)` sweeps a superellipse cross-section (`w`, `t`, `b`, squareness `n`, shoulder `sh`, tumblehome `th`, tuck `tk`) along Z through monotone-cubic-interpolated stations. `arches` raise the bottom into wheel openings, and a `mat(z, phi, x, y)` callback splits one surface into paint/glass/trim. `patch()` lays surface-hugging decals (stripes, vents, seams, lamps). `stick()` places a mesh on the surface along its normal.
  - Every static body part goes through a `Kit`, which merges geometry into one mesh per material key (`paint`, `trim`, `dark`, `glass`, `chrome`, `carbon`, `stripe`, `white`, `tire`, `light`, `tail`). Geometry is cached per style, so cars of the same style share buffers. Only `paint` and the lamp materials are per car; the rest are shared module-level `MATS`.
  - Each `wheels[i]` group spins: `game.js` sets `rotation.x` on its children. Non-spinning parts (brake calipers) therefore hang off the wheel's parent, which is the front steering pivot or the rear hub. Left-side wheel meshes use `scale.x = -1` so rims face outboard.
  - Optional glTF body: a style may set `model: { url, scale, offset, rotY, paint }`. `game.js` awaits `preloadCarModels()` before building cars. A loaded model replaces only the procedural body meshes; wheels, lamps and the floor pan stay procedural. Meshes whose material name equals `paint` get the car's colour. A model that fails to load logs a warning, and that style falls back to its procedural body.
  - The chosen style persists in `localStorage` (`vc-carstyle`).
- **Weather.** `WEATHER_PRESETS` (clear/overcast/rain/night) are applied by `applyWeather()`, which *mutates* the existing scene, fog and lights in place rather than recreating them. Physics reads `weather.gripMul`; rain and night headlights toggle from the preset. The PMREM env map is intentionally left fixed.
- **Nitro heat.** Boosting raises `player.heat` (scaled by the style's `heat` stat) toward `HEAT_MAX`. Reaching it triggers `overheat()`: the floor pan detaches and the race ends for the player. `resetItems()` reclaims the loose floor before the next race.
- **Powerups and hazards** also live in track coordinates (sample index + lateral offset):
  - nitro pickups (Shift to boost, charges shown as HUD pips)
  - oil slicks (grip loss plus induced yaw via `player.slickT`)
  - knockable traffic cones

  They're placed at load; per-frame logic is in `updateItems()`, and `resetItems()` runs on every `startRace()`.
- **All assets are procedural.** Textures are drawn onto 2D canvases (`canvasTexture()` helper), cars are lofted procedural surfaces, scenery is built from Three.js primitives, and engine audio is synthesized with WebAudio. There are no asset files to load (unless a car style opts into a glTF `model`).
- **Performance matters.** `checkPerformance()` measures FPS and lowers quality on slow machines (pixel ratio first, then shadows). The render loop also avoids per-frame allocations by reusing scratch vectors. Keep both in mind before adding expensive scene content or `new THREE.Vector3()` calls in hot paths.
