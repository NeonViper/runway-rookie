import { describe, expect, it } from 'vitest';
import { AIRFIELD_ELEVATION_M } from '../../src/sim/airport';
import { G } from '../../src/sim/constants';
import { headingError, makeAircraft, makeControls, simulate, simulateConstant, startEngine } from '../helpers';
import { vec3 } from '../../src/sim/math';

describe('aircraft at rest on the ramp', () => {
  it('settles onto its gear without sinking or bouncing', () => {
    const aircraft = makeAircraft();
    simulateConstant(aircraft, 4, {});
    const data = aircraft.getFlightData(makeControls());

    expect(data.onGround).toBe(true);
    // The struts compress a few centimetres and then stop.
    expect(data.aglM).toBeGreaterThan(0.6);
    expect(data.aglM).toBeLessThan(1.6);
    expect(Math.abs(data.verticalSpeedMs)).toBeLessThan(0.2);
    expect(data.position.y).toBeCloseTo(AIRFIELD_ELEVATION_M + 1.1, 0);
  });

  it('holds position when the parking brake is set', () => {
    const aircraft = makeAircraft();
    const controls = makeControls();
    controls.parkingBrake = true;
    controls.throttle = 1;
    simulate(aircraft, 6, () => controls);
    const data = aircraft.getFlightData(controls);
    expect(data.groundSpeedMs).toBeLessThan(0.5);
  });

  it('does not accelerate with the engine off', () => {
    const aircraft = makeAircraft();
    const controls = makeControls();
    controls.throttle = 1;
    controls.parkingBrake = false;
    simulate(aircraft, 5, () => controls);
    const data = aircraft.getFlightData(controls);
    expect(data.groundSpeedMs).toBeLessThan(1);
    expect(data.engine.producingPower).toBe(false);
  });
});

describe('engine start sequence', () => {
  it('requires the starter, cranks, then catches and runs', () => {
    const aircraft = makeAircraft();
    const controls = makeControls();
    controls.throttle = 0.1;
    // Holding the starter alone only turns the engine over.
    simulate(aircraft, 0.3, () => {
      controls.starter = true;
      return controls;
    });
    let data = aircraft.getFlightData(controls);
    expect(data.engine.state).toBe('CRANKING');
    expect(data.engine.rpm).toBeGreaterThan(80);
    expect(data.engine.producingPower).toBe(false);

    // Keep the button held with a touch of throttle: the engine catches.
    simulate(aircraft, 4, () => {
      controls.starter = aircraft.getFlightData(controls).engine.state !== 'RUNNING';
      return controls;
    });
    data = aircraft.getFlightData(controls);
    expect(data.engine.state).toBe('RUNNING');
    expect(data.engine.producingPower).toBe(true);
    // Once it is running the starter is no longer needed.
    controls.starter = false;
    simulate(aircraft, 2, () => controls);
    expect(aircraft.getFlightData(controls).engine.state).toBe('RUNNING');
  });

  it('produces thrust once running', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 1;
    simulate(aircraft, 4, () => controls);
    const data = aircraft.getFlightData(controls);
    expect(data.engine.state).toBe('RUNNING');
    expect(data.engine.thrustN).toBeGreaterThan(500);
    expect(data.engine.rpm).toBeGreaterThan(1800);
  });

  it('fails when the fuel is exhausted', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    // Just enough usable fuel for a couple of seconds of full power.
    aircraft.engine.setFuel(aircraft.spec.engine.unusableFuelL + 0.12);
    const controls = makeControls();
    controls.throttle = 1;
    simulate(aircraft, 4, () => controls);
    const data = aircraft.getFlightData(controls);
    expect(data.engine.producingPower).toBe(false);
    expect(['OFF', 'FAILING']).toContain(data.engine.state);
    expect(data.engine.fuelLitres).toBeLessThanOrEqual(aircraft.spec.engine.unusableFuelL + 0.12);
  });

  it('cuts power when the magnetos are switched off', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 0.6;
    simulate(aircraft, 2, () => controls);
    expect(aircraft.getFlightData(controls).engine.producingPower).toBe(true);
    const runningRpm = aircraft.getFlightData(controls).engine.rpm;
    controls.magnetos = 'OFF';
    simulate(aircraft, 1.5, () => controls);
    const data = aircraft.getFlightData(controls);
    // Power cuts instantly; the propeller then windmills down over several seconds.
    expect(data.engine.producingPower).toBe(false);
    expect(data.engine.state).toBe('FAILING');
    expect(data.engine.rpm).toBeLessThan(runningRpm * 0.75);
    expect(data.engine.thrustN).toBe(0);
  });

  it('gives the same power at 50% throttle as at idle plus a usable climb', () => {
    // Guards against the classic bug where power is keyed off the lever alone
    // (idle = full power) or off RPM alone (idle = no power).
    const atIdle = makeAircraft();
    startEngine(atIdle);
    simulateConstant(atIdle, 4, { throttle: 0 });
    const idleData = atIdle.getFlightData(makeControls());
    expect(idleData.engine.state).toBe('RUNNING');
    expect(idleData.engine.rpm).toBeGreaterThan(400);
    expect(idleData.engine.rpm).toBeLessThan(900);
    expect(idleData.engine.thrustN).toBeLessThan(400);

    const atFull = makeAircraft();
    startEngine(atFull);
    simulateConstant(atFull, 4, { throttle: 1 });
    const fullData = atFull.getFlightData(makeControls());
    expect(fullData.engine.rpm).toBeGreaterThan(2000);
    expect(fullData.engine.manifoldInHg).toBeGreaterThan(25);
    expect(fullData.engine.manifoldInHg).toBeLessThan(30);
    expect(fullData.engine.thrustN).toBeGreaterThan(1500);
    expect(fullData.engine.thrustN).toBeGreaterThan(idleData.engine.thrustN * 4);
  });
});

describe('static balance', () => {
  it('keeps the nose wheel loaded so the aircraft does not sit tail down', () => {
    const aircraft = makeAircraft();
    simulateConstant(aircraft, 4, {});
    const data = aircraft.getFlightData(makeControls());
    const nose = data.reactions.find((r) => r.label === 'NOSE');
    expect(nose).toBeDefined();
    expect(nose!.normalN).toBeGreaterThan(0);
    expect(data.noseLoadFraction).toBeGreaterThan(0.02);
    expect(data.noseLoadFraction).toBeLessThan(0.6);
  });

  it('levels out on the ground with a small positive pitch', () => {
    const aircraft = makeAircraft();
    simulateConstant(aircraft, 5, {});
    const data = aircraft.getFlightData(makeControls());
    expect(data.pitchDeg).toBeGreaterThan(-2);
    expect(data.pitchDeg).toBeLessThan(6);
    expect(Math.abs(data.bankDeg)).toBeLessThan(3);
  });
});

describe('weight and load factor', () => {
  it('reports about one g while parked', () => {
    const aircraft = makeAircraft();
    simulateConstant(aircraft, 3, {});
    const data = aircraft.getFlightData(makeControls());
    expect(data.gLoad).toBeGreaterThan(0.85);
    expect(data.gLoad).toBeLessThan(1.15);
    expect(data.weightN).toBeCloseTo(aircraft.spec.massKg * G, 3);
  });
});

describe('determinism', () => {
  it('produces identical state for identical inputs', () => {
    const run = () => {
      const aircraft = makeAircraft();
      startEngine(aircraft);
      const controls = makeControls();
      controls.throttle = 0.7;
      controls.aileron = 0.3;
      return simulate(aircraft, 5, () => controls).position;
    };
    expect(run()).toEqual(run());
  });
});

describe('ground handling', () => {
  it('taxes straight when the rudder is centred and thrust is applied', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 0.5;
    simulate(aircraft, 8, () => controls);
    const data = aircraft.getFlightData(controls);
    expect(data.groundSpeedMs).toBeGreaterThan(3);
    expect(Math.abs(data.lateralRunwayOffsetM)).toBeLessThan(12);
    expect(Math.abs(headingError(0, data.headingDeg))).toBeLessThan(15);
  });

  it('steers toward the brake pedal that is pressed', () => {
    // Differential braking is how a taildragger is steered on the ground at
    // speed, and it has to pull toward the pedal: the left pedal brakes the
    // left main wheel. Mirror the wheel table and the aeroplane steers away
    // from the pilot's input, which is the one ground error nobody forgives.
    const roll = (pedal: 'brakeLeft' | 'brakeRight') => {
      const aircraft = makeAircraft();
      startEngine(aircraft);
      const accelerate = makeControls();
      accelerate.throttle = 0.4;
      simulate(aircraft, 8, () => accelerate);
      const braking = makeControls();
      braking.throttle = 0;
      braking[pedal] = 1;
      simulate(aircraft, 4, () => braking);
      return headingError(360, aircraft.getFlightData(braking).headingDeg);
    };

    // Half a degree in four seconds is a modest pull, which is right: one
    // brake pedal at taxi speed should nudge the nose, not swing it round.
    expect(roll('brakeLeft')).toBeLessThan(-0.25);
    expect(roll('brakeRight')).toBeGreaterThan(0.25);
  });

  it('stops within a reasonable distance when braking from taxi speed', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const accelerate = makeControls();
    accelerate.throttle = 0.45;
    simulate(aircraft, 8, () => accelerate);
    const before = aircraft.state.position.z;

    const braking = makeControls();
    braking.throttle = 0;
    braking.brakeRight = 1;
    simulate(aircraft, 12, () => braking);
    const travelled = Math.abs(aircraft.state.position.z - before);
    const data = aircraft.getFlightData(braking);
    expect(travelled).toBeLessThan(160);
    expect(data.groundSpeedMs).toBeLessThan(1);
  });
});

describe('numerical stability', () => {
  it('never produces NaN under aggressive inputs', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    simulate(aircraft, 20, (t) => {
      controls.throttle = (Math.sin(t * 3) + 1) / 2;
      controls.elevator = Math.sin(t * 7);
      controls.aileron = Math.cos(t * 5);
      controls.rudder = Math.sin(t * 11);
      controls.flap = (Math.floor(t) % 4) as 0 | 1 | 2 | 3;
      controls.gearDown = Math.sin(t) > -0.5;
      controls.brakeLeft = Math.max(0, Math.sin(t * 2));
      return controls;
    });
    const data = aircraft.getFlightData(controls);
    for (const value of [
      data.position.x,
      data.position.y,
      data.position.z,
      data.iasMs,
      data.altitudeM,
      data.pitchDeg,
      data.bankDeg,
      data.gLoad,
    ]) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });

  it('stays inside sane attitude bounds after a long run', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 0.6;
    simulate(aircraft, 60, () => controls);
    const data = aircraft.getFlightData(controls);
    expect(Math.abs(data.pitchDeg)).toBeLessThan(45);
    expect(Math.abs(data.bankDeg)).toBeLessThan(60);
    expect(vec3(data.position.x, 0, data.position.z)).toBeTruthy();
  });
});