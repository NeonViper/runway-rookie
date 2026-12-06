import { describe, expect, it } from 'vitest';
import { AIRFIELD_ELEVATION_M, RUNWAY } from '../../src/sim/airport';
import {
  LANDING_TIER_LABEL,
  LandingEvaluator,
  landingTier,
  type LandingReport,
  type LandingTierFacts,
} from '../../src/sim/landing';
import type { FlightData } from '../../src/sim/aircraft';
import { vec3 } from '../../src/sim/math';
import { CESSNA_172 } from '../../src/sim/spec';
import {
  flyApproachAndLand,
  makeAircraft,
  makeControls,
  placeInFlight,
  simulate,
  startEngine,
  type ApproachOptions,
} from '../helpers';

/**
 * The landing report is what the player is judged on, so it is tested like any
 * other part of the physics: fly the landing, watch what the evaluator says
 * about it, and check that what it says agrees with what actually happened. A
 * report that credits a good pilot for a landing that ended in a hedge is worse
 * than no report at all.
 *
 * The tier boundaries are tested separately as a pure rule. Engineering a
 * deliberately bad landing out of an autopilot is a fragile way to test a
 * threshold, and mostly it ends up testing the autopilot instead.
 */

const CLEAN: LandingTierFacts = { excursion: false, crashed: false, gearUp: false, sinkMs: 0.6, impactGs: 1.2, score: 90 };

/**
 * A holder for the report the callback produces. TypeScript narrows a plain
 * `let report: LandingReport | null` back to null after the loop because it does
 * not follow assignments made inside a callback, which would force an ugly cast
 * at every read.
 */
interface ReportBox {
  report: LandingReport | null;
}

/** Fly one landing with the evaluator watching, and return its finished report. */
function graded(options: ApproachOptions = {}): LandingReport {
  const aircraft = makeAircraft();
  startEngine(aircraft);
  const evaluator = new LandingEvaluator();
  const box: ReportBox = { report: null };
  flyApproachAndLand(aircraft, {
    ...options,
    onStep: (data) => {
      const finished = evaluator.update(aircraft, data);
      if (finished) box.report = finished;
    },
  });
  expect(box.report, 'the evaluator should have finished this landing').not.toBeNull();
  return box.report!;
}

const categoryOf = (report: LandingReport, key: string) => report.categories.find((c) => c.key === key)!;

describe('the landing tier rule', () => {
  it('calls a clean, well-flown landing excellent', () => {
    expect(landingTier(CLEAN)).toBe('EXCELLENT');
  });

  it('calls an acceptable landing good', () => {
    expect(landingTier({ ...CLEAN, score: 62 })).toBe('GOOD');
  });

  it('calls a firm touchdown hard', () => {
    expect(landingTier({ ...CLEAN, sinkMs: 2.5 })).toBe('HARD');
    expect(landingTier({ ...CLEAN, impactGs: 2.6 })).toBe('HARD');
  });

  it('calls a dangerous touchdown unsafe however good the rest of it was', () => {
    expect(landingTier({ ...CLEAN, sinkMs: 4 })).toBe('UNSAFE');
    expect(landingTier({ ...CLEAN, impactGs: 3.5 })).toBe('UNSAFE');
    // Gear up is unsafe on its own merits: there is no version of a belly
    // arrival that scores well because the other categories happened to be fine.
    expect(landingTier({ ...CLEAN, gearUp: true, score: 99 })).toBe('UNSAFE');
  });

  it('puts leaving the runway above everything, and a wreck just below it', () => {
    expect(landingTier({ ...CLEAN, excursion: true, score: 99 })).toBe('EXCURSION');
    // Both at once: the excursion is the more specific description of how it ended.
    expect(landingTier({ ...CLEAN, excursion: true, crashed: true })).toBe('EXCURSION');
    expect(landingTier({ ...CLEAN, crashed: true, score: 99 })).toBe('UNSAFE');
  });

  it('has a label for every tier', () => {
    for (const tier of ['EXCELLENT', 'GOOD', 'HARD', 'UNSAFE', 'EXCURSION'] as const) {
      expect(LANDING_TIER_LABEL[tier]).toBeTruthy();
    }
  });
});

describe('the landing evaluator', () => {
  it('grades a well-flown landing highly', () => {
    const report = graded({ flareStartM: 15 });
    expect(report.score).toBeGreaterThanOrEqual(80);
    expect(report.tier).toBe('EXCELLENT');
    expect(report.touchdown).not.toBeNull();
    expect(report.stoppedOnRunway).toBe(true);
    expect(report.overrunM).toBe(0);
    // A good landing has nothing to complain about.
    expect(report.errors).toHaveLength(0);
    expect(report.successes.length).toBeGreaterThanOrEqual(3);
    expect(report.recommendations.length).toBeGreaterThan(0);
  });

  it('gives every landing eight categories whose weights total one hundred', () => {
    const report = graded({ flareStartM: 15 });
    expect(report.categories).toHaveLength(8);
    expect(report.categories.reduce((sum, c) => sum + c.weight, 0)).toBe(100);
    const earned = report.categories.reduce((sum, c) => sum + c.score, 0);
    expect(report.score).toBe(Math.round(earned));
    for (const category of report.categories) {
      expect(category.score).toBeGreaterThanOrEqual(0);
      expect(category.score).toBeLessThanOrEqual(category.weight);
    }
  });

  it('agrees with the touchdown the aircraft actually made', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const evaluator = new LandingEvaluator();
    const box: ReportBox = { report: null };
    const flown = flyApproachAndLand(aircraft, {
      flareStartM: 15,
      onStep: (data) => {
        const finished = evaluator.update(aircraft, data);
        if (finished) box.report = finished;
      },
    });
    const gradedReport = box.report!;
    expect(gradedReport.touchdown).not.toBeNull();
    // The graded figures are the ones the simulation recorded, not a second
    // estimate taken alongside it.
    expect(gradedReport.touchdown!.verticalSpeedMs).toBeCloseTo(flown.touchdownSinkMs, 6);
    expect(gradedReport.touchdown!.impactGs).toBeCloseTo(flown.impactGs, 6);
    // The report grades indicated airspeed while the roll-out figure is ground
    // speed, so in still air they agree to within the difference between them.
    expect(gradedReport.touchdown!.iasMs).toBeCloseTo(flown.touchdownSpeedMs, 1);
    // It went down on the pavement, inside the runway.
    expect(flown.touchdownDistanceM).toBeGreaterThan(0);
    expect(flown.touchdownDistanceM).toBeLessThan(RUNWAY.lengthM);
    expect(Math.abs(flown.touchdownLateralM)).toBeLessThan(RUNWAY.widthM / 2);
  });

  it('penalises a fast touchdown and says so', () => {
    const onSpeed = graded({ flareStartM: 15 });
    const fast = graded({ flareStartM: 15, approachMs: CESSNA_172.speeds.approachFlaps20 * 1.3 });
    const fastCategory = categoryOf(fast, 'approachSpeed');
    expect(fastCategory.score).toBeLessThan(categoryOf(onSpeed, 'approachSpeed').score);
    expect(fastCategory.note).toContain('fast');
    // And it is written up as a mistake, not merely docked points.
    expect(fast.errors.join(' ')).toMatch(/fast|airspeed|speed/i);
  });

  it('scores a gear-up arrival as the failure it is', () => {
    const report = graded({ flareStartM: 15, gearDown: false });
    expect(report.tier).not.toBe('EXCELLENT');
    expect(report.tier).not.toBe('GOOD');
    const configuration = categoryOf(report, 'configuration');
    expect(configuration.score).toBe(0);
    expect(configuration.note).toContain('gear');
  });

  it('records an excursion when the aeroplane settles off the pavement', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const evaluator = new LandingEvaluator();
    // Established on final but sixty metres left of the centreline with no
    // attempt to make the runway: this settles onto the grass beside it.
    placeInFlight(aircraft, {
      position: vec3(RUNWAY.threshold.x - 60, AIRFIELD_ELEVATION_M + 14, RUNWAY.threshold.z + 300),
      velocity: vec3(0, -1, -28),
      headingDeg: 360,
      pitchDeg: 4,
    });
    const controls = makeControls();
    controls.flap = 2;
    controls.gearDown = true;
    const box: ReportBox = { report: null };
    simulate(
      aircraft,
      60,
      (_t, data) => {
        controls.throttle = 0;
        controls.elevator = data.aglM > 8 ? 0.06 : -0.08;
        const finished = evaluator.update(aircraft, data);
        if (finished) box.report = finished;
        return controls;
      },
      { stopWhen: () => evaluator.result !== null },
    );

    const offRunway = box.report;
    expect(offRunway, 'the landing should have been graded').not.toBeNull();
    expect(offRunway!.tier).toBe('EXCURSION');
    expect(offRunway!.maxLateralOffsetM).toBeGreaterThan(RUNWAY.widthM / 2);
    expect(offRunway!.errors.some((e) => e.includes('pavement'))).toBe(true);
    expect(offRunway!.stoppedOnRunway).toBe(false);
  });

  it('closes with a report when the attempt ends mid-roll-out', () => {
    // The scenario that motivated close(): an established approach that stops
    // short of the pavement. The aeroplane settles onto the grass in front of
    // the threshold near the centreline - too close to count as an excursion -
    // and keeps rolling, so the roll-out is still open when the lesson fails the
    // attempt on the spot. Without close(), the results screen would carry the
    // failure message and nothing else: no report, no explanation of where the
    // aeroplane actually went down.
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const evaluator = new LandingEvaluator();
    placeInFlight(aircraft, {
      position: vec3(RUNWAY.threshold.x, AIRFIELD_ELEVATION_M + 9, RUNWAY.threshold.z + 170),
      velocity: vec3(0, -1.2, -26),
      headingDeg: 360,
      pitchDeg: 3,
    });
    const controls = makeControls();
    controls.flap = 2;
    controls.gearDown = true;
    let midRollout: FlightData | null = null;
    simulate(
      aircraft,
      30,
      (_t, data) => {
        controls.throttle = 0;
        evaluator.update(aircraft, data);
        // Capture on the first frame of the roll-out: still moving fast, still
        // short of the pavement, and the evaluator already open in ROLLOUT.
        if (!midRollout && data.onGround && evaluator.active) {
          midRollout = data;
        }
        return controls;
      },
      { stopWhen: () => midRollout !== null },
    );

    expect(midRollout, 'the aeroplane should have settled onto the grass while still rolling').not.toBeNull();
    expect(evaluator.result, 'the roll-out should still be open at that moment').toBeNull();

    evaluator.close(midRollout!);

    const report = evaluator.result;
    expect(report, 'close() should have produced the report').not.toBeNull();
    expect(evaluator.active).toBe(false);
    expect(report!.touchdown).not.toBeNull();
    // It describes the landing that actually happened: down on the grass short
    // of the threshold, and not a full stop on the pavement.
    expect(report!.errors.join(' ')).toMatch(/short of the aiming point/i);
    expect(report!.stoppedOnRunway).toBe(false);
    // Closing twice is harmless: the second call changes nothing.
    evaluator.close(midRollout!);
    expect(evaluator.result).toBe(report);
  });

  it('can be reused for the next attempt', () => {
    const aircraft = makeAircraft();
    startEngine(aircraft);
    const evaluator = new LandingEvaluator();
    expect(evaluator.active).toBe(true);
    flyApproachAndLand(aircraft, { flareStartM: 15, onStep: (data) => evaluator.update(aircraft, data) });
    expect(evaluator.result).not.toBeNull();

    evaluator.reset();
    expect(evaluator.result).toBeNull();
    expect(evaluator.active).toBe(true);
    // After a reset, settling back onto its own gear grades as nothing at all.
    const controls = makeControls();
    const data = simulate(aircraft, 4, () => controls);
    expect(evaluator.update(aircraft, data)).toBeNull();
    expect(evaluator.active).toBe(true);
  });
});