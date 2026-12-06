/**
 * Landing evaluation.
 *
 * A landing is graded on what actually happened, not on a scripted sequence:
 * this module watches the aeroplane from the moment it is established on an
 * approach, records the state at the instant the wheels touch, then follows the
 * roll-out until the aircraft stops, leaves the pavement or is destroyed.
 * Everything it scores comes from the simulation - touchdown sink rate, peak
 * impact g, where on the runway the tyres first met it, how the aeroplane was
 * aligned, what configuration it was in - so the report cannot credit the pilot
 * with something the aeroplane did not do.
 *
 * The score is out of 100 across eight weighted categories. The tier is decided
 * by rules first and by score second, because a ninety-point landing with the
 * aircraft off the side of the runway is not an excellent landing.
 *
 * Units: everything internal is SI. Display conversions live in constants.ts.
 */

import { RUNWAY, distanceDownRunway, isOnRunway, lateralOffsetFromRunway } from './airport';
import type { Aircraft, FlightData, TouchdownRecord } from './aircraft';
import { clamp } from './math';
import { ktToMs, msToKt, mpsToFpm } from './constants';

export type LandingTier = 'EXCELLENT' | 'GOOD' | 'HARD' | 'UNSAFE' | 'EXCURSION';

export const LANDING_TIER_LABEL: Record<LandingTier, string> = {
  EXCELLENT: 'Excellent',
  GOOD: 'Good',
  HARD: 'Hard',
  UNSAFE: 'Unsafe',
  EXCURSION: 'Runway excursion',
};

export interface LandingCategory {
  key: LandingCategoryKey;
  label: string;
  /** Points earned. */
  score: number;
  /** Points available. */
  weight: number;
  /** One line of feedback, empty when the category was clean. */
  note: string;
}

export type LandingCategoryKey =
  | 'alignment'
  | 'approachSpeed'
  | 'descent'
  | 'touchdownSpot'
  | 'impact'
  | 'configuration'
  | 'retention'
  | 'stopping';

export interface LandingReport {
  /** 0..100. */
  score: number;
  tier: LandingTier;
  categories: LandingCategory[];
  /** What went wrong, worst first. Empty for a clean landing. */
  errors: string[];
  /** What was done properly. */
  successes: string[];
  /** What to do differently next time. */
  recommendations: string[];
  touchdown: TouchdownRecord | null;
  /** Metres past the far end of the runway before the aircraft stopped. */
  overrunM: number;
  /** Largest lateral departure from the centreline during the roll-out, m. */
  maxLateralOffsetM: number;
  /** Seconds from touchdown to a full stop. */
  rolloutS: number;
  /** True when the aircraft came to rest on the pavement. */
  stoppedOnRunway: boolean;
}

/** Touchdown sink rate the airframe is designed to absorb comfortably, m/s. */
const DESIGN_SINK_MS = 1.0;
/** Sink rate above which a landing counts as hard. */
const HARD_SINK_MS = 2.2;
/** Sink rate above which it is unsafe. */
const UNSAFE_SINK_MS = 3.4;
/** Peak impact g above which the airframe took a battering. */
const HARD_IMPACT_G = 2.2;
const UNSAFE_IMPACT_G = 3.2;

/** Target touchdown IAS: about 1.3 times the flapped stall speed, ~65 kt. */
export const TARGET_TOUCHDOWN_IAS_MS = ktToMs(65);
/** Slack around the target before speed becomes a real deduction. */
const SPEED_TOLERANCE_MS = ktToMs(12);

/** Where the touchdown should have happened, metres down runway 36. */
const AIM_NEAR_M = 90;
const AIM_FAR_M = 400;

/** How far past the pavement edge counts as leaving it, m. */
const EXCURSION_MARGIN_M = 6;

/** Below this ground speed the roll-out is over. */
const STOPPED_SPEED_MS = 1.0;

/**
 * Seconds of continuous airtime before a touchdown counts as a landing rather
 * than an aircraft settling onto its gear. Longer than any bounce, shorter than
 * any real approach, and it keeps the evaluation from firing on the first frame
 * after a reset.
 */
const ESTABLISHED_AIRTIME_S = 1.5;

/** Hard stop on the roll-out timer: a 120 s rollout means something went wrong. */
const ROLLOUT_LIMIT_S = 120;

/** 0 inside the ideal band, falling to 0 at the limits either side of it. */
function bandScore(value: number, idealLow: number, idealHigh: number, limitLow: number, limitHigh: number): number {
  if (value >= idealLow && value <= idealHigh) return 1;
  if (value < idealLow) return clamp((value - limitLow) / Math.max(idealLow - limitLow, 1e-6), 0, 1);
  return clamp((limitHigh - value) / Math.max(limitHigh - idealHigh, 1e-6), 0, 1);
}

const RECOMMENDATIONS: Record<LandingCategoryKey, string> = {
  alignment: 'Line up on the centreline early and correct with small rudder inputs before the flare.',
  approachSpeed: `Aim for about ${msToKt(TARGET_TOUCHDOWN_IAS_MS).toFixed(0)} kt at touchdown and hold it with pitch, not throttle.`,
  descent: 'Level off about thirty feet up and let the nose come down slowly onto the mains.',
  touchdownSpot: 'Pick the aiming point early and commit to it - the first third of the runway is the part you run out of.',
  impact: 'A firmer flare bleeds the last of the sink rate before the tyres touch.',
  configuration: 'Gear down by five hundred feet and flaps as you slow - do it on the downwind, not on final.',
  retention: 'Track the centreline with the rudder and keep smooth pressure on both brakes.',
  stopping: 'Touch down early enough that there is runway left, then brake smoothly and steadily.',
};

/** Everything the tier decision needs to know about a landing. */
export interface LandingTierFacts {
  /** The aeroplane left the pavement during the approach or the roll-out. */
  excursion: boolean;
  /** The airframe was destroyed. */
  crashed: boolean;
  /** It arrived gear up. */
  gearUp: boolean;
  /** Touchdown sink rate, m/s (positive). */
  sinkMs: number;
  /** Peak impact load factor at touchdown, g. */
  impactGs: number;
  /** Category score, 0..100. */
  score: number;
}

/** Score at or above which a clean landing is called excellent. */
const EXCELLENT_SCORE = 80;

/**
 * Grade the landing.
 *
 * Rule-first, not score-first: leaving the runway or destroying the airframe
 * outranks everything the arithmetic has to say, because a ninety-point landing
 * with the aeroplane in a hedge is not a good landing. Only a landing that stayed
 * on the pavement and survived is graded by severity, then by score.
 *
 * Exported separately from the evaluator so the boundary cases can be tested
 * directly instead of being reconstructed by flying deliberately bad approaches.
 */
export function landingTier(facts: LandingTierFacts): LandingTier {
  if (facts.excursion) return 'EXCURSION';
  if (facts.crashed || facts.gearUp || facts.sinkMs >= UNSAFE_SINK_MS || facts.impactGs >= UNSAFE_IMPACT_G) return 'UNSAFE';
  if (facts.sinkMs >= HARD_SINK_MS || facts.impactGs >= HARD_IMPACT_G) return 'HARD';
  return facts.score >= EXCELLENT_SCORE ? 'EXCELLENT' : 'GOOD';
}

/**
 * Watches one landing, from the approach to the moment the aeroplane stops.
 * Create one per attempt and call `update` once per frame; it returns the
 * finished report on the frame the landing ends and null otherwise.
 */
export class LandingEvaluator {
  private phase: 'APPROACH' | 'ROLLOUT' | 'DONE' = 'APPROACH';
  private report: LandingReport | null = null;

  // Approach.
  private established = false;
  private maxSinkDuringApproachMs = 0;
  private stallDuringApproach = false;

  // Touchdown.
  private gearUpTouchdown = false;
  private flapsAtTouchdown = 0;
  private iasAtTouchdown = 0;
  private touchdownAt: TouchdownRecord | null = null;
  private touchdownDistanceM = 0;
  private touchdownLateralM = 0;

  // Roll-out.
  private maxLateralOffsetM = 0;
  private overrunM = 0;
  private excursion = false;
  private crashed = false;
  private rolloutStart = 0;
  private rolloutS = 0;
  private stoppedOnRunway = false;

  reset(): void {
    this.phase = 'APPROACH';
    this.report = null;
    this.established = false;
    this.maxSinkDuringApproachMs = 0;
    this.stallDuringApproach = false;
    this.gearUpTouchdown = false;
    this.flapsAtTouchdown = 0;
    this.iasAtTouchdown = 0;
    this.touchdownAt = null;
    this.touchdownDistanceM = 0;
    this.touchdownLateralM = 0;
    this.maxLateralOffsetM = 0;
    this.overrunM = 0;
    this.excursion = false;
    this.crashed = false;
    this.rolloutStart = 0;
    this.rolloutS = 0;
    this.stoppedOnRunway = false;
  }

  /** True while a landing is still being graded. */
  get active(): boolean {
    return this.phase !== 'DONE';
  }

  /** The finished report, or null while the landing is in progress. */
  get result(): LandingReport | null {
    return this.report;
  }

  /** Worst sink rate seen on the approach, m/s. Used by lesson 6. */
  get approachSinkMs(): number {
    return this.maxSinkDuringApproachMs;
  }

  /** Fold one frame of simulation into the evaluation. */
  update(aircraft: Aircraft, data: FlightData): LandingReport | null {
    if (this.phase === 'DONE') return this.report;
    if (data.crashed) this.crashed = true;

    if (this.phase === 'APPROACH') {
      if (!data.onGround) {
        if (data.airtime >= ESTABLISHED_AIRTIME_S) this.established = true;
        this.maxSinkDuringApproachMs = Math.max(this.maxSinkDuringApproachMs, -data.verticalSpeedMs);
        if (data.stalled) this.stallDuringApproach = true;
      }

      const record = aircraft.lastTouchdownRecord;
      if (this.established && record && data.onGround) {
        this.beginRollout(data, record);
      } else if (this.crashed && this.established) {
        // Destroyed before it ever settled onto the runway - a gear-up arrival,
        // a ground loop into a hedge. There is no touchdown record to read, so
        // the configuration is taken from the state at the moment of the crash
        // and the rollout is closed immediately.
        this.gearUpTouchdown = !data.gearDown;
        this.flapsAtTouchdown = data.flapPosition;
        this.iasAtTouchdown = data.iasMs;
        this.touchdownDistanceM = distanceDownRunway(data.position.x, data.position.z);
        this.touchdownLateralM = lateralOffsetFromRunway(data.position.x, data.position.z);
        this.maxLateralOffsetM = this.touchdownLateralM;
        this.rolloutStart = data.time;
        this.phase = 'ROLLOUT';
      } else {
        return null;
      }
    }

    this.trackRollout(data);
    // Return whatever the frame produced, including the report finished on this
    // very frame. A caller that stops watching the moment a report appears would
    // otherwise never see it.
    return this.report;
  }

  private beginRollout(data: FlightData, record: TouchdownRecord): void {
    this.phase = 'ROLLOUT';
    this.touchdownAt = record;
    this.touchdownDistanceM = distanceDownRunway(data.position.x, data.position.z);
    this.touchdownLateralM = lateralOffsetFromRunway(data.position.x, data.position.z);
    this.maxLateralOffsetM = this.touchdownLateralM;
    this.gearUpTouchdown = !data.gearDown;
    this.flapsAtTouchdown = data.flapPosition;
    // The airframe's own touchdown record is the authoritative account of the
    // moment of contact; the frame the evaluator sees is one step later, by which
    // time the wheels have already started to slow it.
    this.iasAtTouchdown = record.iasMs;
    this.rolloutStart = data.time;
  }

  private trackRollout(data: FlightData, force = false): void {
    const offset = lateralOffsetFromRunway(data.position.x, data.position.z);
    this.maxLateralOffsetM = Math.max(this.maxLateralOffsetM, offset);
    this.rolloutS = data.time - this.rolloutStart;

    if (this.touchdownDistanceM > RUNWAY.lengthM) {
      this.overrunM = Math.max(this.overrunM, this.touchdownDistanceM - RUNWAY.lengthM);
    }
    if (offset > RUNWAY.widthM / 2 + EXCURSION_MARGIN_M || data.groundSurface === 'WATER') {
      this.excursion = true;
    }

    const stopped = data.onGround && data.groundSpeedMs < STOPPED_SPEED_MS;
    if (!force && !stopped && !this.excursion && !this.crashed && this.rolloutS < ROLLOUT_LIMIT_S) return;

    this.stoppedOnRunway = !this.excursion && !this.crashed && isOnRunway(data.position.x, data.position.z, 4);
    this.report = this.build();
    this.phase = 'DONE';
  }

  /**
   * Close the evaluation now and produce a report from whatever has happened so
   * far. The lesson runner calls this when an attempt ends mid-roll-out - a
   * landing set down in the grass, a timeout, an airframe destroyed - because
   * the attempt stops feeding this evaluator the moment it ends, and a results
   * screen without a report cannot tell the student what actually happened to
   * the aeroplane. The report built here describes the same flight; it is simply
   * closed at the frame the attempt ended rather than at the frame the roll-out
   * would have ended.
   */
  close(data: FlightData): void {
    if (this.phase === 'DONE') return;
    if (this.phase === 'APPROACH') {
      // No settled touchdown was ever seen. Close the same way a crash does:
      // the state at this moment is what the report describes.
      this.gearUpTouchdown = !data.gearDown;
      this.flapsAtTouchdown = data.flapPosition;
      this.iasAtTouchdown = data.iasMs;
      this.touchdownDistanceM = distanceDownRunway(data.position.x, data.position.z);
      this.touchdownLateralM = lateralOffsetFromRunway(data.position.x, data.position.z);
      this.maxLateralOffsetM = this.touchdownLateralM;
      this.rolloutStart = data.time;
      this.phase = 'ROLLOUT';
    }
    this.trackRollout(data, true);
  }

  private build(): LandingReport {
    const record = this.touchdownAt;
    const categories: LandingCategory[] = [];
    const errors: string[] = [];
    const successes: string[] = [];
    const recommendations: string[] = [];

    const push = (key: LandingCategoryKey, label: string, weight: number, fraction: number, note: string): void => {
      categories.push({ key, label, score: clamp(fraction, 0, 1) * weight, weight, note });
    };

    const sink = record ? Math.max(0, -record.verticalSpeedMs) : 0;
    const impact = record ? record.impactGs : 0;
    const heading = record ? Math.abs(record.headingErrorDeg) : 0;
    const bank = record ? Math.abs(record.bankDeg) : 0;
    const lateral = this.touchdownLateralM;
    const speed = this.iasAtTouchdown || (record ? record.iasMs : 0);

    // --- alignment -----------------------------------------------------------
    const alignment =
      bandScore(heading, 0, 5, 30, 30) * bandScore(lateral, 0, 4, 15, 15) * bandScore(bank, 0, 3, 15, 15);
    push('alignment', 'Alignment with the runway', 16, alignment, alignment > 0.95
      ? ''
      : bank > 15
        ? `The wingtip was ${bank.toFixed(0)}° down at touchdown - keep the wings level through the flare.`
        : heading > 5
          ? `The aeroplane was ${heading.toFixed(0)}° off the runway centreline at touchdown.`
          : `Touchdown was ${lateral.toFixed(1)} m from the centreline; aim for the middle third.`);
    if (alignment > 0.9) successes.push('Set up on the centreline and kept the wings level through the flare.');

    // --- approach speed ------------------------------------------------------
    const speedError = Math.abs(speed - TARGET_TOUCHDOWN_IAS_MS);
    const speedScore = clamp(1 - Math.max(0, speedError - SPEED_TOLERANCE_MS) / ktToMs(20), 0, 1);
    push('approachSpeed', 'Approach airspeed', 16, speedScore, speedScore > 0.9
      ? ''
      : speed > TARGET_TOUCHDOWN_IAS_MS
        ? `${msToKt(speed).toFixed(0)} kt at touchdown is fast - the aeroplane will float along the runway.`
        : `${msToKt(speed).toFixed(0)} kt at touchdown is slow - a slow touchdown drops it onto the gear.`);
    if (speedScore > 0.9) successes.push('Held a sensible approach speed right down to the runway.');

    // --- descent rate --------------------------------------------------------
    const sinkScore = clamp(1 - Math.max(0, sink - DESIGN_SINK_MS) / (UNSAFE_SINK_MS - DESIGN_SINK_MS), 0, 1);
    push('descent', 'Touchdown descent rate', 16, sinkScore, sinkScore > 0.9
      ? ''
      : `Descending at ${mpsToFpm(sink).toFixed(0)} fpm - hold it near ${mpsToFpm(DESIGN_SINK_MS).toFixed(0)} fpm and let the speed bleed off in the flare.`);
    if (sinkScore > 0.9) successes.push('Flared it properly: the touchdown was gentle.');

    // --- touchdown spot ------------------------------------------------------
    const spot = bandScore(this.touchdownDistanceM, AIM_NEAR_M, AIM_FAR_M, 30, RUNWAY.lengthM * 0.85);
    push('touchdownSpot', 'Touchdown point', 12, spot, spot > 0.9
      ? ''
      : this.touchdownDistanceM < AIM_NEAR_M
        ? `First contact ${this.touchdownDistanceM.toFixed(0)} m down the runway - short of the aiming point.`
        : `First contact ${this.touchdownDistanceM.toFixed(0)} m down the runway - past the aiming point, with less runway left to stop in.`);
    if (spot > 0.9) successes.push('Brought it down on the aiming point.');

    // --- impact --------------------------------------------------------------
    const impactScore = clamp(1 - Math.max(0, impact - 1.4) / (UNSAFE_IMPACT_G - 1.4), 0, 1);
    push('impact', 'Landing impact', 10, impactScore, impactScore > 0.9 ? '' : `The airframe took ${impact.toFixed(1)} g at touchdown.`);

    // --- configuration -------------------------------------------------------
    let config = 1;
    if (this.gearUpTouchdown) config = 0;
    else if (this.flapsAtTouchdown < 0.5) config = 0.6;
    else if (this.flapsAtTouchdown > 2.5) config = 0.85;
    push('configuration', 'Configuration on touchdown', 12, config, this.gearUpTouchdown
      ? 'The gear was up - the aeroplane landed on its belly.'
      : this.flapsAtTouchdown < 0.5
        ? 'No flaps. Flaps give lift at a lower speed and allow a steeper, slower approach.'
        : this.flapsAtTouchdown > 2.5
          ? 'Full flaps on a fast approach costs drag and a lot of nose-down trim.'
          : '');
    if (!this.gearUpTouchdown && this.flapsAtTouchdown >= 0.5) successes.push('Gear down and flaps set for the approach.');

    // --- runway retention ----------------------------------------------------
    const retention = this.excursion ? 0 : clamp(1 - Math.max(0, this.maxLateralOffsetM - 6) / 9, 0, 1);
    push('retention', 'Stayed on the runway', 10, retention, this.excursion
      ? `Left the pavement at ${this.maxLateralOffsetM.toFixed(0)} m from the centreline.`
      : this.maxLateralOffsetM > 6
        ? `Wandered ${this.maxLateralOffsetM.toFixed(1)} m from the centreline during the roll-out.`
        : '');
    if (retention > 0.9) successes.push('Tracked straight down the centreline.');

    // --- stopping ------------------------------------------------------------
    let stopping = 1;
    if (this.overrunM > 0) stopping = clamp(1 - this.overrunM / 250, 0, 0.4);
    else if (!this.stoppedOnRunway) stopping = 0.5;
    push('stopping', 'Stopped safely', 8, stopping, this.overrunM > 0
      ? `Ran ${this.overrunM.toFixed(0)} m off the far end before stopping.`
      : !this.stoppedOnRunway
        ? 'Did not come to a full stop on the runway.'
        : '');

    const totalWeight = categories.reduce((sum, c) => sum + c.weight, 0);
    const earned = categories.reduce((sum, c) => sum + c.score, 0);
    const score = Math.round((earned / totalWeight) * 100);

    for (const category of categories) {
      if (!category.note) continue;
      errors.push(category.note);
      if (category.score / category.weight < 0.7) recommendations.push(RECOMMENDATIONS[category.key]);
    }
    if (this.crashed) {
      errors.push('The aircraft was destroyed in the landing.');
      recommendations.push('Slower on final costs far less than a destroyed airframe.');
    }
    if (this.stallDuringApproach) {
      errors.push('The aeroplane stalled on approach.');
      recommendations.push('Keep at least 1.3 times the stall speed on final - a stall this low has no room to recover.');
    }

    const tier = landingTier({
      excursion: this.excursion,
      crashed: this.crashed,
      gearUp: this.gearUpTouchdown,
      sinkMs: sink,
      impactGs: impact,
      score,
    });
    if (tier === 'EXCELLENT' && recommendations.length === 0) {
      recommendations.push('Nothing to change. Fly it again and see how repeatable it is.');
    }

    errors.sort((a, b) => severityOf(b) - severityOf(a));

    return {
      score,
      tier,
      categories,
      errors,
      successes,
      recommendations: recommendations.slice(0, 4),
      touchdown: record,
      overrunM: this.overrunM,
      maxLateralOffsetM: this.maxLateralOffsetM,
      rolloutS: this.rolloutS,
      stoppedOnRunway: this.stoppedOnRunway,
    };
  }
}

/** Rough severity ordering so the worst mistake is listed first. */
function severityOf(note: string): number {
  if (note.includes('gear was up')) return 100;
  if (note.includes('stalled')) return 95;
  if (note.includes('Left the pavement')) return 90;
  if (note.includes('off the far end')) return 85;
  if (note.includes('destroyed')) return 80;
  if (note.includes('Descending at')) return 70;
  if (note.includes('took')) return 60;
  if (note.includes('centreline')) return 45;
  if (note.includes('fast') || note.includes('slow')) return 40;
  return 20;
}