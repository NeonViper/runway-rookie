import { Aircraft, type FlightData, type SimEvent, type TouchdownRecord } from '../src/sim/aircraft';
import { createControls, clampControl, type Controls, type FlapSetting } from '../src/sim/controls';
import { AIRFIELD_ELEVATION_M, RUNWAY, distanceDownRunway } from '../src/sim/airport';
import { clamp, DEG2RAD, lerp, vec3, type Vec3 } from '../src/sim/math';
import type { AircraftSpec } from '../src/sim/spec';
import { PHYSICS_DT_S } from '../src/sim/constants';

/** The simulation's own step size, re-exported so tests read naturally. */
export const PHYS_DT = PHYSICS_DT_S;

/** Build an aircraft sitting on the ramp with the engine cold. */
export function makeAircraft(options: { spec?: AircraftSpec; wind?: { speedMs: number; fromDeg: number; turbulence: number; seed: number } } = {}): Aircraft {
  const aircraft = new Aircraft({
    spec: options.spec,
    wind: options.wind ?? { speedMs: 0, fromDeg: 0, turbulence: 0, seed: 7 },
  });
  aircraft.reset({ position: vec3(0, AIRFIELD_ELEVATION_M + 1.16, 690), headingDeg: 0 });
  return aircraft;
}

export function makeControls(): Controls {
  const controls = createControls();
  controls.master = true;
  controls.magnetos = 'BOTH';
  controls.parkingBrake = false;
  return controls;
}

/**
 * Run the simulation for a number of seconds with a control script.
 *
 * `stopWhen` ends the run early, which is how the flight tests stop at the
 * moment an event of interest happens - a touchdown, the instant a stall
 * breaks - instead of guessing a duration and then reading a state that has
 * already moved on.
 */
export function simulate(
  aircraft: Aircraft,
  seconds: number,
  script: (t: number, data: FlightData) => Controls,
  options: { dt?: number; maxSteps?: number; stopWhen?: (data: FlightData) => boolean } = {},
): FlightData {
  const dt = options.dt ?? PHYS_DT;
  const steps = Math.round(seconds / dt);
  let data = aircraft.getFlightData(makeControls());
  let lastControls = makeControls();
  for (let i = 0; i < steps; i++) {
    const t = aircraft.state.time;
    const controls = script(t, data);
    lastControls = controls;
    aircraft.step(dt, controls);
    data = aircraft.getFlightData(controls);
    if (options.stopWhen?.(data)) break;
  }
  // The returned snapshot has to describe the aircraft as it was actually flown,
  // not as it would be with the default control positions.
  return aircraft.getFlightData(lastControls);
}

/** Advance the aircraft with constant controls. */
export function simulateConstant(aircraft: Aircraft, seconds: number, controls: Partial<Controls>, dt = PHYS_DT): FlightData {
  const base = makeControls();
  const full: Controls = { ...base, ...controls };
  return simulate(aircraft, seconds, () => full, { dt });
}

/**
 * Start the engine the way the checklist asks for: master on, mixture rich,
 * a little throttle, and the starter button held until it catches.
 */
export function startEngine(aircraft: Aircraft, seconds = 8): void {
  const controls = makeControls();
  controls.throttle = 0.08;
  simulate(aircraft, seconds, () => {
    const state = aircraft.getFlightData(controls).engine.state;
    controls.starter = state !== 'RUNNING';
    return controls;
  });
}

export interface TakeoffOptions {
  /** Airspeed to rotate at, m/s (defaults to the spec's Vr). */
  vrMs?: number;
  /** Nose-up attitude to hold once climbing, degrees. */
  climbPitchDeg?: number;
  /** How long to keep climbing after lift-off, seconds. */
  climbSeconds?: number;
  flap?: 0 | 1 | 2 | 3;
  /** Leave the gear extended instead of retracting it once climbing. */
  keepGearDown?: boolean;
  /**
   * Called on every simulated step with the live state, so a lesson or an
   * instructor can watch a takeoff as it happens rather than reconstructing it.
   */
  onStep?: (data: FlightData) => void;
}

export interface TakeoffResult {
  data: FlightData;
  /** Simulation time at which the wheels left the ground. */
  liftoffTimeS: number;
  /** Runway distance covered before lift-off, metres. */
  rollDistanceM: number;
  /** Ground speed at the moment of lift-off, m/s. */
  liftoffSpeedMs: number;
  /** True once a positive climb has been established. */
  climbed: boolean;
}

/**
 * Fly a textbook takeoff: full power down runway 36, rotate at Vr, hold a climb
 * attitude. Every gameplay test needs this, so it lives here rather than being
 * re-derived in each file.
 */
export function flyTakeoff(aircraft: Aircraft, options: TakeoffOptions = {}): TakeoffResult {
  const vr = options.vrMs ?? aircraft.spec.speeds.vr;
  const climbPitch = options.climbPitchDeg ?? 12;
  const controls = makeControls();
  controls.throttle = 1;
  controls.flap = options.flap ?? 0;
  const startZ = aircraft.state.position.z;

  let liftoffTimeS = -1;
  let liftoffSpeedMs = 0;
  let rotateStartS = 0;
  let rollDistanceM = 0;
  let climbEndData: FlightData | null = null;
  const climbSeconds = options.climbSeconds ?? 20;

  const result = simulate(aircraft, climbSeconds + 90, (_t, data) => {
    if (liftoffTimeS < 0) {
      rollDistanceM = Math.abs(data.position.z - startZ);
      if (data.onGround) {
        // Rotate only once the aircraft is genuinely fast enough to fly, and
        // bring the stick back smoothly the way a student is taught to.
        if (rotateStartS === 0 && data.iasMs >= vr) rotateStartS = data.time || 1e-6;
        // A firm but smooth pull, as taught: about half a second to full pressure.
        controls.elevator = rotateStartS > 0 ? clampControl((data.time - rotateStartS) * 2.2) : 0;
      } else {

        liftoffTimeS = data.time;
        liftoffSpeedMs = data.groundSpeedMs;
      }
    } else {
      // Airborne. Hold the climb attitude this aeroplane actually needs - about
      // twelve degrees, which keeps alpha near six or seven and the wing able to
      // support it. Holding less than that right after rotation is the classic
      // student mistake: the aeroplane cannot fly at that attitude yet, so it
      // floats, sinks, and trades its altitude for speed before it will climb.
      // Also keep the ball centred against torque and P-factor, keep the wings
      // roughly level, and retract the gear once there is a positive rate.
      controls.elevator = clampControl((climbPitch - data.pitchDeg) * 0.35);
      controls.rudder = clampControl(data.betaDeg * 0.06);
      controls.aileron = clampControl(-data.bankDeg * 0.03);
      // Protection a real instructor would give: if the climb starts bleeding
      // speed towards the stall, stop asking for more nose up.
      if (data.iasMs < data.stallSpeedIasMs * 1.1) controls.elevator = Math.min(controls.elevator, 0);
      if (options.keepGearDown !== true && controls.gearDown && data.verticalSpeedMs > 1.5 && data.iasMs > vr * 1.1) {
        controls.gearDown = false;
      }
      // Snapshot the aircraft at the end of the requested climb, so callers are
      // not reading a state 60 seconds further down the road.
      if (climbEndData === null && data.time >= liftoffTimeS + climbSeconds) climbEndData = data;
    }
    options.onStep?.(data);
    return controls;
  });

  return {
    data: climbEndData ?? result,
    liftoffTimeS,
    rollDistanceM,
    liftoffSpeedMs,
    climbed: (climbEndData ?? result).verticalSpeedMs > 1 && !(climbEndData ?? result).onGround,
  };
}

/** Put an aeroplane somewhere in the air, engine still running.
 *
 * `Aircraft.reset` is for a cold-and-dark start, so it cannot be used to set up
 * a landing: it stops the engine. Test fixtures that need to begin mid-approach
 * assign the state directly and leave the engine alone.
 */
export function placeInFlight(
  aircraft: Aircraft,
  options: { position: Vec3; velocity: Vec3; headingDeg: number; pitchDeg?: number; bankDeg?: number },
): void {
  aircraft.place({
    position: options.position,
    velocity: options.velocity,
    headingDeg: options.headingDeg,
    pitchDeg: options.pitchDeg,
    bankDeg: options.bankDeg,
  });
}

export interface ApproachOptions {
  /** Distance from the runway 36 threshold to begin on final, metres. */
  distanceM?: number;
  /** Glide path angle to the threshold, degrees. */
  glideAngleDeg?: number;
  /** Approach speed in IAS, m/s (defaults to flaps-20 approach speed). */
  approachMs?: number;
  flap?: FlapSetting;
  /** Height at which the flare begins, metres AGL. */
  flareStartM?: number;
  /** Apply brakes once ground speed falls below this, m/s. */
  brakeSpeedMs?: number;
  /** Approach with the gear up - for testing the gear-up landing warning. */
  gearDown?: boolean;
  /** Called with the state every few steps; tests use it to inspect the profile. */
  onSample?: (data: FlightData, phase: 'approach' | 'rollout') => void;
  /**
   * Called on every simulated step with the live state. Used to feed the landing
   * evaluator the same frames a real session would give it, so the tests grade a
   * landing that was actually flown rather than one reconstructed afterwards.
   */
  onStep?: (data: FlightData) => void;
}

export interface LandingResult {
  /** The touchdown record the aircraft itself made, or null if it never landed. */
  touchdown: TouchdownRecord | null;
  /** Distance down runway 36 at touchdown, metres from the threshold. */
  touchdownDistanceM: number;
  /** Lateral offset from the centreline at touchdown, metres (signed). */
  touchdownLateralM: number;
  /** Ground speed at touchdown, m/s. */
  touchdownSpeedMs: number;
  /** Sink rate at touchdown, m/s (negative). */
  touchdownSinkMs: number;
  /** Peak impact load factor at touchdown, g. */
  impactGs: number;
  /** Distance rolled after touchdown, metres; -1 if it never came to a stop. */
  rolloutDistanceM: number;
  /** Time from touchdown to a stop, seconds; -1 if it never stopped. */
  rolloutTimeS: number;
  /** True once the aeroplane has come to a complete stop on the ground. */
  stopped: boolean;
  crashed: boolean;
  events: SimEvent[];
  /** Final state of the aeroplane. */
  data: FlightData;
  /** Largest absolute deviation from the glide path, metres, over the approach. */
  maxPathErrorM: number;
}

/**
 * Fly a full approach and landing on runway 36: established on a 3 degree path,
 * on speed, configured, flared, touched down, then rolled out and braked to a
 * stop. Every landing test drives this rather than re-deriving a guidance law.
 *
 * The controller is deliberately simple - a glide path tracker with a flare, and
 * rudder/aileron to hold the centreline - because a landing that only a clever
 * autopilot could fly would not be a landing the player can fly either.
 */
export function flyApproachAndLand(aircraft: Aircraft, options: ApproachOptions = {}): LandingResult {
  const distanceM = options.distanceM ?? 3000;
  const glideDeg = options.glideAngleDeg ?? 3;
  const glideRad = glideDeg * DEG2RAD;
  const approachMs = options.approachMs ?? aircraft.spec.speeds.approachFlaps20;
  const flareStartM = options.flareStartM ?? 15;
  const brakeSpeedMs = options.brakeSpeedMs ?? 18;

  // Line up on the extended centreline, south of the threshold, already on the
  // path and on speed: the interesting part starts at the approach. Height is
  // measured from the ground actually underneath, not from the field elevation,
  // so the aeroplane starts above the terrain whatever the country does.
  const startX = RUNWAY.threshold.x;
  const startZ = RUNWAY.threshold.z + distanceM;
  placeInFlight(aircraft, {
    position: vec3(startX, AIRFIELD_ELEVATION_M + distanceM * Math.tan(glideRad), startZ),
    velocity: vec3(0, -approachMs * Math.sin(glideRad), -approachMs * Math.cos(glideRad)),
    headingDeg: 360,
    pitchDeg: 4,
  });

  const controls = makeControls();
  controls.flap = options.flap ?? 2;
  controls.gearDown = options.gearDown ?? true;
  controls.parkingBrake = false;

  const events: SimEvent[] = [];
  let touchedDown = false;
  let touchdownDistanceM = -1;
  let touchdownLateralM = 0;
  let touchdownTimeS = -1;
  let stopped = false;
  let stopDistanceM = -1;
  let stopTimeS = -1;

  let sampleClock = -1;
  let previousTime = -1;
  let previousFpa = 0;
  let fpaIntegral = 0;
  let maxPathErrorM = 0;
  simulate(aircraft, 150, (t, data) => {
    for (const event of aircraft.drainEvents()) events.push(event);
    options.onStep?.(data);
    if (options.onSample && t - sampleClock > 0.5) {
      sampleClock = t;
      options.onSample(data, data.onGround ? 'rollout' : 'approach');
    }
    if (!touchedDown && aircraft.lastTouchdownRecord !== null) {
      touchedDown = true;
      touchdownDistanceM = distanceDownRunway(data.position.x, data.position.z);
      touchdownLateralM = data.position.x - RUNWAY.threshold.x;
      touchdownTimeS = data.time;
    }
    if (!stopped && touchedDown && data.onGround && data.groundSpeedMs < 0.5) {
      stopped = true;
      stopDistanceM = distanceDownRunway(data.position.x, data.position.z);
      stopTimeS = data.time;
    }

    if (!data.onGround) {
      const heightAboveThresholdM = data.altitudeM - AIRFIELD_ELEVATION_M;
      const distanceToThresholdM = data.position.z - RUNWAY.threshold.z;
      const pathHeightM = Math.max(0, distanceToThresholdM) * Math.tan(glideRad);
      const pathErrorM = heightAboveThresholdM - pathHeightM;

      const aglNow = Math.max(0, data.aglM);
      // ---- power -----------------------------------------------------------
      // Approach power holds the approach speed on the step. In the flare the
      // throttle goes to idle, which is what a landing actually does and also
      // what gets the aeroplane onto the runway: inside ground effect the wing
      // is so efficient that holding approach power all the way down turns the
      // last few metres into an infinite float - the aircraft sits two metres
      // off the pavement at seventy knots until the scenario times out.
      const approachThrottle = clamp01(0.45 + (approachMs - data.iasMs) * 0.06);
      const flareAmount = clamp01(1 - aglNow / flareStartM);
      controls.throttle = lerp(approachThrottle, 0, flareAmount * flareAmount);

      // Height is referenced to the runway threshold elevation rather than AGL,
      // because the path ends at the threshold and the ground underneath is not
      // what it is being lined up with; referenced to AGL the aeroplane "holds
      // the path" while drifting over ground that falls away beneath it.
      maxPathErrorM = Math.max(maxPathErrorM, Math.abs(pathErrorM));
      const groundSpeed = Math.max(data.groundSpeedMs, 8);
      const fpa = Math.atan2(data.verticalSpeedMs, groundSpeed);
      // Numerical pitch-rate damping. FlightData carries no angular rates - the
      // aircraft reports what an instrument panel would show, not the body-axis
      // derivatives - so the rate is recovered by differencing.
      const stepS = previousTime < 0 ? PHYS_DT : Math.max(t - previousTime, 1e-3);
      const fpaRate = (fpa - previousFpa) / stepS;
      previousTime = t;
      previousFpa = fpa;

      // The flare: bleed the descent off over the last few metres instead of
      // arriving at the ground still descending at three degrees.
      //
      // Flight path angle alone cannot hold an approach. A controller that only
      // chases angle converges to the right angle and then drifts parallel to
      // the path for as long as the deviation lasts - which is why the deviation
      // feeds back into the commanded angle here, the same way a coupled
      // autopilot flies an ILS. Without it the aeroplane arrives eight metres
      // low and settles short of the threshold.
      const pathCorrection = clamp(pathErrorM / PATH_LOOKAHEAD_M, -0.05, 0.05);
      const targetFpa = lerp(-glideRad - pathCorrection, 0, flareAmount * flareAmount);

      // PID on the flight path angle. The integral term is not optional: this
      // aeroplane needs a standing amount of back pressure just to hold a
      // three degree glide at approach power, and a proportional-only controller
      // settles wherever that offset puts it - several degrees steep - instead
      // of on the path. The integral winds up until the error is gone.
      const fpaError = targetFpa - fpa;
      fpaIntegral = clamp(fpaIntegral + fpaError * stepS, -0.6, 0.6);
      controls.elevator = clampControl(fpaError * 1.6 + fpaIntegral * 0.35 - fpaRate * 0.28);

      // ---- lateral: stay on the centreline --------------------------------
      const lateralM = data.position.x - RUNWAY.threshold.x;
      controls.aileron = clampControl(-lateralM * 0.004 - data.bankDeg * 0.05);
      controls.rudder = clampControl(-headingError(360, data.headingDeg) * 0.03 + data.betaDeg * 0.05);
      return controls;
    }

    // ---- rollout ----------------------------------------------------------
    controls.throttle = 0;
    // Brakes feathered in as it slows, so the wheels are not locked at 80 kt.
    const brake = clamp01((data.groundSpeedMs - 3) / Math.max(brakeSpeedMs - 3, 1));
    controls.brakeLeft = brake;
    controls.brakeRight = brake;
    // Keep the nose gear light enough to steer but off its back leg, and track
    // the centreline with the nosewheel and rudder. Once it has stopped there is
    // nothing to steer with and no reason to ask for anything: holding elevator
    // against a stopped aeroplane just winds up the gear.
    if (data.groundSpeedMs > 0.5) {
      // Hold the nosewheel *on* the runway, not off it. Hard braking puts the
      // inertia of the aeroplane behind the contact patches and pitches the nose
      // over; back pressure fights that, and the right amount falls away with
      // speed. Commanding a fixed nose-down input once the brakes bite drives the
      // nose into the strut, which rebounds off it and throws the aeroplane into
      // a tumble at walking pace.
      const keepNoseDown = clamp(data.noseLoadFraction * 0.4 - 0.06, -0.15, 0);
      controls.elevator = clampControl(clamp(data.groundSpeedMs * 0.006, 0, 0.2) + keepNoseDown);
      const lateralM = data.position.x - RUNWAY.threshold.x;
      controls.rudder = clampControl(-headingError(360, data.headingDeg) * 0.04 - lateralM * 0.01);
    } else {
      controls.elevator = 0;
      controls.rudder = 0;
      controls.brakeLeft = 1;
      controls.brakeRight = 1;
    }
    controls.aileron = clampControl(-data.bankDeg * 0.05);
    return controls;
  });

  const data = aircraft.getFlightData(controls);
  return {
    // The aircraft keeps its own touchdown record; read it after the fact rather
    // than trusting a copy taken mid-step.
    touchdown: aircraft.lastTouchdownRecord,
    touchdownDistanceM,
    touchdownLateralM,
    touchdownSpeedMs: aircraft.lastTouchdownRecord?.groundSpeedMs ?? 0,
    touchdownSinkMs: aircraft.lastTouchdownRecord?.verticalSpeedMs ?? 0,
    impactGs: aircraft.lastTouchdownRecord?.impactGs ?? 0,
    rolloutDistanceM: !touchedDown || !stopped ? -1 : stopDistanceM - touchdownDistanceM,
    rolloutTimeS: !touchedDown || !stopped ? -1 : stopTimeS - touchdownTimeS,
    stopped,
    crashed: data.crashed,
    events,
    data,
    maxPathErrorM,
  };
}

/**
 * How far ahead the approach controller looks when turning a glide path
 * deviation into a commanded flight path angle, metres. Shorter reacts harder
 * and oscillates; longer is lazy and arrives low.
 */
const PATH_LOOKAHEAD_M = 350;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/**
 * Smallest signed difference between two compass headings, in degrees,
 * -180..180. Headings wrap at 360, so `Math.abs(heading)` is never the right
 * way to ask "is the aircraft pointing down the runway".
 */
export function headingError(fromDeg: number, toDeg: number): number {
  return ((((toDeg - fromDeg) % 360) + 540) % 360) - 180;
}

export function runwayPosition(z = 690, x = 0): Vec3 {
  return vec3(x, AIRFIELD_ELEVATION_M + 1.16, z);
}