# Runway Rookie — 3D Flight Simulator

A small-scale, complete 3D browser flight simulator: a Cessna 172-inspired
single-engine trainer flown from first engine start to a scored landing. Built
with **Three.js + TypeScript + Vite**, managed with **PNPM**, no backend, no
accounts, no external runtime dependencies — everything (geometry, instruments,
audio) is procedural or synthesized locally.

## Quick start

Requires Node.js 20+ and PNPM (Windows 11 native; no Docker or WSL needed).

```bash
pnpm install        # once
pnpm dev            # development server -> http://localhost:5173
```

Production build and local preview of the built bundle:

```bash
pnpm build          # typechecks (tsc --noEmit) then bundles to dist/
pnpm preview        # serves dist/ locally
```

Tests (physics, gameplay logic, landing evaluation, instructor, training):

```bash
pnpm test           # one-shot run
pnpm test:watch     # watch mode
pnpm typecheck      # tsc --noEmit only
pnpm e2e            # Playwright end-to-end suite (real browser, real inputs)
```

The `dist/` folder is a fully standalone production build; serve it with any
static file server (`pnpm preview` is the convenient one).

## What's in the box

- **Six training lessons** — Getting Started, Engine and Taxi, Takeoff, Basic
  Flight, Stall Recovery, Landing — each with objectives, instructor coaching,
  completion conditions, pass/fail evaluation and mistake explanations.
  Lessons are replayable and progress is saved.
- **Free Flight** — the whole airport and airspace, with every landing scored.
- **A real flight model** (`src/sim/`): fixed-timestep 120 Hz integration,
  lift/drag curves with a genuine post-stall break, pitch dynamics with trim,
  ground effect, a suspension/tyre ground model with brakes and grass, engine
  spool and torque effects, ISA atmosphere with deterministic wind. Documented
  in [docs/PHYSICS.md](docs/PHYSICS.md).
- **Eleven instruments** — airspeed, altimeter, artificial horizon, heading,
  vertical speed, RPM, throttle, fuel, flap position, gear status, engine
  status — all driven by actual simulation values, plus a modern HUD.
- **Four camera views** — cockpit, chase, external, cinematic — with smooth
  switching (**C**), keyboard and on-screen control.
- **A procedural airport** — runway 36 with markings and lights, taxiway,
  hangars, control tower, terminal, grass, terrain, sky, clouds, sun and
  shadows.
- **Synthesized audio** — engine start/running with RPM, wind, stall warning,
  gear and flap motors, touchdown, brakes, instructor calls. No audio files;
  all Web Audio. Volume and mute in Settings.
- **Landing evaluation** — alignment, approach speed, descent rate, touchdown
  spot, impact, configuration, runway retention, stopping; tiers from
  *Excellent* to *Runway excursion*; a full written report with errors,
  successes and recommendations.
- **Settings and persistence** — rebinding (now including mixture and carb
  heat), sensitivity, auto-center, invert pitch, units (imperial/metric),
  quality, shadows, HUD/instrument/sidebar toggles; lesson scores, best
  landing, flight time. Everything degrades gracefully when localStorage is
  unavailable.
- **Player-settable weather** — wind speed, direction and turbulence, with a
  re-rollable gust pattern, all applied live and persisted.
- **Mouse flying (optional)** — pointer position becomes a virtual stick,
  right button is the rudder and the wheel works the throttle; blends with the
  keyboard axes.
- **Adaptive quality** — render quality follows the machine's frame rate, with
  your chosen quality as the ceiling and every step announced.

## Controls at a glance

Full reference: [docs/CONTROLS.md](docs/CONTROLS.md).

| | |
| --- | --- |
| Pitch | **W** / **S** |
| Roll | **A** / **D** |
| Rudder | **Q** / **E** |
| Throttle | **LShift** / **LCtrl** |
| Trim | **.** / **,** |
| Flaps | **V** down / **F** up |
| Gear | **G** |
| Brakes | **B** (hold), parking **K** |
| Master / starter | **O** / hold **M** |
| Mixture | **[** rich / **]** lean |
| Carburettor heat | **X** |
| Camera / HUD | **C** / **H** |
| Pause / restart / menu | **P** / **R** / **Esc** |

Starting the engine: master (**O**) on, a little throttle (**LShift**), then hold
the starter (**M**) until it catches. The lesson hints coach the same procedure.

## Project layout

```
src/
  sim/      flight model: aerodynamics, aircraft, engine, ground, controls,
            atmosphere, terrain, airport geometry, landing evaluation
  game/     instructor, training lessons, input, settings/persistence, audio
  world/    Three.js scene: terrain, airport meshes, aircraft mesh, sky, cameras
  ui/       instrument panel, HUD, screens, toasts, gauges
  main.ts   app shell and the fixed-timestep game loop
tests/      Vitest suites for physics, stall, takeoff, landing and gameplay
e2e/        Playwright end-to-end suite: the shipped game in a real browser
docs/       PHYSICS.md (modelling + tuning), CONTROLS.md, TESTING.md
```

The simulation (`src/sim/`) is pure TypeScript with no Three.js or DOM imports —
the same code runs in the browser at 120 Hz and inside the test suite, which is
how landings, stalls and takeoffs are verified without a GPU.

## Testing

`docs/TESTING.md` records what is covered by the automated suites — 105 unit
tests (`pnpm test`) plus a 6-test Playwright end-to-end suite (`pnpm e2e`) —
and what was verified by hand in the browser. Summary: the unit suite drives
complete takeoffs, approaches, landings, stalls and recoveries through the same
physics the game runs, and checks the instructor, lesson and gear-interlock
logic against simulated flight states; the E2E suite plays the shipped game in
a real browser with real keyboard and mouse events.