/**
 * Aerodynamic coefficient models.
 *
 * The force model is the classic "body axis coefficient" approach:
 *
 *   1. Resolve the air-relative velocity into aero body axes -> u, v, w.
 *   2. alpha = atan2(w, u), beta = asin(v / V).
 *   3. Build CL(alpha) and CD(CL, flaps, gear, alpha).
 *   4. Lift acts perpendicular to the relative wind in the plane of symmetry,
 *      drag acts straight along it; side force comes from beta and rudder.
 *   5. Moments come from stability derivatives plus control surfaces, all
 *      scaled by dynamic pressure so that control authority fades near the
 *      stall - which is exactly why you cannot flare at 20 knots.
 */

import { FLAP_SETTINGS, flapCoefficients, type Controls } from './controls';
import { clamp, DEG2RAD, lerp, smoothstep } from './math';
import { inducedDragFactor, type AircraftSpec } from './spec';

export interface AeroInputs {
  /** Air-relative velocity in aero body axes (u forward, v right, w down), m/s. */
  u: number;
  v: number;
  w: number;
  /** Angular rates in aero body axes, rad/s. */
  p: number;
  q: number;
  r: number;
  airDensityKgM3: number;
  controls: Controls;
  /**
   * Fractional flap position the actuators have reached, 0..3, and the fraction
   * of gear extension, 0..1. The flight model owns these; passing the commanded
   * values instead would make every configuration change instantaneous.
   */
  flapPosition: number;
  gearPosition: number;
  /** Wing height above the surface in metres; negative when below/unknown. */
  wingHeightM: number;
}

export interface AeroResult {
  alphaRad: number;
  betaRad: number;
  airspeedMs: number;
  cl: number;
  cd: number;
  clMax: number;
  alphaStallRad: number;
  /** True when the wing is past the critical angle of attack. */
  stalled: boolean;
  /** 0..1 stall severity: ramps in 4 degrees before the break, for buffet/warning. */
  stallSeverity: number;
  /** Force components in aero body axes, N. */
  force: { x: number; y: number; z: number };
  /** Moment components in aero body axes, N m. */
  moment: { x: number; y: number; z: number };
  dynamicPressurePa: number;
}

/** How many degrees of critical-angle loss each flap detent costs. */
const STALL_ALPHA_REDUCTION_DEG = [0, 0.8, 1.5, 2.4];

/** Linear interpolation across the detent table at a fractional position. */
function interpolateAt(table: readonly number[], position: number): number {
  const p = clamp(position, 0, table.length - 1);
  const i = Math.min(Math.floor(p), table.length - 2);
  return lerp(table[i], table[i + 1], p - i);
}

/**
 * Maximum lift coefficient available at a flap position. The position is
 * fractional - part way between two detents - because the actuators are still
 * moving, and the coefficients have to follow them continuously.
 */
export function maxLiftCoefficient(spec: AircraftSpec, flapPosition: number): number {
  const { clDelta } = flapCoefficients(flapPosition);
  const share = clDelta / FLAP_SETTINGS[FLAP_SETTINGS.length - 1].clDelta;
  return spec.clMaxClean + (spec.clMaxFlaps - spec.clMaxClean) * share;
}

/** Critical angle of attack at a flap position (flaps lower the breaking angle). */
export function stallAlphaForFlaps(spec: AircraftSpec, flapPosition: number): number {
  const reduction = interpolateAt(STALL_ALPHA_REDUCTION_DEG, flapPosition) * DEG2RAD;
  return Math.max(6 * DEG2RAD, spec.clAlphaStallDeg * DEG2RAD - reduction);
}

/**
 * 1 g stall speed for a configuration. The instructor uses this to judge the
 * approach instead of a fixed number, so it reacts to weight, density and flaps.
 */
export function stallAirspeedMs(spec: AircraftSpec, flapPosition: number, weightKg: number, densityKgM3: number): number {
  const clMax = maxLiftCoefficient(spec, flapPosition);
  return Math.sqrt((2 * weightKg * 9.80665) / Math.max(densityKgM3 * spec.wingAreaM2 * clMax, 1e-6));
}

/**
 * Post-stall lift retention: the fraction of CLmax still available, against
 * angle of attack measured from the stall break (0 at the break, 1 at 90
 * degrees). Fitted to measured lift curve data for a high wing of this class -
 * a wing keeps most of its lift out to roughly 35 degrees and then loses it
 * quickly once the separated wake has taken over the upper surface. Smoothstep
 * interpolation keeps the curve free of kinks the integrator could excite.
 */
const POST_STALL_RETENTION: ReadonlyArray<readonly [number, number]> = [
  [0.0, 1.0],
  [0.05, 0.93],
  [0.12, 0.85],
  [0.19, 0.77],
  [0.26, 0.7],
  [0.33, 0.64],
  [0.4, 0.58],
  [0.47, 0.53],
  [0.6, 0.43],
  [0.74, 0.3],
  [0.87, 0.15],
  [1.0, 0.12],
];

/** Retention at a fraction of the way past the stall break. */
export function postStallRetention(fractionPastBreak: number): number {
  const t = clamp(fractionPastBreak, 0, 1);
  for (let i = 1; i < POST_STALL_RETENTION.length; i++) {
    const [x1, y1] = POST_STALL_RETENTION[i];
    if (t <= x1) {
      const [x0, y0] = POST_STALL_RETENTION[i - 1];
      return lerp(y0, y1, smoothstep(x0, x1, t));
    }
  }
  return POST_STALL_RETENTION[POST_STALL_RETENTION.length - 1][1];
}

/**
 * Lift curve slope for a flap setting, in per radian. Derived, not stored: the
 * straight part of the curve has to arrive at CLmax exactly on the critical
 * angle, otherwise the two branches of the curve disagree and lift jumps at the
 * break. The line runs from zero lift at `alphaZeroLiftDeg` - a cambered wing's
 * zero-lift angle - to CLmax at the critical angle. Flaps steepen it, which is
 * real: they add lift at a given angle as well as raising CLmax.
 */
export function liftCurveSlope(spec: AircraftSpec, flapPosition: number): number {
  const zeroLift = spec.alphaZeroLiftDeg * DEG2RAD;
  return maxLiftCoefficient(spec, flapPosition) / Math.max(stallAlphaForFlaps(spec, flapPosition) - zeroLift, 1e-3);
}

/**
 * Lift curve with a real post-stall break.
 *
 * Below the critical angle CL grows linearly from zero lift at the wing's
 * zero-lift angle up to CLmax exactly at alpha_stall. Past that the wing separates and
 * lift collapses toward `postStall.liftAtNinetyDeg * CLmax`: at 45 degrees only
 * a little over half of CLmax is left, which is what makes an aeroplane actually
 * sink when it stalls. A curve that retained CLmax would let the aeroplane fly
 * at any angle of attack, and the stall would stop being a consequence of low
 * airspeed.
 */
export function liftCoefficient(alphaRad: number, clMax: number, alphaStallRad: number, spec: AircraftSpec): number {
  const magnitude = Math.abs(alphaRad);
  const sign = Math.sign(alphaRad);
  const zeroLift = spec.alphaZeroLiftDeg * DEG2RAD;
  // The straight line from (zero-lift angle, 0) to (critical angle, CLmax): the
  // same slope liftCurveSlope derives, so the two never disagree.
  const slope = clMax / Math.max(alphaStallRad - zeroLift, 1e-3);
  if (magnitude <= alphaStallRad) return slope * (alphaRad - zeroLift);
  // Past the break the retention is a fraction of the linear curve's value *at
  // the break for that wing*: CLmax when the wing lets go nose-up, but only the
  // smaller negative lift the offset curve had reached at the negative break
  // nose-down. Scaling CLmax on both sides would put a step in the curve where
  // a deep negative-alpha pushover crosses it.
  const breakCl = sign >= 0 ? clMax : Math.max(0, slope * (alphaStallRad + zeroLift));
  const t = clamp((magnitude - alphaStallRad) / (Math.PI / 2 - alphaStallRad), 0, 1);
  const retention = lerp(postStallRetention(t), spec.postStall.liftAtNinetyDeg, smoothstep(0.8, 1, t));
  return sign * breakCl * retention;
}

/**
 * Drag added by separated flow, ramped in just past the break. A flat plate at
 * incidence alpha has a drag coefficient of roughly 2 sin^2(alpha), a good match
 * for what a separated wing costs: over 1.0 at 45 degrees. Without it a stalled
 * aeroplane trades its altitude for a zoom climb instead of mushing down, and
 * the stall stops feeling like anything at all.
 */
export function separatedFlowDrag(alphaRad: number, alphaStallRad: number, spec: AircraftSpec): number {
  const magnitude = Math.abs(alphaRad);
  const ramp = smoothstep(alphaStallRad - 1 * DEG2RAD, alphaStallRad + 12 * DEG2RAD, magnitude);
  return spec.postStall.dragGain * 2 * Math.sin(magnitude) * Math.sin(magnitude) * ramp;
}

/**
 * Fraction of nose-up elevator authority left at a given angle of attack. The
 * wing's separated wake blankets the horizontal tail well past the critical
 * angle, so past the stall the elevator cannot hold the nose up: the aeroplane
 * drops its own nose and unloads the wing. That is the mechanism behind stall
 * recovery, and it is why holding full back stick below Vr is not a way of
 * flying. Only positive alpha puts the tail in the wake.
 */
export function elevatorBlanking(alphaRad: number, alphaStallRad: number, spec: AircraftSpec): number {
  const positiveAlpha = Math.max(0, alphaRad);
  return 1 - spec.postStall.tailBlankingLoss * smoothstep(alphaStallRad, alphaStallRad + spec.postStall.tailBlankingRangeRad, positiveAlpha);
}

/** Control effectiveness: almost nothing at taxi speed, full above the reference. */
export function controlAuthority(V: number, spec: AircraftSpec): number {
  return clamp(0.1 + 0.9 * smoothstep(5, spec.controlSpeedRefMs, V), 0, 1);
}

export interface CoefficientOptions {
  /** Ground effect strength 0..1 (1 = wing right at the surface). */
  groundEffect?: number;
  /** Fractional flap position the actuators have reached, 0..3. Defaults to the commanded detent. */
  flapPosition?: number;
  /** Fraction of gear extension the actuators have reached, 0..1. Defaults to the gear switch. */
  gearPosition?: number;
}

/**
 * Lift and drag coefficients for the current state, including ground effect and
 * the stall break. Exported separately so tests can map the whole polar.
 */
export function computeCoefficients(
  spec: AircraftSpec,
  alphaRad: number,
  controls: Controls,
  options: CoefficientOptions = {},
): { cl: number; cd: number; clMax: number; alphaStallRad: number; stalled: boolean; stallSeverity: number } {
  // Where the surfaces actually are, not where the lever points. Defaults to
  // the commanded configuration so a caller that only sets the lever - a test
  // mapping the polar, for instance - still gets a coherent aeroplane.
  const flapPosition = options.flapPosition ?? clamp(controls.flap, 0, FLAP_SETTINGS.length - 1);
  const gearPosition = options.gearPosition ?? (controls.gearDown ? 1 : 0);
  const flap = flapCoefficients(flapPosition);
  const clMax = maxLiftCoefficient(spec, flapPosition);
  const alphaStallRad = stallAlphaForFlaps(spec, flapPosition);
  const magnitude = Math.abs(alphaRad);
  const groundEffect = options.groundEffect ?? 0;

  const cl = liftCoefficient(alphaRad, clMax, alphaStallRad, spec) * (1 + 0.1 * groundEffect);
  const induced = inducedDragFactor(spec);
  const cd =
    spec.cd0 +
    flap.cdDelta +
    spec.cdGear * gearPosition +
    induced * cl * cl * (1 - 0.45 * groundEffect) +
    spec.cdAlphaSq * magnitude * magnitude +
    separatedFlowDrag(alphaRad, alphaStallRad, spec);

  // Directional on purpose. Separation of the upper surface is what a stall is,
  // and it happens past the positive break. A wing held at a large *negative*
  // angle is producing negative lift: it is diving, not stalled. Reporting that
  // as a stall makes the instructor call for a recovery and a lesson fail the
  // student for lowering the nose, which is the one thing they had done. The
  // coefficient curve stays symmetric in the angle, so a steeply negative wing
  // still produces limited negative lift and a great deal of drag - it is only
  // the *report* that is one-sided.
  const stalled = alphaRad > alphaStallRad;
  const stallSeverity =
    alphaRad >= 0 ? clamp((alphaRad - (alphaStallRad - 4 * DEG2RAD)) / (4 * DEG2RAD), 0, 1) : 0;
  return { cl, cd, clMax, alphaStallRad, stalled, stallSeverity };
}

/**
 * Full aerodynamic force and moment for one physics step.
 * `wingHeightM` feeds ground effect; pass a negative value to disable it.
 */
export function computeAerodynamics(spec: AircraftSpec, inputs: AeroInputs): AeroResult {
  const V = Math.sqrt(inputs.u * inputs.u + inputs.v * inputs.v + inputs.w * inputs.w);
  // Alpha is gated on the *forward* component, not on total speed. An aeroplane
  // sitting still and settling onto its gear has pure vertical w and no u: with
  // a V gate that reads atan2(w, 0.05) ~= 84 degrees of alpha, which reports a
  // stall the aeroplane is not experiencing - it lit the instructor's stall
  // warning on the ramp and pushed a STALL_ENTRY event at spawn. The wing only
  // sees airflow along its chord, so u is the honest gate; in a developed stall
  // the body axis still presents a healthy u to the wind, far above this floor.
  const alpha = Math.abs(inputs.u) > 0.8 ? Math.atan2(inputs.w, Math.max(Math.abs(inputs.u), 0.05)) : 0;
  const beta = V > 0.8 ? Math.asin(clamp(inputs.v / V, -1, 1)) : 0;

  // Ground effect ramps in below roughly one wingspan of clearance.
  const groundEffect = inputs.wingHeightM >= 0 ? smoothstep(spec.spanM * 1.1, spec.spanM * 0.12, inputs.wingHeightM) : 0;

  const coefficients = computeCoefficients(spec, alpha, inputs.controls, {
    groundEffect,
    flapPosition: inputs.flapPosition,
    gearPosition: inputs.gearPosition,
  });
  const { cl, cd, clMax, alphaStallRad } = coefficients;

  const qBar = 0.5 * inputs.airDensityKgM3 * V * V;
  const S = spec.wingAreaM2;
  const b = spec.spanM;
  const c = spec.chordM;

  // --- forces ---------------------------------------------------------------
  const liftMag = qBar * S * cl;
  const dragMag = qBar * S * cd;
  const cosA = Math.cos(alpha);
  const sinA = Math.sin(alpha);
  const authority = controlAuthority(V, spec);
  const flap = flapCoefficients(inputs.flapPosition);

  const sideForce = qBar * S * (spec.cyBeta * beta + spec.cyDeltaR * inputs.controls.rudder * authority);
  const force = {
    // Lift is perpendicular to the relative wind, drag along it.
    x: liftMag * sinA - dragMag * cosA,
    y: sideForce,
    z: -liftMag * cosA - dragMag * sinA,
  };

  // --- moments --------------------------------------------------------------
  const rateSafeV = Math.max(V, 8);
  const rateScaleP = b / (2 * rateSafeV);
  const rateScaleQ = c / (2 * rateSafeV);
  const rateScaleR = b / (2 * rateSafeV);

  const deltaE = inputs.controls.elevator * spec.elevatorMaxDeg * DEG2RAD;
  const deltaA = inputs.controls.aileron * spec.aileronMaxDeg * DEG2RAD;
  const deltaR = inputs.controls.rudder * spec.rudderMaxDeg * DEG2RAD;
  // Pulling back loses its authority once the wake reaches the tail; pushing
  // forward is unaffected, because the wake lies above the tailplane.
  const pitchControl = deltaE > 0 ? elevatorBlanking(alpha, alphaStallRad, spec) : 1;

  const clRoll =
    spec.clDeltaA * deltaA * authority +
    spec.clBeta * beta +
    spec.clp * inputs.p * rateScaleP;

  const cmPitch =
    spec.cmDeltaE * deltaE * authority * pitchControl +
    spec.cm0 +
    spec.cmAlpha * alpha +
    spec.cmq * inputs.q * rateScaleQ +
    // Extending flaps changes the pitching moment - nose-down for a Cessna,
    // which is also what keeps a flap extension from ballooning the aeroplane:
    // the flaps add lift at a given angle of attack, and this moment eases the
    // nose down to match instead of piling more angle of attack on top of it.
    -flap.clDelta * 0.05;

  const cnYaw =
    spec.cnDeltaR * deltaR * authority +
    spec.cnBeta * beta +
    spec.cnr * inputs.r * rateScaleR -
    // Adverse yaw: the descending aileron adds drag on that wing.
    spec.clDeltaA * deltaA * 0.16 * authority;

  const moment = {
    x: qBar * S * b * clRoll,
    y: qBar * S * c * cmPitch,
    z: qBar * S * b * cnYaw,
  };

  return {
    alphaRad: alpha,
    betaRad: beta,
    airspeedMs: V,
    cl,
    cd,
    clMax,
    alphaStallRad,
    stalled: coefficients.stalled,
    stallSeverity: coefficients.stallSeverity,
    force,
    moment,
    dynamicPressurePa: qBar,
  };
}