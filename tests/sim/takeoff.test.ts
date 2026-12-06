import { describe, expect, it } from 'vitest';
import { AIRFIELD_ELEVATION_M } from '../../src/sim/airport';
import { clampControl } from '../../src/sim/controls';
import { flyTakeoff, headingError, makeAircraft, makeControls, simulate, startEngine } from '../helpers';

/**
 * The takeoff is the heart of the game: an aircraft must accelerate until the
 * wing makes enough lift, not fly because the player pulled a stick. These
 * tests pin down that behaviour.
 */
describe('takeoff roll', () => {
  it('accelerates to rotation speed with full power', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 1;
    simulate(aircraft, 45, () => controls);
    const data = aircraft.getFlightData(controls);

    expect(data.groundSpeedMs).toBeGreaterThan(aircraft.spec.speeds.vr);
    expect(data.onGround).toBe(true);
    // It should still be on the runway, not careening off it.
    expect(Math.abs(headingError(360, data.headingDeg))).toBeLessThan(25);
  });

  it('uses a realistic ground roll distance', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 1;
    const startZ = aircraft.state.position.z;
    let rollToVr = -1;
    simulate(aircraft, 45, (_t, data) => {
      if (rollToVr < 0 && data.iasMs >= aircraft.spec.speeds.vr) rollToVr = Math.abs(data.position.z - startZ);
      return controls;
    });
    // A 172 needs roughly 250-500 m to reach Vr. Anything outside 150-900 m
    // means the thrust or the drag is wrong by a wide margin.
    expect(rollToVr).toBeGreaterThan(150);
    expect(rollToVr).toBeLessThan(900);
  });

  it('will not fly below rotation speed no matter how far back the stick is pulled', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    // Build up to roughly half of Vr, then haul back hard.
    const build = makeControls();
    build.throttle = 1;
    let speedAtStickPull = 0;
    simulate(aircraft, 14, (_t, data) => {
      speedAtStickPull = data.iasMs;
      return build;
    });
    expect(speedAtStickPull).toBeLessThan(aircraft.spec.speeds.vs);

    const pull = makeControls();
    pull.throttle = 1;
    pull.elevator = 1;
    let maxAgm = 0;
    simulate(aircraft, 6, (_t, data) => {
      maxAgm = Math.max(maxAgm, data.aglM);
      return pull;
    });
    const data = aircraft.getFlightData(pull);

    // The nose may lift, but the wing cannot support the aeroplane: it stays on
    // the ground and never establishes a climb.
    expect(maxAgm).toBeLessThan(6);
    expect(data.onGround || data.aglM < 6).toBe(true);
    expect(data.verticalSpeedMs).toBeLessThan(3);
    // And it must not simply pitch onto its back or nose.
    expect(data.pitchDeg).toBeLessThan(40);
    expect(data.crashed).toBe(false);
  });

  it('does not lift off from elevator alone at idle power', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 0;
    controls.elevator = 1;
    simulate(aircraft, 10, () => controls);
    const data = aircraft.getFlightData(controls);
    expect(data.onGround).toBe(true);
    expect(data.aglM).toBeLessThan(4);
  });
});

describe('rotation and climb', () => {
  it('lifts off at rotation speed and establishes a positive climb', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const result = flyTakeoff(aircraft, { climbSeconds: 25 });

    expect(result.liftoffTimeS).toBeGreaterThan(5);
    expect(result.liftoffSpeedMs).toBeGreaterThan(aircraft.spec.speeds.vr * 0.9);
    expect(result.climbed).toBe(true);
    expect(result.data.verticalSpeedMs).toBeGreaterThan(1.5);
    expect(result.data.altitudeM).toBeGreaterThan(AIRFIELD_ELEVATION_M + 60);
    expect(result.data.crashed).toBe(false);
  });

  it('keeps the aircraft aligned with the runway during the climb out', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const result = flyTakeoff(aircraft, { climbSeconds: 15 });
    // Torque and P-factor yaw the aircraft left; a real pilot corrects with
    // right rudder. Left alone it should still stay broadly down the runway.
    expect(Math.abs(headingError(360, result.data.headingDeg))).toBeLessThan(45);
    expect(Math.abs(result.data.lateralRunwayOffsetM)).toBeLessThan(200);
  });

  it('climbs at a trainer-like rate at climb power', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    flyTakeoff(aircraft, { climbSeconds: 30 });
    const data = aircraft.getFlightData(makeControls());
    // A 172 climbs about 700-750 fpm (3.6-3.8 m/s) at sea level full power.
    expect(data.verticalSpeedMs).toBeGreaterThan(1.5);
    expect(data.verticalSpeedMs).toBeLessThan(8);
    expect(data.iasMs).toBeLessThan(aircraft.spec.speeds.neverExceed);
  });

  it('can be trimmed for a steady climb', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 0.7;
    // Get airborne, then let the aircraft settle in a trimmed climb.
    flyTakeoff(aircraft, { climbSeconds: 5 });
    const trimmed = makeControls();
    trimmed.throttle = 0.7;
    aircraft.trim = 0.2;
    simulate(aircraft, 20, () => trimmed);
    const data = aircraft.getFlightData(trimmed);
    expect(data.onGround).toBe(false);
    expect(Math.abs(data.pitchDeg)).toBeLessThan(25);
    expect(Math.abs(data.bankDeg)).toBeLessThan(25);
  });
});

describe('gear and flap configuration on takeoff', () => {
  it('allows flaps 20 degrees for a short-field takeoff', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const result = flyTakeoff(aircraft, { flap: 2, vrMs: aircraft.spec.speeds.vr, climbSeconds: 20 });
    expect(result.climbed).toBe(true);
    expect(result.data.flapCommand).toBe(2);
  });

  it('climbs better with the gear retracted than with it extended', () => {
    const withGear = makeAircraft();
    startEngine(withGear);
    const gearExtended = flyTakeoff(withGear, { climbSeconds: 20, keepGearDown: true });
    const gearRaised = makeAircraft();
    startEngine(gearRaised);
    const gearUp = flyTakeoff(gearRaised, { climbSeconds: 20 });
    expect(gearUp.data.gearDown).toBe(false);
    expect(gearExtended.data.gearDown).toBe(true);
    expect(gearUp.data.onGround).toBe(false);
    // Retracting the gear removes its drag, so the same power buys more climb.
    expect(gearUp.data.verticalSpeedMs).toBeGreaterThan(gearExtended.data.verticalSpeedMs);
  });
});

describe('aborted takeoff', () => {
  it('stops on the remaining runway when the brakes are applied', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const accelerate = makeControls();
    accelerate.throttle = 1;
    simulate(aircraft, 8, () => accelerate);
    expect(aircraft.getFlightData(accelerate).groundSpeedMs).toBeGreaterThan(8);

    const reject = makeControls();
    reject.throttle = 0;
    reject.brakeLeft = 1;
    reject.brakeRight = 1;
    simulate(aircraft, 15, () => reject);
    const data = aircraft.getFlightData(reject);
    expect(data.groundSpeedMs).toBeLessThan(1);
    expect(data.onGround).toBe(true);
    expect(data.onRunway).toBe(true);
    expect(Math.abs(data.lateralRunwayOffsetM)).toBeLessThan(20);
  });

  it('does not leave the ground when the throttle is pulled to idle mid roll', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const controls = makeControls();
    controls.throttle = 0.35;
    simulate(aircraft, 10, () => controls);
    controls.throttle = 0;
    controls.elevator = 1;
    let maxAgm = 0;
    simulate(aircraft, 5, (_t, data) => {
      maxAgm = Math.max(maxAgm, data.aglM);
      return controls;
    });
    expect(maxAgm).toBeLessThan(6);
    expect(aircraft.getFlightData(controls).onGround).toBe(true);
  });
});

describe('engine failure on takeoff', () => {
  it('cannot become airborne without power', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    aircraft.engine.setFuel(aircraft.spec.engine.unusableFuelL);
    const controls = makeControls();
    controls.throttle = 1;
    controls.elevator = 0.5;
    simulate(aircraft, 20, () => controls);
    const data = aircraft.getFlightData(controls);
    expect(data.engine.producingPower).toBe(false);
    expect(data.onGround).toBe(true);
    expect(data.aglM).toBeLessThan(4);
  });

  it('glides safely after the engine quits in the climb', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    // Get well clear of the ground first, so the glide has room to be measured.
    flyTakeoff(aircraft, { climbSeconds: 25 });

    // The engine quits - magnetos off, the way an engine failure is handled.
    const gliding = makeControls();
    gliding.magnetos = 'OFF';
    gliding.throttle = 0;
    // Fly it down the way a real forced landing starts: nose comes down, and the
    // aeroplane trades altitude for the airspeed it needs to keep flying.
    aircraft.trim = 0;
    let minAgm = Infinity;
    simulate(aircraft, 20, (_t, data) => {
      gliding.elevator = clampControl((1 - data.pitchDeg) * 0.25);
      gliding.rudder = clampControl(data.betaDeg * 0.06);
      gliding.aileron = clampControl(-data.bankDeg * 0.03);
      minAgm = Math.min(minAgm, data.aglM);
      return gliding;
    });
    const data = aircraft.getFlightData(gliding);
    expect(data.engine.producingPower).toBe(false);
    expect(data.engine.thrustN).toBe(0);
    // Descending, and still an aeroplane rather than a rock.
    expect(data.verticalSpeedMs).toBeLessThan(-0.5);
    expect(data.onGround).toBe(false);
    expect(data.crashed).toBe(false);
    expect(data.stalled).toBe(false);
    expect(minAgm).toBeGreaterThan(20);
    expect(data.iasMs).toBeGreaterThan(aircraft.spec.speeds.vs * 0.7);
  });
});