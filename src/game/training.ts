/**
 * The training course.
 *
 * A lesson is not a script and it is not a quiz. It is a checklist evaluated
 * against the same flight data the instruments are drawing, frame by frame, with
 * an explanation attached to every way it can go wrong. Nothing here marks
 * anything complete because the player pressed a button or read a paragraph:
 * an objective is complete when the simulation says it happened, and a lesson is
 * failed when the simulation says something that should not have happened.
 *
 * Two consequences of that, both deliberate:
 *
 *  - Lessons are built by factory functions rather than stored as data. An
 *    objective that needs to remember something - the altitude a turn began at,
 *    whether the engine was ever running - keeps that in a closure, and replaying
 *    a lesson means building the closures again instead of clearing a list of
 *    flags. There is no reset path to forget to update.
 *  - Every lesson states how it can be failed, in words a student can act on.
 *    The failure is the teaching: "you pulled back at forty knots" is worth more
 *    than a red X.
 *
 * The runner owns no rendering and knows nothing about Three.js, so the whole
 * course can be flown headlessly in tests. That is how the lessons in this file
 * are checked: the takeoff lesson is completed by flying a takeoff, and the
 * landing lesson by flying a landing.
 */

import { liftCurveSlope } from '../sim/aerodynamics';
import { AIRFIELD_ELEVATION_M, AIRPORT, RUNWAY, distanceDownRunway, isOnRunway } from '../sim/airport';
import { Aircraft, headingErrorToRunway, PARKED_HEIGHT_M, type FlightData, type TouchdownRecord } from '../sim/aircraft';
import { sampleAtmosphere } from '../sim/atmosphere';
import { G, msToKt, M_TO_FT } from '../sim/constants';
import type { Controls } from '../sim/controls';
import { LandingEvaluator, LANDING_TIER_LABEL, type LandingReport } from '../sim/landing';
import { clamp, DEG2RAD, vec3 } from '../sim/math';
import { CESSNA_172, type AircraftSpec } from '../sim/spec';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Everything a lesson objective is allowed to look at. */
export interface LessonContext {
  data: FlightData;
  controls: Controls;
  spec: AircraftSpec;
  /** Seconds since the lesson began. */
  timeS: number;
  /** Seconds the engine has been running without a break, or -1 if it is not. */
  engineRunS: number;
  /** Seconds since the last touchdown, or -1 if there has not been one. */
  sinceTouchdownS: number;
  /** The aircraft's own record of the moment it touched down, if it has. */
  touchdown: TouchdownRecord | null;
  /** The finished landing report, for lessons graded by the evaluator. */
  landing: LandingReport | null;
  /** Length of the step this frame represents, seconds. */
  dtS: number;
}

/**
 * One line on the lesson checklist.
 *
 * `check` is called every frame for as long as the objective is outstanding. It
 * must be a question about the simulation, never about what the player intended:
 * "climbed through a thousand feet" is `aglM > 305`, and the aeroplane either is
 * or is not.
 */
export interface Objective {
  id: string;
  /** The line shown on the checklist. */
  label: string;
  /** What to do about it, offered once the player has been stuck a while. */
  hint: string;
  /** Seconds the condition must hold continuously before it counts. */
  holdS?: number;
  check: (ctx: LessonContext) => boolean;
}

export interface Lesson {
  id: number;
  title: string;
  /** One line for the selection screen. */
  summary: string;
  /** What the student can do afterwards that they could not before. */
  outcomes: string[];
  /** The briefing, read before the attempt begins. */
  briefing: string[];
  objectives: Objective[];
  /**
   * Set up the aeroplane. Called after the runner has put it back on the ramp,
   * cold and dark, so a lesson that starts in the air only has to move it and
   * bring the engine up.
   */
  setup: (aircraft: Aircraft) => void;
  /**
   * Where the controls start. A lesson that hands the student an engine which is
   * already running has to hand them the master switch as well, or the engine
   * quits on the first step and the lesson fails before it begins.
   */
  startingControls: Partial<Controls>;
  /** Seconds without progress on the current objective before a hint is offered. */
  hintAfterS: number;
  /** Seconds allowed, or null for no limit. */
  timeLimitS: number | null;
  /** What to say when the limit is reached. */
  timeoutMessage: string;
  /** Whether the landing evaluator grades this attempt. */
  gradedLanding: boolean;
  /** Explain the mistake that ended the attempt, or null while it is still going. */
  fail: (ctx: LessonContext) => string | null;
}

export type LessonStatus = 'RUNNING' | 'PASSED' | 'FAILED';

/** A checklist line as the user interface shows it. */
export interface ObjectiveProgress {
  id: string;
  label: string;
  complete: boolean;
  /** The line the player is working on right now. */
  current: boolean;
  /** 0..1 through any hold requirement. */
  holdFrac: number;
}

export interface LessonResult {
  lessonId: number;
  title: string;
  status: Exclude<LessonStatus, 'RUNNING'>;
  elapsedS: number;
  objectivesCompleted: number;
  objectivesTotal: number;
  /** Plain words about what went wrong. Null when the lesson was passed. */
  mistake: string | null;
  /** The landing report, for the lesson that is graded by one. */
  landing: LandingReport | null;
}

/** Something the interface should react to. */
export type TrainingEvent =
  | { kind: 'objective'; id: string; label: string; index: number; total: number }
  | { kind: 'hint'; text: string }
  | { kind: 'ended'; result: LessonResult };

export interface LessonSummary {
  id: number;
  title: string;
  summary: string;
  outcomes: string[];
  objectiveCount: number;
}

// ---------------------------------------------------------------------------
// Shared vocabulary
// ---------------------------------------------------------------------------

/** Knots - the number the player reads off the instrument, not the internal m/s. */
const kt = (ms: number): number => msToKt(ms);
/** Feet expressed in the metres the simulation works in. */
const ft = (feet: number): number => feet / M_TO_FT;

const engineUp = (ctx: LessonContext): boolean => ctx.data.engine.state === 'RUNNING';

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Airspeed inside a band, in knots. */
const between = (ms: number, lowKt: number, highKt: number): boolean => {
  const speed = kt(ms);
  return speed >= lowKt && speed <= highKt;
};

/** Nothing on, brakes on: an attempt that begins with the student doing the start. */
const COLD_AND_DARK: Partial<Controls> = {
  // Cold and dark means no electrical power. The magnetos are left selected: no
  // lesson in the course teaches the magneto check as an objective, and switching
  // them off here would mean every start in the game fails for a reason the
  // student was never told about.
  master: false,
  magnetos: 'BOTH',
  parkingBrake: true,
  throttle: 0,
  mixture: 1,
  carbHeat: false,
  starter: false,
  brakeLeft: 0,
  brakeRight: 0,
  flap: 0,
  gearDown: true,
  elevator: 0,
  aileron: 0,
  rudder: 0,
};

/** Engine up and brakes released: for the lessons that start with power available. */
const POWERED_UP: Partial<Controls> = { ...COLD_AND_DARK, master: true, magnetos: 'BOTH', parkingBrake: false };

/**
 * The airborne variant: engine up, brakes released, and the gear lever UP as
 * well. The airborne handoffs place the aeroplane with its wheels retracted,
 * and the gear lever inherits "down" from the parked-airway control set - which
 * would have the gear extend itself seconds into the attempt without the student
 * having selected anything. For a lesson that grades configuring the aeroplane
 * for landing that is half an objective handed out for free, and in the other
 * airborne lessons it is an uncommanded configuration change mid-flight.
 */
const POWERED_UP_AIR: Partial<Controls> = { ...POWERED_UP, gearDown: false };

/**
 * Cold and dark on the general aviation ramp, which is where every lesson that
 * begins on the ground starts.
 */
function onTheRamp(aircraft: Aircraft): void {
  // The spawn point is a position on the ground; the aeroplane's reference point
  // goes this much higher, or the wheels start inside the apron.
  aircraft.reset({
    position: vec3(AIRPORT.spawn.pos.x, AIRFIELD_ELEVATION_M + PARKED_HEIGHT_M, AIRPORT.spawn.pos.z),
    headingDeg: AIRPORT.spawn.headingDeg,
  });
}

/** On the runway, engine up, ready to go: where the takeoff lesson begins. */
function onTheRunway(aircraft: Aircraft): void {
  onTheRamp(aircraft);
  aircraft.reset({
    position: vec3(RUNWAY.threshold.x, AIRFIELD_ELEVATION_M + PARKED_HEIGHT_M, RUNWAY.threshold.z),
    headingDeg: 0,
  });
  aircraft.warmEngine();
}

/** In the air over the field with the engine running, for the airborne lessons. */
function inTheAir(aircraft: Aircraft, options: { distanceM: number; altitudeM: number; speedMs: number; pitchDeg?: number }): void {
  onTheRamp(aircraft);
  aircraft.warmEngine();
  const altitudeM = AIRFIELD_ELEVATION_M + options.altitudeM;
  // The handoff path is always the three-degree descent the velocity below
  // encodes. Pitch the aeroplane so its angle of attack starts at the one that
  // holds the handoff speed: attitude, alpha and trim then all agree at the
  // handoff, and it arrives settled - hands off, it holds its line and sinks
  // gently. Pitching at any other attitude leaves excess lift at the handoff
  // speed, and the first thing the student sees is the aeroplane ballooning
  // out of the handoff instead of flying the lesson.
  const alphaEquilibriumRad = equilibriumAlphaRad(aircraft.spec, options.speedMs, altitudeM);
  aircraft.place({
    position: vec3(RUNWAY.threshold.x, altitudeM, RUNWAY.threshold.z + options.distanceM),
    // Along a three degree path towards the threshold: runway 36 is flown
    // northbound, and north is -Z.
    velocity: vec3(0, -options.speedMs * 0.052, -options.speedMs * 0.998),
    headingDeg: 360,
    pitchDeg: options.pitchDeg ?? (alphaEquilibriumRad / DEG2RAD - 3),
    gearPosition: 0,
    flapPosition: 0,
  });
  // And hand it over trimmed: place() zeroes the trim, and with the trim at
  // zero the pitch equilibrium sits at the rigging angle - about one degree of
  // alpha, trimmed for a little over a hundred knots. Every handoff speed is
  // well below that, so a hands-off handoff begins with a nose-down moment the
  // student never asked for, and the first half minute of the lesson is a
  // phugoid dive instead of the manoeuvre.
  aircraft.trim = trimForSpeed(aircraft, options.speedMs, altitudeM);
}

/**
 * The angle of attack at which the wing makes exactly the lift that holds the
 * aeroplane's weight in steady flight at `speedMs` and `altitudeM`. Derived
 * from the lift curve in the spec rather than tabulated, so it stays correct if
 * the aerodynamics are retuned.
 */
function equilibriumAlphaRad(spec: AircraftSpec, speedMs: number, altitudeM: number): number {
  const density = sampleAtmosphere(altitudeM).densityKgM3;
  const dynamicPressure = 0.5 * density * speedMs * speedMs;
  const clRequired = (spec.massKg * G) / Math.max(dynamicPressure * spec.wingAreaM2, 1e-6);
  // The straight part of the lift curve runs from zero lift at the zero-lift
  // angle, so the holding angle sits that far above the zero-lift angle.
  return clRequired / liftCurveSlope(spec, 0) + spec.alphaZeroLiftDeg * DEG2RAD;
}

/**
 * The elevator trim at which the pitch moment balances at the equilibrium angle
 * of attack - so a hands-off aeroplane at the handoff speed neither pitches up
 * nor dives.
 */
function trimForSpeed(aircraft: Aircraft, speedMs: number, altitudeM: number): number {
  const spec = aircraft.spec;
  const alphaEquilibrium = equilibriumAlphaRad(spec, speedMs, altitudeM);
  // Moment balance at neutral stick: cmDeltaE * (trim * full travel) + cm0 +
  // cmAlpha * alpha = 0, with cmAlpha negative.
  const trim = (-spec.cm0 - spec.cmAlpha * alphaEquilibrium) / (spec.cmDeltaE * spec.elevatorMaxDeg * DEG2RAD);
  return clamp(trim, -spec.trimRange, spec.trimRange);
}

// ---------------------------------------------------------------------------
// Lesson 1 - Getting Started
// ---------------------------------------------------------------------------

/**
 * Cockpit orientation and the first start. Deliberately the least exciting lesson
 * in the course: the point is to learn where things are and that the panel is
 * honest, before anything is asked of the aeroplane in motion.
 */
function gettingStarted(): Lesson {
  // Did the engine ever catch, and did it ever quit afterwards? Both are facts
  // the failure explanations are written from.
  let started = false;
  let movedAtAll = false;

  return {
    id: 1,
    title: 'Getting Started',
    summary: 'The cockpit, the master switch and the first engine start.',
    outcomes: [
      'Find the master switch, magnetos, starter and throttle without hunting for them',
      'Start the engine the way the checklist asks for',
      'Release the parking brake and move the aeroplane under control',
    ],
    briefing: [
      'Welcome to Meridian Regional. This aeroplane is a high-wing single, and the panel in front of you is laid out the way the real one is.',
      'Every gauge on that panel is connected to something. There is no decoration on this aircraft, and there will not be any in the rest of the course.',
      'Nothing flies until the engine is running, and nothing else works - fuel, instruments, the starter - until the master switch is on.',
    ],
    objectives: [
      {
        id: 'master',
        label: 'Master switch: ON',
        hint: 'The master switch is the first thing in every start-up. Nothing else on this aeroplane has power without it.',
        check: (ctx) => ctx.controls.master,
      },
      {
        id: 'engine',
        label: 'Engine running',
        hint: 'Magneto BOTH, a little throttle - not idle, not full - and hold the starter until it catches.',
        check: (ctx) => {
          if (engineUp(ctx)) started = true;
          return engineUp(ctx);
        },
      },
      {
        id: 'warm',
        label: 'Let it warm up at idle',
        hint: 'Hold the revs down and give the engine a few seconds. It would rather idle than sit at high power cold.',
        holdS: 8,
        check: (ctx) => engineUp(ctx) && ctx.data.engine.rpm < ctx.spec.engine.idleRpm * 2.5,
      },
      {
        id: 'creep',
        label: 'Parking brake off, creep forward',
        hint: 'Release the parking brake, then a touch of throttle. You are aiming for a slow walk, not a taxi.',
        holdS: 3,
        check: (ctx) => {
          const speed = ctx.data.groundSpeedMs;
          if (speed > 1) movedAtAll = true;
          return !ctx.controls.parkingBrake && ctx.data.onGround && speed > 0.7 && speed < 4;
        },
      },
      {
        id: 'stop',
        label: 'Stop with the brakes',
        hint: 'Both brakes, gently. Squealing is not the goal; a straight, smooth stop is.',
        holdS: 2,
        check: (ctx) => ctx.data.onGround && ctx.data.groundSpeedMs < 0.4 && movedAtAll,
      },
    ],
    setup: onTheRamp,
    hintAfterS: 30,
    startingControls: COLD_AND_DARK,
    timeLimitS: null,
    timeoutMessage: '',
    gradedLanding: false,
    fail: (ctx) => {
      if (ctx.data.crashed) return 'That was not a start-up, it was an accident. The aeroplane took damage it cannot come back from.';
      if (started && !engineUp(ctx)) {
        return 'The engine stopped. Check the master switch is still on and the magnetos are on BOTH - an engine that quits after it has caught is nearly always fuel or electrical, not mechanical.';
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Lesson 2 - Engine and Taxi
// ---------------------------------------------------------------------------

/**
 * Starting from the ramp and ending lined up on runway 36 with takeoff power
 * set. The taxi is the whole lesson: throttle modulation, brakes, and staying on
 * the pavement.
 */
function engineAndTaxi(): Lesson {
  let started = false;
  let offSurfaceS = 0;
  let fastS = 0;

  return {
    id: 2,
    title: 'Engine and Taxi',
    summary: 'Start up, taxilane to runway 36 and line up for departure.',
    outcomes: [
      'Taxi at a controlled walking pace using power and brakes together',
      'Stay on the paved surfaces and follow the taxiways',
      'Line up on the runway centreline and set takeoff power',
    ],
    briefing: [
      'You are on the general aviation ramp. The taxiway runs east from here, then north to the hold-short line for runway 36.',
      'Taxi speed is walking speed. Anything faster and you have stopped steering with the brakes and started hoping.',
      'Before you line up: centreline, aligned, power checked. That is the whole of it.',
    ],
    objectives: [
      {
        id: 'engine',
        label: 'Engine running',
        hint: 'Master on, magneto BOTH, a little throttle, starter held until it catches.',
        check: (ctx) => {
          if (engineUp(ctx)) started = true;
          return engineUp(ctx);
        },
      },
      {
        id: 'taxi',
        label: 'Taxi at walking pace for ten seconds',
        hint: 'Follow the taxiway east. Small throttle corrections and occasional brake - the aeroplane should never feel like it is getting away from you.',
        holdS: 10,
        check: (ctx) =>
          engineUp(ctx) &&
          !ctx.controls.parkingBrake &&
          ctx.data.onGround &&
          ctx.data.groundSpeedMs > 1.5 &&
          ctx.data.groundSpeedMs < 7.7,
      },
      {
        id: 'lineUp',
        label: 'Line up on runway 36',
        hint: 'Turn north onto the runway, straighten the aeroplane on the centreline, and stop or creep to a halt just inside the markings.',
        holdS: 2,
        check: (ctx) =>
          ctx.data.onGround &&
          isOnRunway(ctx.data.position.x, ctx.data.position.z, 6) &&
          Math.abs(ctx.data.lateralRunwayOffsetM) < 15 &&
          Math.abs(headingErrorToRunway(ctx.data.headingDeg)) < 5,
      },
      {
        id: 'power',
        label: 'Takeoff power, checked',
        hint: 'Full throttle and hold it. Watch the revs settle and the manifold pressure come up - that is the engine telling you it is ready.',
        holdS: 2,
        check: (ctx) => ctx.controls.throttle >= 0.95 && ctx.data.onGround,
      },
    ],
    setup: onTheRamp,
    hintAfterS: 35,
    startingControls: COLD_AND_DARK,
    timeLimitS: 300,
    timeoutMessage: 'You are still looking for the runway. Five minutes is a long time to spend on a taxi.',
    gradedLanding: false,
    fail: (ctx) => {
      if (ctx.data.crashed) return 'You left the paved surface and the aeroplane took a beating. Grass is not a taxiway.';
      if (started && !engineUp(ctx)) {
        return 'The engine quit while you were taxiing. Master switch and magnetos first; if those are right, it is fuel.';
      }
      if (ctx.data.onGround && ctx.data.groundSpeedMs > 10.3) {
        // Ten point three metres a second is twenty knots. The gentler rule above
        // nudges at fifteen, which is where a taxi starts to feel rushed; this one
        // is for an aeroplane that has stopped being taxied at all.
        return 'That was not taxiing, that was a takeoff without a runway plan. Taxi speed is under twenty knots.';
      }
      // Off the pavement while moving: grass has a fraction of the grip and
      // several times the rolling resistance, so this is the mistake that ends
      // taxis in a hedge rather than one that merely feels bad.
      const moving = ctx.data.onGround && ctx.data.groundSpeedMs > 2;
      const paved = ctx.data.groundSurface === 'RUNWAY' || ctx.data.groundSurface === 'APRON';
      if (moving && !paved) {
        offSurfaceS += ctx.dtS;
        if (offSurfaceS > 4) return 'You are on the grass. Follow the taxiway - off the pavement the wheels lose almost all their grip.';
      } else {
        offSurfaceS = 0;
      }
      if (ctx.data.onGround && ctx.data.groundSpeedMs > 7.7) {
        fastS += ctx.dtS;
        if (fastS > 8) return 'You have been above taxi speed for a while now. Ease the throttle back and bring it down before the next correction.';
      } else {
        fastS = 0;
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Lesson 3 - Takeoff
// ---------------------------------------------------------------------------

/**
 * The takeoff, judged by the only things that matter: enough airspeed before
 * rotation, airborne inside the runway, a positive rate, and the gear away
 * afterwards.
 */
function takeoff(): Lesson {
  const vr = CESSNA_172.speeds.vr;
  let airborne = false;

  return {
    id: 3,
    title: 'Takeoff',
    summary: 'Accelerate, rotate at the right speed, climb away and clean up.',
    outcomes: [
      'Accelerate to rotation speed before asking the aeroplane to fly',
      'Rotate smoothly and lift off inside the runway',
      'Establish a climb and retract the gear once there is a positive rate',
    ],
    briefing: [
      'You are lined up on runway 36 with the engine running. Fourteen hundred metres of pavement.',
      'The aeroplane will not fly because you pulled the stick back. It flies because the wing has enough air flowing over it. Speed first, then attitude.',
      'Rotation speed is fifty-nine knots. Until the indicator says so, the stick stays where it is.',
    ],
    objectives: [
      {
        id: 'rotateSpeed',
        label: `Accelerate through ${Math.round(kt(vr))} knots`,
        hint: 'Full throttle, centreline, and let it build. The aeroplane accelerates steadily once the brakes are off.',
        check: (ctx) => ctx.data.onGround && ctx.data.iasMs >= vr,
      },
      {
        id: 'liftoff',
        label: 'Lift off inside the runway',
        hint: 'At rotation speed, smooth back pressure - about a second to full, not a yank. The aeroplane should leave the ground and keep going straight.',
        check: (ctx) => {
          if (!ctx.data.onGround) airborne = true;
          return !ctx.data.onGround;
        },
      },
      {
        id: 'climb',
        label: 'Establish a climb through a hundred feet',
        hint: 'Hold about twelve degrees nose up and let it accelerate to climb speed. Do not grab handfuls of elevator - the aeroplane will trade speed for altitude and give it straight back.',
        holdS: 3,
        check: (ctx) => !ctx.data.onGround && ctx.data.aglM > ft(100) && ctx.data.verticalSpeedMs > 1,
      },
      {
        id: 'cleanUp',
        label: 'Gear up with a positive rate',
        hint: 'Positive rate, gear up. It takes a few seconds to retract, so do it now rather than later.',
        holdS: 2,
        check: (ctx) => !ctx.data.onGround && !ctx.data.gearDown && ctx.data.aglM > ft(100) && ctx.data.verticalSpeedMs > 0,
      },
    ],
    setup: onTheRunway,
    hintAfterS: 30,
    startingControls: POWERED_UP,
    timeLimitS: 180,
    timeoutMessage: 'Three minutes on the runway and no takeoff. Full throttle, brakes off, and let it go.',
    gradedLanding: false,
    fail: (ctx) => {
      if (ctx.data.crashed) return 'The aeroplane is wrecked. Something in that takeoff went wrong well before this moment.';
      if (!airborne && ctx.data.onGround && distanceDownRunway(ctx.data.position.x, ctx.data.position.z) > RUNWAY.lengthM - 40) {
        return 'You ran out of runway. If the aeroplane is not flying by the end of the pavement, the decision has already been made - reduce power and stop.';
      }
      if (!airborne && ctx.data.onGround && Math.abs(ctx.data.lateralRunwayOffsetM) > 20) {
        return 'You left the runway. Hold the centreline with the nosewheel and a little rudder while the aeroplane accelerates.';
      }
      if (ctx.data.stalled && ctx.data.aglM < ft(300)) {
        return 'The wing let go right after liftoff. Rotate to about twelve degrees, not more - and if the speed is fading, lower the nose instead of pulling harder.';
      }
      if (airborne && !engineUp(ctx) && ctx.data.aglM > ft(50)) {
        return 'The engine stopped in the air. Magnetos on BOTH and the master switch on are the usual cause; an engine that quits in climb is almost always fuel or ignition.';
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Lesson 4 - Basic Flight
// ---------------------------------------------------------------------------

/**
 * Attitude, trim and coordination: climb, turn, straighten out, descend. The
 * aeroplane is handed over already flying, because the lesson is about flying it,
 * not about getting it up.
 */
function basicFlight(): Lesson {
  // The turn is judged against the altitude it started from, so the objective
  // has to remember where that was.
  let turnFrom: { heading: number; altitudeM: number } | null = null;

  return {
    id: 4,
    title: 'Basic Flight',
    summary: 'Climb, turn, hold altitude and speed, then descend.',
    outcomes: [
      'Hold a chosen altitude and airspeed with small, smooth inputs',
      'Turn by banking and watching the altitude it costs',
      'Recover to straight-and-level flight on speed',
    ],
    briefing: [
      'You are handed over at a thousand feet, level, on speed. The engine is yours.',
      'Turning is not steering. You bank, the lift that was holding you up now has a sideways component, and the aeroplane turns - and altitude starts to go. Your job is to notice that and put it back.',
      'Everything you do here should be small. An elevator input this lesson does not need is an oscillation you will be chasing for the next ten seconds.',
    ],
    objectives: [
      {
        id: 'climb',
        label: 'Climb to fifteen hundred feet',
        hint: 'A little nose up and full power. Watch the airspeed: if it starts settling below seventy knots, ease the nose down and let it accelerate.',
        holdS: 3,
        check: (ctx) => !ctx.data.onGround && ctx.data.aglM > ft(1500),
      },
      {
        id: 'turn',
        label: 'Turn ninety degrees in a bank',
        hint: 'Gently into the turn with aileron and a little rudder to keep the ball centred, then ease out as the heading comes round. Half a bank is plenty.',
        check: (ctx) => {
          if (ctx.data.onGround) return false;
          const bank = Math.abs(ctx.data.bankDeg);
          if (turnFrom === null) {
            if (bank > 15) turnFrom = { heading: ctx.data.headingDeg, altitudeM: ctx.data.aglM };
            return false;
          }
          // Abandoned the bank before finishing: allow another attempt rather
          // than grading a turn that was never committed to.
          if (bank < 6 && Math.abs(headingDifference(ctx.data.headingDeg, turnFrom.heading)) < 80) {
            turnFrom = null;
            return false;
          }
          const lostM = turnFrom.altitudeM - ctx.data.aglM;
          if (lostM > ft(500)) {
            turnFrom = null;
            return false;
          }
          return Math.abs(headingDifference(ctx.data.headingDeg, turnFrom.heading)) >= 90;
        },
      },
      {
        id: 'level',
        label: 'Wings level and on speed',
        hint: 'Ease the bank out as the horizon comes round - stopping too late is what puts you back in the other direction. Then trim for sixty to ninety knots.',
        holdS: 6,
        check: (ctx) =>
          !ctx.data.onGround && Math.abs(ctx.data.bankDeg) < 7 && between(ctx.data.iasMs, 60, 95) && ctx.data.aglM > ft(800),
      },
      {
        id: 'descent',
        label: 'Descend to nine hundred feet and hold',
        hint: 'Reduce power, ease the nose down a little, then bring the power back as it settles. Level at nine hundred feet and keep it there.',
        holdS: 5,
        check: (ctx) =>
          !ctx.data.onGround &&
          ctx.data.aglM < ft(1000) &&
          ctx.data.aglM > ft(800) &&
          Math.abs(ctx.data.verticalSpeedMs) < 1.5,
      },
    ],
    setup: (aircraft) => inTheAir(aircraft, { distanceM: 1200, altitudeM: 300, speedMs: 45 }),
    hintAfterS: 40,
    timeLimitS: 360,
    startingControls: POWERED_UP_AIR,
    timeoutMessage: 'Six minutes and the manoeuvres are not done. Climb, turn, straighten out, descend - in that order.',
    gradedLanding: false,
    fail: (ctx) => {
      if (ctx.data.crashed) return 'That ended badly. Every mistake in this lesson shows up first as something small - an oscillation, a drifting altitude, a speed that wanders.';
      if (ctx.data.stalled) {
        return 'You let the airspeed decay into a stall. In a climb, the instinct to pull harder is exactly wrong: ease the nose off, keep the wings level, and let the speed come back.';
      }
      if (!ctx.data.onGround && ctx.data.aglM < ft(300)) {
        return 'You came down close to the ground. This lesson is about flying at altitude while the aeroplane is still slow - keep plenty of sky under you.';
      }
      if (!engineUp(ctx)) return 'The engine has stopped. Magnetos BOTH, master on, and check there is fuel in the tank selector.';
      return null;
    },
  };
}

/** Smallest signed difference between two headings, degrees. */
function headingDifference(fromDeg: number, toDeg: number): number {
  let value = (toDeg - fromDeg) % 360;
  if (value > 180) value -= 360;
  if (value < -180) value += 360;
  return value;
}

// ---------------------------------------------------------------------------
// Lesson 5 - Stall Recovery
// ---------------------------------------------------------------------------

/**
 * Deliberately handing the student a stall, at an altitude where one is a
 * lesson rather than an accident, and then the recovery.
 *
 * The stall itself is not staged. The aeroplane is placed high, level and slow,
 * and everything after that is the simulation: power back, speed decaying, the
 * wing reaching its critical angle and letting go. What the lesson controls is
 * only where it starts and what counts as a failure.
 */
function stallRecovery(): Lesson {
  let stalledOnce = false;

  return {
    id: 5,
    title: 'Stall Recovery',
    summary: 'Let the wing stall, recognise it, and recover with altitude in hand.',
    outcomes: [
      'Recognise the approaching stall from the aeroplane, not from a gauge',
      'Lower the nose to reduce angle of attack before anything else',
      'Recover, level off, and lose as little altitude as the recovery allows',
    ],
    briefing: [
      'You are handed over at two thousand feet, gear up, flaps up. Plenty of sky.',
      'A stall is not an engine failure and it is not a high-speed emergency. It is the wing exceeding its critical angle of attack, and it can happen at any speed, any attitude.',
      'Pull the power back and let the speed decay. When the warning comes, the recovery is the same every time: nose down, wings level, power as required, then level off.',
      'The horn is not a command to pull. It is a command to push.',
    ],
    objectives: [
      {
        id: 'slow',
        label: 'Power back and slow to the warning',
        hint: 'Idle power, nose slightly up, and let the speed bleed away. Watch the airspeed bug and the bank - a turning aeroplane stalls faster.',
        check: (ctx) => !ctx.data.onGround && ctx.data.iasMs < ctx.data.stallSpeedIasMs * 1.05,
      },
      {
        id: 'stall',
        label: 'Let the wing actually stall',
        hint: 'Keep the nose coming up as the speed fades. The aeroplane will tell you when the wing has gone - buffet, then the nose drops.',
        check: (ctx) => {
          if (ctx.data.stalled) stalledOnce = true;
          return ctx.data.stalled;
        },
      },
      {
        id: 'recover',
        label: 'Nose down and recover',
        hint: 'Power to idle or reduced, nose down to keep the wings flying, then gentle back pressure as the speed comes up. Do not pull it out of the dive.',
        holdS: 2,
        check: (ctx) =>
          !ctx.data.onGround &&
          !ctx.data.stalled &&
          ctx.data.iasMs > ctx.data.stallSpeedIasMs * 1.3 &&
          ctx.data.aglM > ft(650),
      },
      {
        id: 'level',
        label: 'Level off above a thousand feet',
        hint: 'Wings level, throttle as needed, and trim. Then look at how much altitude that cost you - that number is the reason for nose down early.',
        holdS: 4,
        check: (ctx) =>
          !ctx.data.onGround &&
          ctx.data.aglM > ft(1000) &&
          ctx.data.verticalSpeedMs > -0.5 &&
          Math.abs(ctx.data.pitchDeg) < 12,
      },
    ],
    setup: (aircraft) => inTheAir(aircraft, { distanceM: 1200, altitudeM: 600, speedMs: 45 }),
    hintAfterS: 35,
    timeLimitS: 240,
    timeoutMessage: 'Four minutes and no stall. Reduce power, hold the nose up, and let the speed decay until the aeroplane tells you.',
    startingControls: POWERED_UP_AIR,
    gradedLanding: false,
    fail: (ctx) => {
      if (ctx.data.crashed) return 'You reached the ground. A stall recovery that ends in the terrain was never a recovery.';
      if (!ctx.data.onGround && ctx.data.aglM < ft(650) && stalledOnce) {
        return 'The stall started too low. Recovery takes a few hundred feet - which is exactly why the nose goes down the moment the warning starts, and why this is practised at altitude.';
      }
      if (!engineUp(ctx) && ctx.data.aglM > ft(300)) {
        return 'The engine has stopped. This lesson is about the wing, not the engine - bring the power back up so the recovery has something to work with.';
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Lesson 6 - Landing
// ---------------------------------------------------------------------------

/**
 * The landing, graded by the same evaluator that scores free flight. The
 * checklist here is only the shape of a landing - configure, establish, touch
 * down, stop - because the quality of each of those is the evaluator's job, and
 * duplicating its thresholds here would only give the player two answers.
 */
function landing(): Lesson {
  return {
    id: 6,
    title: 'Landing',
    summary: 'Configure, hold a stable approach, touch down and stop.',
    outcomes: [
      'Configure the aeroplane for landing in the right order, with time to spare',
      'Fly a stabilised approach: aligned, on speed, on a normal descent',
      'Touch down on the centreline and bring the aeroplane to a stop',
    ],
    briefing: [
      'You are established inbound for runway 36, about a mile out, gear up and flaps up.',
      'Configure early. Flaps and gear both take a few seconds to move, and an approach configured at forty feet is not an approach - it is an event.',
      'Aim for the numbers you have been given: sixty-eight knots with twenty degrees of flaps, a normal descent, and the runway centreline. Touch down soft, then brake straight ahead.',
    ],
    objectives: [
      {
        id: 'configure',
        label: 'Gear down, twenty degrees of flaps',
        hint: 'Gear first or flaps first - either is fine, but start now. Both take several seconds to travel, and the indicator moves with them.',
        holdS: 2,
        check: (ctx) => ctx.data.flapPosition >= 1.9 && ctx.data.gearPosition > 0.5,
      },
      {
        id: 'establish',
        label: 'Stable, aligned, on speed',
        hint: 'Sixty-eight knots, a normal descent, runway straight ahead. If any of those three is missing at five hundred feet, go around.',
        holdS: 3,
        check: (ctx) =>
          !ctx.data.onGround &&
          ctx.data.aglM < 250 &&
          ctx.data.verticalSpeedMs < -0.5 &&
          Math.abs(headingErrorToRunway(ctx.data.headingDeg)) < 10 &&
          Math.abs(ctx.data.lateralRunwayOffsetM) < 150 &&
          // Fifty-five knots is the slow end of a stabilised approach; ninety-five
          // is where it starts floating half a mile down the runway. The grade for
          // carrying too much speed is the evaluator's, not this checklist's.
          between(ctx.data.iasMs, 55, 95),
      },
      {
        id: 'touchdown',
        label: 'Touch down on the runway',
        hint: 'Hold the nose on the runway, keep it aligned, and let it settle onto the mains. The flare starts about fifteen metres up.',
        check: (ctx) => ctx.touchdown !== null && ctx.touchdown.onRunway,
      },
      {
        id: 'stop',
        label: 'Stop on the pavement',
        hint: 'Throttle back, keep the nosewheel weighted so you can steer, and brake smoothly as it slows.',
        check: (ctx) => ctx.landing !== null && ctx.landing.stoppedOnRunway,
      },
    ],
    // On a path the settled aeroplane can actually hold. The handoff is at idle
    // power with the aeroplane trimmed and configured clean, so it arrives on a
    // normal approach sink of three to four metres a second; the altitude below
    // is what that sink covers in the minute it takes to reach the threshold
    // plus the flare distance, which puts the touchdown just past the numbers.
    // A handoff geometry the setup itself cannot fly would be graded against
    // the student - a flaw of the lesson, not of the flying.
    setup: (aircraft) => inTheAir(aircraft, { distanceM: 2600, altitudeM: 240, speedMs: 43 }),
    hintAfterS: 40,
    timeLimitS: 240,
    timeoutMessage: 'Four minutes and no landing. Configure early, hold the approach, and let it onto the runway.',
    startingControls: POWERED_UP_AIR,
    gradedLanding: true,
    fail: (ctx) => {
      if (ctx.data.crashed) return 'The aeroplane is written off. That is what happens when an approach stops being stabilised.';
      if (ctx.data.stalled && !ctx.data.onGround && ctx.data.aglM < ft(200)) {
        return 'You let the speed decay into a stall on short final. An approach is flown on speed - if it is slow, add power rather than pulling back.';
      }
      if (!ctx.data.onGround && ctx.data.aglM < 3 && ctx.data.verticalSpeedMs < -3.4) {
        return 'That was a descent, not a landing. Bleed the speed off in the flare and let the aeroplane settle onto the mains instead of arriving at it.';
      }
      if (ctx.landing !== null && !ctx.landing.stoppedOnRunway && ctx.landing.overrunM > 0) {
        return 'You ran off the far end. Brakes alone will not always do it on a fast touchdown - reduce power early and use the full runway.';
      }
      // A landing that did not happen on the runway ends the attempt at once.
      // Making a student sit through the rest of the time limit to be told they
      // landed in the grass is not teaching; the explanation is. The touchdown
      // record is cleared by every reset, so it can only describe this attempt.
      if (ctx.touchdown !== null && !ctx.touchdown.onRunway) {
        if (distanceDownRunway(ctx.data.position.x, ctx.data.position.z) > RUNWAY.lengthM) {
          return 'You set the aeroplane down beyond the far end of the runway. Brakes alone will not always do it on a fast touchdown - reduce power early and use the full runway.';
        }
        return 'That was a landing off the runway, not on it. A landing only counts on the pavement: line up earlier, hold the centreline, and give yourself room to set it down.';
      }
      // Touched down on the runway but the rollout left it. The evaluator
      // closes the report the moment a rollout ends badly, so this fires while
      // the student is still watching it happen - rather than letting the
      // objectives hang until the clock runs out.
      if (ctx.landing !== null && !ctx.landing.stoppedOnRunway) {
        return 'The touchdown was on the runway, but the rollout was not - it ended off the pavement. Keep the centreline with rudder and aileron together, and brake in line with the runway.';
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// The course
// ---------------------------------------------------------------------------

const LESSON_BUILDERS: (() => Lesson)[] = [gettingStarted, engineAndTaxi, takeoff, basicFlight, stallRecovery, landing];

/** Seconds a hint keeps quiet before it is offered again on the same objective. */
const HINT_REPEAT_S = 45;

/**
 * Build a lesson by id, one-based. Out-of-range ids clamp to the ends of the
 * course rather than throwing: a lesson id that arrives from storage which no
 * longer exists should open the first lesson, not crash the menu.
 */
export function createLesson(lessonId: number): Lesson {
  const index = Math.min(Math.max(Math.round(lessonId) - 1, 0), LESSON_BUILDERS.length - 1);
  return LESSON_BUILDERS[index]();
}

/** Everything the selection screen needs, without starting an attempt. */
export function listLessons(): LessonSummary[] {
  return LESSON_BUILDERS.map((build, index) => {
    const lesson = build();
    return {
      id: index + 1,
      title: lesson.title,
      summary: lesson.summary,
      outcomes: lesson.outcomes,
      objectiveCount: lesson.objectives.length,
    };
  });
}

export const LESSON_COUNT = LESSON_BUILDERS.length;

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/**
 * Watches one attempt at one lesson.
 *
 * The owning session feeds it every physics step, exactly as it feeds the
 * instructor and the instruments, and gets back the events the interface should
 * react to. It holds no timer of its own beyond the elapsed seconds it accumulates
 * from the simulation, so a paused game is a paused lesson for free.
 */
export class LessonRunner {
  private lesson: Lesson;
  private aircraft: Aircraft | null = null;
  private evaluator: LandingEvaluator | null = null;
  private completed: boolean[] = [];
  private heldS: number[] = [];
  private elapsed = 0;
  private stuckS = 0;
  private lastHintS = -Infinity;
  private hintForIndex = -1;
  private outcome: LessonStatus = 'RUNNING';
  private finalResult: LessonResult | null = null;

  constructor(lessonId = 1, private spec: AircraftSpec = CESSNA_172) {
    this.lesson = createLesson(lessonId);
  }

  get lessonId(): number {
    return this.lesson.id;
  }

  get title(): string {
    return this.lesson.title;
  }

  get status(): LessonStatus {
    return this.outcome;
  }

  get result(): LessonResult | null {
    return this.finalResult;
  }

  get elapsedS(): number {
    return this.elapsed;
  }

  /** The landing report, for lessons that are graded by one. */
  get report(): LandingReport | null {
    return this.evaluator?.result ?? null;
  }

  /**
   * Start (or restart) an attempt with this aeroplane.
   *
   * The controls are the session's, not the runner's, so the starting positions
   * are written into the object handed in rather than owned here. Without them a
   * lesson that begins with a running engine would begin with the master switch
   * wherever the last attempt left it.
   */
  begin(aircraft: Aircraft, controls?: Controls): void {
    // Fresh closures per attempt: the accumulators inside an objective belong to
    // one attempt, and rebuilding them is how replay stays honest.
    this.lesson = createLesson(this.lesson.id);
    this.evaluator = this.lesson.gradedLanding ? new LandingEvaluator() : null;
    this.completed = this.lesson.objectives.map(() => false);
    this.heldS = this.lesson.objectives.map(() => 0);
    this.elapsed = 0;
    this.stuckS = 0;
    this.lastHintS = -Infinity;
    this.hintForIndex = -1;
    this.outcome = 'RUNNING';
    this.finalResult = null;
    this.aircraft = aircraft;

    // Every attempt starts cold and dark on the ramp. A lesson that begins in the
    // air moves it from here; a lesson that begins on the ground does not have to.
    onTheRamp(aircraft);
    this.lesson.setup(aircraft);
    if (controls) Object.assign(controls, this.lesson.startingControls);
  }

  /** Another go at the same lesson. */
  retry(): void {
    if (this.aircraft) this.begin(this.aircraft);
  }

  /** The checklist as the interface draws it. */
  progress(): ObjectiveProgress[] {
    const current = this.currentIndex();
    return this.lesson.objectives.map((objective, index) => ({
      id: objective.id,
      label: objective.label,
      complete: this.completed[index] ?? false,
      current: index === current,
      holdFrac: objective.holdS ? clamp01((this.heldS[index] ?? 0) / objective.holdS) : this.completed[index] ? 1 : 0,
    }));
  }

  /** Briefing lines for the current lesson. */
  get briefing(): readonly string[] {
    return this.lesson.briefing;
  }

  /**
   * Advance the lesson by one physics step.
   *
   * The order matters: the landing evaluator runs first so that an objective
   * asking about the report sees this frame's outcome rather than last frame's,
   * and the failure check runs before the objectives so that a lesson which has
   * just been destroyed is not also credited with completing something.
   */
  update(aircraft: Aircraft, data: FlightData, controls: Controls, dt: number): TrainingEvent[] {
    if (this.outcome !== 'RUNNING') return [];
    this.elapsed += dt;
    if (this.evaluator) this.evaluator.update(aircraft, data);

    const ctx: LessonContext = {
      data,
      controls,
      spec: this.spec,
      timeS: data.time,
      engineRunS: aircraft.engineRunSeconds(data.time),
      sinceTouchdownS: aircraft.secondsSinceTouchdown(data.time),
      touchdown: aircraft.lastTouchdownRecord,
      landing: this.evaluator?.result ?? null,
      dtS: dt,
    };

    const events: TrainingEvent[] = [];
    const mistake = this.lesson.fail(ctx);
    if (mistake) {
      // An attempt that ends mid-roll-out would otherwise freeze the landing
      // evaluator with no report: from here on this runner stops feeding it, and
      // a results screen without a report cannot show the student what actually
      // happened to the aeroplane. Close it on this frame so the graded lesson
      // always carries its report, however the attempt ended.
      if (this.evaluator?.active) this.evaluator.close(data);
      this.finish('FAILED', mistake);
      events.push({ kind: 'ended', result: this.finalResult! });
      return events;
    }

    const limit = this.lesson.timeLimitS;
    if (limit !== null && this.elapsed > limit) {
      if (this.evaluator?.active) this.evaluator.close(data);
      this.finish('FAILED', this.lesson.timeoutMessage);
      events.push({ kind: 'ended', result: this.finalResult! });
      return events;
    }

    for (let index = 0; index < this.lesson.objectives.length; index++) {
      if (this.completed[index]) continue;
      const objective = this.lesson.objectives[index];
      const satisfied = objective.check(ctx);
      this.heldS[index] = satisfied ? (this.heldS[index] ?? 0) + dt : 0;
      if (satisfied && (this.heldS[index] ?? 0) >= (objective.holdS ?? 0)) {
        this.completed[index] = true;
        events.push({
          kind: 'objective',
          id: objective.id,
          label: objective.label,
          index,
          total: this.lesson.objectives.length,
        });
      }
    }

    // A hint is only worth offering to somebody who is working on the thing it is
    // about, so it follows the first line on the checklist that is not done.
    const current = this.currentIndex();
    if (current >= 0) {
      if (current !== this.hintForIndex) {
        this.hintForIndex = current;
        this.stuckS = 0;
        this.lastHintS = -Infinity;
      }
      this.stuckS += dt;
      if (this.stuckS >= this.lesson.hintAfterS && this.elapsed - this.lastHintS >= HINT_REPEAT_S) {
        this.lastHintS = this.elapsed;
        events.push({ kind: 'hint', text: this.lesson.objectives[current].hint });
      }
    }

    if (current < 0) {
      // A graded lesson is judged by its report, not by its checklist: a landing
      // that ticks every box and arrives at forty feet per second still failed.
      const verdict = this.landingVerdict();
      this.finish(verdict ? 'FAILED' : 'PASSED', verdict);
      events.push({ kind: 'ended', result: this.finalResult! });
    }
    return events;
  }

  /** Index of the objective being worked on, or -1 when the list is complete. */
  private currentIndex(): number {
    for (let index = 0; index < this.completed.length; index++) {
      if (!this.completed[index]) return index;
    }
    return -1;
  }

  /** What the landing evaluator's verdict means for a graded lesson. */
  private landingVerdict(): string | null {
    const report = this.report;
    if (!report) return null;
    if (report.tier === 'EXCELLENT' || report.tier === 'GOOD') return null;
    const detail = report.errors[0] ?? '';
    return `The landing was graded ${LANDING_TIER_LABEL[report.tier]}.${detail ? ` ${detail}` : ''} A landing only counts for this lesson if it is a good one.`;
  }

  private finish(status: 'PASSED' | 'FAILED', mistake: string | null): void {
    this.outcome = status;
    this.finalResult = {
      lessonId: this.lesson.id,
      title: this.lesson.title,
      status,
      elapsedS: this.elapsed,
      objectivesCompleted: this.completed.filter(Boolean).length,
      objectivesTotal: this.lesson.objectives.length,
      mistake,
      landing: this.report,
    };
  }
}