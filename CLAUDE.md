# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Velocity Circuit — a 3D arcade car racing game built on Three.js. Zero-build static site: no package.json, no bundler, no test framework. Three.js r160 is vendored as `three.module.js` and mapped via an import map in `index.html`; there are no other dependencies.

## Running

ES modules require an HTTP server (`file://` won't work):

```bash
python3 -m http.server 8517
# open http://localhost:8517
```

Use port **8517** (or another uncommon port) — popular ports like 8000/8080/3000 may be owned by an app on the host machine when working inside a dev container, making the browser hang on the wrong app.

There is no lint or test command. To verify changes, run the server and check the game in a browser; `window.__vc` (defined at the bottom of `game.js`) exposes `player`, `ais`, `entrants`, `samples`, `keys`, `state`, and `trackLen` for headless/console-driven smoke testing.

Deployment is Vercel as-is (no build command, no output directory); `vercel.json` only sets an immutable cache header on `three.module.js`.

## Architecture

All game logic lives in a single ES module, `game.js` (~800 lines), organized into commented sections that run top-to-bottom at load. `index.html` holds the HUD DOM/CSS, a global error handler + WebGL availability check, and the import map.

Key structural facts that span sections:

- **The track is the coordinate backbone.** A closed Catmull-Rom spline is sampled into `N = 800` segments, producing three parallel arrays indexed together: `samples` (centerline points), `tangents`, and `lefts`. Nearly everything — road geometry, grid placement, lap counting, AI driving, the minimap, off-track detection — works in terms of a sample index `i` and a lateral offset from the centerline.
- **Player vs. AI use different motion models.** The player has real arcade physics (velocity vector decomposed into forward/lateral components, grip, drag, soft barrier) and moves freely in world space, tracked back to the spline via `nearestIndex()` (windowed search around the last index). AI cars don't simulate physics at all: they advance a scalar `traveled` distance along the spline, with speed driven by `aiSpeedTable` (a per-segment target speed precomputed from curvature, with backward braking passes so AI slow *before* corners), per-driver `skill`, and rubber-banding against `player.progress`.
- **Lap counting differs accordingly.** The player counts start-line crossings (sample index wrapping past 0) gated by a halfway checkpoint (`passedHalf`) to prevent cheating; AI laps fall out of `traveled / trackLen` arithmetic.
- **Race state machine** is a module-level `state` variable: `countdown → racing → finished`, driven in the `frame()` loop. `progress` (laps + fraction) is the common currency for position ranking and rubber-banding across both car types.
- **Powerups & hazards** also live in track coordinates (sample index + lateral offset): nitro pickups (Shift to boost, charges shown as HUD pips), oil slicks (grip loss + induced yaw via `player.slickT`), and knockable traffic cones. Placement happens at load in the "powerups & hazards" section; per-frame logic is `updateItems()`, and `resetItems()` runs on every `startRace()`.
- **All assets are procedural.** Textures are drawn onto 2D canvases (`canvasTexture()` helper), cars/scenery are built from Three.js primitives, and engine audio is WebAudio-synthesized. There are no asset files to load.
- **Adaptive quality**: `checkPerformance()` measures FPS and degrades (pixel ratio, then shadows) on slow machines — keep this in mind before adding expensive scene content.
