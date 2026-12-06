/**
 * The instructor: a rule engine over the live flight state.
 *
 * Everything this class says is a consequence of something that is actually
 * happening in the simulation. There is no timer that produces encouragement, no
 * random remark, and no message that can fire without its condition being true on
 * the frame it fires. That matters more than it sounds: an instructor who says
 * "reduce power" while the power lever is already at idle teaches the player that
 * the notifications are scenery, and from that point on nothing in the panel is
 * believed.
 *
 * Three mechanisms keep it from becoming a ticker:
 *
 *  - **Latch.** A condition that stays true is said once. "Approaching rotation
 *    speed" fires when the airspeed crosses into the band and stays quiet until
 *    the aeroplane leaves the band and comes back.
 *  - **Cooldown.** Conditions that genuinely can recur - a stall, a speed
 *    overshoot - repeat, but never more often than the interval they are given.
 *  - **Priority and a rate limit.** Warnings outrank tips, and at most one message
 *    per beat reaches the player with the rest queued behind it. A pilot being
 *    told four things at once is being told none of them.
 */

import type { Aircraft, FlightData } from '../sim/aircraft';
import type { Controls } from '../sim/controls';
import { KT, msToKt } from '../sim/constants';
import { CESSNA_172, type AircraftSpec } from '../sim/spec';

export type InstructorSeverity = 'info' | 'tip' | 'caution' | 'warning';

export interface InstructorMessage {
  /** Stable rule id, so the UI can suppress or group repeats of the same remark. */
  id: string;
  text: string;
  severity: InstructorSeverity;
  /** Simulation time the message was raised. */
  timeS: number;
}

interface RuleContext {
  data: FlightData;
  controls: Controls;
  spec: AircraftSpec;
  timeS: number;
  /** Seconds the engine has been running continuously, -1 if it is not running. */
  engineRunS: number;
  /** True once this attempt has included a flight worth calling a flight. */
  hasFlown: boolean;
  /** Seconds since the last touchdown, -1 if there has not been one. */
  sinceTouchdownS: number;
}

interface Rule {
  id: string;
  text: string | ((ctx: RuleContext) => string);
  severity: InstructorSeverity;
  /** Seconds before this rule may speak again. 0 means once per attempt. */
  repeatS: number;
  /** Higher wins when several rules qualify in the same frame. */
  priority: number;
  /** Seconds the condition must stay true before it is worth saying. Omitted
   *  rules speak the moment they qualify, which is right for warnings and
   *  wrong for conditions that pass through every aircraft briefly - an engine
   *  spooling up, for instance, sits in the low-rpm band for about a second
   *  and should not be reported as a failure to respond. */
  holdS?: number;
  test: (ctx: RuleContext) => boolean;
}

interface RuleState {
  /** True while the condition is currently satisfied. */
  active: boolean;
  /** How long the condition has been continuously satisfied. */
  heldS: number;
  /** Simulation time the rule last spoke, -Infinity if it never has. */
  lastS: number;
}

const SEVERITY_RANK: Record<InstructorSeverity, number> = { info: 0, tip: 1, caution: 2, warning: 3 };

/**
 * How long a condition must have been false before a latched rule may speak
 * again. Without this a rule whose threshold the aircraft hovers on chatters.
 */
const SETTLE_S = 1.5;

/** Minimum gap between two messages reaching the player, seconds. */
const MESSAGE_GAP_S = 0.9;

/** How many messages may wait behind the one being shown. */
const MAX_QUEUE = 3;

/** How much of the transcript the instructor panel keeps. */
const HISTORY_LIMIT = 40;

/** Knots to metres per second, for the thresholds written in knots below. */
const kt = (knots: number): number => knots / KT;

/**
 * The flap speed limit for a position the actuators have reached, interpolated
 * between the placards. A lever halfway between two detents is limited by
 * somewhere between their two placards, and quoting the wrong one would be the
 * sort of lie this file exists to avoid.
 */
const vfeFor = (spec: AircraftSpec, position: number): number => {
  const table = spec.limits.vfeMs;
  const clamped = Math.min(Math.max(position, 0), table.length - 1);
  const low = Math.floor(clamped);
  const high = Math.min(low + 1, table.length - 1);
  return table[low] + (table[high] - table[low]) * (clamped - low);
};

export class Instructor {
  private readonly spec: AircraftSpec;
  private readonly rules: Rule[];
  private readonly states = new Map<string, RuleState>();
  private history: InstructorMessage[] = [];
  private queue: InstructorMessage[] = [];
  private lastSpokenS = -Infinity;
  private timeS = 0;
  /** When each announced (non-rule) remark last spoke, for its own cooldown. */
  private readonly announcedAt = new Map<string, number>();

  constructor(spec: AircraftSpec = CESSNA_172) {
    this.spec = spec;
    this.rules = buildRules(spec);
  }

  /** Every rule this instructor can raise, for the controls and lesson reference. */
  get ruleCount(): number {
    return this.rules.length;
  }

  /** Messages already delivered to the player, oldest first. */
  get messages(): readonly InstructorMessage[] {
    return this.history;
  }

  /** The most recent message, or null. The instructor panel shows this one large. */
  get latest(): InstructorMessage | null {
    return this.history.length ? this.history[this.history.length - 1] : null;
  }

  /** Severity to colour the panel with: whatever is pending, else the last said. */
  get severity(): InstructorSeverity {
    return this.queue[0]?.severity ?? this.latest?.severity ?? 'info';
  }

  reset(): void {
    this.states.clear();
    this.announcedAt.clear();
    this.history = [];
    this.queue = [];
    this.timeS = 0;
    this.lastSpokenS = -Infinity;
  }

  /**
   * Put a remark straight into the transcript for something the rule engine did
   * not observe: a refused control action, a session event the player caused.
   * It still obeys the instructor's contract - repeats of the same id inside
   * `minGapS` are suppressed, so a key bashed against the gear interlock is
   * said once, not on every press. Returns the message that reached the player,
   * or null when it was suppressed.
   */
  announce(id: string, text: string, severity: InstructorSeverity, minGapS = 4): InstructorMessage | null {
    const last = this.announcedAt.get(id);
    if (last !== undefined && this.timeS - last < minGapS) return null;
    this.announcedAt.set(id, this.timeS);
    const message: InstructorMessage = { id, text, severity, timeS: this.timeS };
    this.remember(message);
    return message;
  }

  /**
   * Fold one frame in. Returns the messages that reached the player on this frame,
   * which may be an empty array because everything that qualified was still
   * waiting on the rate limit.
   */
  update(aircraft: Aircraft, data: FlightData, controls: Controls, dt: number): InstructorMessage[] {
    this.timeS = data.time;
    const ctx: RuleContext = {
      data,
      controls,
      spec: this.spec,
      timeS: this.timeS,
      engineRunS: aircraft.engineRunSeconds(data.time),
      hasFlown: aircraft.hasLeftGround,
      sinceTouchdownS: aircraft.secondsSinceTouchdown(data.time),
    };

    const qualified: Rule[] = [];
    for (const rule of this.rules) {
      const state = this.stateOf(rule);
      const now = rule.test(ctx);
      state.heldS = now ? state.heldS + dt : 0;

      const cooled = state.lastS === -Infinity || this.timeS - state.lastS >= rule.repeatS;
      // A one-shot says its piece and stays shut. A repeating rule has to wait for
      // its condition to have been false long enough for it to be news again.
      const armed = rule.repeatS > 0 ? cooled : !this.hasSpoken(rule);
      const settled = !state.active || state.heldS >= SETTLE_S;
      const held = state.heldS >= (rule.holdS ?? 0);
      if (now && armed && settled && held) qualified.push(rule);
      state.active = now;
    }

    qualified.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.priority - a.priority);

    const delivered: InstructorMessage[] = [];
    for (const rule of qualified) {
      const state = this.stateOf(rule);
      state.lastS = this.timeS;
      const message: InstructorMessage = {
        id: rule.id,
        text: typeof rule.text === 'string' ? rule.text : rule.text(ctx),
        severity: rule.severity,
        timeS: this.timeS,
      };
      if (this.queue.length === 0 && this.timeS - this.lastSpokenS >= MESSAGE_GAP_S) {
        this.lastSpokenS = this.timeS;
        delivered.push(message);
        this.remember(message);
      } else if (this.queue.length < MAX_QUEUE) {
        this.queue.push(message);
      }
      // Beyond the queue limit a message is dropped. A pilot who has been told
      // four things at once has stopped reading, and the fourth thing was usually
      // the one that mattered.
    }

    if (delivered.length === 0 && this.queue.length && this.timeS - this.lastSpokenS >= MESSAGE_GAP_S) {
      const next = this.queue.shift()!;
      this.lastSpokenS = this.timeS;
      delivered.push(next);
      this.remember(next);
    }

    return delivered;
  }

  private hasSpoken(rule: Rule): boolean {
    return this.stateOf(rule).lastS !== -Infinity;
  }

  private remember(message: InstructorMessage): void {
    this.history.push(message);
    if (this.history.length > HISTORY_LIMIT) this.history.splice(0, this.history.length - HISTORY_LIMIT);
  }

  private stateOf(rule: Rule): RuleState {
    let state = this.states.get(rule.id);
    if (!state) {
      state = { active: false, heldS: 0, lastS: -Infinity };
      this.states.set(rule.id, state);
    }
    return state;
  }
}

/** Rounded knots for a speed the player can act on. */
const knots = (ms: number): number => Math.round(msToKt(ms));

/**
 * The rule table, ordered by phase of flight rather than by importance, because
 * that is the order the player meets them in and it keeps the takeoff sequence
 * readable as a sequence.
 *
 * Every threshold comes from the aeroplane's own numbers: rotation speed, climb
 * speed and the placard speeds are read out of the spec rather than restated as
 * constants here, so tuning the airframe moves the instructor with it.
 */
function buildRules(spec: AircraftSpec): Rule[] {
  const { speeds, limits, engine } = spec;
  const vr = speeds.vr;
  const rules: Rule[] = [];
  const add = (rule: Rule) => rules.push(rule);

  // --- the start -------------------------------------------------------------
  add({
    id: 'engine.notCatching',
    severity: 'caution',
    repeatS: 12,
    priority: 70,
    test: (c) => c.data.engine.state === 'CRANKING' && c.controls.throttle < 0.02,
    text: 'THE ENGINE WILL NOT CATCH WITHOUT POWER. ADD A LITTLE THROTTLE WHILE YOU HOLD THE STARTER.',
  });

  add({
    id: 'engine.noMaster',
    severity: 'caution',
    repeatS: 12,
    priority: 72,
    test: (c) => c.data.engine.state === 'OFF' && !c.controls.master && c.controls.starter,
    text: 'THE MASTER SWITCH IS OFF. TURN IT ON BEFORE THE STARTER.',
  });

  add({
    id: 'engine.running',
    severity: 'info',
    repeatS: 0,
    priority: 40,
    test: (c) => c.engineRunS >= 1,
    text: 'ENGINE RUNNING. RELEASE THE PARKING BRAKE AND TAXI INTO POSITION.',
  });

  add({
    id: 'engine.fuelLow',
    severity: 'warning',
    repeatS: 60,
    priority: 95,
    test: (c) => c.data.engine.producingPower && c.data.engine.fuelLitres < spec.engine.fuelCapacityL * 0.15,
    text: 'FUEL LOW. PLAN A SHORT FLIGHT AND GET BACK ON THE GROUND.',
  });

  add({
    id: 'engine.mixtureVeryLean',
    severity: 'tip',
    repeatS: 25,
    priority: 48,
    // Leaning is a real control - the engine model caps power with it - and a
    // student who finds it deserves to be told what it just cost them. Below
    // roughly a quarter lever the mixture cap is eating real power at any
    // setting a student would call "cruising".
    test: (c) => c.data.engine.producingPower && c.controls.mixture < 0.25 && c.controls.throttle > 0.3,
    text: 'THE MIXTURE IS VERY LEAN — RICHEN IT TO PUT THE POWER BACK.',
  });

  add({
    id: 'engine.stopped',
    severity: 'warning',
    repeatS: 0,
    priority: 99,
    test: (c) => c.engineRunS > 5 && !c.data.engine.producingPower && c.data.engine.rpm < engine.idleRpm * 0.6,
    text: 'THE ENGINE HAS STOPPED. CHECK THE MASTER SWITCH, THE MAGNETOS AND THE FUEL.',
  });

  // --- taxi ------------------------------------------------------------------
  add({
    id: 'taxi.tooFast',
    severity: 'caution',
    repeatS: 15,
    priority: 55,
    test: (c) => c.data.onGround && c.data.groundSpeedMs > kt(12),
    text: (c) => `SLOW DOWN — ${knots(c.data.groundSpeedMs)} KNOTS IS TOO FAST TO TAXI.`,
  });

  add({
    id: 'taxi.offSurface',
    severity: 'caution',
    repeatS: 15,
    priority: 65,
    test: (c) => c.data.onGround && c.data.groundSurface === 'GRASS' && c.data.groundSpeedMs > 3,
    text: 'YOU HAVE LEFT THE PAVED SURFACE. STEER BACK ONTO THE TAXIWAY.',
  });

  // --- the takeoff roll ------------------------------------------------------
  // This is the rule the whole takeoff lesson turns on: the aeroplane does not fly
  // because the stick moved, so the player has to be told why it is not flying.
  add({
    id: 'takeoff.insufficientSpeed',
    severity: 'warning',
    repeatS: 5,
    priority: 90,
    test: (c) => c.data.onGround && c.data.iasMs < vr * 0.85 && (c.controls.elevator > 0.35 || c.data.pitchDeg > 5),
    text: 'INSUFFICIENT AIRSPEED — YOU ARE NOT GOING FAST ENOUGH TO TAKE OFF.',
  });

  add({
    id: 'takeoff.throttle',
    severity: 'caution',
    repeatS: 10,
    priority: 75,
    test: (c) => c.data.onGround && c.data.groundSpeedMs > kt(4) && c.controls.throttle < 0.8,
    text: 'INCREASE THROTTLE — A TAKEOFF IS A FULL-POWER OPERATION.',
  });

  add({
    id: 'takeoff.power',
    severity: 'caution',
    repeatS: 15,
    priority: 80,
    // A spooling engine passes through the low-rpm band in about a second; a
    // brake-held line-up passes through it too. Only a condition that stays
    // true is an engine that is really not responding.
    holdS: 3,
    test: (c) =>
      c.data.onGround &&
      c.controls.throttle > 0.9 &&
      c.data.engine.producingPower &&
      c.data.engine.rpm < engine.idleRpm + (engine.maxRpm - engine.idleRpm) * 0.72 &&
      c.data.groundSpeedMs < kt(5),
    text: 'ENGINE POWER INSUFFICIENT — THE THROTTLE IS UP BUT THE ENGINE IS NOT RESPONDING.',
  });

  add({
    id: 'takeoff.approachingVr',
    severity: 'info',
    repeatS: 0,
    priority: 60,
    test: (c) => c.data.onGround && c.data.iasMs >= vr * 0.9 && c.data.iasMs < vr,
    text: () => `AIRSPEED APPROACHING ROTATION SPEED — ${knots(vr)} KNOTS.`,
  });

  add({
    id: 'takeoff.vr',
    severity: 'info',
    repeatS: 0,
    priority: 65,
    test: (c) => c.data.onGround && c.data.iasMs >= vr && c.data.groundSpeedMs > kt(10),
    text: () => `ROTATION SPEED REACHED — ${knots(vr)} KNOTS. GENTLY PULL BACK TO ROTATE.`,
  });

  add({
    id: 'takeoff.tooEarlyRotation',
    severity: 'caution',
    repeatS: 8,
    priority: 70,
    test: (c) => c.data.onGround && c.data.pitchDeg > 11 && c.data.iasMs < speeds.vx * 1.05,
    text: 'THE NOSE IS UP TOO EARLY. HOLD IT OFF UNTIL THE AIRSPEED BUILDS.',
  });

  add({
    id: 'takeoff.overrun',
    severity: 'warning',
    repeatS: 6,
    priority: 98,
    test: (c) =>
      c.data.onGround &&
      c.data.runwayDistanceM > 350 &&
      c.data.iasMs < vr * 0.9 &&
      c.data.groundSpeedMs > kt(18),
    text: 'YOU ARE RUNNING OUT OF RUNWAY. RETRACT THE THROTTLE AND STOP STRAIGHT AHEAD.',
  });

  // --- climb out -------------------------------------------------------------
  add({
    id: 'climb.positiveRate',
    severity: 'info',
    repeatS: 0,
    priority: 55,
    test: (c) => c.hasFlown && c.data.airtime > 1.2 && c.data.verticalSpeedMs > 0.8,
    text: () => `POSITIVE RATE. HOLD ${knots(spec.speeds.vy)} KNOTS AND CLIMB AWAY.`,
  });

  add({
    id: 'climb.gearCleanUp',
    severity: 'tip',
    repeatS: 0,
    priority: 45,
    test: (c) => c.hasFlown && c.data.aglM > 45 && c.data.verticalSpeedMs > 0.5 && c.data.gearDown,
    text: 'POSITIVE RATE ESTABLISHED — LANDING GEAR CAN NOW BE RETRACTED.',
  });

  add({
    id: 'climb.lowAirspeed',
    severity: 'warning',
    repeatS: 8,
    priority: 92,
    test: (c) => !c.data.onGround && !c.data.stalled && c.data.aglM > 15 && c.data.iasMs < speeds.vs * 1.12,
    text: (c) => `AIRSPEED LOW — ${knots(c.data.iasMs)} KNOTS. LOWER THE NOSE AND ACCELERATE.`,
  });

  add({
    id: 'climb.terrain',
    severity: 'warning',
    repeatS: 4,
    priority: 99,
    test: (c) => !c.data.onGround && c.data.aglM < 30 && c.data.verticalSpeedMs < -3.5,
    text: 'TERRAIN — YOU ARE DESCENDING INTO THE GROUND. LEVEL OFF AND CLIMB.',
  });

  // --- the stall -------------------------------------------------------------
  add({
    id: 'stall.warning',
    severity: 'warning',
    repeatS: 5,
    priority: 97,
    test: (c) => c.data.stalled || c.data.alphaDeg > spec.clAlphaStallDeg - 1.5,
    text: 'STALL WARNING — LOWER THE NOSE AND INCREASE AIRSPEED.',
  });

  add({
    id: 'stall.approaching',
    severity: 'caution',
    repeatS: 12,
    priority: 85,
    // Airborne only. An aeroplane sitting on the ramp has an airspeed indicator
    // reading zero, which is below the stall speed for any configuration, and
    // telling a parked pilot that they are about to stall would be the single
    // most convincing way to prove the instructor does not work.
    test: (c) =>
      !c.data.onGround &&
      !c.data.stalled &&
      // There has to be airspeed for "speed is decreasing" to mean anything. The
      // floor also keeps the rule off an aeroplane that is not flying: its
      // indicator reads zero, which is below the stall speed of any configuration.
      c.data.iasMs > kt(20) &&
      c.data.iasMs < c.data.stallSpeedIasMs * 1.18,
    text: (c) => `SPEED IS DECREASING — ${knots(c.data.stallSpeedIasMs)} KNOTS IS THE STALL SPEED FOR THIS CONFIGURATION.`,
  });

  add({
    id: 'stall.recovered',
    severity: 'info',
    repeatS: 0,
    priority: 50,
    test: (c) => c.hasFlown && !c.data.stalled && c.data.iasMs > c.data.stallSpeedIasMs * 1.25,
    text: 'STALL RECOVERED. NOSE DOWN, WINGS LEVEL, THEN SMOOTHLY BACK INTO THE CLIMB.',
  });

  // --- configuration ---------------------------------------------------------
  add({
    id: 'config.flapsOverspeed',
    severity: 'caution',
    repeatS: 12,
    priority: 88,
    test: (c) => c.data.flapPosition >= 1 && c.data.iasMs > vfeFor(spec, c.data.flapPosition) * 1.02,
    text: (c) =>
      `FLAPS OVERSPEED — ${knots(vfeFor(spec, c.data.flapPosition))} KNOTS IS THE LIMIT FOR THIS SETTING. RETRACT ONE NOTCH.`,
  });

  add({
    id: 'config.gearOverspeed',
    severity: 'caution',
    repeatS: 12,
    priority: 88,
    test: (c) => !c.data.gearDown && c.data.iasMs > limits.gearExtendMs * 1.02,
    text: () => `GEAR EXTENSION SPEED EXCEEDED — ${knots(limits.gearExtendMs)} KNOTS IS THE PLACARD.`,
  });

  add({
    id: 'config.configureForLanding',
    severity: 'tip',
    repeatS: 30,
    priority: 35,
    test: (c) =>
      !c.data.onGround && c.data.aglM < 90 && c.data.verticalSpeedMs < -1 && c.data.flapPosition < 1 && !c.data.gearDown,
    text: 'CONFIGURE FOR LANDING — GEAR DOWN AND FLAPS.',
  });

  // --- the approach and the landing ------------------------------------------
  add({
    id: 'approach.tooSteep',
    severity: 'caution',
    repeatS: 10,
    priority: 70,
    test: (c) => !c.data.onGround && c.data.aglM > 20 && c.data.aglM < 60 && c.data.verticalSpeedMs < -4,
    text: 'THE DESCENT IS TOO STRONG. SHALLOW IT AND CARRY MORE AIRSPEED.',
  });

  add({
    id: 'approach.offCentreline',
    severity: 'caution',
    repeatS: 15,
    priority: 60,
    test: (c) =>
      !c.data.onGround &&
      c.data.aglM < 45 &&
      Math.abs(c.data.lateralRunwayOffsetM) > 25 &&
      c.data.runwayDistanceM > -600 &&
      c.data.runwayDistanceM < 200,
    text: (c) =>
      `YOU ARE ${Math.round(Math.abs(c.data.lateralRunwayOffsetM))} METRES ${
        c.data.lateralRunwayOffsetM > 0 ? 'RIGHT' : 'LEFT'
      } OF THE CENTRELINE.`,
  });

  add({
    id: 'approach.short',
    severity: 'caution',
    repeatS: 20,
    priority: 78,
    test: (c) => !c.data.onGround && c.data.aglM < 12 && c.data.runwayDistanceM < -120 && c.data.verticalSpeedMs < -1,
    text: 'YOU ARE APPROACHING SHORT OF THE RUNWAY. ADD POWER AND STAY AIRBORNE.',
  });

  add({
    id: 'landing.balloon',
    severity: 'caution',
    repeatS: 10,
    priority: 80,
    test: (c) => !c.data.onGround && c.data.aglM > 3 && c.data.aglM < 25 && c.data.verticalSpeedMs > 1.8,
    text: 'YOU ARE BALLOONING. EASE THE BACK PRESSURE OFF AND LET IT SETTLE.',
  });

  add({
    id: 'landing.rollOut',
    severity: 'info',
    repeatS: 0,
    priority: 40,
    test: (c) => c.sinceTouchdownS >= 0.4 && c.data.onGround && c.data.groundSpeedMs > kt(12),
    text: 'BRAKES AS REQUIRED, AND KEEP THE WINGS LEVEL UNTIL YOU CAN STEER.',
  });

  add({
    id: 'landing.excursion',
    severity: 'warning',
    repeatS: 8,
    priority: 96,
    test: (c) => c.sinceTouchdownS >= 0 && Math.abs(c.data.lateralRunwayOffsetM) > 20,
    text: 'YOU HAVE LEFT THE RUNWAY. STOP STRAIGHT AHEAD AND CLEAR THE AIRFIELD.',
  });

  add({
    id: 'landing.crash',
    severity: 'warning',
    repeatS: 0,
    priority: 100,
    test: (c) => c.data.crashed,
    text: 'THAT WAS NOT A SAFE LANDING. PRESS R TO RESTART.',
  });

  return rules;
}
