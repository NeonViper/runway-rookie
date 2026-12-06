import { describe, expect, it } from 'vitest';
import { Instructor, type InstructorMessage } from '../../src/game/instructor';
import { AIRFIELD_ELEVATION_M, RUNWAY } from '../../src/sim/airport';
import type { Aircraft, FlightData } from '../../src/sim/aircraft';
import type { Controls } from '../../src/sim/controls';
import { vec3 } from '../../src/sim/math';
import { CESSNA_172 } from '../../src/sim/spec';
import { flyTakeoff, makeAircraft, makeControls, placeInFlight, simulate, startEngine } from '../helpers';

/**
 * The instructor is the game's only voice, so it is tested as a behaviour rather
 * than as a set of strings. Three things have to hold, and all three are
 * checkable:
 *
 *  - it says the right thing at the right moment, because the simulation state
 *    made it true;
 *  - it says nothing at all when nothing is happening;
 *  - it does not bury the player: no two messages closer than the rate limit, and
 *    a condition that stays true is announced once.
 */

/** An instructor wired to an aircraft, collecting everything it says. */
function watch(aircraft: Aircraft) {
  const instructor = new Instructor();
  const heard: InstructorMessage[] = [];
  return {
    instructor,
    heard,
    /** Deliver one frame. Call this from inside a simulate() script. */
    feed: (controls: Controls, data: FlightData) => {
      for (const message of instructor.update(aircraft, data, controls, 1 / 120)) heard.push(message);
    },
  };
}

/** Ids of the messages heard, in order. */
const ids = (heard: InstructorMessage[]): string[] => heard.map((m) => m.id);

describe('the instructor on the ground', () => {
  it('says nothing at all while the aeroplane is parked', () => {
    const aircraft = makeAircraft();
    const { heard, feed } = watch(aircraft);
    const controls = makeControls();
    simulate(aircraft, 20, (_t, data) => {
      feed(controls, data);
      return controls;
    });
    // Nothing is happening, so there is nothing to say. An instructor that opens
    // with a remark has already stopped being an instructor.
    expect(heard).toHaveLength(0);
  });

  it('complains about a starter held with the throttle closed', () => {
    const aircraft = makeAircraft();
    const { heard, feed } = watch(aircraft);
    const controls = makeControls();
    simulate(aircraft, 14, (_t, data) => {
      controls.master = true;
      controls.starter = true;
      controls.throttle = 0;
      feed(controls, data);
      return controls;
    });
    expect(heard.some((m) => m.id === 'engine.notCatching')).toBe(true);
    // And the engine really did not start, which is the point of the message.
    expect(aircraft.getFlightData(controls).engine.producingPower).toBe(false);
  });

  it('announces a running engine exactly once', () => {
    const aircraft = makeAircraft();
    const { heard, feed } = watch(aircraft);
    const controls = makeControls();
    simulate(aircraft, 30, (t, data) => {
      controls.master = true;
      controls.starter = t < 8;
      controls.throttle = t < 8 ? 0.1 : 0.25;
      feed(controls, data);
      return controls;
    });
    expect(heard.filter((m) => m.id === 'engine.running')).toHaveLength(1);
    expect(aircraft.getFlightData(controls).engine.producingPower).toBe(true);
  });
});

describe('the takeoff sequence', () => {
  it('says why the aeroplane is not flying when the stick is pulled below rotation speed', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const { heard, feed } = watch(aircraft);
    const controls = makeControls();
    let flewAtAll = false;
    simulate(aircraft, 5, (_t, data) => {
      // Full power, but nowhere near rotation speed, with the stick pulled back.
      controls.throttle = 1;
      controls.elevator = 0.8;
      feed(controls, data);
      if (!data.onGround) flewAtAll = true;
      return controls;
    });
    const message = heard.find((m) => m.id === 'takeoff.insufficientSpeed');
    expect(message, 'the pilot pulled back below rotation speed and was not told why').toBeDefined();
    expect(message!.text).toBe('INSUFFICIENT AIRSPEED — YOU ARE NOT GOING FAST ENOUGH TO TAKE OFF.');
    // The aeroplane did not fly, which is what makes the message true.
    expect(flewAtAll).toBe(false);
  });

  it('walks a real takeoff through the sequence, in order', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const { heard, feed } = watch(aircraft);
    flyTakeoff(aircraft, { climbSeconds: 20, keepGearDown: true, onStep: (data) => feed(makeControls(), data) });

    const order = ids(heard);
    const at = (id: string) => order.indexOf(id);
    expect(at('takeoff.approachingVr'), `heard: ${order.join(', ')}`).toBeGreaterThan(-1);
    expect(at('takeoff.vr')).toBeGreaterThan(at('takeoff.approachingVr'));
    expect(at('climb.positiveRate')).toBeGreaterThan(at('takeoff.vr'));
    expect(at('climb.gearCleanUp')).toBeGreaterThan(at('climb.positiveRate'));
    // Each of those is a one-shot: said once, not every frame it stays true.
    for (const id of ['takeoff.approachingVr', 'takeoff.vr', 'climb.positiveRate', 'climb.gearCleanUp']) {
      expect(order.filter((x) => x === id), `${id} repeated`).toHaveLength(1);
    }
    // The aeroplane really did what the instructor claimed it was doing.
    const data = aircraft.getFlightData(makeControls());
    expect(data.onGround).toBe(false);
    expect(data.verticalSpeedMs).toBeGreaterThan(0.5);
  });

  it('warns about a runway that is running out', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const { heard, feed } = watch(aircraft);
    const controls = makeControls();
    // Almost stationary halfway down the runway with the nose held up: the classic
    // aborted takeoff that turns into an overrun.
    placeOnRunway(aircraft, 400);
    simulate(aircraft, 25, (_t, data) => {
      controls.throttle = 0.35;
      controls.elevator = 0.6;
      controls.parkingBrake = false;
      feed(controls, data);
      return controls;
    });
    expect(heard.some((m) => m.id === 'takeoff.overrun' || m.id === 'takeoff.insufficientSpeed')).toBe(true);
  });
});

describe('the stall', () => {
  it('gives the recovery call the moment the wing lets go', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    flyTakeoff(aircraft, { climbSeconds: 20 });
    const { heard, feed } = watch(aircraft);
    const controls = makeControls();
    let stalled = false;
    simulate(aircraft, 45, (_t, data) => {
      controls.throttle = 0;
      // Hold the nose up the way a student does when the speed starts to fade.
      controls.elevator = Math.max(0, Math.min(1, (18 - data.pitchDeg) * 0.3));
      feed(controls, data);
      if (data.stalled) stalled = true;
      return controls;
    });
    const warning = heard.find((m) => m.id === 'stall.warning');
    expect(warning, `heard: ${ids(heard).join(', ')}`).toBeDefined();
    expect(warning!.text).toBe('STALL WARNING — LOWER THE NOSE AND INCREASE AIRSPEED.');
    expect(stalled).toBe(true);
  });
});

describe('message discipline', () => {
  it('never delivers two messages closer than the rate limit', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const instructor = new Instructor();
    const heard: InstructorMessage[] = [];
    const controls = makeControls();
    let previous = -Infinity;
    simulate(aircraft, 60, (t, data) => {
      controls.throttle = t < 10 ? 1 : 0.35;
      controls.elevator = t > 14 ? 0.5 : 0;
      // Spacing is measured by when the player receives each message, not by the
      // timestamp on it: a message that waited in the queue keeps the time it was
      // raised, which is when the instructor noticed rather than when it spoke.
      for (const message of instructor.update(aircraft, data, controls, 1 / 120)) {
        expect(data.time - previous).toBeGreaterThanOrEqual(0.9 - 1e-9);
        previous = data.time;
        heard.push(message);
      }
      return controls;
    });
    // The session has to have produced something worth spacing out.
    expect(heard.length).toBeGreaterThan(2);
  });

  it('says a condition that stays true only once', () => {
    const aircraft = makeAircraft();
    const { heard, feed } = watch(aircraft);
    const controls = makeControls();
    simulate(aircraft, 40, (t, data) => {
      controls.throttle = t < 6 ? 1 : 0.3;
      controls.elevator = t > 20 ? 0.6 : 0;
      feed(controls, data);
      return controls;
    });
    const counts = new Map<string, number>();
    for (const message of heard) counts.set(message.id, (counts.get(message.id) ?? 0) + 1);
    // A rule with no repeat interval is a one-shot for the whole attempt. Anything
    // that did repeat is checked against how often it is *allowed* to.
    for (const [id, count] of counts) {
      if (REPEATING.has(id)) continue;
      expect(count, `${id} fired ${count} times but is a one-shot`).toBe(1);
    }
  });

  it('raises the more serious of two simultaneous problems first', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const watched = watch(aircraft);
    const controls = makeControls();
    // Airborne at speed, then bled down towards the stall with the power at
    // idle. On the way through the approach band two rules are true on the same
    // frames - the decreasing-speed caution and the low-airspeed-in-climb
    // warning - and when they co-trigger the player has to be told the serious
    // one first. A ground scenario cannot co-trigger any more: every ground
    // condition worth reporting is now either a one-shot or held long enough
    // that a passing transient (an engine spooling, for instance) never speaks.
    placeInFlight(aircraft, {
      position: vec3(RUNWAY.threshold.x, AIRFIELD_ELEVATION_M + 300, RUNWAY.threshold.z + 4000),
      velocity: vec3(0, 0, -45),
      headingDeg: 360,
      pitchDeg: 4,
    });
    simulate(
      aircraft,
      60,
      (_t, data) => {
        controls.throttle = 0;
        controls.flap = 0;
        controls.gearDown = false;
        // Hold the nose up while there is still speed to bleed, then ease off so
        // the aeroplane does not dive straight out of the band it is meant to
        // pass through on its way to the break.
        controls.elevator = data.iasMs > data.stallSpeedIasMs * 1.05 ? 0.7 : 0;
        watched.feed(controls, data);
        return controls;
      },
      { stopWhen: (data) => data.onGround },
    );

    const byFrame = new Map<number, InstructorMessage[]>();
    for (const message of watched.heard) {
      const group = byFrame.get(message.timeS) ?? [];
      group.push(message);
      byFrame.set(message.timeS, group);
    }
    let coTriggered = 0;
    for (const group of byFrame.values()) {
      if (group.length < 2) continue;
      coTriggered++;
      const ranks = group.map((m) => SEVERITY_RANK[m.severity]);
      for (let i = 1; i < ranks.length; i++) {
        expect(ranks[i], `${group[i].id} followed ${group[i - 1].id} at the same instant`).toBeLessThanOrEqual(
          ranks[i - 1],
        );
      }
    }
    // The test is worthless if nothing ever co-triggered.
    expect(coTriggered).toBeGreaterThan(0);
  });

  it('has a rule for every phase of flight the player goes through', () => {
    const instructor = new Instructor();
    // The catalogue is what the lesson scripts and the controls reference are
    // written against; a collapse in the number means rules were lost in editing.
    expect(instructor.ruleCount).toBeGreaterThan(20);
    expect(CESSNA_172.speeds.vr).toBeGreaterThan(0);
  });
});

/** Severity ordering, mirroring the instructor's own. */
const SEVERITY_RANK: Record<InstructorMessage['severity'], number> = { info: 0, tip: 1, caution: 2, warning: 3 };

/** Rules that are allowed to say it more than once, because it can happen again. */
const REPEATING = new Set([
  'engine.notCatching',
  'engine.noMaster',
  'engine.fuelLow',
  'taxi.tooFast',
  'taxi.offSurface',
  'takeoff.insufficientSpeed',
  'takeoff.throttle',
  'takeoff.power',
  'takeoff.tooEarlyRotation',
  'takeoff.overrun',
  'climb.lowAirspeed',
  'climb.terrain',
  'stall.warning',
  'stall.approaching',
  'config.flapsOverspeed',
  'config.gearOverspeed',
  'config.configureForLanding',
  'approach.tooSteep',
  'approach.offCentreline',
  'approach.short',
  'landing.balloon',
  'landing.excursion',
]);

/** Put a running aeroplane on the runway a given distance past the threshold. */
function placeOnRunway(aircraft: Aircraft, distanceM: number): void {
  placeInFlight(aircraft, {
    position: vec3(RUNWAY.threshold.x, AIRFIELD_ELEVATION_M + 1.2, RUNWAY.threshold.z - distanceM),
    velocity: vec3(0, 0, -0.5),
    headingDeg: 360,
    pitchDeg: 0,
  });
}