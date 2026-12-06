import { describe, expect, it } from 'vitest';
import { computeCoefficients, liftCoefficient, liftCurveSlope, postStallRetention, separatedFlowDrag } from '../../src/sim/aerodynamics';
import { CESSNA_172 } from '../../src/sim/spec';
import { createControls, clampControl } from '../../src/sim/controls';

import { clamp, DEG2RAD } from '../../src/sim/math';
import { flyTakeoff, makeAircraft, makeControls, simulate, startEngine } from '../helpers';

/**
 * A stall has to be a consequence of the aerodynamics, not a scripted event: it
 * happens because the wing cannot make enough lift at the angle of attack the
 * pilot has asked for, and it ends when the nose comes down and the airspeed
 * comes back. These tests check both the coefficient model and the flown result.
 */
describe('stall aerodynamics', () => {
  it('reaches its maximum lift at the critical angle', () => {
    const alphaStall = CESSNA_172.clAlphaStallDeg * DEG2RAD;
    const clAtStall = liftCoefficient(alphaStall * 0.999, CESSNA_172.clMaxClean, alphaStall, CESSNA_172);
    expect(clAtStall).toBeGreaterThan(CESSNA_172.clMaxClean * 0.98);
    expect(clAtStall).toBeLessThanOrEqual(CESSNA_172.clMaxClean);
  });

  it('has no jump in lift where the wing lets go', () => {
    const alphaStall = CESSNA_172.clAlphaStallDeg * DEG2RAD;
    const epsilon = 1e-4;
    const below = liftCoefficient(alphaStall - epsilon, CESSNA_172.clMaxClean, alphaStall, CESSNA_172);
    const above = liftCoefficient(alphaStall + epsilon, CESSNA_172.clMaxClean, alphaStall, CESSNA_172);
    // The two branches of the curve have to meet. If they do not, the aeroplane
    // gets a kick of lift at the moment of stalling, and the stall can be
    // talked out of by pulling harder - exactly the failure this model exists
    // to prevent.
    expect(Math.abs(above - below)).toBeLessThan(1e-3);

    // Every flap setting moves both ends of the curve together.
    for (const flap of [0, 1, 2, 3] as const) {
      const controls = createControls();
      controls.flap = flap;
      const at = computeCoefficients(CESSNA_172, 6 * DEG2RAD, controls);
      // The straight part of the curve runs from the zero-lift angle, not from
      // zero alpha: cl(alpha) = slope * (alpha - alphaZeroLift).
      const zeroLift = CESSNA_172.alphaZeroLiftDeg * DEG2RAD;
      expect(at.cl).toBeCloseTo(liftCurveSlope(CESSNA_172, flap) * (6 * DEG2RAD - zeroLift), 6);
      // The peak really is CLmax for that setting.
      const peak = liftCoefficient(at.alphaStallRad, at.clMax, at.alphaStallRad, CESSNA_172);
      expect(peak).toBeCloseTo(at.clMax, 6);
      // And the slopes stay in a believable range: about 0.09 per degree clean,
      // rising with flaps but not running away.
      expect(liftCurveSlope(CESSNA_172, flap) * DEG2RAD).toBeGreaterThan(0.07);
      expect(liftCurveSlope(CESSNA_172, flap) * DEG2RAD).toBeLessThan(0.16);
    }
  });

  it('loses lift past the break instead of holding it', () => {
    const alphaStall = CESSNA_172.clAlphaStallDeg * DEG2RAD;
    const clMax = CESSNA_172.clMaxClean;
    // At 45 degrees a separated wing has lost a good third of its lift. A model
    // that kept it would let the aeroplane fly at any attitude, and a stall
    // would stop meaning anything.
    const at45 = Math.abs(liftCoefficient(45 * DEG2RAD, clMax, alphaStall, CESSNA_172));
    expect(at45).toBeLessThan(clMax * 0.7);
    expect(at45).toBeGreaterThan(clMax * 0.35);
    // And at ninety degrees the wing is edge on to the flow: no lift at all.
    const at90 = Math.abs(liftCoefficient(89.9 * DEG2RAD, clMax, alphaStall, CESSNA_172));
    expect(at90).toBeLessThan(clMax * 0.2);
  });

  it('the retention curve falls monotonically past the break', () => {
    let previous = Infinity;
    for (let i = 0; i <= 20; i++) {
      const value = postStallRetention(i / 20);
      expect(value).toBeLessThanOrEqual(previous + 1e-9);
      previous = value;
    }
    expect(postStallRetention(0)).toBeCloseTo(1, 6);
    expect(postStallRetention(1)).toBeLessThan(0.2);
  });

  it('charges heavy drag for separated flow', () => {
    const alphaStall = CESSNA_172.clAlphaStallDeg * DEG2RAD;
    // Just before the break there is no separated-flow drag at all.
    expect(separatedFlowDrag(alphaStall - 5 * DEG2RAD, alphaStall, CESSNA_172)).toBeLessThan(0.02);
    // Deep in the stall the wing costs more than a tonne of drag at cruise speed.
    const deep = separatedFlowDrag(50 * DEG2RAD, alphaStall, CESSNA_172);
    expect(deep).toBeGreaterThan(0.8);
    // Which is what turns a stalled aeroplane into a descending mush.
    const coefficients = computeCoefficients(CESSNA_172, 50 * DEG2RAD, createControls());
    expect(coefficients.cd).toBeGreaterThan(1);
    expect(coefficients.stalled).toBe(true);
  });

  it('flaps lower the stall speed', () => {
    const clean = computeCoefficients(CESSNA_172, 20 * DEG2RAD, createControls());
    const flappedControls = createControls();
    flappedControls.flap = 2;
    const flapped = computeCoefficients(CESSNA_172, 20 * DEG2RAD, flappedControls);
    expect(flapped.alphaStallRad).toBeLessThan(clean.alphaStallRad);
    expect(flapped.clMax).toBeGreaterThan(clean.clMax);
  });

  it('warns as the critical angle approaches rather than at the break', () => {
    const controls = createControls();
    const alphaStall = CESSNA_172.clAlphaStallDeg * DEG2RAD;
    const justBefore = computeCoefficients(CESSNA_172, alphaStall - 2 * DEG2RAD, controls);
    expect(justBefore.stalled).toBe(false);
    expect(justBefore.stallSeverity).toBeGreaterThan(0);
    expect(justBefore.stallSeverity).toBeLessThan(1);
    const past = computeCoefficients(CESSNA_172, alphaStall + 2 * DEG2RAD, controls);
    expect(past.stalled).toBe(true);
    expect(past.stallSeverity).toBeCloseTo(1, 1);
  });
});

describe('stall in flight', () => {
  it('occurs when the airspeed decays, not from attitude alone', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    flyTakeoff(aircraft, { climbSeconds: 20 });
    const cruising = makeControls();
    cruising.throttle = 1;
    // A normal climb at a normal climb speed: nose high, but flying.
    let stalledInClimb = false;
    simulate(aircraft, 20, (_t, data) => {
      cruising.elevator = clampControl((12 - data.pitchDeg) * 0.35);
      cruising.rudder = clampControl(data.betaDeg * 0.06);
      if (data.stalled) stalledInClimb = true;
      return cruising;
    });
    expect(stalledInClimb).toBe(false);
    expect(aircraft.getFlightData(cruising).stalled).toBe(false);
  });

  it('warns, breaks, and answers a proper recovery', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    flyTakeoff(aircraft, { climbSeconds: 20 });
    const controls = makeControls();
    controls.throttle = 0;
    let warned = false;
    let stalled = false;
    let stalledAirspeedKt = 0;
    let altitudeLostAfterStall = 0;
    let stallRecorded = false;
    let lastStallAltitude = 0;
    let recoveredAirspeedKt = 0;
    simulate(aircraft, 45, (_t, data) => {
      if (!warned && data.stallSeverity > 0.2) warned = true;
      if (!stalled && data.stalled) {
        stalled = true;
        stalledAirspeedKt = data.iasMs * 1.944;
        lastStallAltitude = data.altitudeM;
      }
      if (stalled && !stallRecorded) {
        stallRecorded = aircraft.drainEvents().some((event) => event.type === 'STALL_ENTRY');
      }
      if (stalled) altitudeLostAfterStall = Math.max(altitudeLostAfterStall, lastStallAltitude - data.altitudeM);
      // The technique lesson 5 teaches, and the only one that works: once the
      // wing lets go, take the hands off the back pressure and let the nose drop
      // until the wing is flying again, then ease back. Holding twenty degrees of
      // pitch through a stall keeps the wing stalled - which is why an aeroplane
      // flown that way for forty seconds ends up in the terrain rather than in
      // the recovery.
      controls.elevator = stalled ? clampControl((data.iasMs * 1.944 - 55) / 20) : clampControl((20 - data.pitchDeg) * 0.3);
      if (stalled && !data.stalled && data.iasMs * 1.944 > 55) recoveredAirspeedKt = data.iasMs * 1.944;
      controls.rudder = clampControl(data.betaDeg * 0.06);
      return controls;
    });
    const data = aircraft.getFlightData(controls);

    expect(warned).toBe(true);
    expect(stalled).toBe(true);
    // A trainer stalls at around 50 kt clean; anything much above that and the
    // stall is happening for the wrong reason.
    expect(stalledAirspeedKt).toBeLessThan(70);
    expect(stalledAirspeedKt).toBeGreaterThan(30);
    // A stall is not just a warning light: the aeroplane has to come down.
    expect(altitudeLostAfterStall).toBeGreaterThan(10);
    expect(stallRecorded).toBe(true);
    // And the nose-down recovery has to actually clear the stall: speed comes
    // back, the wing re-attaches, and the aeroplane is still flying.
    expect(recoveredAirspeedKt).toBeGreaterThan(stalledAirspeedKt);
    expect(data.stalled).toBe(false);
    expect(data.crashed).toBe(false);
  });

  it('drops the nose on its own once the wing lets go', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    flyTakeoff(aircraft, { climbSeconds: 20 });
    const controls = makeControls();
    controls.throttle = 0;
    // Hold the stick hard back and do nothing else. The wake blankets the tail,
    // the elevator stops working, and the aeroplane must pitch itself down.
    let peakPitch = 0;
    let pitchAfterStall = 0;
    let stalled = false;
    simulate(aircraft, 30, (_t, data) => {
      if (data.stalled) stalled = true;
      if (stalled) pitchAfterStall = Math.min(pitchAfterStall === 0 ? 999 : pitchAfterStall, data.pitchDeg);
      peakPitch = Math.max(peakPitch, data.pitchDeg);
      controls.elevator = clampControl((20 - data.pitchDeg) * 0.3);
      controls.rudder = clampControl(data.betaDeg * 0.06);
      return controls;
    });
    expect(stalled).toBe(true);
    // The nose comes down from wherever it was, without the pilot asking.
    expect(pitchAfterStall).toBeLessThan(peakPitch - 8);
  });

  it('recovers when the nose is lowered and power is applied', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    flyTakeoff(aircraft, { climbSeconds: 20 });
    const controls = makeControls();

    // Phase 1: slow it into a stall, and stop the moment the wing lets go. A
    // fixed length of time will not do - a stalled aeroplane sinks at eleven
    // metres a second, so twenty extra seconds is the difference between a
    // demonstration and a forced landing.
    controls.throttle = 0;
    let alphaAtEntry = 0;
    simulate(
      aircraft,
      40,
      (_t, data) => {
        controls.elevator = clampControl((20 - data.pitchDeg) * 0.3);
        controls.rudder = clampControl(data.betaDeg * 0.06);
        return controls;
      },
      // Three degrees past the break: really stalled, not a momentary excursion.
      { stopWhen: (data) => data.stalled && data.alphaDeg > CESSNA_172.clAlphaStallDeg + 3 },
    );
    const atEntry = aircraft.getFlightData(controls);
    expect(atEntry.stalled).toBe(true);
    alphaAtEntry = atEntry.alphaDeg;
    // A stall demonstration needs altitude to be flown out of.
    expect(atEntry.aglM).toBeGreaterThan(120);

    // Phase 2: the recovery, flown the way an instructor teaches it - release the
    // back pressure, let the nose come down, then fly out of it. The stick
    // commands are deliberately bounded: yanking full elevator the moment the
    // airspeed returns is how one stall turns into a second one.
    controls.throttle = 1;
    let recovered = false;
    let exitEvent = false;
    let minAgm = Infinity;
    let alphaAfterRecovery = 0;
    simulate(aircraft, 30, (_t, data) => {
      // Drop the nose until the flow reattaches, then hold a climb angle of
      // attack - roughly what the aeroplane needs to climb without mushing.
      const alphaTarget = data.stalled || data.alphaDeg > 12 ? 3 : 8;
      controls.elevator = clampControl(clamp((alphaTarget - data.alphaDeg) * 0.05, -0.5, 0.4));
      controls.rudder = clampControl(data.betaDeg * 0.06);
      controls.aileron = clampControl(-data.bankDeg * 0.03);
      if (recovered) alphaAfterRecovery = Math.max(alphaAfterRecovery, data.alphaDeg);
      minAgm = Math.min(minAgm, data.aglM);
      if (!data.stalled && data.verticalSpeedMs > 0.5) recovered = true;
      if (aircraft.drainEvents().some((event) => event.type === 'STALL_EXIT')) exitEvent = true;
      return controls;
    });
    const data = aircraft.getFlightData(controls);
    expect(alphaAtEntry).toBeGreaterThan(CESSNA_172.clAlphaStallDeg);
    expect(recovered).toBe(true);
    expect(exitEvent).toBe(true);
    // Recovered, and stayed recovered: the aeroplane is flying, not stalled.
    expect(data.stalled).toBe(false);
    expect(alphaAfterRecovery).toBeLessThan(CESSNA_172.clAlphaStallDeg);
    expect(minAgm).toBeGreaterThan(50);
    expect(data.onGround).toBe(false);
    expect(data.crashed).toBe(false);
    expect(data.iasMs).toBeGreaterThan(aircraft.spec.speeds.vs);
  });
});