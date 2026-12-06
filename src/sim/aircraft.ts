/**
 * The aeroplane: state, integration, and the bridge between aerodynamics,
 * engine, ground reactions and everything the instruments display.
 *
 * Integration scheme (fixed timestep, semi-implicit Euler):
 *   1. sample atmosphere + wind at the current position,
 *   2. resolve the air-relative velocity into body axes,
 *   3. accumulate forces (aero, thrust, gravity, ground) in WORLD space,
 *   4. accumulate moments (aero, power, ground) in BODY space,
 *   5. integrate linear velocity directly, and angular rates through the full
 *      asymmetric inertia tensor  I*wdot + w x (I*w) = M,
 *   6. update position and attitude.
 *
 * Everything is deterministic: the same controls and clock produce identical
 * state, which is what makes the test suite meaningful.
 */

import { G, densityFromPt, densityAltitudeM } from './constants';
import { Engine, type EngineSnapshot } from './engine';
import { FLAP_SETTINGS, clampControl, type Controls } from './controls';
import { computeAerodynamics, controlAuthority, stallAirspeedMs, type AeroResult } from './aerodynamics';
import { sampleAtmosphere, sampleWind, type AtmosphereSample, type WindSettings } from './atmosphere';
import { solveGround, summariseGround, wheelGeometry, type WheelPatch, type WheelReaction } from './ground';
import {
  add,
  clamp,
  cross,
  dot,
  length,
  mat3Inverse,
  mat3MulVec,
  modelToAero,
  quatFromEuler,
  quatIntegrate,
  quatRotate,
  scale,
  sub,
  vec3,
  type Quat,
  type Vec3,
} from './math';
import { AIRFIELD_ELEVATION_M, RUNWAY, distanceDownRunway, isOnRunway, lateralOffsetFromRunway } from './airport';
import { sampleSurface, terrainHeight, type SurfaceType } from './terrain';
import { CESSNA_172, type AircraftSpec } from './spec';

/**
 * Below this yaw rate the tyres count as static: dry friction holds the aeroplane
 * where it is parked instead of dragging. Small enough that a turning aeroplane is
 * never caught by it, large enough that the two regimes do not alternate every
 * step and chatter.
 */
const YAW_STICK_RATE = 0.01;
/**
 * Time constant, in 1/s, with which the static branch scrubs out a yaw rate that
 * is already there. Fast compared with a physics step's neighbours, so the rate
 * cannot freeze into a slow permanent drift, slow enough to stay stable.
 */
const YAW_SCRUB_RATE_DECAY = 40;

export type SimEventType =
  | 'ENGINE_START'
  | 'ENGINE_STOP'
  | 'TAKEOFF'
  | 'TOUCHDOWN'
  | 'STALL_ENTRY'
  | 'STALL_EXIT'
  | 'GEAR_EXTENDED'
  | 'GEAR_RETRACTED'
  | 'GEAR_MOVING'
  | 'FLAP_CHANGE'
  | 'CRASH'
  | 'WATER_CONTACT';

export interface SimEvent {
  type: SimEventType;
  time: number;
  data?: Record<string, number | string | boolean>;
}

export interface AircraftState {
  position: Vec3;
  velocity: Vec3;
  attitude: Quat;
  /** Body rates in aero axes: p roll, q pitch, r yaw, rad/s. */
  omega: Vec3;
  time: number;
  /** Landing gear extension actually reached by the actuator, 0 = up, 1 = down. */
  gearPosition: number;
  /** Flap position actually reached by the actuator, 0..3, fractional in transit. */
  flapPosition: number;
}

export interface TouchdownRecord {
  time: number;
  verticalSpeedMs: number;
  /** Peak vertical load factor at the moment of contact, g. */
  impactGs: number;
  surface: SurfaceType;
  onRunway: boolean;
  groundSpeedMs: number;
  iasMs: number;
  bankDeg: number;
  headingErrorDeg: number;
}

export interface FlightData {
  time: number;
  position: Vec3;
  /** Ground speed, m/s. */
  groundSpeedMs: number;
  /** True airspeed (airspeed relative to the moving air), m/s. */
  tasMs: number;
  /** Equivalent airspeed, m/s - what an airspeed indicator fundamentally shows. */
  easMs: number;
  /** Indicated airspeed including a small position error, m/s. */
  iasMs: number;
  verticalSpeedMs: number;
  altitudeM: number;
  /** Height above the terrain directly below, m. */
  aglM: number;
  headingDeg: number;
  pitchDeg: number;
  bankDeg: number;
  alphaDeg: number;
  betaDeg: number;
  /** Load factor along the body up axis, g. */
  gLoad: number;
  /** Specific force felt by the pilot, body axes, m/s^2 (x forward, y right, z down). */
  feltAccel: Vec3;
  onGround: boolean;
  airtime: number;
  reactions: WheelReaction[];
  groundSurface: SurfaceType;
  noseLoadFraction: number;
  engine: EngineSnapshot;
  aero: AeroResult;
  atmosphere: AtmosphereSample;
  densityAltitudeM: number;
  wind: Vec3;
  stalled: boolean;
  stallSeverity: number;
  /** Stall speed for the current configuration in IAS, m/s. */
  stallSpeedIasMs: number;
  /** Distance down runway 36 in metres from the threshold. */
  runwayDistanceM: number;
  lateralRunwayOffsetM: number;
  onRunway: boolean;
  fuelLitres: number;
  trim: number;
  steerRad: number;
  /** Flap detent the lever is pointing at, 0..3. */
  flapCommand: number;
  /** Flap position the actuators have reached, 0..3, fractional in transit. */
  flapPosition: number;
  /** Fraction of gear extension reached, 0..1. */
  gearPosition: number;
  gearDown: boolean;
  liftN: number;
  weightN: number;
  crashed: boolean;
  damage: number;
}

export interface AircraftOptions {
  spec?: AircraftSpec;
  wind?: WindSettings;
}

/** Tail contact point used for tail-strike protection (aero body axes, m). */
const TAIL_POINT: Vec3 = { x: -3.5, y: 0, z: 0.55 };

/** Offset of the wing above/below the CG used for ground effect, m. */
const WING_OFFSET_M = 0.15;

/**
 * Height of the aircraft's reference point above the ground when it is standing
 * on its gear, metres. The wheels sit this far below the reference point in body
 * axes, so anything that places an aeroplane on the ground has to add it: a
 * position at field elevation puts the wheels inside the runway, and the
 * suspension then has to push the aeroplane out of the ground before it can do
 * anything else.
 */
export const PARKED_HEIGHT_M = 1.15;

export class Aircraft {
  readonly spec: AircraftSpec;
  readonly engine: Engine;

  state: AircraftState;
  /** Elevator trim, -trimRange..+trimRange (positive = nose up). */
  trim = 0;
  crashed = false;
  damage = 0;
  events: SimEvent[] = [];

  private windSettings: WindSettings;
  private airtime = 0;
  private wasOnGround = true;
  /** Set once this attempt has included more than a bounce of airtime. */
  private hasFlown = false;
  private wasStalled = false;
  private prevGearDown = true;
  private prevFlap = 0;
  private prevEngineState = 'OFF';
  private lastTouchdown: TouchdownRecord | null = null;
  private gLoad = 1;

  // Cached per-step results so getFlightData() never re-derives anything.
  private groundSummary = summariseGround([]);
  /**
   * Whether the aeroplane is on the ground right now, as reported to everything
   * that reads it: the instruments, the instructor and the lessons. Derived from
   * the same predicate the ground/air transitions use, so the two cannot drift
   * apart and disagree about whether the aeroplane is flying.
   */
  private groundContact = true;
  private reactions: WheelReaction[] = [];
  private aeroResult: AeroResult | null = null;
  private engineSnapshot: EngineSnapshot | null = null;
  private atmosphereSample = sampleAtmosphere(AIRFIELD_ELEVATION_M);
  private windVector = vec3();
  private steerAngle = 0;
  private feltAcceleration = vec3();
  private lastControls: Controls | null = null;

  constructor(options: AircraftOptions = {}) {
    this.spec = options.spec ?? CESSNA_172;
    this.engine = new Engine(this.spec);
    this.windSettings = options.wind ?? { speedMs: 3, fromDeg: 340, turbulence: 0.25, seed: 1337 };
    this.state = defaultState();
  }

  /** Put the aircraft on the ramp, engine cold, ready for a start. */
  reset(options: {
    position?: Vec3;
    velocity?: Vec3;
    headingDeg?: number;
    pitchDeg?: number;
    bankDeg?: number;
    fuelLitres?: number;
    time?: number;
  } = {}): void {
    const heading = options.headingDeg ?? 0;
    const pitch = options.pitchDeg ?? 0;
    const bank = options.bankDeg ?? 0;
    const position = options.position ? { ...options.position } : defaultState().position;
    this.state = {
      position,
      velocity: options.velocity ? { ...options.velocity } : vec3(),
      attitude: quatFromEuler((heading * Math.PI) / 180, (pitch * Math.PI) / 180, (bank * Math.PI) / 180),
      omega: vec3(),
      time: options.time ?? 0,
      gearPosition: 1,
      flapPosition: 0,
    };
    this.engine.reset(options.fuelLitres);
    this.trim = 0;
    this.crashed = false;
    this.damage = 0;
    this.airtime = 0;
    this.wasOnGround = true;
    this.hasFlown = false;
    this.wasStalled = false;
    this.prevEngineState = 'OFF';
    this.prevGearDown = this.lastControls?.gearDown ?? true;
    this.prevFlap = this.lastControls?.flap ?? 0;
    this.lastTouchdown = null;
    this.events.length = 0;
    this.gLoad = 1;
    this.groundSummary = summariseGround([]);
    this.reactions = [];
    this.feltAcceleration = vec3();
    this.aeroResult = null;
    this.engineSnapshot = null;
    this.groundContact = this.restingOnTheGround(
      position.y - terrainHeight(position.x, position.z),
      this.state.velocity.y,
      this.state.gearPosition > 0.5,
    );
  }

  setWind(settings: WindSettings): void {
    this.windSettings = settings;
  }

  /**
   * Declare the aeroplane airborne without generating a takeoff event, and throw
   * away any touchdown record from before.
   *
   * Anything that starts a flight already in the air needs this: a training
   * scenario that begins on final, or a test fixture that teleports the aircraft
   * off the ramp. Without it the first ground/air transition of the new flight
   * reads as a landing, and the landing evaluation scores the ramp.
   */
  markAirborne(): void {
    this.wasOnGround = false;
    this.lastTouchdown = null;
    this.events.length = 0;
  }

  /**
   * Put the aeroplane somewhere in the air already flying, leaving the engine
   * alone.
   *
   * `reset` is a cold-and-dark start and stops the engine, so it cannot be used
   * to set up a lesson or a scenario that begins mid-flight. The clock is carried
   * over: this is the same aeroplane continuing, not a new one.
   */
  place(options: {
    position: Vec3;
    velocity: Vec3;
    headingDeg: number;
    pitchDeg?: number;
    bankDeg?: number;
    gearPosition?: number;
    flapPosition?: number;
  }): void {
    this.state = {
      position: { ...options.position },
      velocity: { ...options.velocity },
      attitude: quatFromEuler(
        (options.headingDeg * Math.PI / 180),
        ((options.pitchDeg ?? 0) * Math.PI / 180),
        ((options.bankDeg ?? 0) * Math.PI / 180),
      ),
      omega: vec3(),
      time: this.state.time,
      gearPosition: options.gearPosition ?? 1,
      flapPosition: options.flapPosition ?? 0,
    };
    this.trim = 0;
    this.crashed = false;
    this.damage = 0;
    this.airtime = 0;
    this.hasFlown = false;
    this.wasStalled = false;
    this.gLoad = 1;
    this.groundSummary = summariseGround([]);
    this.aeroResult = null;
    this.engineSnapshot = null;
    this.groundContact = this.restingOnTheGround(
      options.position.y - terrainHeight(options.position.x, options.position.z),
      options.velocity.y,
      (options.gearPosition ?? 1) > 0.5,
    );
    this.markAirborne();
    // A scenario can be placed on the ground as well as in the air. If it is, the
    // transition bookkeeping has to agree with where the wheels actually are, or
    // the first step out of it registers as a landing.
    this.wasOnGround = this.groundContact;
  }

  /**
   * Bring the engine up to a warm idle. For training that begins with power
   * available rather than with a cold magneto check.
   */
  warmEngine(fuelLitres?: number): void {
    this.engine.warmStart(this.state.time, fuelLitres);
    this.prevEngineState = 'RUNNING';
  }

  drainEvents(): SimEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  get lastTouchdownRecord(): TouchdownRecord | null {
    return this.lastTouchdown;
  }

  get airTimeSeconds(): number {
    return this.airtime;
  }

  /**
   * Seconds the engine has been running continuously, or -1 if it is not. The
   * instructor and the training lessons both need to know how long the engine has
   * been up, and only the engine knows when that was.
   */
  engineRunSeconds(timeS: number): number {
    const since = this.engine.runningSince;
    return since < 0 ? -1 : timeS - since;
  }

  /** True once this attempt has included a flight worth calling a flight. */
  get hasLeftGround(): boolean {
    return this.hasFlown;
  }

  /** Seconds since the last touchdown, or -1 if there has not been one yet. */
  secondsSinceTouchdown(timeS: number): number {
    return this.lastTouchdown ? timeS - this.lastTouchdown.time : -1;
  }

  isAirborne(): boolean {
    return !this.groundContact;
  }

  /**
   * Whether an aeroplane with this clearance and vertical speed is on the ground.
   *
   * A wheel only generates a reaction once it has penetrated the surface, so an
   * aeroplane standing on its gear at rest - wheels exactly at the static length,
   * no penetration, no force - reports no contact at all. Left alone that reads as
   * "airborne" for the first few frames of every attempt, which is enough for a
   * checklist to tick "lift-off" before the aeroplane has moved. Contact therefore
   * also means: gear down, close enough to the surface that the springs are about
   * to take the weight, and not moving vertically.
   */
  private restingOnTheGround(clearanceM: number, verticalSpeedMs: number, gearExtended: boolean): boolean {
    if (!gearExtended) return false;
    // The wheels are at or past their static length, so the springs are taking
    // the weight this step even if the penetration is small enough that the
    // reaction has not been solved yet.
    return clearanceM <= this.spec.noseGear.z + 0.02 && Math.abs(verticalSpeedMs) < 2;
  }

  /** Current control authority 0..1 - shared by the audio and the instructor. */
  currentAuthority(airspeedMs: number): number {
    return controlAuthority(airspeedMs, this.spec);
  }

  // -------------------------------------------------------------------------
  // One fixed physics step
  // -------------------------------------------------------------------------
  step(dt: number, controlsIn: Controls): void {
    if (dt <= 0) return;
    const spec = this.spec;
    const state = this.state;
    const controls: Controls = { ...controlsIn, elevator: clampControl(controlsIn.elevator + this.trim) };
    this.lastControls = controls;
    state.time += dt;

    // ---- environment -------------------------------------------------------
    this.atmosphereSample = sampleAtmosphere(state.position.y);
    const wind = sampleWind(state.position, state.time, this.windSettings);
    this.windVector = wind.world;
    const airVelocity = sub(state.velocity, wind.world);

    // ---- orientation -------------------------------------------------------
    const attitude = state.attitude;
    const invAttitude: Quat = { x: -attitude.x, y: -attitude.y, z: -attitude.z, w: attitude.w };
    const upWorld = quatRotate(attitude, vec3(0, 1, 0));
    const airBody = modelToAero(quatRotate(invAttitude, airVelocity));

    const terrainBelow = terrainHeight(state.position.x, state.position.z);
    const clearance = state.position.y - terrainBelow;

    // ---- engine ------------------------------------------------------------
    this.engineSnapshot = this.engine.update(
      dt,
      state.time,
      controls,
      this.atmosphereSample.densityRatio,
      state.position.y,
      this.wasOnGround,
      // Airspeed along the propeller axis; used for the thrust/advance-ratio term.
      Math.max(0, airBody.x),
    );

    // ---- actuators ---------------------------------------------------------
    // The gear and the flaps are motors, not switches. Selecting one starts it
    // moving and the surfaces arrive seconds later, so the flight model works
    // from where they actually are. Both are clamped to their travel limits and
    // both stop dead if the pilot reverses the handle midway, which is what a
    // real system does.
    const gearTarget = controls.gearDown ? 1 : 0;
    const gearStep = dt / Math.max(spec.actuators.gearTransitS, 0.1);
    state.gearPosition = clamp(state.gearPosition + Math.sign(gearTarget - state.gearPosition) * gearStep, 0, 1);

    const flapTarget = clamp(controls.flap, 0, FLAP_SETTINGS.length - 1);
    const flapStep = (dt * (FLAP_SETTINGS.length - 1)) / Math.max(spec.actuators.flapTransitS, 0.1);
    state.flapPosition = clamp(state.flapPosition + Math.sign(flapTarget - state.flapPosition) * flapStep, 0, FLAP_SETTINGS.length - 1);

    // The gear supports the aeroplane once the wheels are most of the way out.
    // Anything less and the struts are still folding into the wheel wells.
    const gearExtended = state.gearPosition > 0.5;

    // ---- aerodynamics ------------------------------------------------------
    this.aeroResult = computeAerodynamics(spec, {
      u: airBody.x,
      v: airBody.y,
      w: airBody.z,
      p: state.omega.x,
      q: state.omega.y,
      r: state.omega.z,
      airDensityKgM3: this.atmosphereSample.densityKgM3,
      controls,
      flapPosition: state.flapPosition,
      gearPosition: state.gearPosition,
      wingHeightM: clearance - WING_OFFSET_M,
    });

    // ---- force / moment accumulation ---------------------------------------
    // Forces are summed in world space; moments in body (aero) space.
    const forceWorld = vec3();
    const momentBody = vec3();
    const nonGravityForceWorld = vec3();

    const applyBody = (f: Vec3, m: Vec3) => {
      const fWorld = quatRotate(attitude, { x: f.y, y: -f.z, z: -f.x });
      forceWorld.x += fWorld.x;
      forceWorld.y += fWorld.y;
      forceWorld.z += fWorld.z;
      nonGravityForceWorld.x += fWorld.x;
      nonGravityForceWorld.y += fWorld.y;
      nonGravityForceWorld.z += fWorld.z;
      momentBody.x += m.x;
      momentBody.y += m.y;
      momentBody.z += m.z;
    };

    applyBody(this.aeroResult.force, this.aeroResult.moment);

    if (this.engineSnapshot.thrustN > 0) {
      applyBody(vec3(this.engineSnapshot.thrustN, 0, 0), vec3());
      // Torque reaction rolls left, P-factor and spiral slipstream yaw left.
      // The fraction is measured from idle, not from zero: these effects are a
      // by-product of the power the engine is making above idle, and scaling them
      // by raw RPM would leave a quarter of full torque acting at idle - enough
      // to swing a hands-off approach off the centreline in under a minute, which
      // is a phantom the student has no controls for. At full throttle the
      // fraction is exactly what it was (1.0), so takeoff behaviour is unchanged.
      const powerFraction = clamp(
        (this.engineSnapshot.rpm - spec.engine.idleRpm) / Math.max(spec.engine.rpmAtFullThrottle - spec.engine.idleRpm, 1),
        0,
        1.15,
      );
      momentBody.x -= spec.engine.powerRollNm * powerFraction;
      momentBody.z -= spec.engine.powerYawNm * powerFraction;
    }

    forceWorld.y -= spec.massKg * G;

    // ---- ground contact ----------------------------------------------------
    this.reactions = [];
    this.steerAngle = 0;
    const gearDown = gearExtended;
    if (gearDown && clearance < spec.noseGear.z + 2.5) {
      this.applyGroundForces(controls, forceWorld, momentBody, nonGravityForceWorld, dt);
    }

    // ---- tail strike -------------------------------------------------------
    const summary = summariseGround(this.reactions);
    if (gearDown && summary.anyContact) {
      const tailOffset = quatRotate(attitude, { x: TAIL_POINT.y, y: -TAIL_POINT.z, z: -TAIL_POINT.x });
      const tailY = state.position.y + tailOffset.y;
      const tailGround = terrainHeight(state.position.x + tailOffset.x, state.position.z + tailOffset.z);
      const penetration = Math.max(0, tailGround - tailY);
      if (penetration > 0.015) {
        const tailForce = Math.min(penetration * 120000, spec.massKg * G * 8);
        forceWorld.y += tailForce;
        nonGravityForceWorld.y += tailForce;
        const momentAero = modelToAero(quatRotate(invAttitude, cross(tailOffset, vec3(0, tailForce, 0))));
        momentBody.x += momentAero.x;
        momentBody.y += momentAero.y;
        momentBody.z += momentAero.z;
        this.damage = clamp(this.damage + dt * 3, 0, 1);
      }
    }

    // ---- belly contact (gear up, or a hard flatten) ------------------------
    const bellyClearance = clearance - 0.4;
    if (bellyClearance < 0 && !this.crashed) {
      const scale = clamp(-bellyClearance / 0.5, 0, 1);
      forceWorld.x -= state.velocity.x * spec.massKg * 2.5 * scale;
      forceWorld.z -= state.velocity.z * spec.massKg * 2.5 * scale;
      const lift = Math.min(spec.massKg * G * 3, -bellyClearance * 240000);
      forceWorld.y += lift;
      nonGravityForceWorld.y += lift;
      if (!gearDown) {
        this.crashed = true;
        this.damage = 1;
        this.events.push({ type: 'CRASH', time: state.time, data: { reason: 'GEAR_UP_CONTACT' } });
      } else {
        this.damage = clamp(this.damage + dt * 0.3 * scale, 0, 1);
      }
    }

    // ---- water -------------------------------------------------------------
    const surfaceSample = sampleSurface(state.position.x, state.position.z);
    if (surfaceSample.surface === 'WATER' && clearance < 1.5 && !this.crashed) {
      this.crashed = true;
      this.events.push({ type: 'WATER_CONTACT', time: state.time });
    }

    // ---- integrate linear --------------------------------------------------
    const invMass = 1 / spec.massKg;
    state.velocity.x += forceWorld.x * invMass * dt;
    state.velocity.y += forceWorld.y * invMass * dt;
    state.velocity.z += forceWorld.z * invMass * dt;

    // ---- integrate angular -------------------------------------------------
    const { ixx, iyy, izz, ixz } = spec;
    const inertia = [ixx, 0, ixz, 0, iyy, 0, ixz, 0, izz] as const;
    const invInertia = mat3Inverse([...inertia]);
    const omegaBody = vec3(state.omega.x, state.omega.y, state.omega.z);
    const iomega = mat3MulVec([...inertia], omegaBody);
    const gyroscopic = cross(omegaBody, iomega);
    const omegaDot = mat3MulVec(invInertia, sub(momentBody, gyroscopic));
    state.omega.x = clamp(state.omega.x + omegaDot.x * dt, -6, 6);
    state.omega.y = clamp(state.omega.y + omegaDot.y * dt, -6, 6);
    state.omega.z = clamp(state.omega.z + omegaDot.z * dt, -6, 6);

    state.attitude = quatIntegrate(state.attitude, { x: state.omega.y, y: -state.omega.z, z: -state.omega.x, w: 0 }, dt);

    state.position.x += state.velocity.x * dt;
    state.position.y += state.velocity.y * dt;
    state.position.z += state.velocity.z * dt;

    // ---- bookkeeping -------------------------------------------------------
    this.groundSummary = summariseGround(this.reactions);
    const onGroundNow = this.groundSummary.anyContact || this.restingOnTheGround(clearance, state.velocity.y, gearDown);
    this.groundContact = onGroundNow;

    // Load factor and the acceleration the pilot actually feels.
    const weightN = spec.massKg * G;
    const gMeasured = dot(nonGravityForceWorld, upWorld) / weightN;
    this.gLoad += (gMeasured - this.gLoad) * clamp(dt * 12, 0, 1);
    // Gravity is excluded from nonGravityForceWorld, so this is exactly the
    // acceleration the pilot feels through the seat.
    this.feltAcceleration = modelToAero(quatRotate(invAttitude, scale(nonGravityForceWorld, invMass)));

    this.updateTransitions(controls, onGroundNow, this.groundSummary, dt);
  }

  private applyGroundForces(
    controls: Controls,
    forceWorld: Vec3,
    momentBody: Vec3,
    nonGravityForceWorld: Vec3,
    dt: number,
  ): void {
    const spec = this.spec;
    const state = this.state;
    const invAttitude: Quat = { x: -state.attitude.x, y: -state.attitude.y, z: -state.attitude.z, w: state.attitude.w };
    const wheels = wheelGeometry(spec, true, controls.brakeLeft, controls.brakeRight, controls.parkingBrake);
    const groundSpeed = length(vec3(state.velocity.x, 0, state.velocity.z));

    // Nosewheel steering: full authority at taxi speed, fading out above ~17 kt
    // where the tyre can no longer hold a turn and the aeroplane is flown on the
    // rudder instead. The sign follows the pedal throughout - reversing it with
    // speed would steer the nose away from the rudder that is being pressed.
    const fade = 1 - clamp((groundSpeed - 4) / 14, 0, 1);
    this.steerAngle = spec.rudderMaxDeg * (Math.PI / 180) * clampControl(controls.rudder) * fade;

    // Angular velocity expressed in model axes so it can be crossed with the
    // model-space lever arm before being rotated back to world space.
    const omegaModel = vec3(state.omega.y, -state.omega.z, -state.omega.x);
    const patches: WheelPatch[] = wheels.map((wheel) => {
      const lever = quatRotate(state.attitude, { x: wheel.y, y: -wheel.z, z: -wheel.x });
      const rotational = quatRotate(state.attitude, cross(omegaModel, lever));
      return {
        label: wheel.label,
        position: add(state.position, lever),
        velocity: add(state.velocity, rotational),
        lever,
        steerable: wheel.steerable,
        brakePedal: wheel.brakePedal,
      };
    });

    const reactions = solveGround({
      spec,
      // The friction impulses are divided by the timestep, so this has to be the
      // step actually being integrated, not a nominal one.
      dt,
      patches,
      steerRad: this.steerAngle,
      forwardSpeedMs: groundSpeed,
      // Aero body x is forward; the same (x, y, z) -> (y, -z, -x) mapping used for
      // forces turns that into the world direction the nose is pointing.
      forwardWorld: quatRotate(state.attitude, vec3(0, 0, -1)),
    });

    for (const reaction of reactions) {
      this.reactions.push(reaction);
      forceWorld.x += reaction.force.x;
      forceWorld.y += reaction.force.y;
      forceWorld.z += reaction.force.z;
      nonGravityForceWorld.x += reaction.force.x;
      nonGravityForceWorld.y += reaction.force.y;
      nonGravityForceWorld.z += reaction.force.z;
      const momentAero = modelToAero(quatRotate(invAttitude, cross(reaction.lever, reaction.force)));
      momentBody.x += momentAero.x;
      momentBody.y += momentAero.y;
      momentBody.z += momentAero.z;
    }

    // Resistance to rocking. See spec.ground.rockDampingNsPerRad. Roll and pitch
    // only: yaw is left alone because the nosewheel steers and the rudder works,
    // and both of these moments are already in aero body axes, where roll is x
    // and pitch is y, so no frame conversion is needed.
    const totalNormal = reactions.reduce((sum, reaction) => sum + reaction.normalN, 0);
    if (totalNormal > 1) {
      const damping = spec.ground.rockDampingNsPerRad * totalNormal;
      momentBody.x -= state.omega.x * damping;
      momentBody.y -= state.omega.y * damping;

      // Yaw scrub. Two regimes, because that is how a tyre actually behaves:
      // below a crawling rate the wheels are not swivelling, so everything that
      // wants to rotate the aeroplane has to beat the break-away torque first,
      // and any rate already there is scrubbed out inside a couple of steps;
      // above it the contact patches are dragging and the resistance is viscous.
      // Switching between them at a small rate rather than at zero keeps the pair
      // from chattering every step.
      const yawRate = state.omega.z;
      const scrubDampingNm = spec.ground.yawScrubNsPerRad * totalNormal;
      const breakAwayNm = spec.ground.yawBreakAwayNmPerKN * (totalNormal / 1000);
      if (Math.abs(yawRate) < YAW_STICK_RATE) {
        if (Math.abs(momentBody.z) <= breakAwayNm) {
          // Held. Cancel whatever is trying to turn it — the wind on the tail, a
          // gust, an asymmetric brake — and take the residual rate out quickly
          // instead of letting it freeze into a slow permanent drift.
          momentBody.z -= momentBody.z;
          momentBody.z -= Math.sign(yawRate) * spec.izz * YAW_SCRUB_RATE_DECAY * Math.abs(yawRate);
        } else {
          // Breaking away: only the excess over dry friction is left to accelerate.
          momentBody.z -= Math.sign(momentBody.z) * breakAwayNm;
        }
      } else {
        momentBody.z -= yawRate * scrubDampingNm;
        // Sliding friction keeps a little of the dry term while it is moving.
        momentBody.z -= Math.sign(yawRate) * breakAwayNm * 0.25;
      }
    }
  }

  private updateTransitions(
    controls: Controls,
    onGround: boolean,
    summary: ReturnType<typeof summariseGround>,
    dt: number,
  ): void {
    const engine = this.engineSnapshot!;
    const aero = this.aeroResult!;

    // Engine.
    if (engine.state !== this.prevEngineState) {
      if (engine.state === 'RUNNING') this.events.push({ type: 'ENGINE_START', time: this.state.time });
      if (this.prevEngineState === 'RUNNING' && (engine.state === 'OFF' || engine.state === 'FAILING')) {
        this.events.push({ type: 'ENGINE_STOP', time: this.state.time, data: { fuel: engine.fuelLitres } });
      }
      this.prevEngineState = engine.state;
    }

    // Airborne / touchdown.
    if (this.wasOnGround && !onGround) {
      this.events.push({ type: 'TAKEOFF', time: this.state.time });
    }
    if (!this.wasOnGround && onGround) {
      let vertical = 0;
      let peakNormal = 0;
      for (const r of this.reactions) {
        vertical = Math.min(vertical, r.normalVelocity);
        peakNormal = Math.max(peakNormal, r.normalN);
      }
      const impactGs = peakNormal / (this.spec.massKg * G);
      // A landing is the first contact after a real flight, not every contact
      // afterwards. An aeroplane that settles onto the runway then skips along
      // it on compressed gear reports air/ground transitions every second or
      // two, and letting the last one overwrite the record means the landing
      // report describes the skip rather than the landing. Two seconds of airtime
      // is comfortably more than any bounce and less than any second approach.
      const isLanding = this.lastTouchdown === null || this.airtime >= 2 || impactGs > 2;
      if (isLanding) {
        const data = this.getFlightData(controls);
        this.lastTouchdown = {
          time: this.state.time,
          verticalSpeedMs: vertical,
          impactGs,
          surface: summary.surface,
          onRunway: isOnRunway(this.state.position.x, this.state.position.z, 8),
          groundSpeedMs: summary.groundSpeedMs,
          iasMs: data.iasMs,
          bankDeg: data.bankDeg,
          headingErrorDeg: headingErrorToRunway(data.headingDeg),
        };
        this.events.push({
          type: 'TOUCHDOWN',
          time: this.state.time,
          data: {
            verticalSpeedMs: vertical,
            impactGs,
            surface: summary.surface,
            onRunway: this.lastTouchdown.onRunway,
            groundSpeedMs: summary.groundSpeedMs,
          },
        });
      }
      if (impactGs > 3.4) this.damage = clamp(this.damage + (impactGs - 3.4) * 0.22, 0, 1);
      if (impactGs > 9) {
        this.crashed = true;
        this.events.push({ type: 'CRASH', time: this.state.time, data: { reason: 'HARD_IMPACT', impactGs } });
      }
    }
    this.wasOnGround = onGround;
    if (!onGround) this.airtime += dt;
    else this.airtime = 0;
    // A second in the air is longer than any bounce off a rough field, so once
    // this is set the aeroplane really has flown and the flag stays set.
    if (this.airtime > 1) this.hasFlown = true;

    // Stall.
    if (aero.stalled && !this.wasStalled) {
      this.events.push({ type: 'STALL_ENTRY', time: this.state.time, data: { alphaDeg: (aero.alphaRad * 180) / Math.PI } });
    }
    if (!aero.stalled && this.wasStalled) {
      this.events.push({ type: 'STALL_EXIT', time: this.state.time });
    }
    this.wasStalled = aero.stalled;

    // Configuration.
    if (controls.gearDown !== this.prevGearDown) {
      this.events.push({
        type: controls.gearDown ? 'GEAR_EXTENDED' : 'GEAR_RETRACTED',
        time: this.state.time,
      });
      this.prevGearDown = controls.gearDown;
    }
    if (controls.flap !== this.prevFlap) {
      this.events.push({ type: 'FLAP_CHANGE', time: this.state.time, data: { flap: controls.flap } });
      this.prevFlap = controls.flap;
    }
  }

  /** Everything the instruments, HUD and instructor need. */
  getFlightData(controlsIn: Controls): FlightData {
    const spec = this.spec;
    const state = this.state;
    const controls = controlsIn;
    const attitude = state.attitude;
    const forward = quatRotate(attitude, vec3(0, 0, -1));
    const right = quatRotate(attitude, vec3(1, 0, 0));

    const airVelocity = sub(state.velocity, this.windVector);
    const airspeed = length(airVelocity);
    const densityRatio = clamp(this.atmosphereSample.densityRatio, 0.05, 1.5);
    const eas = airspeed * Math.sqrt(densityRatio);
    const ias = eas * (1 + 0.015 * clamp(eas / 70, 0, 1));

    const terrainBelow = terrainHeight(state.position.x, state.position.z);
    const headingDeg = (((Math.atan2(forward.x, -forward.z) * 180) / Math.PI + 360) % 360);
    const pitchDeg = (Math.asin(clamp(forward.y, -1, 1)) * 180) / Math.PI;
    const bankDeg = (Math.atan2(-right.y, quatRotate(attitude, vec3(0, 1, 0)).y) * 180) / Math.PI;

    const weightN = spec.massKg * G;
    // Never report the aerodynamics or the engine of a flight that has ended: a
    // reset or a repositioning invalidates them, and the fallbacks describe an
    // aeroplane at rest rather than the last one that was flown.
    const aero = this.aeroResult ?? emptyAero(spec);
    const engine = this.engineSnapshot ?? this.engine.snapshot();
    const flapCommand = clamp(controls.flap, 0, FLAP_SETTINGS.length - 1);
    const density = densityFromPt(this.atmosphereSample.pressurePa, this.atmosphereSample.temperatureK);

    return {
      time: state.time,
      position: { ...state.position },
      groundSpeedMs: length(vec3(state.velocity.x, 0, state.velocity.z)),
      tasMs: airspeed,
      easMs: eas,
      iasMs: ias,
      verticalSpeedMs: state.velocity.y,
      altitudeM: state.position.y,
      aglM: state.position.y - terrainBelow,
      headingDeg,
      pitchDeg,
      bankDeg,
      alphaDeg: (aero.alphaRad * 180) / Math.PI,
      betaDeg: (aero.betaRad * 180) / Math.PI,
      gLoad: this.gLoad,
      feltAccel: { ...this.feltAcceleration },
      onGround: this.groundContact,
      airtime: this.airtime,
      reactions: this.reactions,
      groundSurface: this.groundSummary.surface,
      noseLoadFraction: this.groundSummary.noseLoadFraction,
      engine,
      aero,
      atmosphere: this.atmosphereSample,
      densityAltitudeM: densityAltitudeM(densityRatio),
      wind: { ...this.windVector },
      stalled: aero.stalled,
      stallSeverity: aero.stallSeverity,
      stallSpeedIasMs: stallAirspeedMs(spec, state.flapPosition, spec.massKg, density),
      runwayDistanceM: distanceDownRunway(state.position.x, state.position.z),
      lateralRunwayOffsetM: lateralOffsetFromRunway(state.position.x, state.position.z),
      onRunway: isOnRunway(state.position.x, state.position.z, 4),
      fuelLitres: this.engine.fuelLitres,
      trim: this.trim,
      steerRad: this.steerAngle,
      flapCommand,
      flapPosition: state.flapPosition,
      gearPosition: state.gearPosition,
      gearDown: state.gearPosition > 0.5,
      liftN: aero.cl * aero.dynamicPressurePa * spec.wingAreaM2,
      weightN,
      crashed: this.crashed,
      damage: this.damage,
    };
  }
}

function defaultState(): AircraftState {
  return {
    position: vec3(-360, AIRFIELD_ELEVATION_M + PARKED_HEIGHT_M, 640),
    velocity: vec3(),
    attitude: quatFromEuler(Math.PI / 2, 0, 0),
    omega: vec3(),
    time: 0,
    // Parked: gear down, flaps up.
    gearPosition: 1,
    flapPosition: 0,
  };
}

function emptyAero(spec: AircraftSpec): AeroResult {
  return {
    alphaRad: 0,
    betaRad: 0,
    airspeedMs: 0,
    cl: 0,
    cd: 0,
    clMax: spec.clMaxClean,
    alphaStallRad: (spec.clAlphaStallDeg * Math.PI) / 180,
    stalled: false,
    stallSeverity: 0,
    force: vec3(),
    moment: vec3(),
    dynamicPressurePa: 0,
  };
}

/**
 * How misaligned the aeroplane is with the runway it is landing on, degrees
 * (positive = nose right of the runway direction).
 *
 * This measures the runway *axis*, not the bearing to a point on it. The two are
 * the same thing on short final, but past the threshold - which is where a
 * touchdown happens - the bearing to the threshold points backwards, and an
 * aeroplane sitting straight down the centreline reports a hundred and eighty
 * degrees of "error". Grading alignment with that number scores every landing as
 * a gross misalignment, so the comparison is against the runway heading instead.
 */
export function headingErrorToRunway(headingDeg: number): number {
  return wrapDegrees(headingDeg - RUNWAY.headingDeg);
}

/** Smallest signed difference between two compass headings, -180..180. */
export function wrapDegrees(degrees: number): number {
  let value = degrees % 360;
  if (value > 180) value -= 360;
  if (value < -180) value += 360;
  return value;
}