# Physics & Tuning Notes

This document records the modelling assumptions behind the flight model and the
tuning decisions that matter when reading or changing the code. Everything here
lives in `src/sim/` — the simulation has no dependency on Three.js or the DOM,
so the same code runs in the browser and in the Vitest suite.

## Conventions and units

- **Internal units are SI throughout**: metres, kilograms, seconds, newtons,
  radians. There is no unit conversion inside the simulation; conversions happen
  only where instruments and HUDs present values (`src/ui/units.ts`), e.g. knots
  for airspeed, feet for altitude.
- **Body axes** (aero): +x forward, +y right, +z down. +roll = right wing down,
  +pitch = nose up, +yaw = nose right. All moments and coefficients follow this
  (see the sign-convention block at the top of `src/sim/spec.ts`).
- **Angle of attack** is measured from the wing's zero-lift line, not from zero
  alpha: the linear lift curve runs from `alphaZeroLiftDeg` (−2.5°) up to CLmax
  at the critical angle (`clAlphaStallDeg` = 16.5°). A cambered trainer wing
  makes lift at zero alpha; a lift curve through the origin would leave the
  aeroplane with no flying equilibrium and no hands-off trim.
- The lift-curve slope is **derived, never stored** (`liftCurveSlope`): it runs
  from zero lift at the zero-lift angle to CLmax exactly at the critical angle,
  so the two branches of the curve meet with no jump. Flaps steepen it.

## Integration

- The flight model is a **fixed-timestep, semi-implicit Euler** integrator:
  `Aircraft.step(dt, controls)` takes exactly `PHYSICS_DT_S = 1/120 s`
  (`src/sim/constants.ts`). The render loop (`src/main.ts`) accumulates real
  frame time and runs whole steps; when the frame rate collapses it drops the
  backlog rather than repaying it in a burst of steps.
- Control inputs are sampled **once per rendered frame** with the real frame
  time, so control feel does not depend on the physics step size. The keyboard
  eases the stick off toward neutral as the aeroplane answers, using the pitch
  rate fed back from the aircraft (`InputManager.PITCH_EASE_OFF_RATE`) — this is
  what keeps a held key from commanding full deflection forever.
- Angular rates are clamped at ±6 rad/s and the attitude integrates as a
  quaternion; forces integrate semi-implicitly (velocity first, then position),
  which is stable at 120 Hz for the stiffnesses involved.

## Atmosphere

`src/sim/atmosphere.ts` implements the standard atmosphere (pressure,
temperature, density ratio, speed of sound) as pure functions of altitude, so
tests are reproducible. Density ratio drives engine power. Wind is a deterministic
band-limited noise field (hash-based, no noise library): a mean component with
crude Ekman-ish shear plus gusts, seeded — same seed, same gusts, forever.
Default wind: 3 m/s from 340°, turbulence 0.25.

## Aerodynamics (`src/sim/aerodynamics.ts`)

Classic body-axis coefficient model: resolve the air-relative velocity into
body axes, compute `alpha = atan2(w, u)` and `beta`, build CL(alpha) and
CD(CL, flaps, gear, alpha), then lift perpendicular to the relative wind and
drag along it. Side force comes from sideslip and rudder.

- **Alpha gate**: alpha is computed from the *forward* velocity component only
  (gated at 0.8 m/s). An aeroplane settling onto its gear has pure vertical
  airflow; a total-speed gate would read ~84° of alpha and report a stall on the
  ramp. The wing only sees airflow along its chord.
- **Post-stall behaviour** is tabulated (`POST_STALL_RETENTION`): the wing keeps
  most of its lift out to ~35° past the break and loses it quickly after, which
  is what makes a stalled aeroplane mush down instead of zoom. Separated flow
  adds flat-plate drag (2 sin²α), ramped in just past the break.
- **Elevator blanking**: past the stall the separated wake blankets the tail,
  so nose-up authority fades (`tailBlankingLoss` 0.85 over 22°). Holding back
  stick through a stall cannot hold the nose up — the nose drops on its own and
  the wing unloads. This is the recovery mechanism; it is a consequence of the
  model, not a script.
- **Stall reporting is one-sided on purpose**: a large *negative* alpha is a
  dive, not a stall, and is not reported as one (the coefficient curve stays
  symmetric).
- **Flaps** lower CLmax toward `clMaxFlaps` (1.95), steepen the curve, and
  reduce the critical angle by up to 2.4° at 30°. Vfe placards per detent are
  enforced in the limit checks. The pitching moment from flaps is **nose-down**
  (`−clDelta × 0.05`): extending flaps adds lift at a given alpha, and the
  nose-down moment eases the nose down to match instead of ballooning the
  aeroplane. (This sign was inverted for a while — it fought every flap
  extension with a pitch-up transient; the current sign matches real Cessna
  behaviour and the comment in the code.)
- **Ground effect** ramps in below ~1.1 wingspans: +10% CL, −45% induced drag.
- **Control authority** scales with airspeed (10% at rest, full above
  `controlSpeedRefMs` = 32 m/s) so controls fade near the stall, as they do in
  reality.

## Pitch dynamics and trim (`src/sim/spec.ts`)

- `cm0` = +0.018: with the cambered wing this sets the hands-off trim angle a
  little over 100 kt — a student who lets go gets a stable aeroplane, while the
  nose stays planted through a full-power roll (kept below Vr's lift requirement
  with margin).
- `cmAlpha` = −0.85/rad and `cmq` = −20: pitch damping tuned so a trimmed climb
  settles inside a couple of cycles instead of porpoising between near-stall and
  zoom for twenty seconds.
- Trim computes the elevator bias that holds the equilibrium alpha for a target
  speed (`trimForSpeed`), clamped to ±0.55 of full travel.

### Phugoid behaviour (measured, not assumed)

A hands-off probe of the lesson handoff state (30 s, zero inputs) shows a mild,
slowly-varying phugoid: airspeed 78–88 kt, sink rate oscillating within about
±2.5 m/s of a ~−2 m/s mean on a ~20–25 s period, alpha pinned at the trim
equilibrium (4.6–5.5°), and a slow right drift of roughly 0.9 m/s — the
airframe's spiral tendency from roll/yaw coupling (`ixz` = 420). This is
realistic trainer behaviour and is deliberately **not** tuned away: correcting
it requires gentle aileron/rudder, which is the skill the lessons teach.
Configuration changes (gear, flaps) transiently excite larger phugoid
oscillations — sink excursions to ~−7 m/s after flap extension — which also damp
out over tens of seconds.

## Ground model (`src/sim/ground.ts`)

- Per-wheel suspension spring/damper (105 kN/m, 5.2 kN·s/m) plus tyre forces in
  the wheel plane; braking applies brake torque bounded by μ·normal load.
- **Rolling resistance 0.03**: the figure that matters is the balance against
  idle thrust — at 620 rpm this engine pushes ~250 N and 0.03 of the all-up
  weight is ~240 N, so the aeroplane creeps at idle with brakes off and cannot
  be parked without them, exactly like the real article.
- Grass scales all friction coefficients (×0.42) and raises rolling resistance
  (0.09): landing off the runway scrubs speed fast and feels wrong.
- **Rock damping** (`rockDampingNsPerRad`) stops a lightly loaded wheel from
  tipping the aeroplane over on the runway at walking pace; **yaw scrub** and
  yaw break-away model tyre scrub — a parked aeroplane holds heading until the
  wind overcomes the break-away torque, then weathervanes.
- Tail strikes are detected against `tailStrikeAngleDeg` (16°).

## Engine (`src/sim/engine.ts`)

Lycoming IO-360-family: throttle drives a first-order RPM lag (τ = 0.9 s)
toward the throttle's settled RPM; thrust = power/prop speed with the density
ratio applied. Starter cranking (held key) pulls RPM to `crankRpm` until
`minSelfSustainingRpm`, at which point the engine self-sustains — starting is a
procedure, not a toggle. Torque and P-factor produce yawing (220 N·m) and
rolling (130 N·m) moments at full power: left-turning tendency in the takeoff
roll is real and needs right rudder.

## Lesson handoff (`src/game/training.ts`, `inTheAir`)

Lessons that begin airborne place the aeroplane in a **coherent trimmed state**,
not an arbitrary one:

- Speed, altitude and distance-to-runway are per-lesson (e.g. lesson 6: 2600 m
  out, 240 m AGL, 43 m/s).
- Pitch is set to the **equilibrium alpha for that speed** minus a small offset,
  and trim is computed for the same speed (`trimForSpeed`), so the aeroplane is
  released at its hands-off equilibrium instead of being kicked into a phugoid
  by a mismatched attitude.
- Velocity is aligned with the flight path (small downward component), gear and
  flaps follow the lesson's requirements.

## Landing evaluation (`src/sim/landing.ts`)

The evaluator watches the real flight state, not scripted events:

- A landing counts once: first touchdown after ≥2 s of airtime, recorded with
  sink rate, impact g, surface, on/off-runway flag and position.
- **Excursion** = touchdown more than half the runway width plus an 8 m margin
  from the centreline; **crash** = impact above 9 g or a hard surface strike.
- Categories scored: alignment, approach speed, descent rate, touchdown spot,
  impact, configuration, runway retention, stopping. Tiers: Excellent / Good /
  Hard / Unsafe / Runway excursion.

## Key tuning values

| Parameter | Value | Why |
| --- | --- | --- |
| `PHYSICS_DT_S` | 1/120 s | Stable at the suspension stiffnesses; cheap enough for 60 fps ×2 |
| Mass | 1080 kg | Cessna 172 normal-category ballpark |
| Wing area / span / AR | 16.17 m² / 11 m / 7.52 | Induced drag factor k = 0.0528 |
| CLmax clean / flaps | 1.52 / 1.95 | Stall ≈ 50 kt clean at max weight |
| Critical alpha | 16.5° (−0.8/−1.5/−2.4° with flaps) | Trainer-typical break |
| Zero-lift alpha | −2.5° | Cambered wing; gives a real hands-off trim |
| `cm0` / `cmAlpha` / `cmq` | +0.018 / −0.85 / −20 | Hands-off trim ~100 kt; damped phugoid |
| Flap pitch moment | −0.05 × ΔCL | Nose-down on extension (Cessna behaviour) |
| Idle RPM / static thrust | 620 / 2600 N | Idle creep vs rolling-resistance balance |
| Gear / flap transit | 4.5 s / 6 s full travel | Configuration changes take time to fly |
| Approach speed (flaps 20) | 68 kt | Matches Vs + ~10 kt |
| Rolling resistance | 0.03 | Stops at idle with brakes; creeps without |