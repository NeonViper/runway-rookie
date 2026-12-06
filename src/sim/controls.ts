/**
 * Pilot control inputs handed to the flight model each physics step.
 *
 * Every channel is already normalised to [-1, 1] (or [0, 1]) after the input
 * manager applies sensitivity curves, so the physics stays dumb and testable.
 */

export type FlapSetting = 0 | 1 | 2 | 3;

export interface Controls {
  /** +1 = full nose-up (aft stick), -1 = full nose-down. */
  elevator: number;
  /** +1 = right roll, -1 = left roll. */
  aileron: number;
  /** +1 = yaw right, -1 = yaw left. */
  rudder: number;
  /** 0..1 engine power lever. */
  throttle: number;
  /** 0..1 mixture (leaning reduces power at altitude). */
  mixture: number;
  /** 0..1 carburettor heat (small power loss, anti-ice). */
  carbHeat: boolean;
  flap: FlapSetting;
  /** Landing gear switch: true = DOWN. */
  gearDown: boolean;
  /** Left brake pedal. */
  brakeLeft: number;
  /** Right brake pedal. */
  brakeRight: number;
  /** Nosewheel steering from the rudder pedals, applied only on the ground. */
  nosewheelSteering: boolean;
  /** Master switch / alternator. */
  master: boolean;
  /** Magnetos: 'BOTH' | 'LEFT' | 'RIGHT' | 'OFF'. */
  magnetos: 'BOTH' | 'LEFT' | 'RIGHT' | 'OFF';
  /** Starter button (momentary). */
  starter: boolean;
  /** Parking brake latched. */
  parkingBrake: boolean;
  /** Explicit reset of transient states (used when a lesson restarts). */
  resetTrims?: boolean;
}

export function createControls(): Controls {
  return {
    elevator: 0,
    aileron: 0,
    rudder: 0,
    throttle: 0,
    mixture: 1,
    carbHeat: false,
    flap: 0,
    gearDown: true,
    brakeLeft: 0,
    brakeRight: 0,
    nosewheelSteering: false,
    // Cold and dark: a control set that has not been touched yet describes an
    // aeroplane nobody has started, which is what a lesson or a new session begins
    // with.
    master: false,
    magnetos: 'BOTH',
    starter: false,
    parkingBrake: true,
  };
}

/** Flap detents as degrees of surface deflection and the resulting CL/CD bumps. */
export const FLAP_SETTINGS: { label: string; degrees: number; clDelta: number; cdDelta: number; vfeMs: number }[] = [
  { label: 'UP', degrees: 0, clDelta: 0, cdDelta: 0, vfeMs: Infinity },
  { label: '10', degrees: 10, clDelta: 0.22, cdDelta: 0.012, vfeMs: 56 },
  { label: '20', degrees: 20, clDelta: 0.38, cdDelta: 0.024, vfeMs: 51 },
  { label: '30', degrees: 30, clDelta: 0.52, cdDelta: 0.042, vfeMs: 44 },
];

export const clampControl = (v: number): number => (v < -1 ? -1 : v > 1 ? 1 : v);

/**
 * Flap coefficients at a fractional detent, 0..3.
 *
 * The lever has four positions but the surfaces take several seconds to travel
 * between them, so the flight model asks for the coefficients part way along the
 * move rather than jumping to the next detent. Interpolating the table keeps the
 * lift and drag continuous through the transit, which is what stops the
 * aeroplane lurching every time the handle passes a notch.
 */
export function flapCoefficients(position: number): { clDelta: number; cdDelta: number; degrees: number } {
  const p = Math.min(Math.max(position, 0), FLAP_SETTINGS.length - 1);
  const i = Math.min(Math.floor(p), FLAP_SETTINGS.length - 2);
  const t = p - i;
  const a = FLAP_SETTINGS[i];
  const b = FLAP_SETTINGS[i + 1];
  return {
    clDelta: a.clDelta + (b.clDelta - a.clDelta) * t,
    cdDelta: a.cdDelta + (b.cdDelta - a.cdDelta) * t,
    degrees: a.degrees + (b.degrees - a.degrees) * t,
  };
}

/** Nearest detent to a fractional position, for instruments and the indicator. */
export const nearestFlapSetting = (position: number): FlapSetting =>
  Math.min(Math.max(Math.round(position), 0), FLAP_SETTINGS.length - 1) as FlapSetting;