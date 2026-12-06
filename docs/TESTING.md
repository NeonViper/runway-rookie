# Testing

Three layers: an automated Vitest suite that drives the real simulation code
headlessly, a Playwright end-to-end suite that plays the shipped game in a real
browser with real inputs, and the manual/automated browser QA pass recorded
below.

## Automated suite — `pnpm test`

**105 tests across 9 files, all passing.** The suite imports the same
`src/sim/` modules the game runs (no Three.js, no DOM), so a green suite means
the physics and gameplay logic are sound independently of rendering.

| File | Tests | What it proves |
| --- | --- | --- |
| `tests/sim/flight-basics.test.ts` | 17 | Fixed-step integration is stable and reproducible; atmosphere and ISA conversions; control limiting and easing; trim equilibrium; ground-effect behaviour; engine spool, starter procedure and self-sustaining idle; fuel burn. |
| `tests/sim/stall.test.ts` | 11 | The stall is an aerodynamic consequence, not a script: lift curve meets CLmax exactly at the critical angle with no jump; post-stall lift retention falls monotonically; separated-flow drag charges a stalled wing; the warning ramps in 4° before the break; flaps lower the stall speed; a flown stall occurs from decaying airspeed (never from attitude alone in a normal climb), loses altitude, drops its nose on its own and recovers with nose-down + power. |
| `tests/sim/takeoff.test.ts` | 14 | Ground roll accelerates from idle through the throttle range; the aeroplane does **not** fly below rotation speed (pulling back at low speed does not lift it); rotation at Vr produces positive rate; climb gradients match the speed chart; torque/P-factor yaw needs rudder; gear-up drag penalty; VFE/gear-speed limit checks. |
| `tests/sim/landing.test.ts` | 15 | Complete approaches flown by a closed-loop controller from 3 km: 3° glide path held within 10 m; touchdown in the zone across the whole flare band (6–30 m) at <1.5 g and on the runway; no post-touchdown tumbling; exactly one touchdown recorded; rollout stops inside the runway with sane deceleration (<1 g peak, >1); gear-up landing crashes; a 10°/46 m/s approach reads materially harder than a 3° one (>1.3× impact); glide-path terrain clearance and threshold continuity. |
| `tests/sim/landing-evaluation.test.ts` | 14 | The evaluator grades what happened: excellent landings score highly; fast touchdown, float, off-centreline, hard impact, gear-up and overrun each produce the right category penalties, errors and tier; excursion and crash detection; report contents; `close()` produces a correct report when an attempt ends mid-roll-out (the regression that once left failed graded lessons without a landing report). |
| `tests/game/instructor.test.ts` | 11 | Instructor messages fire from real flight state, not timers: the exact takeoff-airspeed warning, rotation cues, positive-rate confirmation, gear-retract clearance, stall warning and recovery guidance; no duplicate/spam messages. |
| `tests/game/training.test.ts` | 12 | Every lesson's objectives complete from flown states and fail from violated ones (e.g. lesson 6 fails an off-runway touchdown instantly); handoff states are coherent; lessons replay; pass/fail wiring. |
| `tests/game/interlocks.test.ts` | 4 | The weight-on-wheel gear interlock as a standalone rule: retraction refused exactly when the aeroplane is on the wheels, extension always allowed, and the refusal reason always consistent with the applied state. |
| `tests/game/adaptive-quality.test.ts` | 7 | The quality governor steps render quality down only after *sustained* slowness (never a single hitch), recovers after sustained headroom, never leaves the floor or rises above the player's chosen ceiling, resets its streaks when the ceiling changes, and ignores impossible frame times. |

Run with `pnpm test` (one-shot) or `pnpm test:watch`. Typecheck: `pnpm
typecheck` (`tsc --noEmit`), also part of `pnpm build`.

## End-to-end suite — `pnpm e2e`

**6 tests, Playwright + Chromium, all passing.** `playwright.config.ts` starts
a Vite dev server on port 5199 (reusing one already running), then drives the
real game the way a player does: real page loads, real keyboard and mouse
events, assertions only on things visible in the DOM (toasts, the instructor
transcript, status rows, the settings screen). No test hooks exist in the
bundle.

| Test | What it proves |
| --- | --- |
| Menu boots and screens navigate | The menu renders, Settings shows the new wind and mouse-flying rows, navigation returns cleanly. |
| Free flight boots and stays clean | A session runs with zero page errors or console errors. |
| Gear interlock refuses retraction on the ground | Pressing G on the wheels is refused with a toast **and** an instructor-panel entry (`gear.interlock`); mixture and carb-heat keys answer with toasts. |
| Engine catches with the real procedure | Master, a little throttle and the starter held produce "ENGINE RUNNING" from the instructor rule engine. |
| Mouse flying works the throttle | With mouse flying enabled, the wheel moves the throttle readout up and back down. |
| Settings survive a reload | Shadows and the wind-speed choice persist across a full reload. |

First run needs the browser once: `pnpm exec playwright install chromium`.
The suite caught a real bug on its first execution: the instrument panel and
objectives box swallowed pointer events over the canvas, making them dead
zones for mouse flying — both are now `pointer-events: none`.

## Manual / scripted browser QA

The built game was exercised in Chrome via the Vite dev server with synthetic
keyboard events dispatched to the live page (the same event path a real player
takes). Covered and verified:

- **Launch & menu** — dev server boots, main menu renders, all screens navigate.
- **Scene** — airport, terrain, sky, aircraft render; cameras switch (cockpit,
  chase, external, cinematic); instruments visible and usable from the cockpit.
- **Engine start** — master + starter procedure cranks and catches the engine;
  RPM responds to throttle.
- **Takeoff** — throttle-up acceleration; no liftoff below rotation speed;
  rotation and climb on the instructor's cues.
- **Stall** — decaying airspeed produces the warning, the break, altitude loss
  and nose-down recovery; recovery guidance fires.
- **Configuration** — gear and flaps transit over their actuator times; VFE
  respected.
- **Landing & evaluation** — full approaches landed in-browser, producing
  graded reports (both excursion-tier failures and on-runway touchdowns):
  categories, errors, successes, tier and the instant off-runway fail message
  all matched the flown state precisely.
- **Training** — lessons start from their handoffs, objectives track real
  state, results screens report pass/fail with explanations.
- **Pause/restart/HUD/camera keys** and **settings persistence** across reload.
- **Console cleanliness** — no errors during the sessions above.

### Closing QA sweep — results

All sessions below ran against the dev server in Chrome via synthetic keyboard
events dispatched to the live page, with a `console.error`/`window.onerror` hook
recording anything the page logged. **Zero console errors were recorded in any
session.**

| Check | Result | Notes |
| --- | --- | --- |
| Launch, menu, screen navigation | Pass | Menu → training select → lessons → free flight → settings → controls all render and navigate. |
| Scene renders | Pass | Airport, terrain, sky, aircraft visible; horizon and landmarks clear. |
| Engine start procedure | Pass | Master + touch of throttle + starter held: engine cranks and catches (RUNNING within the first crank poll), settles at 2377 rpm-equivalent full-throttle rpm — the fixed-pitch-prop behaviour the model intends. Starter alone, with no throttle, correctly cranks without catching; README/CONTROLS were corrected to state the full procedure. |
| Takeoff & instructor cues | Pass | Throttle-up acceleration, no liftoff below rotation speed, rotation/climb cues fire from real state (verified across earlier attempts and the automated takeoff suite). |
| Stall behaviour | Pass | Verified via the automated stall suite in-browser physics; warning, break, recovery guidance fire from airspeed, not scripts. |
| Gear / flaps | Pass | G, V/F transit through the actuators over their timed travel; one press = one flap detent. **Finding fixed:** pressing G on the ground retracted the gear and wrote the aeroplane off on its belly — physically honest, but a training-sim trap. A weight-on-wheel interlock now refuses retraction while on the wheels (with a message); re-verified in-browser: gear stays down, aeroplane survives. |
| Cameras / HUD | Pass | C cycles all four views without errors; H toggles the HUD. |
| Pause / restart / menu | Pass | P and Esc each pause and resume; R restarts the attempt cleanly. |
| Landing evaluation in-browser | Pass | Full approaches flown with synthetic-input autopilots produced graded reports whose errors, tiers and objectives matched the flown state precisely across three attempts (67 m → 40 m → 12 m lateral accuracy). |
| **Finding fixed:** null landing report | Pass after fix | A graded lesson that failed mid-roll-out without an excursion (e.g. set down in the grass near the centreline) ended with `landing: null` on the results screen — the evaluator never completed because the runner stopped feeding it. Fixed with `LandingEvaluator.close()`, called by the runner on every fail/timeout path; covered by a new unit test driving a real physics roll-out, and re-verified live (failed lesson now carries score, tier and full error list). |
| Settings persistence | Pass | Shadows toggled off → localStorage `runway-rookie.v1` updated → full page reload → setting still off on the settings screen → restored. |
| Console cleanliness | Pass | No errors across all sessions above. |

The temporary QA hook used to drive the live scene (`window.__rr`) was removed
after the sweep; the shipped bundle contains no test scaffolding.