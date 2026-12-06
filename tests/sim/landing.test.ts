import { describe, expect, it } from 'vitest';
import { AIRFIELD_ELEVATION_M, RUNWAY } from '../../src/sim/airport';
import { terrainHeight } from '../../src/sim/terrain';
import { CESSNA_172 } from '../../src/sim/spec';
import {
  flyApproachAndLand,
  makeAircraft,
  simulateConstant,
  startEngine,
  type LandingResult,
} from '../helpers';

/**
 * The landing is the phase with the most things that can go wrong at once -
 * height, speed, alignment, sink rate, configuration - so these tests drive a
 * whole approach through the same controller the lessons and the landing
 * evaluator use, and then check what actually happened to the aeroplane.
 */

/** Landings the tests expect to be flown well: every flare height in the band. */
const FLOTATION_FREE_FLARES = [6, 8, 12, 15, 20, 25, 30];

function land(flareStartM: number, options: Parameters<typeof flyApproachAndLand>[1] = {}): LandingResult {
  const aircraft = makeAircraft();
  startEngine(aircraft);
  return flyApproachAndLand(aircraft, { flareStartM, ...options });
}

describe('the approach', () => {
  it('holds a three degree glide path from three kilometres out', () => {
    const result = land(15);
    // A few metres of wander is what a real approach looks like. Anything past
    // ten means the guidance is fighting the airframe rather than flying it.
    expect(result.maxPathErrorM).toBeLessThan(10);
    expect(result.crashed).toBe(false);
    expect(result.data.stalled).toBe(false);
  });

  it('arrives at the threshold rather than short of it', () => {
    // Measured against the touchdown zone rather than the threshold itself: a
    // flare exists to put the wheels down somewhere past the number, and a
    // controller that settles on the grass in front of the runway is not flying
    // an approach, it is staging a controlled descent into a field.
    const result = land(15);
    expect(result.touchdownDistanceM).toBeGreaterThan(-30);
    expect(result.touchdownDistanceM).toBeLessThan(500);
  });

  it('stays on the centreline', () => {
    const result = land(15);
    expect(Math.abs(result.touchdownLateralM)).toBeLessThan(RUNWAY.widthM / 2);
  });
});

describe('the touchdown', () => {
  it('is gentle across the whole flare band', () => {
    for (const flare of FLOTATION_FREE_FLARES) {
      const result = land(flare);
      expect(result.touchdown, `flare ${flare} m never touched down`).not.toBeNull();
      // A firm but positive touchdown: enough sink to settle the gear, not
      // enough to knock the aeroplane about.
      expect(result.touchdownSinkMs, `flare ${flare} m sank too hard`).toBeGreaterThan(-2.5);
      expect(result.touchdownSinkMs, `flare ${flare} m sank too hard`).toBeLessThan(0);
      expect(result.impactGs, `flare ${flare} m hit harder than it should`).toBeLessThan(1.5);
      expect(result.touchdown?.surface, `flare ${flare} m landed off the runway`).toBe('RUNWAY');
      expect(result.touchdown?.onRunway, `flare ${flare} m landed off the runway`).toBe(true);
    }
  });

  it('touches down at a flying speed, not a crawling one', () => {
    const result = land(15);
    // The aeroplane arrives on the runway still flying: an approach slowed to
    // walking pace is a stall onto the ground, whatever the sink rate reads.
    expect(result.touchdownSpeedMs).toBeGreaterThan(CESSNA_172.speeds.vs);
    expect(result.touchdownSpeedMs).toBeLessThan(CESSNA_172.speeds.vmax);
  });

  it('does not tumble once it is on the ground', () => {
    // An aeroplane that settles onto three wheels and then goes over on the
    // runway at taxi speed has a fault in the ground model, not in the pilot.
    for (const flare of FLOTATION_FREE_FLARES) {
      const result = land(flare);
      expect(result.crashed, `flare ${flare} m crashed on rollout`).toBe(false);
      expect(Math.abs(result.data.bankDeg), `flare ${flare} m rolled over`).toBeLessThan(30);
      }
  });

  it('records exactly one touchdown', () => {
    const result = land(15);
    // Bounces and gear chatter must not overwrite the landing record: the
    // evaluator grades the landing, not the skip that followed it.
    expect(result.events.filter((event) => event.type === 'TOUCHDOWN')).toHaveLength(1);
    expect(result.touchdown?.time).toBeCloseTo(result.events.find((e) => e.type === 'TOUCHDOWN')?.time ?? -1, 3);
  });
});

describe('the rollout', () => {
  it('stays on the paved surface and stops', () => {
    const result = land(15);
    expect(result.stopped).toBe(true);
    expect(result.rolloutDistanceM).toBeGreaterThan(40);
    // A Cessna on dry asphalt with firm braking stops well inside the runway;
    // an implausibly short figure would mean the brakes are doing something the
    // aeroplane cannot physically do.
    expect(result.rolloutDistanceM).toBeLessThan(RUNWAY.lengthM / 2);
    expect(result.rolloutTimeS).toBeGreaterThan(3);
    const finalFrame = RUNWAY.threshold.z - result.data.position.z;
    expect(finalFrame).toBeLessThan(RUNWAY.lengthM);
  });

  it('decelerates smoothly rather than slamming to a halt', () => {
    let previousSpeed = Number.NaN;
    let peakDeceleration = 0;
    const aircraft = makeAircraft();
    startEngine(aircraft);
    flyApproachAndLand(aircraft, {
      flareStartM: 15,
      onSample: (data) => {
        if (!data.onGround) return;
        if (Number.isNaN(previousSpeed)) {
          previousSpeed = data.groundSpeedMs;
          return;
        }
        const dtS = 0.5;
        peakDeceleration = Math.max(peakDeceleration, (previousSpeed - data.groundSpeedMs) / dtS);
        previousSpeed = data.groundSpeedMs;
      },
    });
    // Firm braking, but nowhere near the limit of grip: locked wheels on dry
    // asphalt give about 0.75 g, and a simulator that exceeded that every time
    // the pedal was touched would make braking meaningless as a skill.
    expect(peakDeceleration).toBeLessThan(9.81);
    expect(peakDeceleration).toBeGreaterThan(1);
  });
});

describe('landing hazards', () => {
  it('crashes when the gear is up', () => {
    const result = land(15, { gearDown: false });
    expect(result.crashed).toBe(true);
    expect(result.events.some((event) => event.type === 'CRASH')).toBe(true);
  });

  it('penalises a hard descent far more than a soft one', () => {
    // A steep, fast approach cannot be flattened out in the last few metres of
    // flare - the aeroplane is still carrying speed and descending hard when it
    // meets the ground, so the impact has to come out harder than a normal
    // touchdown. Speed alone would not do it: a fast approach flown with the
    // same flare policy floats and settles gently, so the hardness being tested
    // here is the descent rate, not the airspeed.
    const soft = land(20);
    const hard = land(15, { approachMs: 46, glideAngleDeg: 10 });
    expect(hard.impactGs).toBeGreaterThanOrEqual(soft.impactGs);
    // And it is not a rounding difference: arriving at ten degrees and forty-six
    // metres a second has to read as a materially harder arrival than a normal
    // three degree approach.
    expect(hard.impactGs).toBeGreaterThan(soft.impactGs * 1.3);
  });

  it('grades a fast approach as a harder landing', () => {
    const normal = land(15);
    const fast = land(15, { approachMs: 57 });
    expect(fast.touchdownSpeedMs).toBeGreaterThan(normal.touchdownSpeedMs);
    expect(fast.touchdownSinkMs).toBeLessThan(normal.touchdownSinkMs);
  });
});

describe('the approach corridor', () => {
  it('keeps the ground under the three degree glide path', () => {
    // The whole reason the valley floor is shaped down the approach: a three
    // degree path from three kilometres out has to stay clear of the country the
    // whole way in, or the only way to land is down a hillside with the ground
    // thirty metres off the wheels.
    let worstClearance = Infinity;
    let worstAt = 0;
    for (let alongM = 400; alongM <= 6000; alongM += 50) {
      const pathHeight = AIRFIELD_ELEVATION_M + alongM * Math.tan((3 * Math.PI) / 180);
      const ground = terrainHeight(RUNWAY.threshold.x, RUNWAY.threshold.z + alongM);
      const clearance = pathHeight - ground;
      if (clearance < worstClearance) {
        worstClearance = clearance;
        worstAt = alongM;
      }
    }
    expect(worstClearance, `terrain closes on the glide path at ${worstAt} m out`).toBeGreaterThan(10);
  });

  it('has no cliff at the runway threshold', () => {
    // A step in the terrain at the threshold is a catapult: the wheels meet a
    // surface that jumps up by metres and the aeroplane is thrown into the air.
    let steepest = 0;
    for (let alongM = -1400; alongM <= 200; alongM += 5) {
      const before = terrainHeight(0, RUNWAY.threshold.z + alongM - 5);
      const after = terrainHeight(0, RUNWAY.threshold.z + alongM);
      steepest = Math.max(steepest, Math.abs(after - before));
    }
    expect(steepest).toBeLessThan(1.5);
  });
});

describe('braking from the pattern', () => {
  it('stops a grounded aeroplane when the brakes are applied', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    // Taxi along at a brisk pace, then brake. This is the ground model on its
    // own: no approach, no flare, just wheels on asphalt and a pedal.
    const taxi = simulateConstant(aircraft, 12, { throttle: 0.55, parkingBrake: false, gearDown: true });
    expect(taxi.onGround).toBe(true);
    expect(taxi.groundSpeedMs).toBeGreaterThan(3);

    const data = simulateConstant(aircraft, 30, {
      throttle: 0,
      parkingBrake: false,
      gearDown: true,
      brakeLeft: 1,
      brakeRight: 1,
    });
    expect(data.onGround).toBe(true);
    expect(data.groundSpeedMs).toBeLessThan(1);
  });
});