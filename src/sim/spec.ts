/**
 * Aircraft specification: every tuning parameter for the simulated aeroplane in
 * one documented place. The airframe is a high-wing single from the Cessna
 * 172 family ("Runway Rookie 172"); the numbers are representative rather than
 * type-certified, chosen so that speeds, climb rates and control response feel
 * like a real trainer.
 *
 * SIGN CONVENTIONS (aero body axes: x forward, y right, z down)
 *   + roll  = right wing down      + pitch = nose up       + yaw = nose right
 *   Positive alpha = nose above the relative wind.
 *   Positive Cl/Cm/Cn coefficients produce a positive rate about that axis.
 */

import { ktToMs } from './constants';
import { DEG2RAD } from './math';

export interface AircraftSpec {
  name: string;
  /** All-up mass with a standard fuel load and one pilot, kg. */
  massKg: number;
  /** Wing reference area, m^2. */
  wingAreaM2: number;
  /** Aspect ratio (span^2 / area). */
  aspectRatio: number;
  /** Mean aerodynamic chord, m. */
  chordM: number;
  /** Span, m. */
  spanM: number;

  // --- mass distribution (kg m^2), aero body axes at the CG -----------------
  ixx: number;
  iyy: number;
  izz: number;
  /** x-z product of inertia; couples roll and yaw (spiral tendency). */
  ixz: number;

  // --- lift / drag ----------------------------------------------------------
  /**
   * The linear lift curve runs from zero lift at the zero-lift angle (below)
   * up to CLmax at the critical angle, so its slope is derived per flap setting
   * in aerodynamics.ts. It is deliberately not stored here: a separate clAlpha
   * that disagrees with CLmax and the critical angle puts a step in the lift
   * curve exactly where the wing lets go, and the aeroplane gets a free kick of
   * lift at the stall instead of losing it.
   */
  clAlphaStallDeg: number;
  clMaxClean: number;
  clMaxFlaps: number;
  /**
   * Angle of attack at which the wing makes no lift, in degrees. A cambered
   * wing like a Cessna's produces lift at zero alpha; a lift curve that passes
   * through the origin instead has no flying equilibrium at all - the
   * hands-off trim angle is zero lift, so an aeroplane released in the air
   * pitches into a dive and accelerates away from ever pulling out. The value
   * shifts the whole linear curve; CLmax at the critical angle is preserved,
   * so stall speeds, HUD arcs and lesson thresholds do not move.
   */
  alphaZeroLiftDeg: number;
  /**
   * Post-stall behaviour, past the critical angle of attack. These numbers
   * decide whether a stall feels like a stall: how much lift survives, how much
   * drag the separated wake costs, and how completely the wake above the wing
   * blankets the tail so the elevator stops holding the nose up. The retention
   * curve itself is tabulated in aerodynamics.ts.
   */
  postStall: {
    /** Lift surviving at 90 degrees alpha, as a fraction of CLmax. */
    liftAtNinetyDeg: number;
    /** Multiplier on flat-plate drag (2 sin^2 alpha) once the wing is separated. */
    dragGain: number;
    /** How far past the break the separated wake reaches the tail, radians. */
    tailBlankingRangeRad: number;
    /** Fraction of nose-up elevator authority lost when fully blanked. */
    tailBlankingLoss: number;
  };
  cd0: number;
  oswaldEfficiency: number;
  /** Extra profile drag with the landing gear extended. */
  cdGear: number;
  /** fuselage / interference drag rise with alpha. */
  cdAlphaSq: number;

  // --- static stability derivatives (per radian, dimensionless) ------------
  cmAlpha: number;
  /**
   * Pitching moment at zero alpha, nose-up positive. With a cambered wing this
   * is what sets the hands-off trim angle: the aeroplane settles where cm0 and
   * the nose-down cmAlpha * alpha cancel, at an alpha with real lift behind it.
   * Kept small and positive - the aircraft is rigged to sit well in the cruise
   * band with the stick neutral, the way a trainer teaches, rather than needing
   * permanent back pressure to keep from diving.
   */
  cm0: number;
  cmq: number;
  cnBeta: number;
  cnr: number;
  clBeta: number;
  clp: number;
  cyBeta: number;

  // --- control derivatives (per radian of surface deflection) ---------------
  cmDeltaE: number;
  clDeltaA: number;
  cnDeltaR: number;
  cyDeltaR: number;
  /** Roll damping added by speed (aileron authority falls off near the stall). */
  controlSpeedRefMs: number;

  // --- control surface limits ----------------------------------------------
  elevatorMaxDeg: number;
  aileronMaxDeg: number;
  rudderMaxDeg: number;
  /** Trim adds a bias to the elevator channel, in fraction of full travel. */
  trimRange: number;

  // --- ground geometry (aero body axes relative to the CG) ------------------
  noseGear: { x: number; y: number; z: number };
  mainGear: { x: number; y: number; z: number };
  /** Tail clearance angle used to detect tail strikes, degrees. */
  tailStrikeAngleDeg: number;

  // --- engine (Lycoming IO-360 family) --------------------------------------
  engine: {
    /** Maximum shaft power at sea level static, W. */
    maxPowerW: number;
    idleRpm: number;
    maxRpm: number;
    /** RPM the engine settles at for a given throttle at sea level. */
    rpmAtFullThrottle: number;
    /** Static thrust at full power, N (thrust = power / prop speed). */
    staticThrustN: number;
    /** Throttle -> RPM first order time constant, s. */
    spoolTimeS: number;
    /** Starter cranking RPM while the button is held. */
    crankRpm: number;
    /** Compression ratio effect on self-sustaining idle. */
    minSelfSustainingRpm: number;
    /** Fuel burn at full power, litres per hour. */
    fuelFlowFullLph: number;
    /** Fuel capacity, litres. */
    fuelCapacityL: number;
    /** Unusable fuel, litres. */
    unusableFuelL: number;
    /** Yawing moment from torque + P-factor at full power, N m. */
    powerYawNm: number;
    /** Rolling moment from torque at full power, N m. */
    powerRollNm: number;
  };

  // --- ground contact -------------------------------------------------------
  ground: {
    /** Suspension stiffness per wheel, N/m. */
    stiffnessNPerM: number;
    /** Suspension damping per wheel, N s/m. */
    dampingNsPerM: number;
    /** Tyre rolling resistance coefficient. */
    rollingResistance: number;
    /** Peak lateral friction coefficient (asphalt). */
    lateralMu: number;
    /** Peak longitudinal friction coefficient under braking. */
    brakeMu: number;
    /** Brake torque applied per unit pedal, N m. */
    brakeTorqueNm: number;
    /** Grass reduces all of the above. */
    grassMuScale: number;
    grassRollingResistance: number;
    /**
     * Resistance to the aeroplane rocking about the runway, N m s per rad/s of
     * angular rate, per unit of normal load. Tyres scrub, struts bind and the
     * whole sprung mass resists being tipped: without this a wheel that unloads
     * transfers its share to its neighbour, which loads even harder, and the
     * aeroplane goes over on the runway at walking pace. Scaled by load so it
     * disappears with the gear off the ground.
     */
    rockDampingNsPerRad: number;
    /**
     * Resistance to the aeroplane yawing about the vertical axis while the wheels
     * are on the ground: N m s per rad/s of yaw rate, per newton of normal load.
     * Tyres do not swivel. Turning the aeroplane on the ground drags every contact
     * patch sideways, and the sum of that scrub is the only thing that keeps a
     * parked aeroplane from weathervaning into the wind - the brakes resist
     * sliding along the wheel plane and nothing else resists rotation.
     */
    yawScrubNsPerRad: number;
    /**
     * Dry friction against yawing, N m per kilonewton of normal load: the torque a
     * parked aeroplane holds against without moving at all. Above it the tyres let
     * go and the aeroplane swings into the wind, which is what a real one does in
     * a strong breeze without chocks.
     */
    yawBreakAwayNmPerKN: number;
  };

  // --- speeds used by the instructor and the lessons (all m/s TAS) ----------
  speeds: {
    vs0: number;
    vs: number;
    vr: number;
    vx: number;
    vy: number;
    bestAngle: number;
    approachFlaps20: number;
    approachFlaps30: number;
    vmax: number;
    neverExceed: number;
    maneuvering: number;
  };

  /**
   * How long the actuators take to travel, seconds.
   *
   * The gear and the flaps are not switches: selecting them starts a motor and
   * the surfaces take several seconds to arrive. Modelling the transit matters
   * because the pilot has to time those moves - gear down on the downwind, not
   * on final - and because an instrument that shows the gear "down" while the
   * wheels are still folding away would be lying.
   */
  actuators: {
    /** Landing gear fully up to fully down, seconds. */
    gearTransitS: number;
    /** Full flap travel, UP to 30 degrees, seconds. */
    flapTransitS: number;
  };

  limits: {
    vmaxMs: number;
    vfeMs: number[];
    vnoMs: number;
    gearExtendMs: number;
    gearExtendWithFlapsMs: number;
    maxGearExtensionSpeedKt: number;
  };
}

export const CESSNA_172: AircraftSpec = {
  name: 'Runway Rookie 172',
  massKg: 1080,
  wingAreaM2: 16.17,
  aspectRatio: 7.52,
  chordM: 1.52,
  spanM: 11.0,

  ixx: 1900,
  iyy: 3300,
  izz: 4200,
  ixz: 420,

  clAlphaStallDeg: 16.5,
  clMaxClean: 1.52,
  clMaxFlaps: 1.95,
  // A cambered high-wing trainer: CL ~= 0.20 at zero alpha, zero lift at -2.5 degrees.
  alphaZeroLiftDeg: -2.5,
  postStall: {
    liftAtNinetyDeg: 0.1,
    dragGain: 1,
    tailBlankingRangeRad: 22 * DEG2RAD,
    tailBlankingLoss: 0.85,
  },
  cd0: 0.03,
  oswaldEfficiency: 0.8,
  cdGear: 0.014,
  cdAlphaSq: 0.0025,

  cmAlpha: -0.85,
  // Hands-off trim lands at a little over a hundred knots: a student who lets go
  // gets a stable aeroplane instead of a dive, while the nose stays planted on
  // the ground through a full-power roll - the value is kept low enough that
  // lift alone cannot rotate the aircraft before Vr plus a healthy margin, and
  // low enough that added elevator trim (which rides on top of cm0) still trims
  // into the climb band rather than up against the stall break.
  cm0: 0.018,
  // Pitch damping in the body axis. A trainer's phugoid is lightly damped in
  // reality, but here it is weak enough that a trimmed climb porpoises between
  // near-stall and zoom for the whole twenty seconds a student would notice;
  // this value settles the same manoeuvre inside a couple of cycles without
  // making the elevator feel sluggish.
  cmq: -20,
  cnBeta: 0.115,
  cnr: -0.62,
  clBeta: -0.085,
  clp: -0.5,
  cyBeta: -0.8,

  cmDeltaE: 1.9,
  clDeltaA: 0.13,
  cnDeltaR: 0.095,
  cyDeltaR: 0.2,
  controlSpeedRefMs: 32,

  elevatorMaxDeg: 24,
  aileronMaxDeg: 20,
  rudderMaxDeg: 28,
  trimRange: 0.55,

  // CG sits 0.55 m ahead of the main wheels and 3.0 m behind the nose wheel.
  noseGear: { x: 3.0, y: 0, z: 1.15 },
  mainGear: { x: -0.55, y: 1.19, z: 1.15 },
  tailStrikeAngleDeg: 16,

  engine: {
    maxPowerW: 134000,
    idleRpm: 620,
    maxRpm: 2700,
    rpmAtFullThrottle: 2380,
    staticThrustN: 2600,
    spoolTimeS: 0.9,
    crankRpm: 260,
    minSelfSustainingRpm: 480,
    fuelFlowFullLph: 46,
    fuelCapacityL: 113,
    unusableFuelL: 19,
    powerYawNm: 220,
    powerRollNm: 130,
  },

  ground: {
    stiffnessNPerM: 105000,
    dampingNsPerM: 5200,
    // Coefficient of rolling resistance for a light tricycle-gear aeroplane on
    // dry pavement. The figure that matters here is not drag in isolation but
    // the balance against idle thrust: at 620 rpm this engine pushes with about
    // 250 N, and 0.022 of the all-up weight comes to roughly 240 N - close
    // enough that the aeroplane creeps forward forever at idle with the brakes
    // eased off, and can never be brought to a halt. Real tyres on asphalt sit
    // anywhere from 0.02 to 0.04, so 0.03 keeps the aircraft where the pilot
    // leaves it and still needs a touch of power to get moving, which is how
    // this aeroplane actually behaves on the ground.
    rollingResistance: 0.03,
    lateralMu: 0.85,
    brakeMu: 0.75,
    brakeTorqueNm: 2600,
    grassMuScale: 0.42,
    grassRollingResistance: 0.09,
    rockDampingNsPerRad: 1.8,
    yawScrubNsPerRad: 0.6,
    yawBreakAwayNmPerKN: 20,
  },

  speeds: {
    vs0: ktToMs(49),
    vs: ktToMs(56),
    vr: ktToMs(59),
    vx: ktToMs(54),
    vy: ktToMs(62),
    bestAngle: ktToMs(56),
    approachFlaps20: ktToMs(68),
    approachFlaps30: ktToMs(65),
    vmax: ktToMs(163),
    neverExceed: ktToMs(153),
    maneuvering: ktToMs(122),
  },

  limits: {
    vmaxMs: ktToMs(163),
    // Placard speeds, index matches FLAP_SETTINGS.
    vfeMs: [Infinity, ktToMs(109), ktToMs(99), ktToMs(85)],
    vnoMs: ktToMs(129),
    gearExtendMs: ktToMs(149),
    gearExtendWithFlapsMs: ktToMs(85),
    maxGearExtensionSpeedKt: 149,
  },

  actuators: {
    // A small electric gear motor; four to five seconds end to end is typical
    // for this class, and it is slow enough that a late gear extension is a
    // real problem rather than a formality.
    gearTransitS: 4.5,
    flapTransitS: 6,
  },
};

/** Convenience: degrees -> radians for the control limits above. */
export const controlLimitsRad = (spec: AircraftSpec) => ({
  elevator: spec.elevatorMaxDeg * DEG2RAD,
  aileron: spec.aileronMaxDeg * DEG2RAD,
  rudder: spec.rudderMaxDeg * DEG2RAD,
});

/** Induced drag factor k = 1 / (pi * AR * e). */
export const inducedDragFactor = (spec: AircraftSpec): number =>
  1 / (Math.PI * spec.aspectRatio * spec.oswaldEfficiency);